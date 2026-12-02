#!/usr/bin/env node
// Persona reader panel for Atelier Pages: the deterministic halves around the model reads.
//   prepare <page.html|url> --out DIR [--no-screenshots]  → page text keyed by atl-key, screenshots, 12 prompts, manifest
//   aggregate DIR [--min 2]                               → validated reads merged into report.md and report.html
// The lead launches the reads in between (README.md, "Run the panel").
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { modelFamily } from "../../packages/pi-execution-adapter/src/model-family.js";
import { derive } from "../../extensions/atelier/kernel/atelier.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PERSONAS = ["tired-engineer", "adhd-engineer", "context-switcher", "thomas"];
// One model per family. Sol and Luna are both OpenAI (model-family.js), so the third family is Meta's Ember; when
// Ember is unavailable the lead launches the first fallback that answers, and the report shows the family that ran.
export const MODELS = [
  { slot: "sol", model: "openai/gpt-6.2-sol" },
  { slot: "opus", model: "anthropic/claude-opus-5-5" },
  // Luna last: the owner accepted it as the third slot when no third family is available (decision A23); the report
  // then says only 2 families were covered and marks the panel incomplete.
  { slot: "third", model: "meta/muse-ember-1.0", fallbacks: ["xai-auth/grok-4.7", "antigravity-acp/gemini-4-argon", "openai/gpt-6-luna"] },
];
export const familyOf = (id) => { const [p, ...m] = String(id).split("/"); return modelFamily(p, m.join("/")) ?? "unknown"; };

// --- Page text keyed by atl-key ---

const VOID = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const BREAK = new Set("p div section article header footer main aside nav h1 h2 h3 h4 h5 h6 li ul ol tr table caption figure figcaption details summary dl dt dd pre blockquote br hr".split(" "));
const ENTITY = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", middot: "·", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", rarr: "→", larr: "←", times: "×" };
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, c) => c[0] === "#" ? String.fromCodePoint(c[1].toLowerCase() === "x" ? parseInt(c.slice(2), 16) : +c.slice(1)) : ENTITY[c] ?? m);
const attr = (attrs, name) => { const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(attrs); return m ? decode(m[1] ?? m[2] ?? m[3]) : undefined; };
const hasAttr = (attrs, name) => new RegExp(`\\s${name}(?=[\\s=>/]|$)`, "i").test(attrs);
const tidy = (t) => t.split("\n").map((l) => l.replace(/[ \t\r\f]+/g, " ").replace(/ (?=[.,;:!?)])/g, "").trim()).filter(Boolean).join("\n");

/**
 * Each Key's own visible text (child Keys' text goes to the child), in document order.
 * Returns [{ key, text, decide?: { options, rec }, locked }]. `locked` marks card content (inside `.loop-card` or
 * `[data-reader-lock]`): the panel may flag it but never rewrite it.
 */
// shortcut: a tag-stack scan like the Kernel's keyTexts, not an HTML parser; implied end tags can blur a block and
// CSS-hidden text counts as visible. Upgrade to parse5 or a browser pass if a Page's text comes out wrong.
export function extractBlocks(html) {
  const blocks = [], stack = [], loose = { key: "(no key)", text: "", locked: false };
  const re = /<!--[\s\S]*?-->|<![^>]*>|<(script|style|template|title|head)\b[^>]*>[\s\S]*?<\/\1\s*>|<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+)/gi;
  const owner = () => stack.findLast((f) => f.block)?.block ?? loose;
  for (const [, , close, tag, attrs = "", text] of String(html).matchAll(re)) {
    if (text !== undefined) { owner().text += decode(text).replace(/\s+/g, " "); continue; }
    if (!tag) continue;
    const name = tag.toLowerCase();
    if (BREAK.has(name)) owner().text += "\n";
    else if ((name === "td" || name === "th") && !close) owner().text += " | ";
    else owner().text += " "; // every tag separates words, as in the Kernel's keyTexts
    if (close) {
      const i = stack.findLastIndex((f) => f.tag === name);
      if (i >= 0) stack.splice(i);
      continue;
    }
    const parent = stack.findLast((f) => f.block)?.block;
    const locked = (stack.at(-1)?.locked ?? false) || /(^|\s)loop-card(\s|$)/.test(attr(attrs, "class") ?? "") || hasAttr(attrs, "data-reader-lock");
    const own = attr(attrs, "atl-key");
    // A Key's version is the nearest atl-ver on it or an ancestor, as the Kernel's verOf (closest("[atl-ver]")).
    const ver = attr(attrs, "atl-ver") ?? stack.at(-1)?.ver;
    const alt = name === "img" && attr(attrs, "alt") ? ` [image: ${attr(attrs, "alt")}] ` : "";
    let block;
    if (own !== undefined) {
      block = { key: parent ? `${parent.key}/${own}` : own, text: alt, locked };
      if (ver) block.ver = ver;
      const decide = attr(attrs, "atl-decide");
      if (decide) block.decide = { options: decide.split("|").map((s) => s.trim()), rec: attr(attrs, "atl-rec") ?? null };
      blocks.push(block);
    } else if (alt) owner().text += alt;
    if (VOID.has(name) || attrs.trimEnd().endsWith("/")) continue; // a keyed <img> is a block of its own, with no children
    stack.push({ tag: name, block, locked, ver });
  }
  for (const b of blocks) b.text = tidy(b.text);
  loose.text = tidy(loose.text);
  return loose.text ? [loose, ...blocks] : blocks;
}

