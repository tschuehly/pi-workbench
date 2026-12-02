import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const COLLECT = path.join(path.dirname(fileURLToPath(import.meta.url)), "collect.mjs");
const NOW = "2026-12-03T08:00:00.000Z";
const HEAD = "a".repeat(40);
const GREEN = [
  { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.example/1" },
  { __typename: "StatusContext", context: "lint", state: "SUCCESS", targetUrl: "https://ci.example/2" },
];
const human = (at, login = "alice", extra = {}) => ({ createdAt: at, author: { __typename: "User", login }, ...extra });

function pr({ head = HEAD, draft = false, checks = GREEN, unresolved = 0, comments = [], autoMergeRequest = null } = {}) {
  return {
    view: { headRefOid: head, state: "OPEN", isDraft: draft, mergeStateStatus: "CLEAN", reviewDecision: "", url: "https://github.com/o/r/pull/1", statusCheckRollup: checks, autoMergeRequest },
    threads: {
      reviewThreads: { pageInfo: { hasNextPage: false }, nodes: Array.from({ length: unresolved }, () => ({ isResolved: false, comments: { nodes: [] } })) },
      comments: { nodes: comments }, reviews: { nodes: [] },
    },
  };
}
const plan = { item_id: "item-1", evidence: [{ id: "e1" }, { id: "e2" }] };
const result = (overrides = {}) => ({ item_id: "item-1", approved_plan_ref: "plan-v1", candidate_ref: HEAD, verified: [{ id: "e1", status: "pass" }, { id: "e2", status: "pass" }], ...overrides });

/** A fixture world: workstream events, Worker status files, gh answers, cards and the enrollment, all editable between runs. */
function world({ gh = { "o/r#1": pr() }, events = [{ sequence: 1, workstreamId: "ws-x", revision: 1, records: [{ type: "workstream.created" }] }], workers = {}, cards = { plan, result: result() }, enroll } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "cockpit-brief-"));
  roots.push(root);
  const fixture = path.join(root, "fixture");
  mkdirSync(path.join(fixture, "workers"), { recursive: true });
  const w = {
    root, fixture, out: path.join(root, "served", "brief.json"), state: path.join(root, "state"), enroll: path.join(root, "enroll.json"),
    set: (name, value) => writeFileSync(path.join(fixture, name), JSON.stringify(value)),
    worker: (id, body) => writeFileSync(path.join(fixture, "workers", `${id}.json`), JSON.stringify(body)),
    card: (name, value) => writeFileSync(path.join(root, name), typeof value === "string" ? value : JSON.stringify(value)),
    run: (...extra) => spawnSync(process.execPath, [COLLECT, "--fixture", fixture, "--out", w.out, "--state", w.state, "--enroll", w.enroll, "--now", NOW, ...extra], { encoding: "utf8" }),
    brief: () => JSON.parse(readFileSync(w.out, "utf8")),
    item: (lane = "embabel", id = "item-1") => w.brief().lanes[lane].items.find((item) => item.item_id === id),
  };
  w.set("gh.json", gh);
  w.set("workstreams.json", { events });
  for (const [id, body] of Object.entries(workers)) w.worker(id, body);
  if (cards.plan) w.card("plan.json", cards.plan);
  if (cards.result) w.card("result.json", cards.result);
  writeFileSync(w.enroll, JSON.stringify(enroll ?? [{ repo: "o/r", number: 1, item_id: "item-1", lane: "embabel", workstream_id: "ws-x", ...(cards.plan ? { plan_ref: "plan.json" } : {}), ...(cards.result ? { result_ref: "result.json" } : {}) }]));
  return w;
}
const roots = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
const ok = (run) => assert.equal(run.status, 0, `collect failed: ${run.stderr}`);
const byId = (brief) => JSON.stringify(brief.lanes);

test("ready for judgment only with a passing Result for the current head and a green PR", () => {
  const w = world();
  ok(w.run());
  assert.equal(w.item().assessment, "Ready for judgment when checked");
  assert.equal(w.item().checkedAt, w.brief().generatedAt);
  assert.equal(w.item().needs_thomas, true);
});

test("an armed automatic merge holds even when everything is green; an unread auto-merge state is Unknown", () => {
  const armed = world({ gh: { "o/r#1": pr({ autoMergeRequest: { enabledAt: "2026-12-02T20:00:00Z", mergeMethod: "SQUASH" } }) } });
  ok(armed.run());
  assert.equal(armed.item().assessment, "Hold when checked");
  assert.equal(armed.item().why, "automatic merge is armed: it could land without Thomas's verdict");
  assert.equal(armed.item().needs_thomas, false);
  const view = pr().view;
  delete view.autoMergeRequest;
  const unread = world({ gh: { "o/r#1": { ...pr(), view } } });
  ok(unread.run());
  assert.equal(unread.item().assessment, "Unknown when checked");
  assert.match(unread.item().why, /automatic merge state not read/);
});

