import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
// A namespace import, so these tests also run (and fail one by one) against older panel.mjs versions.
import * as P from "./panel.mjs";
const { extractBlocks, prepare, aggregate, aggregateDir, validateRead, reportHtml, reportMarkdown, familyOf, PERSONAS } = P;
const coverage = (r) => P.coverage?.(r) ?? "";

const PAGE = `<!doctype html><html><head><title>Ignored title</title><style>.x{}</style></head><body>
<header><h1>Your window</h1></header>
<section atl-key="start"><h2>Start here</h2><p>Approve the plan &amp; judge <strong>two</strong> builds.</p>
  <p atl-key="why">Why now: it waited since 17 Nov.</p>
  <p atl-key="cost">Costs $& per {{output}} run.</p>
  <p>After the child.</p></section>
<section atl-key="design">
  <div class="row" atl-key="q-places" atl-decide="Share one pair|Each gets its own pair" atl-rec="Share one pair">
    <h3>3 · Review places</h3><p>Embabel keeps its own pair, as you approved on 2 Dec. Exposure holds the key (worlds#4333).</p>
  </div>
</section>
<article class="loop-card" atl-key="plan" atl-decide="Approve|Defer"><p atl-key="change">Rebase #131 onto master at 86a39ed.</p></article>
<script>document.write('<p atl-key="fake">no</p>')</script>
</body></html>`;

const blocks = extractBlocks(PAGE);
const byKey = (k) => blocks.find((b) => b.key === k);

test("prepare: text is keyed by atl-key address; child Keys keep their own text", () => {
  assert.deepEqual(blocks.map((b) => b.key), ["(no key)", "start", "start/why", "start/cost", "design", "design/q-places", "plan", "plan/change"]);
  assert.equal(byKey("start").text, "Start here\nApprove the plan & judge two builds.\nAfter the child.");
  assert.equal(byKey("start/why").text, "Why now: it waited since 17 Nov.");
  assert.equal(byKey("(no key)").text, "Your window", "head, title, style and script are not visible text");
  assert.deepEqual(byKey("design/q-places").decide, { options: ["Share one pair", "Each gets its own pair"], rec: "Share one pair" });
  assert.equal(byKey("fake"), undefined);
});

test("prepare: card content is locked, the rest is not", () => {
  assert.deepEqual(blocks.map((b) => b.locked), [false, false, false, false, false, false, true, true]);
});

test("prepare: writes 12 prompts (4 personas × 3 families), page text, blocks and manifest; screenshots optional", async () => {
  const dir = mkdtempSync(path.join(process.env.PI_TMP ?? os.tmpdir(), "reader-panel-test-"));
  try {
    const page = path.join(dir, "page.html");
    writeFileSync(page, PAGE);
    const m = await prepare(page, path.join(dir, "run"), { shots: false });
    assert.equal(m.reads.length, 12);
    assert.deepEqual([...new Set(m.reads.map((r) => r.persona))], PERSONAS);
    assert.equal(new Set(m.reads.map((r) => familyOf(r.model))).size, 3, "three model families");
    assert.deepEqual(m.screenshots, []);
    const prompt = readFileSync(m.reads.find((r) => r.persona === "thomas").prompt, "utf8");
    assert.match(prompt, /\[design\/q-places\] \(Decision\. Options: "Share one pair" \| "Each gets its own pair"/);
    assert.match(prompt, /explain each label the first time/);
    assert.match(prompt, /\(none: judge from the text alone\)/);
    assert.ok(prompt.includes(m.reads.find((r) => r.persona === "thomas").output));
    assert.ok(prompt.includes("[start/cost]\nCosts $& per {{output}} run."), "page text is inserted literally");
    assert.doesNotMatch(prompt.replace("{{output}} run", ""), /\{\{\w+\}\}/, "every placeholder is filled");
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "run", "manifest.json"), "utf8")).reads.length, 12);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- aggregate ---

const decisions = (conf = 4) => [
  { key: "design/q-places", decides: "How many changes wait", options: [{ option: "Share one pair", happens: "4 wait" }, { option: "Each gets its own pair", happens: "6 wait" }], confidence: conf },
  { key: "plan", decides: "Run the plan", options: [{ option: "Approve", happens: "it runs" }, { option: "Defer", happens: "nothing" }], confidence: 5 },
];
const spot = (over = {}) => ({ key: "design/q-places", quote: "Embabel keeps its own pair, as you approved on 2 Dec.", why: "pair?", rewrite: "Embabel keeps its own two review places, as you approved on 2 Dec.", example: "#131 waits while the key fix is ready.", ...over });
const read = (id, { conf, confusing = [], ...over } = {}) => ({ id, data: { persona: id.split("--")[0], model: "openai/gpt-6.2-sol", needsYouFirst: "Approve the plan.", decisions: decisions(conf), confusing, ...over } });
const tmp = () => mkdtempSync(path.join(process.env.PI_TMP ?? os.tmpdir(), "reader-panel-test-"));

