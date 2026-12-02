// Loop cards v1: the two versioned decisions per Cockpit item. A Plan card offers a change and the evidence it
// promises; a Result card returns that evidence row by row. Approving either records Thomas's judgment only: it never
// grants a merge, deploy, send or spend. Validation checks shape and coverage, not truth: a linked run can still test
// the wrong behaviour. offerRef goes into `atl-ver`, so a changed card cannot inherit an earlier answer.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";

export const SCHEMA = "loop-card/1";
export const DEFAULT_ROUND_LIMIT = 3;
const NO_GRANT = "Approving grants no merge, deploy, send or spend.";

/** The choice meanings are part of the offer: changing what a button means changes offerRef. */
export const CHOICES = {
  plan: [
    { label: "Approve this build", meaning: "Build this change and return a Result with a row for every promised evidence item. Grants no merge, deploy, send or spend." },
    { label: "Defer", meaning: "Keep this plan; nothing starts." },
    { label: "Decline", meaning: "Drop this offer; the Workstream and its files stay." },
  ],
  result: [
    { label: "Ready (judgment only, no merge)", meaning: "Records your judgment on this candidate only; nothing is merged, deployed, sent or spent." },
    { label: "Revise", meaning: "Fix what your note says, then a new Result on the same plan." },
    { label: "Not enough evidence", meaning: "The proof shown does not let you judge; collect the missing or better evidence, then a new Result." },
  ],
};
const REVISE_BY_NOTE = "To change the plan, reply or add a note: the revised plan comes back as a new card.";

const FIELDS = {
  plan: ["item_id", "workstream_id", "lane", "outcome", "why_now", "proposed_change", "evidence", "keep_fixed", "ask_first", "required_actions", "round_limit", "requires_clean_review"],
  result: ["item_id", "approved_plan_ref", "candidate_ref", "what_changed", "verified", "risk", "not_done", "required_actions", "round", "reviews"],
  evidence: ["id", "expected", "method", "artifact_kind", "what_thomas_sees"],
  verified: ["id", "status", "observed", "artifact_refs", "produced_by"],
  review: ["reviewer", "head", "open_findings"],
  action: ["action", "whyOnlyYou"],
};
/** Who produced a row's proof, and the field each kind needs: a CI run's url, the revision a clean VM ran. */
const PRODUCERS = { ci: "url", "vm-clean": "revision", "self-reported": undefined };
const STATUSES = ["pass", "fail", "missing"];
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/; // safe inside an atl-key address and an attribute

export const kindOf = (card) => (card && Object.hasOwn(card, "verified") ? "result" : "plan");
/** A plan with its frozen defaults filled in, so an omitted default and an explicit one are the same offer. */
/** A result's rows by id: their order is not shown (the renderer uses plan order), so it is not part of the offer. */
const byId = (a, b) => (String(a?.id) < String(b?.id) ? -1 : String(a?.id) > String(b?.id) ? 1 : 0);
const normalize = (card) => kindOf(card) === "plan" ? { ...card, round_limit: card.round_limit ?? DEFAULT_ROUND_LIMIT }
  : Array.isArray(card.verified) ? { ...card, verified: [...card.verified].sort(byId) } : card;

const canonical = (value) => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value && typeof value === "object"
    ? `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`
    : JSON.stringify(value);
// Artifact refs are hashed as written; a local one carries its bytes' sha256 (artifactRef), so a replaced screenshot
// at the same commit changes offerRef. shortcut: an http(s) ref is trusted as written, hash its bytes too when a
// remote artifact can change under one URL.
const payload = (card) => { const kind = kindOf(card); return canonical({ schema: SCHEMA, kind, choices: CHOICES[kind], card: normalize(card) }); };

/** sha256 over the canonical card (sorted keys, artifact refs included) and its choice meanings; use as `atl-ver`. */
export const offerRef = (card) => createHash("sha256").update(payload(card)).digest("hex");