/** The reader's view of the text: one tagged section per Key. */
export function pageText(blocks) {
  return blocks.map((b) => {
    const head = b.decide ? ` (Decision. Options: ${b.decide.options.map((o) => `"${o}"`).join(" | ")}${b.decide.rec ? `; recommended: "${b.decide.rec}"` : ""})` : "";
    return `[${b.key}]${head}\n${b.answered ? `Answered${b.answered.custom ? " (own answer)" : ""}: ${b.answered.option}\n` : ""}${b.text || "(no text of its own)"}`;
  }).join("\n\n");
}

// --- prepare ---

const SHOTS = [["phone", 390, 844], ["desktop", 1440, 900]];
function screenshots(url, dir) {
  const session = `reader-panel-${process.pid}`;
  const ab = (...a) => { const r = JSON.parse(execFileSync("agent-browser", ["--session", session, "--json", ...a], { encoding: "utf8", timeout: 90_000 })); if (!r.success) throw new Error(`agent-browser ${a[0]}: ${r.error}`); };
  const out = [];
  try {
    for (const [label, w, h] of SHOTS) {
      ab("set", "viewport", String(w), String(h));
      ab("open", url);
      const first = path.join(dir, `${label}-first-screen.png`), full = path.join(dir, `${label}-full.png`);
      ab("screenshot", first); out.push({ label: `${label} ${w}×${h}, first screen`, path: first });
      ab("screenshot", "--full", full); out.push({ label: `${label} ${w}px, whole page`, path: full });
    }
  } finally { try { execFileSync("agent-browser", ["--session", session, "close"], { stdio: "ignore", timeout: 10_000 }); } catch {} }
  return out;
}

const SCHEMA_TEXT = readFileSync(path.join(HERE, "prompts", "reader.md"), "utf8");
const persona = (id) => readFileSync(path.join(HERE, "prompts", `${id}.md`), "utf8").trim();

export function readerPrompt({ personaId, model, text, shots, output, decisions, runId }) {
  const shotLines = shots.length ? shots.map((s) => `- ${s.label}: ${s.path}`).join("\n") : "- (none: judge from the text alone)";
  const vals = {
    persona: persona(personaId), personaId, model, output, runId, screenshots: shotLines, page: text,
    decisions: decisions.map((b) => `- ${b.key}: ${b.decide.options.map((o) => `"${o}"`).join(", ")}`).join("\n") || "- (none)",
  };
  // One pass with a function: "$&" or "{{output}}" inside the Page's text stays literal.
  return SCHEMA_TEXT.replace(/\{\{(\w+)\}\}/g, (m, k) => vals[k] ?? m);
}

/**
 * Marks each Decision the owner has answered on its current version, from the Page's Event Log (read-only text).
 * Atelier's own reducer decides: undo, version changes (atl-ver), custom answers and replaced questions are its rules.
 * A derived Decision marks a block only when it is that block's declared Decision: same id (the Key address) and the
 * same options; an agent's question attached to the same Key is a different Decision. Answers, custom ones included,
 * go to readers in full (decision A30). Throws when no answer in the log is to one of the Page's Decisions by id and
 * options, i.e. the log belongs to another page.
 */
