import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { offerRef, renderPlan, renderResult, snapshot, validatePlan, validateResult } from "./loop-cards.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const scratch = () => mkdtempSync(path.join(process.env.PI_TMP ?? tmpdir(), "loop-cards-"));
const clone = (v) => structuredClone(v);

const plan = {
  item_id: "luna-owner-lookup",
  workstream_id: "ws-embabel",
  lane: "Embabel",
  outcome: "Luna finds Mike Davis's nine contacts",
  why_now: "Asked which of Mike's contacts emailed in 30 days, Luna looked for Mike among contacts and found nobody.",
  proposed_change: "Change the lookup guidance, not the contacts or their permissions.",
  evidence: [
    { id: "fresh-starts", expected: "Three answers, each from a fresh database", method: "dev-run me-evals", artifact_kind: "run log", what_thomas_sees: "Three run links with their database ids" },
    { id: "blind-names", expected: "At least two answers name exactly the nine", method: "names listed before the expected nine", artifact_kind: "transcript", what_thomas_sees: "The names beside the expected nine" },
  ],
  keep_fixed: ["Contacts and their permissions"],
  ask_first: ["Any spend over the trial budget"],
  required_actions: [],
};
const result = (p = plan) => ({
  item_id: p.item_id,
  approved_plan_ref: offerRef(p),
  candidate_ref: "embabel/worlds@0123abc",
  what_changed: "The guide shows the owner lookup first.",
  verified: [
    { id: "blind-names", status: "fail", observed: "Run 2 named nobody.", artifact_refs: ["https://example.test/runs/2"] },
    { id: "fresh-starts", status: "missing", observed: "All three runs shared one database.", artifact_refs: [] },
  ],
  risk: "Nothing proves it works for a first-time user.",
  not_done: ["Three independent starts"],
  required_actions: [],
  round: 1,
});
const errors = (r, p = plan) => validateResult(r, p).join("\n");

test("valid plan and result pass validation", () => {
  assert.deepEqual(validatePlan(plan), []);
  assert.deepEqual(validateResult(result(), plan), []);
});

test("coverage: a promised evidence id without a row is rejected", () => {
  const r = result(); r.verified.pop();
  assert.match(errors(r), /no row for promised evidence fresh-starts/);
});

test("coverage: a row for evidence the plan never promised is rejected", () => {
  const r = result(); r.verified.push({ id: "bonus", status: "pass", observed: "ok", artifact_refs: ["runs/9"] });
  assert.match(errors(r), /bonus was not promised/);
});

test("coverage: two rows for one promised id are rejected", () => {
  const r = result(); r.verified.push(clone(r.verified[0]));
  assert.match(errors(r), /blind-names is reported twice/);
});

test("coverage: a missing row needs a reason; a pass or fail row needs an artifact ref", () => {
  const r = result(); r.verified[1].observed = " ";
  assert.match(errors(r), /verified\[1\] is missing and needs a reason/);
  const s = result(); s.verified[0].artifact_refs = [];
  assert.match(errors(s), /verified\[0\] is fail and needs at least one artifact ref/);
});

test("offerRef is stable across key order and an omitted default round_limit", () => {
  const reordered = Object.fromEntries(Object.entries(clone(plan)).reverse());
  reordered.evidence = reordered.evidence.map((ev) => Object.fromEntries(Object.entries(ev).reverse()));
  assert.equal(offerRef(reordered), offerRef(plan));
  assert.equal(offerRef({ ...plan, round_limit: 3 }), offerRef(plan));
  assert.match(offerRef(plan), /^[0-9a-f]{64}$/);
});

test("offerRef changes on any material edit, including an artifact ref at the same commit", () => {
  const edits = [
    (p) => { p.outcome += "!"; },
    (p) => { p.evidence[1].what_thomas_sees = "Only a count"; },
    (p) => { p.evidence.reverse(); },
    (p) => { p.keep_fixed = []; },
    (p) => { p.round_limit = 4; },
  ];
  for (const edit of edits) { const p = clone(plan); edit(p); assert.notEqual(offerRef(p), offerRef(plan), edit.toString()); }
  const r = result(), swapped = result();
  swapped.verified[0].artifact_refs = ["https://example.test/runs/2-retaken"];
  assert.equal(swapped.candidate_ref, r.candidate_ref);
  assert.notEqual(offerRef(swapped), offerRef(r));
  const status = result(); status.verified[0].status = "pass";
  assert.notEqual(offerRef(status), offerRef(r));
});