test("green PR with no Result card is Unknown, not Ready", () => {
  const w = world({ cards: {} });
  ok(w.run());
  assert.equal(w.item().assessment, "Unknown when checked");
  assert.match(w.item().why, /no Plan joined; no Result joined/);
  assert.equal(w.item().needs_thomas, false);
});

test("hold on an unresolved review thread even when CI is green and every evidence row passes", () => {
  const w = world({ gh: { "o/r#1": pr({ unresolved: 1 }) } });
  ok(w.run());
  assert.equal(w.item().assessment, "Hold when checked");
  assert.match(w.item().why, /^1 unresolved review thread/);
});

test("hold plus the gap on a failing or missing evidence row, and on a draft", () => {
  const w = world({ cards: { plan, result: result({ verified: [{ id: "e1", status: "fail" }] }) }, gh: { "o/r#1": pr({ draft: true, checks: [] }) } });
  ok(w.run());
  assert.equal(w.item().assessment, "Hold when checked");
  assert.match(w.item().why, /draft; evidence e1: fail; evidence e2: missing \(no Result row\)\. Gaps: no checks reported/);
});

test("unknown on a skipped check or no checks at all", () => {
  const skipped = world({ gh: { "o/r#1": pr({ checks: [...GREEN, { __typename: "CheckRun", name: "e2e", status: "COMPLETED", conclusion: "SKIPPED" }] }) } });
  ok(skipped.run());
  assert.equal(skipped.item().assessment, "Unknown when checked");
  assert.match(skipped.item().why, /1 check\(s\) skipped/);
  const absent = world({ gh: { "o/r#1": pr({ checks: [] }) } });
  ok(absent.run());
  assert.equal(absent.item().assessment, "Unknown when checked");
  assert.match(absent.item().why, /no checks reported/);
});

test("unknown when a card is unreadable", () => {
  const w = world();
  w.card("result.json", "{not json");
  ok(w.run());
  assert.equal(w.item().assessment, "Unknown when checked");
  assert.match(w.item().why, /Result card unreadable/);
  assert.equal(w.brief().coverage.cards.ok, false);
});

test("unknown when gh fails, never zero findings", () => {
  const w = world({ gh: { "o/r#1": { error: "HTTP 502: Bad Gateway" } } });
  ok(w.run());
  const item = w.item();
  assert.equal(item.assessment, "Unknown when checked");
  assert.match(item.why, /GitHub not read: review threads and checks not checked/);
  assert.doesNotMatch(item.why, /\b0 unresolved/);
  assert.deepEqual({ ok: w.brief().coverage.github.ok, lastOk: w.brief().coverage.github.lastOk }, { ok: false, lastOk: null });
  assert.match(w.brief().coverage.github.error, /HTTP 502/);
});

test("a head change makes the evidence stale: flagged, recorded, and Unknown", () => {
  const w = world();
  ok(w.run());
  assert.equal(w.item().evidence_may_be_stale, false);
  w.set("gh.json", { "o/r#1": pr({ head: "b".repeat(40) }) });
  ok(w.run());
  const item = w.item();
  assert.equal(item.evidence_may_be_stale, true);
  assert.equal(item.assessment, "Unknown when checked");
  assert.match(item.why, /stale head: Result checked aaaaaaa, PR head is bbbbbbb/);
  assert.ok(item.what_changed.some((line) => line.endsWith("head aaaaaaa → bbbbbbb: evidence may be stale")));
});

test("cursor advances and a rerun adds no duplicate changes", () => {
  const w = world({ workers: { "wkr-1": { state: "working", line: "starting", updated: "2026-12-03T07:50:00.000Z" } } });
  ok(w.run()); // baseline
  assert.equal(JSON.parse(readFileSync(path.join(w.state, "cursors.json"), "utf8")).workstreams.after, 1);
  w.set("workstreams.json", { events: [
    { sequence: 1, workstreamId: "ws-x", revision: 1, records: [{ type: "workstream.created" }] },
    { sequence: 2, workstreamId: "ws-x", revision: 2, records: [{ type: "checkpoint.recorded" }], recordedAt: "2026-12-03T07:55:00.000Z" },
    { sequence: 3, workstreamId: "ws-other", revision: 5, records: [{ type: "session.associated" }, { type: "title.set" }] },
  ] });
  w.worker("wkr-1", { state: "done", line: "finished", updated: "2026-12-03T07:58:00.000Z" });
  ok(w.run());
  const first = w.brief();
  assert.equal(JSON.parse(readFileSync(path.join(w.state, "cursors.json"), "utf8")).workstreams.after, 3);
  assert.equal(first.unassigned_activity_count, 3); // two unjoined records + one Worker change
  assert.deepEqual(w.item().what_changed.filter((line) => line.includes("workstream ws-x")), ["2026-12-03T07:55:00.000Z workstream ws-x: checkpoint.recorded (rev 2)"]);
  assert.deepEqual(w.item("workers", "wkr-1").what_changed, ["2026-12-03T07:58:00.000Z working → done: finished"]);
  ok(w.run());
  assert.equal(byId(w.brief()), byId(first));
  assert.equal(w.brief().unassigned_activity_count, 3);
});