export function applyAnswers(blocks, eventsText) {
  const entries = String(eventsText).split("\n").filter((l) => l.trim()).map((l, i) => { try { return JSON.parse(l); } catch { throw new Error(`events line ${i + 1} is not JSON`); } });
  const decisions = new Map(blocks.filter((b) => b.decide).map((b) => [b.key, b]));
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const pipe = (o) => String(o ?? "").split("|").map((x) => x.trim()).filter(Boolean);
  // Page-declared answers carry their options, so the log itself says which Decision each answer was to.
  const decides = entries.filter((e) => e.type === "decide");
  if (!decides.some((e) => decisions.has(e.decision) && same(pipe(e.options), decisions.get(e.decision).decide.options)))
    throw new Error(`no answer in the events file is to one of this page's Decisions (matched by id and options; ${decides.length} answers in it); pass the page's own .events.jsonl`);
  const byKey = new Map(blocks.map((b) => [b.key, b]));
  const declared = [...decisions.values()].map((b) => ({ id: b.key, key: b.key, declared: true, options: b.decide.options.map((label) => ({ label, recommended: label === b.decide.rec })) }));
  const st = derive(entries, (k) => byKey.get(k)?.ver ?? null, declared);
  let n = 0;
  for (const d of st.decisions) {
    const b = decisions.get(d.id), e = d.answer; // e: the decide event derive() chose as the current answer
    // The options must be the ones the owner saw when answering (carried on that event), not the page's: an answer
    // event without options, or with other options, does not answer the page's Decision.
    if (!b || !d.declared || d.state !== "done" || !e || !same(pipe(e.options), b.decide.options) || !(e.custom || b.decide.options.includes(e.option))) continue;
    b.answered = e.custom ? { custom: true, option: e.option } : { option: e.option };
    n += 1;
  }
  return n;
}

// prepare writes only into a folder it creates itself, and never deletes anything (decision A27): an existing
// folder, empty or not, or a symlink is refused, so old reads cannot mix with a new run and no file is lost.
export async function prepare(target, out, { shots = true, answers = null } = {}) {
  const isUrl = /^https?:/i.test(target);
  const html = isUrl ? await (await fetch(target)).text() : readFileSync(target, "utf8");
  const pageBlocks = extractBlocks(html);
  // The Event Log is only read, never written or copied (it is the owner's record of his answers).
  const answered = answers ? applyAnswers(pageBlocks, readFileSync(answers, "utf8")) : null;
  mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  try { mkdirSync(out); } // atomic: fails when anything (folder, file, symlink) already has this name
  catch (e) { if (e.code === "EEXIST") throw new Error(`${out} already exists; prepare writes only into a new folder. Pick a new --out, e.g. a dated one such as reader-panel/${new Date().toISOString().slice(0, 16).replace(/:/g, "")}`); throw e; }
  mkdirSync(path.join(out, "prompts"));
  mkdirSync(path.join(out, "reads"));
  const blocks = pageBlocks, text = pageText(blocks);
  writeFileSync(path.join(out, "blocks.json"), JSON.stringify(blocks, null, 1));
  writeFileSync(path.join(out, "page.txt"), text);
  let shotList = [], shotError = null;
  if (shots) {
    try { shotList = screenshots(isUrl ? target : pathToFileURL(path.resolve(target)).href, out); }
    catch (e) { shotError = e.message; console.error(`reader-panel: screenshots skipped: ${e.message}`); }
  }
  const decisions = blocks.filter((b) => b.decide);
  const runId = randomUUID(), reads = [];
  for (const p of PERSONAS) for (const m of MODELS) {
    const id = `${p}--${m.slot}`, output = path.join(out, "reads", `${id}.json`), prompt = path.join(out, "prompts", `${id}.md`);
    writeFileSync(prompt, readerPrompt({ personaId: p, model: m.model, text, shots: shotList, output, decisions, runId }));
    reads.push({ id, persona: p, model: m.model, ...(m.fallbacks && { fallbacks: m.fallbacks }), prompt, output });
  }
  const manifest = { runId, page: target, ...(answers && { answers: { from: path.resolve(answers), answered } }), pageSha256: createHash("sha256").update(html).digest("hex"), createdAt: new Date().toISOString(), text: path.join(out, "page.txt"), blocks: path.join(out, "blocks.json"), screenshots: shotList, ...(shotError && { screenshotError: shotError }), reads };
  writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 1));
  return manifest;
}

