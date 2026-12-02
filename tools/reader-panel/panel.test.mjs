import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractBlocks, prepare, aggregate, aggregateDir, validateRead, wordingProblem, reportHtml, familyOf, PERSONAS } from "./panel.mjs";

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

test("aggregate: a block is flagged at 2 readers, not at 1", () => {
  const one = aggregate(blocks, [read("a--sol", { confusing: [spot()] }), read("b--sol")]);
  assert.deepEqual(one.flagged, []);
  const two = aggregate(blocks, [read("a--sol", { confusing: [spot()] }), read("b--opus", { confusing: [spot()] })]);
  assert.deepEqual(two.flagged.map((f) => [f.key, f.count]), [["design/q-places", 2]]);
});

test("aggregate: confidence ≤2 counts as confused, 3 does not, and one reader counts once", () => {
  assert.equal(aggregate(blocks, [read("a--sol", { conf: 2 }), read("b--sol", { conf: 1 })]).flagged.length, 1);
  assert.equal(aggregate(blocks, [read("a--sol", { conf: 3 }), read("b--sol", { conf: 3 })]).flagged.length, 0);
  assert.equal(aggregate(blocks, [read("a--sol", { conf: 2, confusing: [spot(), spot()] }), read("b--sol")]).flagged.length, 0);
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
  ];
  const res = aggregate(blocks, [...bad, read("g--sol", { confusing: [spot()] })]);
  assert.deepEqual(res.flagged, []);
  assert.deepEqual(res.rejected.map((r) => r.id), ["a--sol", "b--sol", "c--sol", "d--sol", "e--sol", "f--sol"]);
  assert.match(validateRead(bad[1].data, blocks).join(), /confidence: not an integer 1-5/);
  assert.match(validateRead(bad[2].data, blocks).join(), /plan not answered/);
  assert.match(validateRead(bad[3].data, blocks).join(), /must list "Share one pair", "Each gets its own pair"/);
  assert.deepEqual(validateRead(read("ok--sol", { confusing: [spot()] }).data, blocks), []);
});

test("aggregate: a rewrite that changes facts, labels or card content is rejected; a wording-only one is kept", () => {
  const b = byKey("design/q-places"), check = (over, block = b) => wordingProblem(spot(over), block, blocks, blocks.map((x) => x.text).join("\n"));
  assert.equal(check({}), null);
  assert.match(check({ rewrite: "Embabel keeps its own pair, as you approved on 3 Dec." }), /"2" dropped or changed/);
  assert.match(check({ rewrite: "Embabel keeps its own pair of 2 places, as you approved on 2 Dec at 21:00." }), /"21:00" is not on the Page/);
  assert.equal(check({ quote: "3 · Review places", rewrite: "Question 3: review places" }), null);
  assert.match(check({ quote: "Embabel keeps its own pair as approved" }), /quote is not in this block's text/);
  assert.match(check({ quote: "Exposure holds the key (worlds#4333).", rewrite: "Exposure holds the key (worlds#4334)." }), /"4333" dropped or changed/);
  assert.match(check({ example: "#999 waits." }), /example names "#999"/);
  const labelled = { ...b, text: `${b.text}\nShare one pair: at most 4 wait.` };
  assert.match(check({ quote: "Share one pair: at most 4 wait.", rewrite: "Sharing: at most 4 wait." }, labelled), /option label "Share one pair" changed/);
  assert.match(check({ key: "plan/change", quote: "Rebase #131 onto master at 86a39ed.", rewrite: "Bring #131 up to date with master at 86a39ed." }, byKey("plan/change")), /card content/);
  assert.match(check({ key: "plan/change", quote: "Rebase #131 onto master at 86a39ed.", rewrite: "Rebase #131 onto master at 86a39ee." }, { ...byKey("plan/change"), locked: false }), /86a39ed/);
});

test("aggregate: a flagged block keeps its flag when every rewrite is rejected, and the report names who flagged it", () => {
  const badRewrite = spot({ rewrite: "Embabel keeps 2 places since 5 Dec." });
  const res = aggregate(blocks, [read("thomas--sol", { confusing: [badRewrite] }), read("tired-engineer--opus", { model: "anthropic/claude-opus-5-5", confusing: [badRewrite] })]);
  assert.equal(res.flagged.length, 1);
  assert.equal(res.flagged[0].best, null);
  assert.equal(res.flagged[0].rejectedRewrites.length, 2);
  const good = aggregate(blocks, [read("thomas--sol", { confusing: [badRewrite, spot()] }), read("tired-engineer--opus", { model: "anthropic/claude-opus-5-5", confusing: [spot({ rewrite: "Embabel keeps its own two places for changes, as you approved on 2 Dec." })] })]);
  assert.equal(good.flagged[0].best.by, "thomas--sol", "same quote from both; the shorter valid rewrite wins");
  const html = reportHtml(good);
  assert.match(html, /<details>/);
  assert.match(html, /thomas \(openai\/gpt-6\.2-sol\); tired-engineer \(anthropic\/claude-opus-5-5\)/);
  assert.doesNotMatch(reportHtml(aggregate(blocks, [read("a--sol", { confusing: [spot({ example: "<b>x</b>" })] }), read("b--sol", { confusing: [spot({ example: "<b>x</b>" })] })])), /<\/?b[>&]/, "reader text is escaped");
});

test("aggregate: reads a prepared run directory, counting missing and non-JSON outputs as rejected", async () => {
  const dir = mkdtempSync(path.join(process.env.PI_TMP ?? os.tmpdir(), "reader-panel-test-"));
  try {
    const page = path.join(dir, "page.html");
    writeFileSync(page, PAGE);
    const m = await prepare(page, path.join(dir, "run"), { shots: false });
    writeFileSync(m.reads[0].output, "```json\n" + JSON.stringify(read("x", { confusing: [spot()] }).data) + "\n```");
    writeFileSync(m.reads[1].output, JSON.stringify(read("y", { confusing: [spot()] }).data));
    writeFileSync(m.reads[2].output, "I could not finish.");
    const res = aggregateDir(path.join(dir, "run"));
    assert.equal(res.valid.length, 2);
    assert.equal(res.rejected.length, 10);
    assert.deepEqual(res.flagged.map((f) => f.key), ["design/q-places"]);
    assert.match(readFileSync(path.join(dir, "run", "report.md"), "utf8"), /## design\/q-places: 2 readers/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
