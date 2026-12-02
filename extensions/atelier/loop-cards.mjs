// Loop cards v1: the two versioned decisions per Cockpit item. A Plan card offers a change and the evidence it
// promises; a Result card returns that evidence row by row. Approving either records Thomas's judgment only: it never
// grants a merge, deploy, send or spend. Validation checks shape and coverage, not truth: a linked run can still test
// the wrong behaviour. offerRef goes into `atl-ver`, so a changed card cannot inherit an earlier answer.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const SCHEMA = "loop-card/1";
export const DEFAULT_ROUND_LIMIT = 3;
const NO_GRANT = "Approving grants no merge, deploy, send or spend.";

/** The choice meanings are part of the offer: changing what a button means changes offerRef. */
export const CHOICES = {
  plan: [
    { label: "Approve and build", meaning: "Build this change and return a Result covering every promised evidence item. Grants no merge, deploy, send or spend." },
    { label: "Save and defer", meaning: "Keep this plan; nothing starts." },
    { label: "Abandon", meaning: "Drop this offer; the Workstream and its files stay." },
  ],
  result: [
    { label: "Ready for production", meaning: "Records your judgment on this candidate only; nothing is merged, deployed, sent or spent." },
    { label: "Review carefully", meaning: "A fresh independent review, then a new Result." },
    { label: "Send back", meaning: "Fix what your note says, then a new Result." },
    { label: "Drop", meaning: "Stop this item; its work is kept." },
  ],
};

const FIELDS = {
  plan: ["item_id", "workstream_id", "lane", "outcome", "why_now", "proposed_change", "evidence", "keep_fixed", "ask_first", "required_actions", "round_limit"],
  result: ["item_id", "approved_plan_ref", "candidate_ref", "what_changed", "verified", "risk", "not_done", "required_actions", "round"],
  evidence: ["id", "expected", "method", "artifact_kind", "what_thomas_sees"],
  verified: ["id", "status", "observed", "artifact_refs"],
  action: ["action", "whyOnlyYou"],
};
const STATUSES = ["pass", "fail", "missing"];
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/; // safe inside an atl-key address and an attribute

export const kindOf = (card) => (card && Object.hasOwn(card, "verified") ? "result" : "plan");
/** A plan with its frozen defaults filled in, so an omitted default and an explicit one are the same offer. */
const normalize = (card) => (kindOf(card) === "plan" ? { ...card, round_limit: card.round_limit ?? DEFAULT_ROUND_LIMIT } : card);

const canonical = (value) => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value && typeof value === "object"
    ? `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`
    : JSON.stringify(value);
// shortcut: artifact refs are hashed as written, so new bytes behind an unchanged path keep the offerRef; put the
// file's sha256 in the ref when that matters.
const payload = (card) => { const kind = kindOf(card); return canonical({ schema: SCHEMA, kind, choices: CHOICES[kind], card: normalize(card) }); };

/** sha256 over the canonical card (sorted keys, artifact refs included) and its choice meanings; use as `atl-ver`. */
export const offerRef = (card) => createHash("sha256").update(payload(card)).digest("hex");

/** A link Thomas may open: http(s) or a path. No other scheme, and nothing a browser would reinterpret. */
export const safeLink = (ref) => typeof ref === "string" && ref !== "" && !/[\s\x00-\x1f\x7f<>"'`\\]/.test(ref)
  && !ref.startsWith("//") && (/^https?:\/\/[^/]/i.test(ref) || !/^[^/?#]*:/.test(ref));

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
    });
  }
  strings(e, p.keep_fixed, "plan.keep_fixed");
  strings(e, p.ask_first, "plan.ask_first");
  actions(e, p.required_actions, "plan.required_actions");
  if (!Number.isInteger(p.round_limit) || p.round_limit < 1) e.push("plan.round_limit must be a positive integer");
  return e;
}

/** Errors in a Result card against the Plan Thomas approved; empty when it is valid. */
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
    if (!Array.isArray(row.artifact_refs)) { e.push(`${w}.artifact_refs must be a list`); return; }
    if (row.status !== "missing" && row.artifact_refs.length === 0) e.push(`${w} is ${row.status} and needs at least one artifact ref`);
    for (const ref of row.artifact_refs) if (!safeLink(ref)) e.push(`${w} has an unsafe artifact ref ${JSON.stringify(ref)}`);
  });
  for (const id of promised) if (!seen.has(id)) e.push(`result.verified has no row for promised evidence ${id}`);
  return e;
}

/** Write the card's offer to `<dir>/<offerRef>.json`: exactly the hashed bytes. Refuses different bytes under that name. */
export function snapshot(card, dir) {
  const file = path.join(dir, `${offerRef(card)}.json`), body = payload(card);
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(file, body, { flag: "wx", mode: 0o444 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (readFileSync(file, "utf8") !== body) throw new Error(`refusing to overwrite ${file}: it holds different content under the same offerRef`);
  }
  return file;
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
    `</article>`,
  ].filter(Boolean).join("\n");
}

/** Static keyed HTML for a valid Result card, rows in Plan order; throws on an invalid one or a stale plan ref. */
export function renderResult(result, plan) {
  valid(validateResult(result, plan));
  const p = normalize(plan), rows = new Map(result.verified.map((r) => [r.id, r]));
  const count = (status) => result.verified.filter((r) => r.status === status).length;
  const held = result.round === p.round_limit && count("pass") < p.evidence.length;
  return [
    `<article class="loop-card loop-result" atl-key="result-${p.item_id}" atl-ver="${offerRef(result)}">`,
    `<h3>Result · ${esc(p.lane)} · ${esc(p.outcome)}</h3>`,
    `<p atl-key="summary"><strong>${count("pass")} pass · ${count("fail")} fail · ${count("missing")} missing</strong> · round ${result.round} of ${p.round_limit}${held ? " · HELD: the last fix round is used; the gaps stay open until you decide" : ""}</p>`,
    `<p atl-key="changed"><strong>What changed:</strong> ${esc(result.what_changed)}</p>`,
    `<p atl-key="candidate"><strong>Candidate:</strong> <code>${esc(result.candidate_ref)}</code></p>`,
    `<table atl-key="verified"><caption>Promised evidence, in plan order</caption><thead><tr><th>Promised</th><th>Status</th><th>Observed</th><th>Proof</th></tr></thead><tbody>`,
    ...p.evidence.map((ev) => {
      const r = rows.get(ev.id);
      const proof = r.artifact_refs.map((ref) => `<a href="${esc(ref)}">${esc(ref)}</a>`).join("<br>") || "none";
      return `<tr atl-key="${ev.id}" data-status="${r.status}"><td>${esc(ev.id)} · ${esc(ev.expected)}</td><td><strong>${r.status.toUpperCase()}</strong></td><td>${esc(r.observed)}</td><td>${proof}</td></tr>`;
    }),
    `</tbody></table>`,
    `<p atl-key="risk"><strong>Risk:</strong> ${esc(result.risk)}</p>`,
    list("not-done", "Not done", result.not_done),
    onlyYou(result.required_actions),
    choices("result"),
    `</article>`,
  ].filter(Boolean).join("\n");
}