// --- aggregate ---

const isStr = (v) => typeof v === "string" && v.trim().length > 0;
const norm = (s) => String(s).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();
// Quotes and labels match ignoring whitespace: tags in the source split words differently than a reader copies them.
const squash = (s) => norm(s).replace(/\s+/g, "");

/** Schema errors for one reader's JSON (empty when valid). Every Decision on the Page is answered exactly once. */
export function validateRead(r, blocks) {
  const errs = [], decisionKeys = new Map(blocks.filter((b) => b.decide).map((b) => [b.key, b.decide.options]));
  if (!r || typeof r !== "object" || Array.isArray(r)) return ["not a JSON object"];
  for (const f of ["persona", "model", "needsYouFirst"]) if (!isStr(r[f])) errs.push(`${f}: missing or not a string`);
  if (!Array.isArray(r.decisions)) errs.push("decisions: not an array");
  if (!Array.isArray(r.confusing)) errs.push("confusing: not an array");
  if (errs.length) return errs;
  const seen = new Set();
  r.decisions.forEach((d, i) => {
    const at = `decisions[${i}]`;
    if (!isStr(d?.key) || !decisionKeys.has(d.key)) return errs.push(`${at}.key: not a Decision on the Page (${JSON.stringify(d?.key)})`);
    if (seen.has(d.key)) errs.push(`${at}.key: ${d.key} answered twice`);
    seen.add(d.key);
    if (!isStr(d.decides)) errs.push(`${at}.decides: missing`);
    if (!Number.isInteger(d.confidence) || d.confidence < 1 || d.confidence > 5) errs.push(`${at}.confidence: not an integer 1-5`);
    const labels = decisionKeys.get(d.key);
    if (!Array.isArray(d.options) || d.options.length !== labels.length || d.options.some((o, j) => o?.option !== labels[j] || !isStr(o?.happens)))
      errs.push(`${at}.options: must list ${labels.map((l) => `"${l}"`).join(", ")} in order, each with "happens"`);
  });
  for (const k of decisionKeys.keys()) if (!seen.has(k)) errs.push(`decisions: ${k} not answered`);
  r.confusing.forEach((c, i) => {
    for (const f of ["key", "quote", "why"]) if (!isStr(c?.[f])) errs.push(`confusing[${i}].${f}: missing or not a string`);
    // Either a rewrite with its example, or no rewrite and the fact the page is missing.
    if (c?.rewrite === null) { if (!isStr(c.needs)) errs.push(`confusing[${i}].needs: required when rewrite is null`); }
    else for (const f of ["rewrite", "example"]) if (!isStr(c?.[f])) errs.push(`confusing[${i}].${f}: missing or not a string`);
  });
  return errs;
}

// Numbers, dates, versions and SHAs: any token holding a digit ("11", "V40", "86a39ed", "4333").
const facts = (s) => (norm(s).match(/[A-Za-z]*\d[\w.:/-]*/g) ?? []).map((t) => t.replace(/[.:/-]+$/, ""));

/**
 * Checks one finding. `problem` rejects its rewrite: the quote is not in the block, an option label changed, or the
 * block is card content. `warnings` only annotate the rewrite: a number or id that changed. Neither proves the
 * rewrite keeps the meaning; the report says so.
 */