test("aggregate: a block is flagged at 2 of 2 readers, not at 1", () => {
  const one = aggregate(blocks, [read("a--sol", { confusing: [spot()] }), read("b--sol")]);
  assert.deepEqual(one.flagged, []);
  const two = aggregate(blocks, [read("a--sol", { confusing: [spot()] }), read("b--opus", { confusing: [spot()] })]);
  assert.deepEqual(two.flagged.map((f) => [f.key, f.count]), [["design/q-places", 2]]);
});

test("aggregate: flagged needs a strict majority of valid reads; 2 reads without one is optional review, ranked by agreement", () => {
  const five = (n, key) => Array.from({ length: 5 }, (_, i) => i < n);
  const placesBy = five(3), planBy = five(2), whyBy = five(1);
  const reads = placesBy.map((_, i) => read(`r${i}--sol`, { confusing: [
    ...(placesBy[i] ? [spot()] : []),
    ...(planBy[i] ? [{ key: "plan/change", quote: "Rebase #131 onto master at 86a39ed.", why: "rebase?", rewrite: null, needs: "what a rebase does" }] : []),
    ...(whyBy[i] ? [{ key: "start/why", quote: "it waited since 17 Nov", why: "?", rewrite: "it has waited since 17 Nov", example: "e" }] : []),
  ] }));
  reads.push(read("bad--sol", { conf: 9 }));
  const res = aggregate(blocks, reads);
  assert.deepEqual(res.flagged.map((f) => [f.key, f.count]), [["design/q-places", 3]], "3 of 5 valid reads is a majority");
  assert.deepEqual(res.optional.map((f) => [f.key, f.count]), [["plan/change", 2]], "2 of 5 is optional review");
  const four = aggregate(blocks, [0, 1, 2, 3].map((i) => read(`r${i}--sol`, { confusing: i < 2 ? [spot()] : [] })));
  assert.deepEqual([four.flagged.length, four.optional.map((f) => f.key)], [0, ["design/q-places"]], "2 of 4 is no strict majority");
});

test("aggregate: confidence ≤2 counts as confused, 3 does not, and one reader counts once", () => {
  assert.equal(aggregate(blocks, [read("a--sol", { conf: 2 }), read("b--sol", { conf: 1 })]).flagged.length, 1);
  assert.equal(aggregate(blocks, [read("a--sol", { conf: 3 }), read("b--sol", { conf: 3 })]).flagged.length, 0);
  assert.equal(aggregate(blocks, [read("a--sol", { conf: 2, confusing: [spot(), spot()] }), read("b--sol"), read("c--sol")]).flagged.length, 0);
  const mixed = aggregate(blocks, [read("a--sol", { conf: 2 }), read("b--opus", { confusing: [spot()] })]).flagged[0];
  assert.deepEqual(mixed.readers.map((r) => [r.id, r.lowConfidence, r.confusing]), [["a--sol", [2], 0], ["b--opus", [], 1]]);
});

test("aggregate: schema violations reject the whole read, so it flags nothing", () => {
  const bad = [
    read("a--sol", { confusing: [spot()], needsYouFirst: "" }),
    read("b--sol", { conf: 6, confusing: [spot()] }),
    read("c--sol", { confusing: [spot()], decisions: decisions().slice(0, 1) }),
    read("d--sol", { confusing: [spot()], decisions: [{ ...decisions()[0], options: [{ option: "Share", happens: "x" }, { option: "Each gets its own pair", happens: "y" }] }, decisions()[1]] }),
    read("e--sol", { confusing: [{ ...spot(), example: undefined }] }),
    { id: "f--sol", error: "not JSON: Unexpected token" },
    read("h--sol", { confusing: [spot({ rewrite: null })] }),
  ];
  const res = aggregate(blocks, [...bad, read("g--sol", { confusing: [spot()] }), read("i--sol")]); // 1 of 2 valid reads: no majority
  assert.deepEqual(res.flagged, []);
  assert.deepEqual(res.rejected.map((r) => r.id), ["a--sol", "b--sol", "c--sol", "d--sol", "e--sol", "f--sol", "h--sol"]);
  assert.match(validateRead(bad[1].data, blocks).join(), /confidence: not an integer 1-5/);
  assert.match(validateRead(bad[2].data, blocks).join(), /plan not answered/);
  assert.match(validateRead(bad[3].data, blocks).join(), /must list "Share one pair", "Each gets its own pair"/);
  assert.match(validateRead(bad[6].data, blocks).join(), /needs: required when rewrite is null/);
  assert.deepEqual(validateRead(read("ok--sol", { confusing: [spot()] }).data, blocks), []);
});

