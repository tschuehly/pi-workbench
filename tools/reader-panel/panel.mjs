#!/usr/bin/env node
// Persona reader panel for Atelier Pages: the deterministic halves around the model reads.
//   prepare <page.html|url> --out DIR [--no-screenshots]  → page text keyed by atl-key, screenshots, 12 prompts, manifest
//   aggregate DIR [--min 2]                               → validated reads merged into report.md and report.html
// The lead launches the reads in between (README.md, "Run the panel").
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { modelFamily } from "../../packages/pi-execution-adapter/src/model-family.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PERSONAS = ["tired-engineer", "adhd-engineer", "context-switcher", "thomas"];
// One model per family. Sol and Luna are both OpenAI (model-family.js), so the third family is Meta's Ember; when
// Ember is unavailable the lead launches the first fallback that answers, and the report shows the family that ran.
export const MODELS = [
  { slot: "sol", model: "openai/gpt-6.2-sol" },
  { slot: "opus", model: "anthropic/claude-opus-5-5" },
  { slot: "third", model: "meta/muse-ember-1.0", fallbacks: ["xai-auth/grok-4.7", "antigravity-acp/gemini-4-argon"] },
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
    if (VOID.has(name) || attrs.trimEnd().endsWith("/")) { if (name === "img" && attr(attrs, "alt")) owner().text += ` [image: ${attr(attrs, "alt")}] `; continue; }
    const parent = stack.findLast((f) => f.block)?.block;
    const locked = (stack.at(-1)?.locked ?? false) || /(^|\s)loop-card(\s|$)/.test(attr(attrs, "class") ?? "") || hasAttr(attrs, "data-reader-lock");
    const own = attr(attrs, "atl-key");
    let block;
    if (own !== undefined) {
      block = { key: parent ? `${parent.key}/${own}` : own, text: "", locked };
      const decide = attr(attrs, "atl-decide");
      if (decide) block.decide = { options: decide.split("|").map((s) => s.trim()), rec: attr(attrs, "atl-rec") ?? null };
      blocks.push(block);
    }
    stack.push({ tag: name, block, locked });
  }
  for (const b of blocks) b.text = tidy(b.text);
  loose.text = tidy(loose.text);
  return loose.text ? [loose, ...blocks] : blocks;
}