export function checkFinding(spot, block, blocks) {
  const warnings = [];
  if (!block) return { problem: `unknown atl-key ${spot.key}`, warnings };
  const quote = squash(spot.quote), own = squash(block.text);
  if (!quote || !own.includes(quote)) return { problem: "quote is not in this block's text", warnings };
  if (spot.rewrite === null) return { problem: null, warnings };
  if (block.locked) return { problem: "card content is not the panel's to rewrite", warnings };
  const rewrite = squash(spot.rewrite);
  if (rewrite === quote) return { problem: "rewrite repeats the quote", warnings };
  const labels = blocks.filter((b) => b.decide && (b.key === block.key || block.key.startsWith(`${b.key}/`) || b.key.startsWith(`${block.key}/`))).flatMap((b) => b.decide.options);
  for (const l of labels) if (quote.includes(squash(l)) && !rewrite.includes(squash(l))) return { problem: `option label "${l}" changed`, warnings };
  const have = new Set(facts(block.text)), keep = new Set(facts(spot.rewrite));
  for (const f of new Set(facts(spot.quote))) if (!keep.has(f)) warnings.push(`"${f}" is in the quote but not in the rewrite`);
  for (const f of keep) if (!have.has(f)) warnings.push(`"${f}" is in the rewrite but not in this block`);
  return { problem: null, warnings };
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/**
 * Merge reader outputs. A block counts a read when that read marks it confusing or rates its Decision ≤2. Flagged:
 * a strict majority of valid reads; optional review: at least `min` reads but no majority. Both ranked by agreement.
 * Incomplete: fewer than 3 model families among valid reads, or any read missing or invalid.
 */
export function aggregate(blocks, reads, { min = 2, legacy = false } = {}) {
  const byKey = new Map(blocks.map((b) => [b.key, b]));
  const rejected = [], ignored = [], valid = [], spots = new Map();
  for (const { id, data, error } of reads) {
    const errs = error ? [error] : validateRead(data, blocks);
    if (errs.length) { rejected.push({ id, errors: errs }); continue; }
    valid.push({ id, ...data });
    const hit = (key, entry) => { if (!spots.has(key)) spots.set(key, new Map()); const m = spots.get(key); if (!m.has(id)) m.set(id, { id, persona: data.persona, model: data.model, low: [], confusing: [] }); entry(m.get(id)); };
    for (const d of data.decisions) if (d.confidence <= 2) hit(d.key, (e) => e.low.push(d));
    for (const c of data.confusing) {
      if (!byKey.has(c.key)) { ignored.push({ id, why: `unknown key ${JSON.stringify(c.key)}` }); continue; }
      hit(c.key, (e) => e.confusing.push({ ...c, ...checkFinding(c, byKey.get(c.key), blocks) }));
    }
  }
  const blocksOut = [];
  for (const [key, m] of spots) {
    const readers = [...m.values()];
    if (readers.length < min && readers.length * 2 <= valid.length) continue;
    const all = readers.flatMap((r) => r.confusing.map((c) => ({ ...c, by: r.id })));
    const ok = all.filter((c) => !c.problem && c.rewrite !== null);
    // The quote most readers stumbled on wins; among its rewrites the fewest warnings, then the shortest, then by id.
    const votes = new Map(); for (const c of ok) votes.set(norm(c.quote), (votes.get(norm(c.quote)) ?? 0) + 1);
    const best = ok.sort((a, b) => votes.get(norm(b.quote)) - votes.get(norm(a.quote)) || a.warnings.length - b.warnings.length || norm(a.rewrite).length - norm(b.rewrite).length || a.by.localeCompare(b.by))[0] ?? null;
    blocksOut.push({
      key, count: readers.length, locked: byKey.get(key).locked,
      readers: readers.map((r) => ({ id: r.id, persona: r.persona, model: r.model, family: familyOf(r.model), confusing: r.confusing.length, lowConfidence: r.low.map((d) => d.confidence) })),
      best, cardFindings: byKey.get(key).locked ? all.map((c) => ({ by: c.by, quote: c.quote, why: c.why, ...(c.needs && { needs: c.needs }) })) : [],
      needs: all.filter((c) => c.rewrite === null && !c.problem).map((c) => ({ by: c.by, quote: c.quote, needs: c.needs })),
      rejectedRewrites: all.filter((c) => c.problem).map((c) => ({ by: c.by, problem: c.problem })),
    });
  }
  const order = new Map(blocks.map((b, i) => [b.key, i]));
  blocksOut.sort((a, b) => b.count - a.count || order.get(a.key) - order.get(b.key));
  const families = [...new Set(valid.map((v) => familyOf(v.model)))];
  const incomplete = [
    ...(legacy ? [LEGACY] : []),
    ...(families.length < 3 ? [`${families.length} model famil${families.length === 1 ? "y" : "ies"}, 3 wanted`] : []),
    ...(rejected.length ? [`${rejected.length} of ${reads.length} reads missing or invalid`] : []),
  ];
  return {
    min, reads: reads.length, families, incomplete, legacy,
    valid: valid.map((v) => ({ id: v.id, persona: v.persona, model: v.model, family: familyOf(v.model), needsYouFirst: v.needsYouFirst, ...(legacy && { freshness: "unverified" }) })),
    rejected, ignored,
    flagged: blocksOut.filter((f) => f.count * 2 > valid.length),
    optional: blocksOut.filter((f) => f.count * 2 <= valid.length),
  };
}

const who = (f) => f.readers.map((r) => `${r.persona} (${r.model}${r.lowConfidence.length ? `, confidence ${r.lowConfidence.join("/")}` : ""})`).join("; ");
export const coverage = (res) => `${res.families.length} famil${res.families.length === 1 ? "y" : "ies"}: ${res.families.join(", ") || "none"}; ${res.incomplete.length ? `incomplete (${res.incomplete.join("; ")})` : "complete"}`;
const SUGGEST = "Suggested wording (check it keeps the facts)";

const LEGACY = "legacy run: answers not bound to this run (no runId)";
const CARD = "Card content: not rewritten on the Page; send these findings to the card's builder.";

function blockMarkdown(f) {
  const lines = [`### ${f.key}: ${f.count} readers`, "", `Flagged by: ${who(f)}`, ""];
  if (f.best) lines.push(`- Quote: "${f.best.quote}"`, `- Why: ${f.best.why}`, `- ${SUGGEST}: ${f.best.rewrite}`, ...(f.best.warnings.length ? [`- Check: ${f.best.warnings.join("; ")}`] : []), `- Example: ${f.best.example}`, `- From: ${f.best.by}`, "");
  else if (!f.locked) lines.push("- No suggested wording passed the quote and label checks.", "");
  if (f.locked) lines.push(`- ${CARD}`, ...f.cardFindings.map((c) => `  - ${c.by}: "${c.quote}" — ${c.why}${c.needs ? ` Needs: ${c.needs}` : ""}`), "");
  for (const n of f.needs) lines.push(`- Missing information (${n.by}): ${n.needs} — on "${n.quote}"`);
  if (f.needs.length) lines.push("");
  if (f.rejectedRewrites.length) lines.push(`Rejected rewrites: ${f.rejectedRewrites.map((r) => `${r.by} (${r.problem})`).join("; ")}`, "");
  return lines;
}

export function reportMarkdown(res) {
  const lines = [`# Reader panel`, "", ...(res.legacy ? [`**${LEGACY}**: freshness unverified for all ${res.valid.length} valid reads.`, ""] : []), `Families covered: ${coverage(res)}.`, "",
    `${res.flagged.length} block(s) flagged by a majority of ${res.valid.length} valid reads (${res.reads} launched); ${res.optional.length} more for optional review.`,
    "", "Rewrites are suggestions from the readers; nothing here checks that they keep the meaning.", "", "## Flagged", ""];
  for (const f of res.flagged) lines.push(...blockMarkdown(f));
  lines.push(`## Optional review (at least ${res.min} reads, no majority)`, "");
  for (const f of res.optional) lines.push(...blockMarkdown(f));
  lines.push("## What needs you first, per reader", "", ...res.valid.map((v) => `- ${v.id} (${v.model}): ${v.needsYouFirst}`), "");
  if (res.rejected.length) lines.push("## Rejected reads", "", ...res.rejected.map((r) => `- ${r.id}: ${r.errors.join("; ")}`), "");
  if (res.ignored.length) lines.push("## Ignored findings", "", ...res.ignored.map((r) => `- ${r.id}: ${r.why}`), "");
  return lines.join("\n");
}

/** A folded section to paste into the Page. */
export function reportHtml(res) {
  const item = (f) => `<li atl-key="${esc(f.key.replace(/\//g, "-"))}"><strong>${esc(f.key)}</strong>: ${f.count} readers (${esc(who(f))})${f.best
    ? `<br>Hard to read: “${esc(f.best.quote)}”<br>${SUGGEST}: ${esc(f.best.rewrite)}${f.best.warnings.length ? `<br>Check: ${esc(f.best.warnings.join("; "))}` : ""}<br>Example: ${esc(f.best.example)}`
    : f.locked ? "" : "<br>No suggested wording."}${f.locked ? `<br>${CARD}${f.cardFindings.map((c) => `<br>${esc(c.by)}: “${esc(c.quote)}” — ${esc(c.why)}${c.needs ? ` Needs: ${esc(c.needs)}` : ""}`).join("")}` : ""}${f.needs.map((n) => `<br>Missing information: ${esc(n.needs)}`).join("")}</li>`;
  return `<section atl-key="reader-panel"><details><summary>Reader panel: ${res.flagged.length} hard-to-read block(s), ${res.optional.length} optional, ${res.valid.length} of ${res.reads} reads; ${esc(coverage(res))}</summary>
<ul>
${res.flagged.map(item).join("\n") || "<li>No block was flagged by a majority.</li>"}
</ul>${res.optional.length ? `<p>Optional review</p>\n<ul>\n${res.optional.map(item).join("\n")}\n</ul>` : ""}</details></section>\n`;
}

/**
 * Reads the run directory (paths relative to it, so a moved or copied run works). A read is rejected when its file is
 * missing or not JSON, when its persona or model is not its manifest slot's (the slot model or a listed fallback), or
 * when it belongs to another run: its runId differs from the manifest's, or, for a manifest without one, its file is
 * older than the manifest.
 */
export function aggregateDir(dir, opts) {
  const manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const blocks = JSON.parse(readFileSync(path.join(dir, "blocks.json"), "utf8"));
  const made = Date.parse(manifest.createdAt);
  const reads = manifest.reads.map((slot) => {
    const { id } = slot, output = path.join(dir, "reads", `${id}.json`);
    if (!existsSync(output)) return { id, error: "no output file" };
    const raw = readFileSync(output, "utf8").trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
    let data;
    try { data = JSON.parse(raw); } catch (e) { return { id, error: `not JSON: ${e.message}` }; }
    // A legacy manifest (no runId) can only compare file times, which a copy resets: such reads stay unverified.
    if (manifest.runId ? data?.runId !== manifest.runId : statSync(output).mtimeMs < made) return { id, error: `stale: from another run (runId ${JSON.stringify(data?.runId)}, manifest ${manifest.runId ?? "has none; file older than manifest"})` };
    if (data?.persona !== slot.persona) return { id, error: `persona ${JSON.stringify(data?.persona)} is not this slot's ${slot.persona}` };
    const allowed = [slot.model, ...(slot.fallbacks ?? [])];
    if (!allowed.includes(data?.model)) return { id, error: `model ${JSON.stringify(data?.model)} is not this slot's (${allowed.join(", ")})` };
    return { id, data };
  });
  const res = aggregate(blocks, reads, { ...opts, legacy: !manifest.runId });
  writeFileSync(path.join(dir, "report.json"), JSON.stringify(res, null, 1));
  writeFileSync(path.join(dir, "report.md"), reportMarkdown(res));
  writeFileSync(path.join(dir, "report.html"), reportHtml(res));
  return res;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, target, ...rest] = process.argv.slice(2);
  const opt = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
  try {
    if (cmd === "prepare" && target && opt("--out")) {
      const m = await prepare(target, opt("--out"), { shots: !rest.includes("--no-screenshots"), answers: opt("--answers") ?? null });
      console.log(`${m.reads.length} prompts, ${m.screenshots.length} screenshots, run ${m.runId}: ${path.join(opt("--out"), "manifest.json")}`);
    } else if (cmd === "aggregate" && target) {
      const r = aggregateDir(target, { min: Number(opt("--min") ?? 2) });
      const list = (l) => l.map((f) => `${f.key} ×${f.count}`).join(", ") || "none";
      console.log(`${r.flagged.length} flagged (${list(r.flagged)}); ${r.optional.length} optional (${list(r.optional)}); ${r.valid.length}/${r.reads} reads valid; ${coverage(r)}; report: ${path.join(target, "report.md")}`);
    } else {
      console.error("usage: panel.mjs prepare <page.html|url> --out DIR [--no-screenshots] [--answers PAGE.events.jsonl] | panel.mjs aggregate DIR [--min 2]");
      process.exit(2);
    }
  } catch (e) { console.error(`reader-panel: ${e.message}`); process.exit(1); }
}
