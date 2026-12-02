import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import * as loopCards from "./loop-cards.mjs";
import { artifactRef, checkArtifacts, CHOICES, offerRef, renderPlan, renderResult, snapshot, validatePlan, validateResult } from "./loop-cards.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const roots = [];
const servers = [];
after(() => {
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
/** A static HTTP server rooted at `root`, like the Atelier host serving a Page's folder: it follows symlinks and
 *  serves nothing whose real path is outside the real root (host.ts `inside`). */
async function serve(root) {
  const realRoot = realpathSync(root);
  const server = createServer((req, res) => {
    try {
      const real = realpathSync(path.resolve(realRoot, `.${decodeURIComponent(new URL(req.url, "http://x").pathname)}`));
      if (!real.startsWith(realRoot + path.sep)) throw new Error("outside");
      res.end(readFileSync(real));
    } catch { res.writeHead(404).end(); }
  });
  servers.push(server);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}/`;
}
const scratch = () => { const root = mkdtempSync(path.join(process.env.PI_TMP ?? tmpdir(), "loop-cards-")); roots.push(root); return root; };
const clone = (v) => structuredClone(v);

const plan = {
  item_id: "luna-owner-lookup",
  workstream_id: "ws-embabel",
  lane: "Embabel",
  outcome: "Luna finds Mike Davis's nine contacts",
  why_now: "Asked which of Mike's contacts emailed in 30 days, Luna looked for Mike among contacts and found nobody.",
  proposed_change: "Change the lookup guidance, not the contacts or their permissions.",
  evidence: [
    { id: "fresh-starts", expected: "Three answers, each from a fresh database", method: "dev-run me-evals", artifact_kind: "run log", what_thomas_sees: "Show me three runs starting on empty databases; I will judge whether their ids differ." },
    { id: "blind-names", expected: "At least two answers name exactly the nine", method: "names listed before the expected nine", artifact_kind: "transcript", what_thomas_sees: "Show me the names each run gave beside the expected nine; I will judge whether two runs match exactly." },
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
    { id: "blind-names", status: "fail", observed: "Run 2 named nobody.", artifact_refs: ["https://example.test/runs/2"], produced_by: { kind: "ci", url: "https://example.test/actions/2" } },
    { id: "fresh-starts", status: "missing", observed: "All three runs shared one database.", artifact_refs: [], produced_by: { kind: "self-reported" } },
  ],
  risk: "Nothing proves it works for a first-time user.",
  not_done: ["Three independent starts"],
  required_actions: [],
  round: 1,
});
const errors = (r, p = plan) => validateResult(r, p).join("\n");
const allPass = (p = plan, by = { kind: "vm-clean", revision: "embabel/worlds@0123abc" }) => ({
  ...result(p),
  verified: p.evidence.map((ev) => ({ id: ev.id, status: "pass", observed: "As promised.", artifact_refs: [`https://example.test/${ev.id}`], produced_by: by })),
});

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
    (p) => { p.evidence[1].what_thomas_sees = "Show me only a count; I will judge it."; },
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
  const ok = result(); ok.verified[0].artifact_refs = ["https://example.test/a?b=1&c=2", `evidence/run-2.log#sha256=${"a".repeat(64)}`];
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
  assert.match(html, /<strong>Held: 1 of 2 promised evidence missing\.<\/strong> 0 pass · 1 fail · 1 missing · round 1 of 3/);
  assert.match(html, /<td>Show me the names each run gave beside the expected nine; I will judge whether two runs match exactly\.<\/td><td><strong>FAIL/, "the promise sits beside the observed result");
  const lastRound = { ...result(), round: 3 };
  lastRound.verified[1] = { ...lastRound.verified[1], status: "pass", artifact_refs: ["https://example.test/db"], produced_by: { kind: "self-reported" } };
  assert.match(renderResult(lastRound, plan), /Held: the last of 3 fix rounds is used and 1 of 2 promised evidence failed\./);
  assert.doesNotMatch(renderResult({ ...lastRound, round: 2 }, plan), /Held/);
  const planHtml = renderPlan(plan);
  assert.match(planHtml, new RegExp(`atl-key="plan-luna-owner-lookup" atl-ver="${offerRef(plan)}"`));
  assert.match(planHtml, /grants no merge, deploy, send or spend/);
});