/** The reader's view of the text: one tagged section per Key. */
export function pageText(blocks) {
  return blocks.map((b) => {
    const head = b.decide ? ` (Decision. Options: ${b.decide.options.map((o) => `"${o}"`).join(" | ")}${b.decide.rec ? `; recommended: "${b.decide.rec}"` : ""})` : "";
    return `[${b.key}]${head}\n${b.text || "(no text of its own)"}`;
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

export function readerPrompt({ personaId, model, text, shots, output, decisions }) {
  const shotLines = shots.length ? shots.map((s) => `- ${s.label}: ${s.path}`).join("\n") : "- (none: judge from the text alone)";
  const vals = {
    persona: persona(personaId), personaId, model, output, screenshots: shotLines, page: text,
    decisions: decisions.map((b) => `- ${b.key}: ${b.decide.options.map((o) => `"${o}"`).join(", ")}`).join("\n") || "- (none)",
  };
  // One pass with a function: "$&" or "{{output}}" inside the Page's text stays literal.
  return SCHEMA_TEXT.replace(/\{\{(\w+)\}\}/g, (m, k) => vals[k] ?? m);
}

export async function prepare(target, out, { shots = true } = {}) {
  const isUrl = /^https?:/i.test(target);
  const html = isUrl ? await (await fetch(target)).text() : readFileSync(target, "utf8");
  mkdirSync(path.join(out, "prompts"), { recursive: true });
  mkdirSync(path.join(out, "reads"), { recursive: true });
  const blocks = extractBlocks(html), text = pageText(blocks);
  writeFileSync(path.join(out, "blocks.json"), JSON.stringify(blocks, null, 1));
  writeFileSync(path.join(out, "page.txt"), text);
  let shotList = [], shotError = null;
  if (shots) {
    try { shotList = screenshots(isUrl ? target : pathToFileURL(path.resolve(target)).href, out); }
    catch (e) { shotError = e.message; console.error(`reader-panel: screenshots skipped: ${e.message}`); }
  }
  const decisions = blocks.filter((b) => b.decide);
  const reads = [];
  for (const p of PERSONAS) for (const m of MODELS) {
    const id = `${p}--${m.slot}`, output = path.join(out, "reads", `${id}.json`), prompt = path.join(out, "prompts", `${id}.md`);
    writeFileSync(prompt, readerPrompt({ personaId: p, model: m.model, text, shots: shotList, output, decisions }));
    reads.push({ id, persona: p, model: m.model, ...(m.fallbacks && { fallbacks: m.fallbacks }), prompt, output });
  }
  const manifest = { page: target, pageSha256: createHash("sha256").update(html).digest("hex"), createdAt: new Date().toISOString(), text: path.join(out, "page.txt"), blocks: path.join(out, "blocks.json"), screenshots: shotList, ...(shotError && { screenshotError: shotError }), reads };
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
  r.confusing.forEach((c, i) => { for (const f of ["key", "quote", "why", "rewrite", "example"]) if (!isStr(c?.[f])) errs.push(`confusing[${i}].${f}: missing or not a string`); });
  return errs;
}

// Numbers, dates, versions and SHAs: any token holding a digit ("11", "V40", "86a39ed", "4333").
const facts = (s) => (norm(s).match(/[A-Za-z]*\d[\w.:/-]*/g) ?? []).map((t) => t.replace(/[.:/-]+$/, ""));
const refs = (s) => norm(s).match(/#\d+|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g) ?? [];

/**
 * Why a confusing spot's rewrite is not wording-only (null when it is). The panel may change wording and examples,
 * never facts, option labels, Keys or card content.
 */
export function wordingProblem(spot, block, blocks, pageAll) {
  if (!block) return `unknown atl-key ${spot.key}`;
  if (block.locked) return "card content is not the panel's to rewrite";
  const quote = squash(spot.quote), rewrite = squash(spot.rewrite), own = squash(block.text);
  if (!quote || !own.includes(quote)) return "quote is not in this block's text";
  if (rewrite === quote) return "rewrite repeats the quote";
  const labels = blocks.filter((b) => b.decide && (b.key === block.key || block.key.startsWith(`${b.key}/`) || b.key.startsWith(`${block.key}/`))).flatMap((b) => b.decide.options);
  for (const l of labels) if (quote.includes(squash(l)) && !rewrite.includes(squash(l))) return `option label "${l}" changed`;
  const have = new Set(facts(block.text)), keep = new Set(facts(spot.rewrite));
  for (const f of facts(spot.quote)) if (!keep.has(f)) return `number or id "${f}" dropped or changed`;
  for (const f of keep) if (!have.has(f)) return `number or id "${f}" is not on the Page here`;
  const all = norm(pageAll);
  for (const r of refs(spot.example)) if (!all.includes(r)) return `example names "${r}", which is not on the Page`;
  return null;
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/** Merge reader outputs: a block is flagged when at least `min` reads mark it confusing or rate its Decision ≤2. */
export function aggregate(blocks, reads, { min = 2 } = {}) {
  const byKey = new Map(blocks.map((b) => [b.key, b]));
  const pageAll = blocks.map((b) => b.text).join("\n");
  const rejected = [], valid = [], spots = new Map();
  for (const { id, data, error } of reads) {
    const errs = error ? [error] : validateRead(data, blocks);
    if (errs.length) { rejected.push({ id, errors: errs }); continue; }
    valid.push({ id, ...data });
    const hit = (key, entry) => { if (!spots.has(key)) spots.set(key, new Map()); const m = spots.get(key); if (!m.has(id)) m.set(id, { id, persona: data.persona, model: data.model, low: [], confusing: [] }); entry(m.get(id)); };
    for (const d of data.decisions) if (d.confidence <= 2) hit(d.key, (e) => e.low.push(d));
    for (const c of data.confusing) {
      if (!byKey.has(c.key)) { rejected.push({ id, errors: [`spot ignored: unknown key ${JSON.stringify(c.key)}`] }); continue; }
      const problem = wordingProblem(c, byKey.get(c.key), blocks, pageAll);
      hit(c.key, (e) => e.confusing.push({ ...c, problem }));
    }
  }
  const flagged = [];
  for (const [key, m] of spots) {
    const readers = [...m.values()];
    if (readers.length < min) continue;
    const ok = readers.flatMap((r) => r.confusing.filter((c) => !c.problem).map((c) => ({ ...c, by: r.id })));
    // The quote most readers stumbled on wins; among its rewrites the shortest, then by reader id.
    const votes = new Map(); for (const c of ok) votes.set(norm(c.quote), (votes.get(norm(c.quote)) ?? 0) + 1);
    const best = ok.sort((a, b) => votes.get(norm(b.quote)) - votes.get(norm(a.quote)) || norm(a.rewrite).length - norm(b.rewrite).length || a.by.localeCompare(b.by))[0] ?? null;
    flagged.push({
      key, count: readers.length,
      readers: readers.map((r) => ({ id: r.id, persona: r.persona, model: r.model, family: familyOf(r.model), confusing: r.confusing.length, lowConfidence: r.low.map((d) => d.confidence) })),
      best, rejectedRewrites: readers.flatMap((r) => r.confusing.filter((c) => c.problem).map((c) => ({ by: r.id, problem: c.problem }))),
    });
  }
  const order = new Map(blocks.map((b, i) => [b.key, i]));
  flagged.sort((a, b) => b.count - a.count || order.get(a.key) - order.get(b.key));
  return { min, reads: reads.length, valid: valid.map((v) => ({ id: v.id, persona: v.persona, model: v.model, family: familyOf(v.model), needsYouFirst: v.needsYouFirst })), rejected, flagged };
}

const who = (f) => f.readers.map((r) => `${r.persona} (${r.model}${r.lowConfidence.length ? `, confidence ${r.lowConfidence.join("/")}` : ""})`).join("; ");

export function reportMarkdown(res) {
  const lines = [`# Reader panel`, "", `${res.flagged.length} block(s) flagged by at least ${res.min} of ${res.valid.length} valid reads (${res.reads} launched).`, ""];
  for (const f of res.flagged) {
    lines.push(`## ${f.key}: ${f.count} readers`, "", `Flagged by: ${who(f)}`, "");
    if (f.best) lines.push(`- Quote: "${f.best.quote}"`, `- Why: ${f.best.why}`, `- Rewrite: ${f.best.rewrite}`, `- Example: ${f.best.example}`, `- From: ${f.best.by}`, "");
    else lines.push("- No wording-only rewrite passed the check.", "");
    if (f.rejectedRewrites.length) lines.push(`Rejected rewrites: ${f.rejectedRewrites.map((r) => `${r.by} (${r.problem})`).join("; ")}`, "");
  }
  lines.push("## What needs you first, per reader", "", ...res.valid.map((v) => `- ${v.id} (${v.model}): ${v.needsYouFirst}`), "");
  if (res.rejected.length) lines.push("## Rejected", "", ...res.rejected.map((r) => `- ${r.id}: ${r.errors.join("; ")}`), "");
  return lines.join("\n");
}

/** A folded section to paste into the Page. */
export function reportHtml(res) {
  const items = res.flagged.map((f) => `<li atl-key="${esc(f.key.replace(/\//g, "-"))}"><strong>${esc(f.key)}</strong>: ${f.count} readers (${esc(who(f))})${f.best
    ? `<br>Hard to read: “${esc(f.best.quote)}”<br>Simpler: ${esc(f.best.rewrite)}<br>Example: ${esc(f.best.example)}`
    : "<br>No wording-only rewrite passed the check."}</li>`).join("\n");
  return `<section atl-key="reader-panel"><details><summary>Reader panel: ${res.flagged.length} hard-to-read block(s), ${res.valid.length} of ${res.reads} reads</summary>
<ul>
${items || "<li>No block was flagged.</li>"}
</ul></details></section>\n`;
}

export function aggregateDir(dir, opts) {
  const manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const blocks = JSON.parse(readFileSync(manifest.blocks, "utf8"));
  const reads = manifest.reads.map(({ id, output }) => {
    if (!existsSync(output)) return { id, error: "no output file" };
    const raw = readFileSync(output, "utf8").trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
    try { return { id, data: JSON.parse(raw) }; } catch (e) { return { id, error: `not JSON: ${e.message}` }; }
  });
  const res = aggregate(blocks, reads, opts);
  writeFileSync(path.join(dir, "report.json"), JSON.stringify(res, null, 1));
  writeFileSync(path.join(dir, "report.md"), reportMarkdown(res));
  writeFileSync(path.join(dir, "report.html"), reportHtml(res));
  return res;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, target, ...rest] = process.argv.slice(2);
  const opt = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
  if (cmd === "prepare" && target && opt("--out")) {
    const m = await prepare(target, opt("--out"), { shots: !rest.includes("--no-screenshots") });
    console.log(`${m.reads.length} prompts, ${m.screenshots.length} screenshots: ${path.join(opt("--out"), "manifest.json")}`);
  } else if (cmd === "aggregate" && target) {
    const r = aggregateDir(target, { min: Number(opt("--min") ?? 2) });
    console.log(`${r.flagged.length} flagged (${r.flagged.map((f) => `${f.key} ×${f.count}`).join(", ") || "none"}); ${r.valid.length}/${r.reads} reads valid; report: ${path.join(target, "report.md")}`);
  } else {
    console.error("usage: panel.mjs prepare <page.html|url> --out DIR [--no-screenshots] | panel.mjs aggregate DIR [--min 2]");
    process.exit(2);
  }
}