test("replay across a restart that lost the cursors: two reruns add no duplicate changes and never clear them", () => {
  const w = world({ workers: { "wkr-1": { state: "working", line: "starting", updated: "2026-12-03T07:50:00.000Z" } } });
  ok(w.run());
  const saved = readFileSync(path.join(w.state, "cursors.json"));
  w.set("workstreams.json", { events: [
    { sequence: 1, workstreamId: "ws-x", revision: 1, records: [{ type: "workstream.created" }] },
    { sequence: 2, workstreamId: "ws-other", revision: 3, records: [{ type: "title.set" }] },
  ] });
  w.worker("wkr-1", { state: "done", line: "finished", updated: "2026-12-03T07:58:00.000Z" });
  w.set("gh.json", { "o/r#1": pr({ head: "c".repeat(40) }) });
  ok(w.run());
  const expected = byId(w.brief());
  writeFileSync(path.join(w.state, "cursors.json"), saved); // the pass died after publishing, before saving cursors
  ok(w.run());
  assert.equal(byId(w.brief()), expected);
  ok(w.run());
  assert.equal(byId(w.brief()), expected);
  assert.equal(w.brief().unassigned_activity_count, 2);
  assert.equal(w.item().what_changed.filter((line) => line.includes("head aaaaaaa → ccccccc")).length, 1);
});

test("possibly stale Worker: working with no update for more than 2 h", () => {
  const w = world({ workers: {
    "wkr-old": { state: "working", line: "busy", updated: "2026-12-03T05:30:00.000Z" },
    "wkr-new": { state: "working", line: "busy", updated: "2026-12-03T07:30:00.000Z" },
  } });
  ok(w.run());
  const items = w.brief().lanes.workers?.items ?? [];
  assert.deepEqual(items.map((item) => item.item_id), ["wkr-old"]);
  assert.equal(items[0].assessment, "Unknown when checked");
  assert.match(items[0].why, /^possibly stale: reports working but no update for 2\.5 h/);
});

test("the brief is replaced atomically: a new file, never a partial one", () => {
  const w = world();
  mkdirSync(path.dirname(w.out), { recursive: true });
  writeFileSync(w.out, "old brief");
  const before = statSync(w.out).ino;
  ok(w.run());
  assert.notEqual(statSync(w.out).ino, before, "the brief must be renamed into place, not rewritten in place");
  assert.equal(w.brief().generatedAt, NOW);
  assert.deepEqual(readdirSync(path.dirname(w.out)), ["brief.json"]);
});

test("the lock prevents an overlapping pass", () => {
  const w = world();
  mkdirSync(w.state, { recursive: true });
  writeFileSync(path.join(w.state, "collect.lock"), String(process.pid)); // a live holder
  const blocked = w.run();
  assert.equal(blocked.status, 75);
  assert.equal(existsSync(w.out), false);
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
  writeFileSync(path.join(w.state, "collect.lock"), dead); // a crashed holder
  ok(w.run());
  assert.equal(existsSync(path.join(w.state, "collect.lock")), false);
});

test("no comment bodies, payloads or prompts reach the brief or the cursors", () => {
  const w = world({ gh: { "o/r#1": pr({ comments: [human("2026-12-02T10:00:00Z", "alice", { body: "SECRET-BODY-1" })] }) } });
  ok(w.run());
  w.set("gh.json", { "o/r#1": pr({ comments: [
    human("2026-12-02T10:00:00Z", "alice", { body: "SECRET-BODY-1" }),
    human("2026-12-03T07:00:00Z", "bob", { body: "SECRET-BODY-2" }),
    { createdAt: "2026-12-03T07:10:00Z", author: { __typename: "Bot", login: "copilot" }, body: "SECRET-BODY-3" },
  ] }) });
  w.set("workstreams.json", { events: [
    { sequence: 1, workstreamId: "ws-x", revision: 1, records: [{ type: "workstream.created" }] },
    { sequence: 2, workstreamId: "ws-x", revision: 2, records: [{ type: "checkpoint.recorded", payload: { nextSessionPrompt: "SECRET-PROMPT" } }] },
  ] });
  ok(w.run());
  assert.ok(w.item().what_changed.some((line) => line.includes("1 new human comment(s) by bob")));
  for (const file of [w.out, path.join(w.state, "cursors.json")]) assert.doesNotMatch(readFileSync(file, "utf8"), /SECRET-/);
});

test("enrollment is validated at the boundary", () => {
  const w = world({ enroll: [{ repo: "o/r; rm -rf ~", number: 1, item_id: "x", lane: "l" }] });
  const run = w.run();
  assert.equal(run.status, 1);
  assert.match(run.stderr, /enrollment entry 0 needs/);
});