test("a result with every promised evidence missing is valid and renders as a held Result with its reasons", () => {
  const r = result();
  r.verified = plan.evidence.map((ev) => ({ id: ev.id, status: "missing", observed: `No run for ${ev.id}: the VM quota was spent.`, artifact_refs: [], produced_by: { kind: "self-reported" } }));
  assert.deepEqual(validateResult(r, plan), []);
  const html = renderResult(r, plan);
  assert.match(html, /Held: 2 of 2 promised evidence missing\./);
  for (const ev of plan.evidence) assert.match(html, new RegExp(`<tr atl-key="${ev.id}" data-status="missing">.*No run for ${ev.id}: the VM quota was spent\\.`));
});

test("trial: a result approved against plan A is rejected against its rewrite B, and both snapshots survive", () => {
  const dir = scratch(), a = clone(plan), b = { ...clone(plan), proposed_change: "Rewrite the contacts table instead." };
  const fileA = snapshot(a, dir), fileB = snapshot(b, dir), bodyA = readFileSync(fileA, "utf8");
  const r = result(a);
  assert.deepEqual(validateResult(r, a), []);
  assert.match(errors(r, b), /approved_plan_ref is not this plan's offerRef/);
  assert.throws(() => renderResult(r, b), /approved_plan_ref/);
  assert.notEqual(fileA, fileB);
  assert.equal(readFileSync(fileA, "utf8"), bodyA);
  assert.equal(JSON.parse(readFileSync(fileA, "utf8")).card.proposed_change, a.proposed_change);
  assert.equal(JSON.parse(readFileSync(fileB, "utf8")).card.proposed_change, b.proposed_change);
});

test("a local artifact ref carries its bytes' sha256: replaced bytes at the same commit change offerRef", () => {
  const dir = scratch(), shot = path.join(dir, "after.png");
  writeFileSync(shot, "first screenshot");
  const before = result(); before.verified[0].artifact_refs = [artifactRef(shot, "after.png")];
  assert.match(before.verified[0].artifact_refs[0], /^after\.png#sha256=[0-9a-f]{64}$/);
  assert.deepEqual(validateResult(before, plan), []);
  assert.deepEqual(checkArtifacts(before, dir), []);
  writeFileSync(shot, "retaken screenshot");
  assert.match(checkArtifacts(before, dir).join("\n"), /after\.png#sha256=.* changed/, "a stale hash is caught");
  const after = result(); after.verified[0].artifact_refs = [artifactRef(shot, "after.png")];
  assert.equal(after.candidate_ref, before.candidate_ref);
  assert.notEqual(offerRef(after), offerRef(before));
  const bare = result(); bare.verified[0].artifact_refs = ["after.png"];
  assert.match(errors(bare), /local artifact ref "after\.png" without #sha256=/);
});

test("offerRef covers the choice meanings", () => {
  const ref = offerRef(result()), meaning = CHOICES.result[0].meaning;
  try {
    CHOICES.result[0].meaning = "Merges and deploys.";
    assert.notEqual(offerRef(result()), ref);
  } finally { CHOICES.result[0].meaning = meaning; }
  assert.equal(offerRef(result()), ref);
  assert.match(renderResult(result(), plan), /Ready \(judgment only, no merge\).*Revise.*Not enough evidence/s);
  assert.match(renderPlan(plan), /Approve this build.*Defer.*Decline.*reply or add a note/s);
});

test("what_thomas_sees is one sentence", () => {
  const p = clone(plan); p.evidence[0].what_thomas_sees = "Show me three runs. Then I judge.";
  assert.match(validatePlan(p).join("\n"), /what_thomas_sees must be one sentence/);
});

test("produced_by: ci needs a url, vm-clean a revision; self-reported proof is labelled; another revision is not a pass", () => {
  for (const [by, message] of [
    [undefined, /produced_by\.kind must be ci, vm-clean or self-reported/],
    [{ kind: "ci" }, /ci needs the run's http\(s\) url/],
    [{ kind: "ci", url: "javascript:alert(1)" }, /ci needs the run's http\(s\) url/],
    [{ kind: "vm-clean" }, /vm-clean needs the revision it ran on/],
    [{ kind: "self-reported", url: "https://example.test" }, /produced_by has unknown field url/],
  ]) {
    const r = result(); r.verified[0].produced_by = by;
    assert.match(errors(r), message, JSON.stringify(by));
  }
  assert.match(renderResult(allPass(plan, { kind: "vm-clean", revision: "embabel/worlds@0123abc" }), plan), /<strong>Ready for judgment\.<\/strong> 2 pass/);
  assert.match(renderResult(allPass(plan, { kind: "self-reported" }), plan), /<strong>self-reported by the builder<\/strong>/);
  const old = allPass(plan, { kind: "vm-clean", revision: "embabel/worlds@fedcba9" });
  const html = renderResult(old, plan);
  assert.match(html, /<strong>Held: 2 of 2 promised evidence ran on a different revision\.<\/strong> 0 pass · 0 fail · 0 missing · 2 on a different revision/);
  assert.match(html, /<strong>PASS<\/strong> \(not counted: ran on a different revision\).*clean VM at <code>embabel\/worlds@fedcba9<\/code> · <strong>ran on a different revision<\/strong>/);
  assert.doesNotMatch(html, /Ready for judgment/);
});

test("requires_clean_review: Ready for judgment only with a review at candidate_ref and no open findings", () => {
  const strict = { ...clone(plan), requires_clean_review: true }, head = "embabel/worlds@0123abc";
  const assess = (reviews) => renderResult({ ...allPass(strict), ...(reviews && { reviews }) }, strict);
  const HELD = /<strong>Held: no clean independent review at this head\.<\/strong>/;
  for (const reviews of [undefined, [], [{ reviewer: "Sol", head: "embabel/worlds@fedcba9", open_findings: 0 }], [{ reviewer: "Sol", head, open_findings: 1 }],
    [{ reviewer: "Sol", head, open_findings: 0 }, { reviewer: "Ember", head, open_findings: 2 }]]) {
    const html = assess(reviews);
    assert.match(html, HELD, JSON.stringify(reviews));
    assert.doesNotMatch(html, /Ready for judgment/, JSON.stringify(reviews));
  }
  const clean = assess([{ reviewer: "Sol", head: "embabel/worlds@fedcba9", open_findings: 3 }, { reviewer: "Sol", head, open_findings: 0 }]);
  assert.match(clean, /<strong>Ready for judgment\.<\/strong>/);
  assert.match(clean, /Sol at embabel\/worlds@0123abc: 0 open findings/);
  assert.match(renderResult(allPass(), plan), /Ready for judgment/, "a plan without the flag needs no review");
  assert.match(validatePlan({ ...clone(plan), requires_clean_review: "yes" }).join("\n"), /requires_clean_review must be true or false/);
  assert.match(errors({ ...allPass(strict), reviews: [{ reviewer: "Sol", head }] }, strict), /needs reviewer, head and open_findings/);
});

test("the CLI prints the card, snapshots it, and refuses an invalid one", () => {
  const dir = scratch(), planFile = path.join(dir, "plan.json"), resultFile = path.join(dir, "result.json");
  writeFileSync(planFile, JSON.stringify(plan)); writeFileSync(resultFile, JSON.stringify(result()));
  const cli = path.join(here, "loop-cards-cli.mjs");
  const out = execFileSync(process.execPath, [cli, "render", "result", resultFile, "--plan", planFile, "--snapshot-dir", path.join(dir, "snap"), "--page-dir", dir], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(out, `${renderResult(result(), plan)}\n`);
  assert.equal(readFileSync(path.join(dir, "snap", `${offerRef(result())}.json`), "utf8").length > 0, true);
  writeFileSync(resultFile, JSON.stringify({ ...result(), round: 9 }));
  const bad = spawnSync(process.execPath, [cli, "render", "result", resultFile, "--plan", planFile], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /exceeds the plan's round_limit/);
});

test("review 1: the CLI checks local proof bytes by default and --snapshot-dir keeps the hashed bytes", () => {
  const dir = scratch(), planFile = path.join(dir, "plan.json"), resultFile = path.join(dir, "result.json"), snap = path.join(dir, "snap");
  const cli = path.join(here, "loop-cards-cli.mjs"), shot = path.join(dir, "shot.png");
  writeFileSync(shot, "v1");
  const ref = execFileSync(process.execPath, [cli, "ref", "shot.png"], { cwd: dir, encoding: "utf8" }).trim();
  assert.equal(ref, artifactRef(shot, "shot.png"));
  const r = allPass(); r.verified[0].artifact_refs = [ref];
  writeFileSync(planFile, JSON.stringify(plan)); writeFileSync(resultFile, JSON.stringify(r));
  const ok = spawnSync(process.execPath, [cli, "render", "result", resultFile, "--plan", planFile, "--snapshot-dir", snap, "--page-dir", dir], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  const copy = path.join(snap, `${ref.split("#sha256=")[1]}.png`);
  assert.equal(readFileSync(copy, "utf8"), "v1", "the approved proof's bytes are kept beside the card snapshot");
  writeFileSync(shot, "v2"); // the reviewer's scenario: the proof is replaced, rendered with no --artifact-dir
  const stale = spawnSync(process.execPath, [cli, "render", "result", resultFile, "--plan", planFile], { encoding: "utf8" });
  assert.notEqual(stale.status, 0);
  assert.equal(stale.stdout, "");
  assert.match(stale.stderr, /shot\.png#sha256=.* changed/);
  assert.equal(readFileSync(copy, "utf8"), "v1", "the kept copy survives the replacement");
  const elsewhere = scratch(); writeFileSync(path.join(elsewhere, "shot.png"), "v1");
  assert.equal(spawnSync(process.execPath, [cli, "render", "result", resultFile, "--plan", planFile, "--artifact-dir", elsewhere]).status, 0, "--artifact-dir overrides the card's folder");
});

test("review 2: reordering verified rows, which the renderer does not show, keeps offerRef", () => {
  const r = result(), swapped = { ...result(), verified: [...result().verified].reverse() };
  assert.equal(renderResult(swapped, plan).replace(/atl-ver="[0-9a-f]+"/, ""), renderResult(r, plan).replace(/atl-ver="[0-9a-f]+"/, ""));
  assert.equal(offerRef(swapped), offerRef(r));
});

test("review 3: askFor binds the Decision to the card's own Key and offers exactly its choices", () => {
  const ask = loopCards.askFor(plan);
  assert.equal(ask.key, "plan-luna-owner-lookup");
  assert.equal(ask.material, ask.key);
  assert.match(renderPlan(plan), new RegExp(`atl-key="${ask.key}" atl-ver="${offerRef(plan)}"`));
  assert.deepEqual(ask.options, CHOICES.plan.map((c) => ({ label: c.label, consequence: c.meaning })));
  const nested = loopCards.askFor(result(), "worker-luna", plan);
  assert.equal(nested.key, "worker-luna/result-luna-owner-lookup");
  assert.equal(nested.material, nested.key);
  assert.deepEqual(nested.options.map((o) => o.label), CHOICES.result.map((c) => c.label));
  assert.ok(nested.id && nested.question, "id and question are set");
});

test("re-review 1/3: the card's proof link, opened over HTTP from the Page, serves the kept v1 copy", async () => {
  const pageDir = scratch(), work = scratch(), snap = path.join(pageDir, "snapshots");
  const planFile = path.join(work, "plan.json"), resultFile = path.join(work, "result.json"), shot = path.join(work, "shot.png");
  const cli = path.join(here, "loop-cards-cli.mjs");
  writeFileSync(shot, "v1");
  const r = allPass(); r.verified[0].artifact_refs = [artifactRef(shot, "shot.png")];
  writeFileSync(planFile, JSON.stringify(plan)); writeFileSync(resultFile, JSON.stringify(r));
  const render = (...extra) => spawnSync(process.execPath, [cli, "render", "result", resultFile, "--plan", planFile, ...extra], { encoding: "utf8" });
  const out = render("--snapshot-dir", snap, "--page-dir", pageDir);
  assert.equal(out.status, 0, out.stderr);
  const hrefs = [...out.stdout.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&#(\d+);/g, (_, c) => String.fromCharCode(c)));
  const href = hrefs.find((h) => h.endsWith(r.verified[0].artifact_refs[0].split("#")[1]));
  assert.ok(href, `a link carries the proof's sha256: ${hrefs}`);
  writeFileSync(path.join(pageDir, "page.html"), out.stdout);
  const page = new URL("page.html", await serve(pageDir));
  writeFileSync(shot, "v2"); // the original is replaced after approval
  const res = await fetch(new URL(href, page));
  assert.equal(res.status, 200, `${href} resolves from the Page to ${new URL(href, page)}`);
  assert.equal(await res.text(), "v1", "the link still opens the approved bytes");
  writeFileSync(shot, "v1");
  const bare = render("--snapshot-dir", snap);
  assert.equal(bare.status, 1, "a kept-copy link needs to know the Page's folder");
  assert.equal(bare.stdout, "");
  assert.match(bare.stderr, /a result with --snapshot-dir needs --page-dir/);
  const outside = render("--snapshot-dir", path.join(work, "snap"), "--page-dir", pageDir);
  assert.equal(outside.status, 1, "a kept copy outside the Page's folder cannot be served");
  assert.match(outside.stderr, /not inside --page-dir/);
});

/** A plan and a result whose proof shot.png is v1, in a work folder outside any Page folder. */
function cardsWithShot() {
  const work = scratch(), planFile = path.join(work, "plan.json"), resultFile = path.join(work, "result.json"), shot = path.join(work, "shot.png");
  writeFileSync(shot, "v1");
  const r = allPass(); r.verified[0].artifact_refs = [artifactRef(shot, "shot.png")];
  writeFileSync(planFile, JSON.stringify(plan)); writeFileSync(resultFile, JSON.stringify(r));
  const cli = path.join(here, "loop-cards-cli.mjs");
  const render = (kind, ...extra) => spawnSync(process.execPath, [cli, "render", kind, kind === "plan" ? planFile : resultFile, ...(kind === "plan" ? [] : ["--plan", planFile]), ...extra], { encoding: "utf8" });
  return { work, shot, render, hash: r.verified[0].artifact_refs[0].split("#")[1] };
}
const proofHref = (html, hash) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&#(\d+);/g, (_, c) => String.fromCharCode(c))).find((h) => h.endsWith(hash));

test("round 4/1: containment follows symlinks the way the Atelier host does", async () => {
  const { shot, render, hash } = cardsWithShot();
  // A snapshot folder inside the Page folder that is a symlink to a folder outside it: the host would 404 its links.
  const pageDir = scratch(), outside = scratch(); symlinkSync(outside, path.join(pageDir, "snapshots"));
  for (const kind of ["result", "plan"]) {
    const out = render(kind, "--snapshot-dir", path.join(pageDir, "snapshots"), "--page-dir", pageDir);
    assert.equal(out.status, 1, `${kind}: a snapshot dir whose real path is outside the Page folder is refused`);
    assert.equal(out.stdout, "");
    assert.match(out.stderr, /not inside --page-dir/);
  }
  assert.deepEqual(readdirSync(outside), [], "nothing is written through the symlink");
  // A symlinked Page folder, and a snapshot path reached through a symlink but really inside the Page: both served.
  const realPage = scratch(), linkPage = path.join(scratch(), "page-link"); symlinkSync(realPage, linkPage);
  mkdirSync(path.join(realPage, "kept")); const alias = path.join(scratch(), "kept-alias"); symlinkSync(path.join(realPage, "kept"), alias);
  for (const [snap, pageDir] of [[path.join(linkPage, "snapshots"), linkPage], [alias, realPage]]) {
    writeFileSync(shot, "v1");
    const out = render("result", "--snapshot-dir", snap, "--page-dir", pageDir);
    assert.equal(out.status, 0, out.stderr);
    const href = proofHref(out.stdout, hash), page = new URL("page.html", await serve(realPage));
    writeFileSync(shot, "v2");
    const res = await fetch(new URL(href, page));
    assert.equal(res.status, 200, `${snap}: ${href} resolves from the Page to ${new URL(href, page)}`);
    assert.equal(await res.text(), "v1");
  }
});

test("round 5: an existing kept copy or card snapshot that is a symlink is refused, even with matching bytes", () => {
  const { render, hash: fragment } = cardsWithShot(), hash = fragment.replace("sha256=", "");
  const pageDir = scratch(), snap = path.join(pageDir, "snapshots"), outside = scratch();
  // Sol's case: <sha256>.png already in the snapshot dir, a symlink to a file outside the Page with the same bytes.
  mkdirSync(snap); writeFileSync(path.join(outside, "shot.png"), "v1"); symlinkSync(path.join(outside, "shot.png"), path.join(snap, `${hash}.png`));
  const out = render("result", "--snapshot-dir", snap, "--page-dir", pageDir);
  assert.equal(out.status, 1, "the host would 404 a link to it");
  assert.equal(out.stdout, "");
  assert.match(out.stderr, /not a regular file/);
  assert.deepEqual(readdirSync(snap), [`${hash}.png`], "nothing else is written");
  // The same for a card snapshot: <offerRef>.json a symlink to an outside file holding the exact snapshot bytes.
  const real = snapshot(plan, outside), dir = scratch(); symlinkSync(real, path.join(dir, path.basename(real)));
  assert.throws(() => snapshot(plan, dir), /not a regular file/);
  // A directory under the snapshot's name is refused the same way.
  const dir2 = scratch(); mkdirSync(path.join(dir2, `${offerRef(plan)}.json`));
  assert.throws(() => snapshot(plan, dir2), /not a regular file/);
});

test("round 4/2: one command shape renders both kinds: a Plan accepts --page-dir and gets the same check", () => {
  const { render } = cardsWithShot(), pageDir = scratch();
  const out = render("plan", "--snapshot-dir", path.join(pageDir, "snapshots"), "--page-dir", pageDir);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, `${renderPlan(plan)}\n`);
  assert.deepEqual(readdirSync(path.join(pageDir, "snapshots")), [`${offerRef(plan)}.json`]);
  const outside = render("plan", "--snapshot-dir", path.join(scratch(), "snap"), "--page-dir", pageDir);
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /not inside --page-dir/);
  assert.equal(render("plan", "--page-dir", pageDir).status, 1, "--page-dir without --snapshot-dir is still a usage error");
});

test("re-review 2: each Decision names its card's subject, so two plans never ask the same question", () => {
  const other = { ...clone(plan), item_id: "photoquest-131", lane: "PhotoQuest", outcome: "bring the fixes up to date" };
  const a = loopCards.askFor(plan), b = loopCards.askFor(other);
  assert.notEqual(a.question, b.question);
  assert.match(a.question, /^Approve the plan for Embabel luna-owner-lookup: Luna finds Mike Davis's nine contacts\?$/);
  assert.match(b.question, /^Approve the plan for PhotoQuest photoquest-131: bring the fixes up to date\?$/);
  assert.equal(loopCards.askFor(result(), "", plan).question, "Your judgment on the result for Embabel luna-owner-lookup: Luna finds Mike Davis's nine contacts?");
  assert.throws(() => loopCards.askFor(result()), /needs the approved plan/);
});

test("review 4: a missing row also needs produced_by", () => {
  const r = result(); delete r.verified[1].produced_by;
  assert.match(errors(r), /verified\[1\]\.produced_by\.kind must be ci, vm-clean or self-reported/);
});

test("review 5: a snapshot write interrupted midway leaves nothing that blocks the next one", () => {
  const dir = scratch(), file = path.join(dir, `${offerRef(plan)}.json`);
  // A file-size limit kills (or fails) the writer partway through the ~2 KB payload: an interrupted write.
  const child = spawnSync("/bin/sh", ["-c", `ulimit -f 1; exec "${process.execPath}" --input-type=module -e 'import { snapshot } from ${JSON.stringify(path.join(here, "loop-cards.mjs"))}; snapshot(JSON.parse(process.argv[1]), process.argv[2]);' '${JSON.stringify(plan).replace(/'/g, "'\\''")}' '${dir}'`], { encoding: "utf8" });
  assert.notEqual(child.status, 0, "the interrupted writer did not finish");
  writeFileSync(path.join(dir, `${offerRef(plan)}.json.12345.leftover.tmp`), "{\"sch"); // and a stray partial temp file
  assert.equal(snapshot(plan, dir), file);
  assert.equal(createHash("sha256").update(readFileSync(file)).digest("hex"), offerRef(plan));
});