test("snapshot writes the hashed bytes once and refuses different content under the same name", () => {
  const dir = scratch(), file = snapshot(plan, dir);
  assert.equal(path.basename(file), `${offerRef(plan)}.json`);
  const body = readFileSync(file, "utf8");
  assert.equal(createHash("sha256").update(body).digest("hex"), offerRef(plan), "the name is the content's hash");
  assert.deepEqual(JSON.parse(body).card, { ...plan, round_limit: 3 });
  assert.equal(snapshot(clone(plan), dir), file, "the same offer again is a no-op");
  chmodSync(file, 0o644);
  writeFileSync(file, body.replace("nine", "ten"));
  assert.throws(() => snapshot(plan, dir), /refusing to overwrite/);
  assert.match(readFileSync(file, "utf8"), /ten/, "the existing file is left as found");
});

test("text is HTML-escaped and unsafe link schemes are rejected", () => {
  const p = { ...clone(plan), outcome: `<script>alert("x")</script> & 'y'` };
  const html = renderPlan(p);
  assert.doesNotMatch(html, /<script/i);
  assert.match(html, /&#60;script&#62;alert\(&#34;x&#34;\)&#60;\/script&#62; &#38; &#39;y&#39;/);
  for (const ref of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)", "data:text/html,x", "//evil.test/x", "/\\evil.test", 'runs/1" onclick="x']) {
    const r = result(); r.verified[0].artifact_refs = [ref];
    assert.match(errors(r), /unsafe artifact ref/, JSON.stringify(ref));
    assert.throws(() => renderResult(r, plan), /unsafe artifact ref/);
  }
  const ok = result(); ok.verified[0].artifact_refs = ["https://example.test/a?b=1&c=2", "evidence/run-2.log"];
  assert.deepEqual(validateResult(ok, plan), []);
  assert.match(renderResult(ok, plan), /href="https:\/\/example\.test\/a\?b=1&#38;c=2"/);
});

test("a result whose approved_plan_ref is not the plan's offerRef is rejected", () => {
  const edited = { ...clone(plan), proposed_change: "Also change the permissions." };
  assert.match(errors(result(), edited), /approved_plan_ref is not this plan's offerRef/);
  assert.throws(() => renderResult(result(), edited), /approved_plan_ref/);
});

test("a result past the plan's round_limit is rejected", () => {
  assert.deepEqual(validateResult({ ...result(), round: 3 }, plan), []);
  assert.match(errors({ ...result(), round: 4 }), /round 4 exceeds the plan's round_limit 3/);
  const two = { ...clone(plan), round_limit: 2 };
  assert.match(errors({ ...result(two), round: 3 }, two), /round_limit 2/);
});

test("renderers are deterministic, keyed, versioned, and show every row in plan order", () => {
  const html = renderResult(result(), plan);
  assert.equal(renderResult(result(), plan), html);
  assert.match(html, new RegExp(`^<article class="loop-card loop-result" atl-key="result-luna-owner-lookup" atl-ver="${offerRef(result())}">`));
  assert.ok(html.indexOf('atl-key="fresh-starts"') < html.indexOf('atl-key="blind-names"'), "plan order, not result order");
  assert.match(html, /<tr atl-key="fresh-starts" data-status="missing">.*<strong>MISSING<\/strong>.*All three runs shared one database\./);
  assert.match(html, /<tr atl-key="blind-names" data-status="fail">.*<strong>FAIL<\/strong>/);
  assert.match(html, /0 pass · 1 fail · 1 missing/);
  assert.match(renderResult({ ...result(), round: 3 }, plan), /HELD/);
  const planHtml = renderPlan(plan);
  assert.match(planHtml, new RegExp(`atl-key="plan-luna-owner-lookup" atl-ver="${offerRef(plan)}"`));
  assert.match(planHtml, /grants no merge, deploy, send or spend/);
});

test("the CLI prints the card, snapshots it, and refuses an invalid one", () => {
  const dir = scratch(), planFile = path.join(dir, "plan.json"), resultFile = path.join(dir, "result.json");
  writeFileSync(planFile, JSON.stringify(plan)); writeFileSync(resultFile, JSON.stringify(result()));
  const cli = path.join(here, "loop-cards-cli.mjs");
  const out = execFileSync(process.execPath, [cli, "render", "result", resultFile, "--plan", planFile, "--snapshot-dir", path.join(dir, "snap")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(out, `${renderResult(result(), plan)}\n`);
  assert.equal(readFileSync(path.join(dir, "snap", `${offerRef(result())}.json`), "utf8").length > 0, true);
  writeFileSync(resultFile, JSON.stringify({ ...result(), round: 9 }));
  const bad = spawnSync(process.execPath, [cli, "render", "result", resultFile, "--plan", planFile], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /exceeds the plan's round_limit/);
});