test("fix 1: a changed number only warns beside the rewrite, examples are not checked, and the report calls rewrites suggestions", () => {
  const changed = spot({ rewrite: "Embabel keeps its own pair, as you approved on 4 Dec.", example: "Round 3 of 3 is used, so 3 more items wait." });
  const res = aggregate(blocks, [read("a--sol", { confusing: [changed] }), read("b--opus", { model: "anthropic/claude-opus-5-5", confusing: [changed] })]);
  const best = res.flagged[0]?.best;
  assert.ok(best, "the rewrite is kept, not rejected");
  assert.equal(best.rewrite, changed.rewrite);
  assert.deepEqual(best.warnings, ['"2" is in the quote but not in the rewrite', '"4" is in the rewrite but not in this block']);
  const md = reportMarkdown(res), html = reportHtml(res);
  for (const out of [md, html]) {
    assert.match(out, /Suggested wording \(check it keeps the facts\): Embabel keeps its own pair, as you approved on 4 Dec\./);
    assert.match(out, /Check: ("|&quot;)2("|&quot;) is in the quote but not in the rewrite/);
    assert.doesNotMatch(out, /preserv|wording-only|keeps the meaning\b(?! of)/i);
  }
  const clean = aggregate(blocks, [read("a--sol", { confusing: [spot({ example: "#999 waits, 7 more after it." })] }), read("b--sol", { confusing: [spot()] })]);
  assert.deepEqual(clean.flagged[0].best.warnings, [], "numbers in the example are not checked");
});

test("aggregate: quotes off the block, changed option labels and card rewrites are rejected; the flag stays", () => {
  const labelled = [...blocks.filter((b) => b.key !== "design/q-places"), { ...byKey("design/q-places"), text: `${byKey("design/q-places").text}\nShare one pair: at most 4 wait.` }];
  const bads = [
    spot({ quote: "Embabel keeps its own pair as approved" }),
    spot({ quote: "Share one pair: at most 4 wait.", rewrite: "Sharing: at most 4 wait." }),
    spot({ rewrite: "Embabel keeps its own pair, as you approved on 2 Dec." , quote: "Embabel keeps its own pair, as you approved on 2 Dec." }),
  ];
  const res = aggregate(labelled, [read("a--sol", { confusing: bads }), read("b--sol", { confusing: bads })]);
  assert.equal(res.flagged.length, 1);
  assert.equal(res.flagged[0].best, null);
  assert.deepEqual([...new Set(res.flagged[0].rejectedRewrites.map((r) => r.problem))], ["quote is not in this block's text", 'option label "Share one pair" changed', "rewrite repeats the quote"]);
  const card = { key: "plan/change", quote: "Rebase #131 onto master at 86a39ed.", why: "?", rewrite: "Bring #131 up to date with master at 86a39ed.", example: "e" };
  const c = aggregate(blocks, [read("a--sol", { confusing: [card] }), read("b--sol", { confusing: [card] })]);
  assert.deepEqual([c.flagged[0].key, c.flagged[0].best, c.flagged[0].rejectedRewrites[0].problem], ["plan/change", null, "card content is not the panel's to rewrite"]);
});

test("fix 5: a finding without a safe rewrite names the missing fact and is shown, on cards too", () => {
  const need = { key: "plan/change", quote: "Rebase #131 onto master at 86a39ed.", why: "what is a rebase?", rewrite: null, needs: "what rebasing changes for the merge" };
  const placeNeed = spot({ rewrite: null, example: undefined, needs: "what a pair holds" });
  const res = aggregate(blocks, [read("a--sol", { confusing: [need, placeNeed] }), read("b--sol", { confusing: [need, placeNeed] })]);
  assert.deepEqual(res.rejected, []);
  const card = res.flagged.find((f) => f.key === "plan/change");
  assert.deepEqual(card.needs.map((n) => n.needs), ["what rebasing changes for the merge", "what rebasing changes for the merge"]);
  assert.match(reportMarkdown(res), /Missing information \(a--sol\): what rebasing changes for the merge/);
  assert.match(reportHtml(res), /Missing information: what a pair holds/);
});