/** A link Thomas may open: http(s) or a path. No other scheme, and nothing a browser would reinterpret. */
export const safeLink = (ref) => typeof ref === "string" && ref !== "" && !/[\s\x00-\x1f\x7f<>"'`\\]/.test(ref)
  && !ref.startsWith("//") && (/^https?:\/\/[^/]/i.test(ref) || !/^[^/?#]*:/.test(ref));
const remote = (ref) => /^https?:/i.test(ref);
const HASHED = /#sha256=([0-9a-f]{64})$/;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A local artifact's ref: `href` (default: the path as given) plus `#sha256=` of the file's bytes. */
export const artifactRef = (file, href = file) => `${href}#sha256=${sha256(readFileSync(file))}`;

/** Each local `#sha256=` ref of a result with the file it names under `baseDir`. */
const localArtifacts = (result, baseDir) => (result.verified ?? []).flatMap((row) => row.artifact_refs ?? [])
  .map((ref) => ({ ref, hash: !remote(ref) && ref.match(HASHED)?.[1] }))
  .filter((a) => a.hash).map((a) => ({ ...a, file: path.resolve(baseDir, decodeURI(a.ref.replace(/[?#].*$/, ""))) }));

/** Errors for local artifact refs whose file under `baseDir` is gone or no longer has the hashed bytes. */
export function checkArtifacts(result, baseDir) {
  const e = [];
  for (const { ref, hash, file } of localArtifacts(result, baseDir)) {
    let bytes;
    try { bytes = readFileSync(file); } catch { e.push(`artifact ${ref} is not readable at ${file}`); continue; }
    if (sha256(bytes) !== hash) e.push(`artifact ${ref} changed: its bytes no longer match the sha256 in the ref`);
  }
  return e;
}

/** Keep each local artifact's hashed bytes as `<dir>/<sha256><ext>`, so an approved offer keeps its proof when the
 *  original file is replaced. Returns `{ref, file, href}` per artifact, `href` being the copy's URL relative to the
 *  Page's folder `pageDir` (pass it to renderResult). Throws, before writing anything, when `dir` is not inside
 *  `pageDir` (the Atelier host serves nothing outside it), when a file no longer has its hashed bytes, or when an
 *  existing copy is a symlink, not a regular file, or holds other bytes. */
export function snapshotArtifacts(result, baseDir, dir, pageDir) {
  const { realDir, realPage } = snapshotDirIn(dir, pageDir);
  const copies = localArtifacts(result, baseDir).map((a) => {
    const ext = path.extname(a.file);
    return { ...a, bytes: readFileSync(a.file), target: path.join(realDir, `${a.hash}${/^\.[A-Za-z0-9]{1,16}$/.test(ext) ? ext : ""}`) };
  });
  for (const { ref, hash, bytes } of copies) if (sha256(bytes) !== hash) throw new Error(`artifact ${ref} changed: its bytes no longer match the sha256 in the ref`);
  for (const { target, bytes } of copies) kept(target, bytes); // refuse a symlinked or different existing copy before writing any
  return copies.map(({ ref, hash, bytes, target }) => {
    const copy = publish(target, bytes);
    const href = path.relative(realPage, copy).split(path.sep).map(encodeURIComponent).join("/");
    return { ref, file: copy, href: `${href}#sha256=${hash}` };
  });
}

/** The real paths of a snapshot `dir` (created if missing) and of the Page folder `pageDir`, after checking that the
 *  dir is really inside the Page folder. Matches the Atelier host (host.ts `inside`): it follows symlinks and serves
 *  nothing whose real path is outside the real root, so a symlink leading out would make every proof link a 404. */
export function snapshotDirIn(dir, pageDir) {
  mkdirSync(dir, { recursive: true });
  let realPage;
  try { realPage = realpathSync(pageDir); } catch { throw new Error(`--page-dir ${pageDir} does not exist`); }
  const realDir = realpathSync(dir);
  if (realDir !== realPage && !realDir.startsWith(realPage + path.sep)) throw new Error(`snapshot dir ${dir} (really ${realDir}) is not inside --page-dir ${pageDir} (really ${realPage}): the Page could not open its kept copies`);
  return { realDir, realPage };
}

const text = (v) => typeof v === "string" && v.trim() !== "";
function fields(errors, obj, allowed, where) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) { errors.push(`${where} must be an object`); return false; }
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) errors.push(`${where} has unknown field ${k}`);
  return true;
}
const strings = (errors, v, where) => { if (!Array.isArray(v) || !v.every(text)) errors.push(`${where} must be a list of non-empty strings`); };
function actions(errors, v, where) {
  if (!Array.isArray(v)) return errors.push(`${where} must be a list`);
  v.forEach((a, i) => { if (fields(errors, a, FIELDS.action, `${where}[${i}]`) && !(text(a.action) && text(a.whyOnlyYou))) errors.push(`${where}[${i}] needs action and whyOnlyYou`); });
}

/** Errors in a Plan card; empty when it is valid. */
export function validatePlan(plan) {
  const e = [];
  if (!fields(e, plan, FIELDS.plan, "plan")) return e;
  const p = normalize(plan);
  if (!(typeof p.item_id === "string" && ID.test(p.item_id))) e.push(`plan.item_id must match ${ID}`);
  for (const f of ["workstream_id", "lane", "outcome", "why_now", "proposed_change"]) if (!text(p[f])) e.push(`plan.${f} is required`);
  if (!Array.isArray(p.evidence) || p.evidence.length === 0) e.push("plan.evidence must promise at least one item");
  else {
    const seen = new Set();
    p.evidence.forEach((ev, i) => {
      const w = `plan.evidence[${i}]`;
      if (!fields(e, ev, FIELDS.evidence, w)) return;
      if (!(typeof ev.id === "string" && ID.test(ev.id))) e.push(`${w}.id must match ${ID}`);
      else if (seen.has(ev.id)) e.push(`${w}.id ${ev.id} is promised twice`);
      seen.add(ev.id);
      for (const f of FIELDS.evidence.slice(1)) if (!text(ev[f])) e.push(`${w}.${f} is required`);
      // One sentence, shaped like "Show me X happening on Y; I will judge Z."
      if (text(ev.what_thomas_sees) && /\n|[.!?]\s+\S/.test(ev.what_thomas_sees.trim())) e.push(`${w}.what_thomas_sees must be one sentence: "Show me X happening on Y; I will judge Z."`);
    });
  }
  strings(e, p.keep_fixed, "plan.keep_fixed");
  strings(e, p.ask_first, "plan.ask_first");
  actions(e, p.required_actions, "plan.required_actions");
  if (!Number.isInteger(p.round_limit) || p.round_limit < 1) e.push("plan.round_limit must be a positive integer");
  if (p.requires_clean_review !== undefined && typeof p.requires_clean_review !== "boolean") e.push("plan.requires_clean_review must be true or false");
  return e;
}

/** Errors in a Result card against the Plan Thomas approved; empty when it is valid. Missing evidence is valid: it
 *  renders as a held Result. Only a broken shape or coverage (an absent, unknown or duplicate row) is an error. */
export function validateResult(result, approvedPlan) {
  const planErrors = validatePlan(approvedPlan);
  if (planErrors.length) return planErrors.map((m) => `approved ${m}`);
  const e = [], plan = normalize(approvedPlan);
  if (!fields(e, result, FIELDS.result, "result")) return e;
  if (result.item_id !== plan.item_id) e.push(`result.item_id ${result.item_id} is not the plan's ${plan.item_id}`);
  if (result.approved_plan_ref !== offerRef(plan)) e.push("result.approved_plan_ref is not this plan's offerRef: the plan changed after approval, or another plan was approved");
  for (const f of ["candidate_ref", "what_changed", "risk"]) if (!text(result[f])) e.push(`result.${f} is required`);
  strings(e, result.not_done, "result.not_done");
  actions(e, result.required_actions, "result.required_actions");
  if (!Number.isInteger(result.round) || result.round < 1) e.push("result.round must be a positive integer");
  else if (result.round > plan.round_limit) e.push(`result.round ${result.round} exceeds the plan's round_limit ${plan.round_limit}: post a held result instead`);
  if (result.reviews !== undefined) {
    if (!Array.isArray(result.reviews)) e.push("result.reviews must be a list");
    else result.reviews.forEach((r, i) => {
      const w = `result.reviews[${i}]`;
      if (fields(e, r, FIELDS.review, w) && !(text(r.reviewer) && text(r.head) && Number.isInteger(r.open_findings) && r.open_findings >= 0)) e.push(`${w} needs reviewer, head and open_findings (a count)`);
    });
  }
  if (!Array.isArray(result.verified)) { e.push("result.verified must be a list"); return e; }
  // Coverage: exactly one Verified row per promised evidence id; no extras, no duplicates.
  const promised = new Set(plan.evidence.map((ev) => ev.id)), seen = new Set();
  result.verified.forEach((row, i) => {
    const w = `result.verified[${i}]`;
    if (!fields(e, row, FIELDS.verified, w)) return;
    if (!promised.has(row.id)) e.push(`${w}.id ${row.id} was not promised by the plan`);
    else if (seen.has(row.id)) e.push(`${w}.id ${row.id} is reported twice`);
    seen.add(row.id);
    if (!STATUSES.includes(row.status)) e.push(`${w}.status must be pass, fail or missing`);
    if (!text(row.observed)) e.push(row.status === "missing" ? `${w} is missing and needs a reason in observed` : `${w}.observed is required`);
    // Every row says who produced it, a missing one too (who found the proof missing).
    const by = row.produced_by;
    if (!by || !Object.hasOwn(PRODUCERS, by.kind)) e.push(`${w}.produced_by.kind must be ci, vm-clean or self-reported`);
    else if (fields(e, by, ["kind", PRODUCERS[by.kind]].filter(Boolean), `${w}.produced_by`)) {
      if (by.kind === "ci" && !(safeLink(by.url) && remote(by.url))) e.push(`${w}.produced_by ci needs the run's http(s) url`);
      if (by.kind === "vm-clean" && !text(by.revision)) e.push(`${w}.produced_by vm-clean needs the revision it ran on`);
    }
    if (!Array.isArray(row.artifact_refs)) { e.push(`${w}.artifact_refs must be a list`); return; }
    if (row.status !== "missing" && row.artifact_refs.length === 0) e.push(`${w} is ${row.status} and needs at least one artifact ref`);
    for (const ref of row.artifact_refs) {
      if (!safeLink(ref)) e.push(`${w} has an unsafe artifact ref ${JSON.stringify(ref)}`);
      else if (!remote(ref) && !HASHED.test(ref)) e.push(`${w} has a local artifact ref ${JSON.stringify(ref)} without #sha256= of its bytes (use artifactRef)`);
    }
  });
  for (const id of promised) if (!seen.has(id)) e.push(`result.verified has no row for promised evidence ${id}`);
  return e;
}

/** Write the card's offer to `<dir>/<offerRef>.json`: exactly the hashed bytes. Refuses different bytes under that name. */
export const snapshot = (card, dir) => publish(path.join(dir, `${offerRef(card)}.json`), payload(card));

/** Write `bytes` to a uniquely named temp file beside `file`, fsync it, then link it to `file`: the name appears whole
 *  or not at all, and an existing file is never replaced (EEXIST). An interrupted write leaves only a stray temp file. */
function publish(file, bytes) {
  const data = Buffer.from(bytes), tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  mkdirSync(path.dirname(file), { recursive: true });
  if (kept(file, data)) return file; // checked before writing anything
  try {
    const fd = openSync(tmp, "wx", 0o444);
    try {
      for (let done = 0; done < data.length;) done += writeSync(fd, data, done); // a short write is not an error
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try { linkSync(tmp, file); } catch (error) {
      if (error.code !== "EEXIST") throw error;
      kept(file, data); // another writer got there first
    }
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
  return file;
}

/** Whether `file` already holds `data`; false when it does not exist. Throws when it is a symlink or anything else
 *  but a regular file (lstat, not stat: the Atelier host 404s a link whose real path leaves the Page folder, and a
 *  kept copy must not change with its target), or when it holds other bytes. */
function kept(file, data) {
  let st;
  try { st = lstatSync(file); } catch (error) { if (error.code === "ENOENT") return false; throw error; }
  if (!st.isFile()) throw new Error(`refusing ${file}: it exists but is not a regular file (a symlink or other entry)`);
  if (!readFileSync(file).equals(data)) throw new Error(`refusing to overwrite ${file}: it holds different content under the same name`);
  return true;
}

/** The Atelier `ask` for a card: `key` and `material` are the card's own Key address (prefix the Key it sits in), so
 *  Atelier binds the answer to the card's `atl-ver`; the options are exactly the card's choices. */
export function askFor(card, parentKey = "", plan) {
  const kind = kindOf(card), key = `${parentKey ? `${parentKey}/` : ""}${kind}-${card.item_id}`;
  if (kind === "result" && !plan) throw new Error("asking for a result needs the approved plan, which names its subject");
  valid(kind === "plan" ? validatePlan(card) : validateResult(card, plan));
  // The question names its subject, so it stands alone wherever Thomas reads it.
  const p = kind === "plan" ? card : plan, subject = `${p.lane} ${p.item_id}: ${p.outcome}`;
  const question = kind === "plan" ? `Approve the plan for ${subject}?` : `Your judgment on the result for ${subject}?`;
  return { id: key, key, material: key, question, options: CHOICES[kind].map((c) => ({ label: c.label, consequence: c.meaning })) };
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const valid = (errors) => { if (errors.length) throw new Error(`invalid loop card: ${errors.join("; ")}`); };
const list = (key, title, items) => (items.length ? `<section atl-key="${key}"><h4>${title}</h4><ul>${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul></section>` : "");
const onlyYou = (required) => list("only-you", "Only you can do this", required.map((a) => `${a.action}: ${a.whyOnlyYou}`));
const choices = (kind) => `<section atl-key="choices"><h4>Your choices</h4><ul>${CHOICES[kind].map((c) => `<li><strong>${esc(c.label)}</strong>: ${esc(c.meaning)}</li>`).join("")}</ul></section>`;

/** Static keyed HTML for a valid Plan card; throws on an invalid one. */
export function renderPlan(plan) {
  valid(validatePlan(plan));
  const p = normalize(plan);
  return [
    `<article class="loop-card loop-plan" atl-key="plan-${p.item_id}" atl-ver="${offerRef(p)}">`,
    `<h3>Plan · ${esc(p.lane)} · ${esc(p.outcome)}</h3>`,
    `<p atl-key="why-now"><strong>Why now:</strong> ${esc(p.why_now)}</p>`,
    `<p atl-key="change"><strong>Proposed change:</strong> ${esc(p.proposed_change)}</p>`,
    `<table atl-key="evidence"><caption>Evidence you will get</caption><thead><tr><th>Proof</th><th>Expected</th><th>How</th><th>What you will see</th></tr></thead><tbody>`,
    ...p.evidence.map((ev) => `<tr atl-key="${ev.id}"><td>${esc(ev.id)} · ${esc(ev.artifact_kind)}</td><td>${esc(ev.expected)}</td><td>${esc(ev.method)}</td><td>${esc(ev.what_thomas_sees)}</td></tr>`),
    `</tbody></table>`,
    list("keep-fixed", "Stays as it is", p.keep_fixed),
    list("ask-first", "Asks you first", p.ask_first),
    onlyYou(p.required_actions),
    `<p atl-key="limits">At most ${p.round_limit} fix rounds on this plan. ${NO_GRANT}</p>`,
    choices("plan"),
    `<p>${REVISE_BY_NOTE}</p>`,
    `</article>`,
  ].filter(Boolean).join("\n");
}

/** Static keyed HTML for a valid Result card, rows in Plan order; throws on an invalid one or a stale plan ref.
 *  `hrefs` maps an artifact ref to the link it renders as (the kept copy from snapshotArtifacts). */
export function renderResult(result, plan, hrefs = new Map()) {
  valid(validateResult(result, plan));
  const p = normalize(plan), rows = new Map(result.verified.map((r) => [r.id, r]));
  // A clean-VM run of another revision proves nothing about this candidate: it does not count as a pass.
  const elsewhere = (r) => r.produced_by?.kind === "vm-clean" && r.produced_by.revision !== result.candidate_ref;
  const count = (status) => result.verified.filter((r) => r.status === status && !(status === "pass" && elsewhere(r))).length;
  const all = p.evidence.length, passed = count("pass"), missing = count("missing"), failed = count("fail");
  const stale = result.verified.filter((r) => r.status === "pass" && elsewhere(r)).length;
  const atHead = (result.reviews ?? []).filter((r) => r.head === result.candidate_ref);
  const held = [
    missing && `${missing} of ${all} promised evidence missing`,
    stale && `${stale} of ${all} promised evidence ran on a different revision`,
    p.requires_clean_review && !(atHead.length && atHead.every((r) => r.open_findings === 0)) && "no clean independent review at this head",
    failed && result.round === p.round_limit && `the last of ${p.round_limit} fix rounds is used and ${failed} of ${all} promised evidence failed`,
  ].filter(Boolean);
  const assessment = held.length ? held.map((h) => `<strong>Held: ${h}.</strong>`).join(" ")
    : passed === all ? "<strong>Ready for judgment.</strong>" : `<strong>${failed} of ${all} promised evidence failed.</strong>`;
  const producer = (by) => !by ? "" : by.kind === "ci" ? `CI run: <a href="${esc(by.url)}">${esc(by.url)}</a>`
    : by.kind === "vm-clean" ? `clean VM at <code>${esc(by.revision)}</code>${by.revision === result.candidate_ref ? "" : " · <strong>ran on a different revision</strong>"}`
    : "<strong>self-reported by the builder</strong>";
  return [
    `<article class="loop-card loop-result" atl-key="result-${p.item_id}" atl-ver="${offerRef(result)}">`,
    `<h3>Result · ${esc(p.lane)} · ${esc(p.outcome)}</h3>`,
    `<p atl-key="summary">${assessment} ${passed} pass · ${failed} fail · ${missing} missing${stale ? ` · ${stale} on a different revision` : ""} · round ${result.round} of ${p.round_limit}</p>`,
    `<p atl-key="changed"><strong>What changed:</strong> ${esc(result.what_changed)}</p>`,
    `<p atl-key="candidate"><strong>Candidate:</strong> <code>${esc(result.candidate_ref)}</code></p>`,
    `<table atl-key="verified"><caption>Promised evidence, in plan order</caption><thead><tr><th>Promised</th><th>You asked to see</th><th>Status</th><th>Observed</th><th>Proof</th></tr></thead><tbody>`,
    ...p.evidence.map((ev) => {
      const r = rows.get(ev.id);
      const proof = [producer(r.produced_by), ...r.artifact_refs.map((ref) => `<a href="${esc(hrefs.get(ref) ?? ref)}">${esc(ref)}</a>`)].filter(Boolean).join("<br>") || "none";
      const status = `<strong>${r.status.toUpperCase()}</strong>${r.status === "pass" && elsewhere(r) ? " (not counted: ran on a different revision)" : ""}`;
      return `<tr atl-key="${ev.id}" data-status="${r.status}"><td>${esc(ev.id)} · ${esc(ev.expected)}</td><td>${esc(ev.what_thomas_sees)}</td><td>${status}</td><td>${esc(r.observed)}</td><td>${proof}</td></tr>`;
    }),
    `</tbody></table>`,
    `<p atl-key="risk"><strong>Risk:</strong> ${esc(result.risk)}</p>`,
    list("reviews", "Independent reviews", (result.reviews ?? []).map((r) => `${r.reviewer} at ${r.head}: ${r.open_findings} open findings`)),
    list("not-done", "Not done", result.not_done),
    onlyYou(result.required_actions),
    choices("result"),
    `</article>`,
  ].filter(Boolean).join("\n");
}