test("fix 4: a keyed image is a block with its alt text and Decision", () => {
  const b = extractBlocks(`<section atl-key="shots"><h2>Shots</h2><img atl-key="phone" atl-decide="Keep|Change" atl-rec="Keep" alt="Phone view of the cockpit" src="p.png"><p>After.</p></section>`);
  assert.deepEqual(b.map((x) => [x.key, x.text, x.decide?.options ?? null]), [["shots", "Shots\nAfter.", null], ["shots/phone", "[image: Phone view of the cockpit]", ["Keep", "Change"]]]);
  assert.match(extractBlocks(`<p atl-key="a">See <img alt="chart" src="c.png"> here</p>`)[0].text, /\[image: chart\]/, "an unkeyed image still reads as its alt text");
});

const finishRun = async (dir) => {
  const page = path.join(dir, "page.html");
  writeFileSync(page, PAGE);
  return prepare(page, path.join(dir, "run"), { shots: false });
};
const answer = (m, id, over = {}) => { const slot = m.reads.find((r) => r.id === id); writeFileSync(slot.output, JSON.stringify({ ...read(id, { confusing: [spot()] }).data, runId: m.runId, persona: slot.persona, model: slot.model, ...over })); };

test("aggregate: reads a prepared run directory, counting missing and non-JSON outputs as rejected", async () => {
  const dir = tmp();
  try {
    const m = await finishRun(dir);
    writeFileSync(m.reads[0].output, "```json\n" + JSON.stringify({ ...read(m.reads[0].id, { confusing: [spot()] }).data, runId: m.runId, model: m.reads[0].model }) + "\n```");
    answer(m, m.reads[1].id);
    writeFileSync(m.reads[2].output, "I could not finish.");
    const res = aggregateDir(path.join(dir, "run"));
    assert.equal(res.valid.length, 2);
    assert.equal(res.rejected.length, 10);
    assert.deepEqual(res.flagged.map((f) => f.key), ["design/q-places"]);
    assert.match(readFileSync(path.join(dir, "run", "report.md"), "utf8"), /### design\/q-places: 2 readers/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("fix 2: each read must match its slot's persona and model (or a listed fallback); the report names the families covered", async () => {
  const dir = tmp();
  try {
    const m = await finishRun(dir);
    answer(m, "tired-engineer--sol");
    answer(m, "tired-engineer--opus", { model: "openai/gpt-6.2-sol" });
    answer(m, "adhd-engineer--opus", { persona: "thomas" });
    answer(m, "tired-engineer--third", { model: "openai/gpt-6-luna" });
    answer(m, "thomas--third", { model: "openai/gpt-6.2-sol" });
    const res = aggregateDir(path.join(dir, "run"));
    assert.deepEqual(res.valid.map((v) => v.id), ["tired-engineer--sol", "tired-engineer--third"]);
    const why = Object.fromEntries(res.rejected.map((r) => [r.id, r.errors.join()]));
    assert.match(why["tired-engineer--opus"], /model "openai\/gpt-6\.2-sol" is not this slot's/);
    assert.match(why["adhd-engineer--opus"], /persona "thomas" is not this slot's adhd-engineer/);
    assert.match(why["thomas--third"], /not this slot's/);
    assert.deepEqual(res.families, ["openai"]);
    assert.match(coverage(res), /^1 family: openai; incomplete \(1 model family, 3 wanted; 10 of 12 reads missing or invalid\)$/);
    assert.match(readFileSync(path.join(dir, "run", "report.md"), "utf8"), /Families covered: 1 family: openai; incomplete/);
    assert.ok(m.reads.find((r) => r.id === "thomas--third").fallbacks.includes("openai/gpt-6-luna"), "Luna is the accepted last fallback (A23)");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("fix 3: reads from another run are refused by runId", async () => {
  const dir = tmp();
  try {
    const old = await finishRun(dir);
    const fresh = await prepare(path.join(dir, "page.html"), path.join(dir, "run2"), { shots: false });
    assert.notEqual(fresh.runId, old.runId);
    assert.match(readFileSync(fresh.reads[0].prompt, "utf8"), new RegExp(`"runId": "${fresh.runId}"`));
    answer(fresh, "thomas--sol", { runId: old.runId });
    answer(fresh, "thomas--opus");
    const res = aggregateDir(path.join(dir, "run2"));
    assert.deepEqual(res.valid.map((v) => v.id), ["thomas--opus"]);
    assert.match(res.rejected.find((r) => r.id === "thomas--sol").errors.join(), /stale: from another run/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("fix 6: the Thomas persona and README describe behaviour, with no quoted chat phrases", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const thomas = readFileSync(path.join(here, "prompts", "thomas.md"), "utf8");
  assert.doesNotMatch(thomas, /["“”]|what\?|explain simpler|from scratch/i);
  const persona = readFileSync(path.join(here, "README.md"), "utf8").split("\n").filter((l, i, all) => all.slice(0, i + 1).some((x) => x.includes("**Personas**")) && !all.slice(0, i).some((x) => x.includes("**Models**"))).join("\n");
  assert.ok(persona.includes("`thomas`"));
  assert.doesNotMatch(persona, /["“”]|what\?|explain simpler|from scratch/i);
});

test("aggregate: the report escapes reader text and names who flagged", () => {
  const html = reportHtml(aggregate(blocks, [read("thomas--sol", { confusing: [spot({ example: "<b>x</b>" })] }), read("tired-engineer--opus", { model: "anthropic/claude-opus-5-5", confusing: [spot({ example: "<b>x</b>" })] })]));
  assert.match(html, /<details>/);
  assert.match(html, /thomas \(openai\/gpt-6\.2-sol\); tired-engineer \(anthropic\/claude-opus-5-5\)/);
  assert.doesNotMatch(html, /<\/?b[>&]/, "reader text is escaped");
});

// --- fix round 2 ---

// --- fix round 3 (A27): no --force; prepare only creates a new folder ---

const snapshot = (p) => { const out = {}; const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const q = path.join(d, e.name); if (e.isDirectory()) walk(q); else out[path.relative(p, q)] = readFileSync(q, "utf8"); } }; walk(p); return out; };

test("r3: an existing folder, empty or with files, is refused and left byte for byte untouched", async () => {
  const dir = tmp();
  try {
    const page = path.join(dir, "page.html");
    writeFileSync(page, PAGE);
    mkdirSync(path.join(dir, "empty"));
    await assert.rejects(prepare(page, path.join(dir, "empty"), { shots: false }), /already exists; .*Pick a new --out/);
    assert.deepEqual(readdirSync(path.join(dir, "empty")), []);
    const old = await prepare(page, path.join(dir, "run"), { shots: false });
    answer(old, "thomas--sol");
    mkdirSync(path.join(dir, "run", "prompts", "mine"));
    writeFileSync(path.join(dir, "run", "prompts", "mine", "notes.md"), "mine");
    const before = snapshot(path.join(dir, "run"));
    await assert.rejects(prepare(page, path.join(dir, "run"), { shots: false }), /already exists/);
    await assert.rejects(prepare(page, path.join(dir, "run"), { shots: false, force: true }), /already exists/, "a force option no longer exists");
    assert.deepEqual(snapshot(path.join(dir, "run")), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("r3: a symlink as --out is refused, whether it points to a folder or nowhere, and nothing is written through it", async () => {
  const dir = tmp();
  try {
    const page = path.join(dir, "page.html");
    writeFileSync(page, PAGE);
    mkdirSync(path.join(dir, "target"));
    writeFileSync(path.join(dir, "target", "keep.txt"), "keep");
    symlinkSync(path.join(dir, "target"), path.join(dir, "link"));
    symlinkSync(path.join(dir, "nowhere"), path.join(dir, "dangling"));
    await assert.rejects(prepare(page, path.join(dir, "link"), { shots: false }), /already exists/);
    await assert.rejects(prepare(page, path.join(dir, "dangling"), { shots: false }), /already exists/);
    assert.deepEqual(snapshot(path.join(dir, "target")), { "keep.txt": "keep" });
    assert.equal(existsSync(path.join(dir, "nowhere")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("r3: a relative --out such as ./run works, creating missing parents", async () => {
  const dir = tmp(), cwd = process.cwd();
  try {
    writeFileSync(path.join(dir, "page.html"), PAGE);
    process.chdir(dir);
    const m = await prepare("page.html", "./run", { shots: false });
    assert.equal(m.reads.length, 12);
    assert.ok(existsSync(path.join(dir, "run", "prompts", "thomas--sol.md")));
    await prepare("page.html", "./a/b/run", { shots: false });
    assert.ok(existsSync(path.join(dir, "a", "b", "run", "manifest.json")));
  } finally { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); }
});

test("r3: panel.mjs has no code path that deletes files", () => {
  const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "panel.mjs"), "utf8");
  assert.doesNotMatch(src, /\b(rmSync|rmdirSync|unlinkSync|rm|unlink|rmdir)\b\s*\(|panel-owned|--force/);
});

test("r2 fix 2: a legacy run (no runId) keeps its reads but marks them unverified and the panel incomplete", async () => {
  const dir = tmp();
  try {
    const m = await finishRun(dir);
    const run = path.join(dir, "run"), mf = path.join(run, "manifest.json");
    const legacy = JSON.parse(readFileSync(mf, "utf8"));
    delete legacy.runId;
    writeFileSync(mf, JSON.stringify(legacy));
    for (const r of m.reads) answer(m, r.id, { runId: undefined, model: r.id.endsWith("--third") ? "openai/gpt-6-luna" : r.model });
    const res = aggregateDir(run);
    assert.equal(res.valid.length, 12, "copied reads still count");
    assert.ok(res.valid.every((v) => v.freshness === "unverified"));
    assert.ok(res.incomplete.includes("legacy run: answers not bound to this run (no runId)"));
    assert.match(readFileSync(path.join(run, "report.md"), "utf8").split("\n").slice(0, 4).join("\n"), /legacy run: answers not bound to this run \(no runId\)/);
    assert.match(readFileSync(path.join(run, "report.html"), "utf8"), /<summary>[^<]*incomplete \(legacy run/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("r2 fix 3: the report sends card findings to the card's builder instead of rewriting them", () => {
  const card = { key: "plan/change", quote: "Rebase #131 onto master at 86a39ed.", why: "?", rewrite: "Bring #131 up to date with master at 86a39ed.", example: "e" };
  const res = aggregate(blocks, [read("a--sol", { confusing: [card, spot()] }), read("b--sol", { confusing: [card, spot()] })]);
  const say = "Card content: not rewritten on the Page; send these findings to the card's builder.";
  const md = reportMarkdown(res), html = reportHtml(res);
  assert.ok(md.split("### plan/change")[1].split("###")[0].includes(say));
  assert.ok(!md.split("### design/q-places")[1].split("###")[0].includes(say), "only card blocks say it");
  assert.ok(html.includes(say.replace("'", "'")));
});

test("r2 fixes 3-4: the README routes card findings to the builder and says the number check only warns", () => {
  const readme = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "README.md"), "utf8").replace(/\s+/g, " ");
  assert.match(readme, /Card blocks \(plan and result loop cards\) are not rewritten on the Page: send their findings to the card's builder/);
  assert.match(readme, /send findings on a card to that card's builder instead of editing it/);
  assert.doesNotMatch(readme, /rewrite is rejected although its wording is fine/);
  assert.match(readme, /The number check only warns/);
});

// --- fix round 4 ---

test("r4 fix 1: card findings keep their quote, why and needs in all three reports, and card rewrites stay refused", () => {
  const card = { key: "plan/change", quote: "Rebase #131 onto master at 86a39ed.", why: "which environment is the green lane?", rewrite: "Bring #131 up to date.", example: "e" };
  const need = { key: "plan/change", quote: "Rebase #131 onto master at 86a39ed.", why: "rebase?", rewrite: null, needs: "what a rebase changes" };
  const res = aggregate(blocks, [read("a--sol", { confusing: [card] }), read("b--sol", { confusing: [need] })]);
  const f = res.flagged.find((x) => x.key === "plan/change");
  assert.equal(f.best, null, "card rewrites stay refused");
  assert.deepEqual(f.cardFindings, [
    { by: "a--sol", quote: card.quote, why: card.why },
    { by: "b--sol", quote: need.quote, why: "rebase?", needs: "what a rebase changes" },
  ]);
  const json = JSON.parse(JSON.stringify(res)), md = reportMarkdown(res), html = reportHtml(res);
  assert.ok(json.flagged[0].cardFindings.length === 2);
  assert.match(md, /Card content: not rewritten on the Page; send these findings to the card's builder\.\n {2}- a--sol: "Rebase #131 onto master at 86a39ed\." — which environment is the green lane\?\n {2}- b--sol: .* Needs: what a rebase changes/);
  assert.match(html, /a--sol: “Rebase #131 onto master at 86a39ed\.” — which environment is the green lane\?/);
});

const ANSWER_PAGE = `<section atl-key="design">
  <div atl-key="q-a" atl-decide="Yes|No"><p>Question A</p></div>
  <div atl-key="q-b" atl-decide="Yes|No"><p>Question B</p></div>
  <div atl-key="q-c" atl-decide="Yes|No"><p>Question C</p></div>
  <div atl-key="q-d" atl-decide="Yes|No"><p>Question D</p></div>
</section>
<article atl-key="plan" atl-decide="Approve|Defer" atl-ver="v2"><p>Plan</p></article>`;
const ev = (seq, o) => JSON.stringify({ seq, at: 1000 + seq, origin: "human", delivery: "immediate", ...o });
const EVENTS = [
  ev(1, { type: "decide", decision: "design/q-a", key: "design/q-a", option: "No", options: "Yes|No" }),
  ev(2, { type: "decide", decision: "design/q-b", key: "design/q-b", option: "Yes", options: "Yes|No" }),
  ev(3, { type: "undo", target: 2 }),
  ev(4, { type: "decide", decision: "plan", key: "plan", option: "Approve", options: "Approve|Defer", ver: "v1" }),
  ev(5, { type: "decide", decision: "design/q-c", key: "design/q-c", option: "only on Fridays", custom: true, options: "Yes|No" }),
  ev(6, { type: "decide", decision: "design/q-a", key: "design/q-a", option: "Yes", options: "Yes|No" }),
].join("\n") + "\n";

test("r4 fix 2: --answers marks answered Decisions from the Event Log, read-only, through Atelier's reducer", async () => {
  const dir = tmp();
  try {
    const page = path.join(dir, "page.html"), events = path.join(dir, "page.html.events.jsonl");
    writeFileSync(page, ANSWER_PAGE);
    writeFileSync(events, EVENTS);
    const m = await prepare(page, path.join(dir, "run"), { shots: false, answers: events });
    const text = readFileSync(path.join(dir, "run", "page.txt"), "utf8");
    const answeredLine = (k) => text.split(`[${k}]`)[1]?.split("\n")[1];
    assert.equal(answeredLine("design/q-a"), "Answered: Yes", "the latest answer wins");
    assert.notEqual(answeredLine("design/q-b")?.startsWith("Answered"), true, "an undone answer gives none");
    assert.notEqual(answeredLine("plan")?.startsWith("Answered"), true, "an answer on an older atl-ver gives none");
    assert.equal(answeredLine("design/q-c"), "Answered (own answer): only on Fridays", "custom answers go to readers in full (A30)");
    assert.notEqual(answeredLine("design/q-d")?.startsWith("Answered"), true);
    const bl = JSON.parse(readFileSync(path.join(dir, "run", "blocks.json"), "utf8"));
    assert.deepEqual(bl.filter((b) => b.answered).map((b) => [b.key, b.answered]), [["design/q-a", { option: "Yes" }], ["design/q-c", { custom: true, option: "only on Fridays" }]]);
    assert.equal(readFileSync(events, "utf8"), EVENTS, "the events file is byte for byte unchanged");
    assert.ok(!readdirSync(path.join(dir, "run")).some((n) => n.includes("events")), "the events file is not copied");
    assert.equal(m.answers.answered, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("r4 fix 2: an events file from another page is refused before anything is written", async () => {
  const dir = tmp();
  try {
    const page = path.join(dir, "page.html"), events = path.join(dir, "other.events.jsonl");
    writeFileSync(page, ANSWER_PAGE);
    writeFileSync(events, ev(1, { type: "decide", decision: "elsewhere/q", key: "elsewhere/q", option: "Yes", options: "Yes|No" }) + "\n");
    await assert.rejects(prepare(page, path.join(dir, "run"), { shots: false, answers: events }), /no answer in the events file is to one of this page's Decisions/);
    assert.equal(existsSync(path.join(dir, "run")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- fix round 5 ---

const prepAnswers = async (dir, html, events, name = "run") => {
  const page = path.join(dir, "page.html"), log = path.join(dir, `${name}.events.jsonl`);
  writeFileSync(page, html);
  writeFileSync(log, events);
  await prepare(page, path.join(dir, name), { shots: false, answers: log });
  return readFileSync(path.join(dir, name, "page.txt"), "utf8");
};

test("r5 fix 1: custom answers reach readers verbatim and the redaction flag is gone (A30)", async () => {
  const dir = tmp();
  try {
    const text = await prepAnswers(dir, ANSWER_PAGE, EVENTS);
    assert.match(text, /\[design\/q-c\][^\n]*\nAnswered \(own answer\): only on Fridays/);
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const f of ["panel.mjs", "README.md"]) assert.doesNotMatch(readFileSync(path.join(here, f), "utf8"), /include-custom|includeCustom|custom answer`/);
    assert.match(readFileSync(path.join(here, "README.md"), "utf8").replace(/\s+/g, " "), /Readers receive every answer in full, custom \(own\) answers included/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("r5 fix 2: a log sharing only Key names, with other options, is another page's log and is refused", async () => {
  const dir = tmp();
  try {
    const other = [ev(1, { type: "decide", decision: "design/q-a", key: "design/q-a", option: "Ship", options: "Ship|Hold" })].join("\n") + "\n";
    await assert.rejects(prepAnswers(dir, ANSWER_PAGE, other), /no answer in the events file is to one of this page's Decisions \(matched by id and options/);
    assert.equal(existsSync(path.join(dir, "run")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("r5 fix 3: a Key inherits the nearest ancestor's atl-ver, so an answer on an older version gives no line", async () => {
  const dir = tmp();
  try {
    const html = `<section atl-key="cards" atl-ver="v2"><div class="x"><div atl-key="q" atl-decide="Yes|No"><p>Q</p></div></div></section><div atl-key="free" atl-decide="Yes|No"><p>F</p></div>`;
    assert.equal(extractBlocks(html).find((b) => b.key === "cards/q").ver, "v2");
    const old = [ev(1, { type: "decide", decision: "cards/q", key: "cards/q", option: "Yes", options: "Yes|No", ver: "v1" }), ev(2, { type: "decide", decision: "free", key: "free", option: "No", options: "Yes|No" })].join("\n") + "\n";
    const text = await prepAnswers(dir, html, old);
    assert.doesNotMatch(text, /\[cards\/q\][^\n]*\nAnswered/, "answered on v1, the card now shows v2");
    assert.match(text, /\[free\][^\n]*\nAnswered: No/);
    const now = [ev(1, { type: "decide", decision: "cards/q", key: "cards/q", option: "Yes", options: "Yes|No", ver: "v2" })].join("\n") + "\n";
    assert.match(await prepAnswers(dir, html, now, "run2"), /\[cards\/q\][^\n]*\nAnswered: Yes/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("r5 fix 4: an agent's question on the same Key does not answer the page's declared Decision there", async () => {
  const dir = tmp();
  try {
    const ask = (seq, id) => JSON.stringify({ seq, at: 1000 + seq, origin: "agent", type: "ask", decision: { id, key: "design/q-d", question: "Later?", options: [{ label: "Maybe" }, { label: "Never" }] } });
    const log = [
      ev(1, { type: "decide", decision: "design/q-a", key: "design/q-a", option: "No", options: "Yes|No" }),
      ask(2, "ask-later"),
      ev(3, { type: "decide", decision: "ask-later", ask: 2, key: "design/q-d", option: "Maybe" }),
      ask(4, "design/q-b"),
      ev(5, { type: "decide", decision: "design/q-b", ask: 4, key: "design/q-d", option: "Never" }),
    ].join("\n") + "\n";
    const text = await prepAnswers(dir, ANSWER_PAGE, log);
    assert.match(text, /\[design\/q-a\][^\n]*\nAnswered: No/);
    assert.doesNotMatch(text, /\[design\/q-d\][^\n]*\nAnswered/, "the agent's Maybe|Never question at q-d is a different Decision");
    assert.doesNotMatch(text, /\[design\/q-b\][^\n]*\nAnswered/, "same id but other options: not the declared Yes|No Decision");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- fix round 6 ---

test("r6: an answer counts only when its own event carried the page's options, custom answers included", async () => {
  const dir = tmp();
  try {
    const log = [
      ev(1, { type: "decide", decision: "design/q-a", key: "design/q-a", option: "Yes", options: "Yes|No" }),
      ev(2, { type: "decide", decision: "design/q-b", key: "design/q-b", option: "Yes", options: "Yes|Later" }),
      ev(3, { type: "decide", decision: "design/q-c", key: "design/q-c", option: "after lunch", custom: true, options: "Yes|Later" }),
      ev(4, { type: "decide", decision: "design/q-d", key: "design/q-d", option: "No" }),
    ].join("\n") + "\n";
    const text = await prepAnswers(dir, ANSWER_PAGE, log);
    assert.match(text, /\[design\/q-a\][^\n]*\nAnswered: Yes/);
    assert.doesNotMatch(text, /\[design\/q-b\][^\n]*\nAnswered/, "answered to Yes|Later, not the page's Yes|No");
    assert.doesNotMatch(text, /\[design\/q-c\][^\n]*\nAnswered/, "a custom answer to other options");
    assert.doesNotMatch(text, /\[design\/q-d\][^\n]*\nAnswered/, "an answer without options");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
