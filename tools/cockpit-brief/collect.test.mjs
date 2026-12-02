import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { offerRef, renderPlan, renderResult, snapshot } from "../../extensions/atelier/loop-cards.mjs";

const COLLECT = path.join(path.dirname(fileURLToPath(import.meta.url)), "collect.mjs");
const NOW = "2026-12-03T08:00:00.000Z";
const HEAD = "a".repeat(40);
const GREEN = [
  { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://github.com/o/r/actions/runs/1/job/2" },
  { __typename: "StatusContext", context: "lint", state: "SUCCESS", targetUrl: "https://ci.example/2" },
];
const human = (at, login = "alice", extra = {}) => ({ createdAt: at, author: { __typename: "User", login }, ...extra });

/** One PR as GitHub answers it: `pr` is the single GraphQL read; `view`/`threads` are the same moment in the old two-read shape. */
function pr({ head = HEAD, draft = false, checks = GREEN, unresolved = 0, comments = [], autoMergeRequest = null, merge = "CLEAN", threadsHead = head, pageInfo = { hasNextPage: false } } = {}) {
  return {
    pr: {
      headRefOid: head, state: "OPEN", isDraft: draft, mergeStateStatus: merge, reviewDecision: null, autoMergeRequest,
      commits: { nodes: [{ commit: { oid: threadsHead, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: checks } } } }] },
      reviewThreads: { pageInfo, nodes: Array.from({ length: unresolved }, () => ({ isResolved: false, comments: { nodes: [] } })) },
      comments: { nodes: comments }, reviews: { nodes: [] },
    },
    view: { headRefOid: head, state: "OPEN", isDraft: draft, mergeStateStatus: merge, reviewDecision: "", url: "https://github.com/o/r/pull/1", statusCheckRollup: checks, autoMergeRequest },
    threads: {
      headRefOid: threadsHead,
      reviewThreads: { pageInfo, nodes: Array.from({ length: unresolved }, () => ({ isResolved: false, comments: { nodes: [] } })) },
      comments: { nodes: comments }, reviews: { nodes: [] },
    },
  };
}
// Valid loop cards (extensions/atelier/loop-cards.mjs): a Plan, and a Result approved against its offerRef.
const RUN = "https://github.com/o/r/actions/runs/1";
const ev = (id) => ({ id, expected: "both records remain", method: "replay", artifact_kind: "log", what_thomas_sees: "Show me two records surviving the replay on the PR head; I will judge the merge." });
const plan = { item_id: "item-1", workstream_id: "ws-x", lane: "embabel", outcome: "two records stay apart", why_now: "a collision merged customers", proposed_change: "key records by full id", evidence: [ev("e1"), ev("e2")], keep_fixed: [], ask_first: [], required_actions: [] };
const row = (id, status = "pass", producedBy = { kind: "ci", url: RUN }) => ({ id, status, observed: status === "missing" ? "the run did not produce it" : "as expected", artifact_refs: status === "missing" ? [] : [RUN], produced_by: producedBy });
const result = (overrides = {}, forPlan = plan) => ({ item_id: "item-1", approved_plan_ref: offerRef(forPlan), candidate_ref: HEAD, what_changed: "records keyed by full id", verified: [row("e1"), row("e2")], risk: "low", not_done: [], required_actions: [], round: 1, ...overrides });
/** The Workstream store's own file format (packages/workstream-store/src/adapters.js). */
const store = (events) => ({ formatVersion: 1, eventRetention: 1000, nextSequence: (events.at(-1)?.sequence ?? 0) + 1, workstreams: {}, idempotency: {}, events });
const created = { sequence: 1, workstreamId: "ws-x", revision: 1, records: [{ type: "workstream.created" }] };

/** A fixture world: workstream events, Worker status files, gh answers, cards and the enrollment, all editable between runs. */
function world({ gh = { "o/r#1": pr() }, events = [created], workers = {}, cards = { plan, result: result() }, enroll, extra = {} } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "cockpit-brief-"));
  roots.push(root);
  const fixture = path.join(root, "fixture");
  mkdirSync(path.join(fixture, "workers"), { recursive: true });
  const w = {
    root, fixture, out: path.join(root, "served", "brief.json"), state: path.join(root, "state"), enroll: path.join(root, "enroll.json"),
    set: (name, value) => writeFileSync(path.join(fixture, name), JSON.stringify(value)),
    events: (list) => w.set("workstreams.json", store(list)),
    worker: (id, body) => writeFileSync(path.join(fixture, "workers", `${id}.json`), JSON.stringify(body)),
    card: (name, value) => writeFileSync(path.join(root, name), typeof value === "string" ? value : JSON.stringify(value)),
    run: (...args) => spawnSync(process.execPath, [COLLECT, "--fixture", fixture, "--out", w.out, "--state", w.state, "--enroll", w.enroll, "--now", NOW, ...args], { encoding: "utf8" }),
    brief: () => JSON.parse(readFileSync(w.out, "utf8")),
    item: (lane = "embabel", id = "item-1") => w.brief().lanes[lane].items.find((item) => item.item_id === id),
  };
  w.set("gh.json", gh);
  w.events(events);
  for (const [id, body] of Object.entries(workers)) w.worker(id, body);
  if (cards.plan) w.card("plan.json", cards.plan);
  if (cards.result) w.card("result.json", cards.result);
  writeFileSync(w.enroll, JSON.stringify(enroll ?? [{ repo: "o/r", number: 1, item_id: "item-1", lane: "embabel", workstream_id: "ws-x", ...(cards.plan ? { plan_ref: "plan.json" } : {}), ...(cards.result ? { result_ref: "result.json" } : {}), ...extra }]));
  return w;
}

/** Live mode with no fixture: HOME holds the store and status files, PATH holds a fake `gh`. */
function live({ events = [created], workers = {}, gh, holdStoreLock = false, cards }) {
  const root = mkdtempSync(path.join(tmpdir(), "cockpit-brief-live-"));
  roots.push(root);
  const home = path.join(root, "home");
  const storeDir = path.join(home, ".pi-workbench", "workstreams");
  const statusDir = path.join(home, ".pi-workbench", "workers", "status");
  const bin = path.join(root, "bin");
  for (const dir of [storeDir, statusDir, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(storeDir, "workstreams.json"), JSON.stringify(store(events)));
  if (holdStoreLock) mkdirSync(path.join(storeDir, ".workstreams.lock"));
  for (const [id, body] of Object.entries(workers)) writeFileSync(path.join(statusDir, `${id}.json`), JSON.stringify(body));
  writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env node\n${gh}\n`);
  chmodSync(path.join(bin, "gh"), 0o755);
  const enroll = path.join(root, "enroll.json");
  if (cards) for (const [kind, card] of Object.entries(cards)) writeFileSync(path.join(root, `${kind}.json`), JSON.stringify(card));
  writeFileSync(enroll, JSON.stringify([{ repo: "o/r", number: 1, item_id: "item-1", lane: "embabel", ...(cards ? { plan_ref: "plan.json", result_ref: "result.json" } : {}) }]));
  const out = path.join(root, "brief.json");
  const state = path.join(root, "state");
  const args = [COLLECT, "--out", out, "--state", state, "--enroll", enroll, "--now", NOW];
  const env = { HOME: home, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` };
  return { root, storeDir, out, state, args, env, run: () => spawnSync(process.execPath, args, { encoding: "utf8", env }), brief: () => JSON.parse(readFileSync(out, "utf8")) };
}

const roots = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
const ok = (run) => assert.equal(run.status, 0, `collect failed: ${run.stderr}`);
const byId = (brief) => JSON.stringify(brief.lanes);
const deadPid = () => Number(spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout);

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
  const unreadPr = pr();
  delete unreadPr.view.autoMergeRequest;
  delete unreadPr.pr.autoMergeRequest;
  const unread = world({ gh: { "o/r#1": unreadPr } });
  ok(unread.run());
  assert.equal(unread.item().assessment, "Unknown when checked");
  assert.match(unread.item().why, /automatic merge state not read/);
});

test("end to end: a Plan rendered by loop-cards and a Result approved against its real offerRef are Ready on a clean, green PR", () => {
  const approved = /atl-ver="([0-9a-f]{64})"/.exec(renderPlan(plan))[1]; // the version Thomas answers on the Page
  const card = { ...result(), approved_plan_ref: approved };
  assert.match(renderResult(card, plan), /Ready for judgment\./);
  const w = world({ cards: { plan, result: card } });
  ok(w.run());
  assert.equal(w.item().assessment, "Ready for judgment when checked");
  // loop-cards holds a clean-VM pass of another revision; so does the brief.
  const elsewhere = { ...card, verified: [row("e1"), row("e2", "pass", { kind: "vm-clean", revision: "b".repeat(40) })] };
  assert.match(renderResult(elsewhere, plan), /Held: 1 of 2 promised evidence ran on a different revision/);
  const held = world({ cards: { plan, result: elsewhere } });
  ok(held.run());
  assert.equal(held.item().assessment, "Hold when checked");
  assert.match(held.item().why, /evidence e2: ran on a different revision/);
});

test("green PR with no Result card is Unknown, not Ready", () => {
  const w = world({ cards: {} });
  ok(w.run());
  assert.equal(w.item().assessment, "Unknown when checked");
  assert.match(w.item().why, /no Plan joined; no Result joined/);
  assert.equal(w.item().needs_thomas, false);
});

test("review 1: unrelated evidence never yields Ready (item ids, approved Plan ref, exact evidence ids, shapes)", () => {
  const otherPlan = { ...plan, item_id: "item-2" };
  const cases = [
    ["approved Plan ref of another Plan", { plan, result: result({ approved_plan_ref: offerRef({ ...plan, outcome: "something else" }) }) }, /Result's approved Plan ref does not match the joined Plan/],
    ["Result for another item", { plan, result: result({ item_id: "item-2" }) }, /cards are not all for item-1/],
    ["Plan for another item", { plan: otherPlan, result: result({}, otherPlan) }, /cards are not all for item-1/],
    ["an extra evidence row", { plan, result: result({ verified: [row("e1"), row("e2"), row("e3")] }) }, /Result card invalid against its Plan/],
    ["a promised row left out", { plan, result: result({ verified: [row("e1")] }) }, /Result card invalid against its Plan/],
    ["a row without an id", { plan, result: result({ verified: [row("e1"), { ...row("e2"), id: undefined }] }) }, /Result card invalid against its Plan/],
    ["a row without produced_by", { plan, result: result({ verified: [row("e1"), { ...row("e2"), produced_by: undefined }] }) }, /Result card invalid against its Plan/],
    ["no verified rows array", { plan, result: result({ verified: "all good" }) }, /Result card invalid against its Plan/],
    ["a Plan without evidence", { plan: { ...plan, evidence: [] }, result: result({}, { ...plan, evidence: [] }) }, /Plan card invalid/],
  ];
  for (const [name, cards, why] of cases) {
    const w = world({ cards });
    ok(w.run());
    assert.equal(w.item().assessment, "Unknown when checked", name);
    assert.match(w.item().why, why, name);
  }
});

test("round 2 / 1: an old Result never passes against a changed Plan, whatever the enrollment pins", () => {
  const changed = { ...plan, evidence: [ev("e1"), { ...ev("e2"), expected: "a different proof" }] };
  const w = world({ cards: { plan: changed, result: result() }, extra: { plan_ref_sha: offerRef(plan) } });
  ok(w.run());
  assert.equal(w.item().assessment, "Unknown when checked");
  assert.match(w.item().why, /Result's approved Plan ref does not match the joined Plan/);
});

test("review 2: Ready needs merge state CLEAN; BLOCKED, BEHIND and DIRTY hold; UNKNOWN, UNSTABLE or missing are Unknown", () => {
  const cases = [
    ["BLOCKED", "Hold", /GitHub blocks the merge/], ["BEHIND", "Hold", /behind its base branch/], ["DIRTY", "Hold", /merge conflicts/],
    ["UNKNOWN", "Unknown", /merge state UNKNOWN: not confirmed clean/], ["UNSTABLE", "Unknown", /merge state UNSTABLE: not confirmed clean/],
    [null, "Unknown", /merge state missing: not confirmed clean/],
  ];
  for (const [merge, assessment, why] of cases) {
    const w = world({ gh: { "o/r#1": pr({ merge }) } });
    ok(w.run());
    assert.equal(w.item().assessment, `${assessment} when checked`, String(merge));
    assert.match(w.item().why, why, String(merge));
  }
});

test("review 3: GitHub reads must agree: a head that moved between reads, or a thread page without hasNextPage false, is Unknown", () => {
  const moved = world({ gh: { "o/r#1": pr({ threadsHead: "d".repeat(40) }) } });
  ok(moved.run());
  assert.equal(moved.item().assessment, "Unknown when checked");
  assert.match(moved.item().why, /checks were read for another commit than the PR head/);
  const noPage = world({ gh: { "o/r#1": pr({ pageInfo: {} }) } });
  ok(noPage.run());
  assert.equal(noPage.item().assessment, "Unknown when checked");
  assert.match(noPage.item().why, /review threads not fully read/);
});

test("hold on an unresolved review thread even when CI is green and every evidence row passes", () => {
  const w = world({ gh: { "o/r#1": pr({ unresolved: 1 }) } });
  ok(w.run());
  assert.equal(w.item().assessment, "Hold when checked");
  assert.match(w.item().why, /^1 unresolved review thread/);
});

test("hold plus the gap on a failing or missing evidence row, and on a draft", () => {
  const w = world({ cards: { plan, result: result({ verified: [row("e1", "fail"), row("e2", "missing")] }) }, gh: { "o/r#1": pr({ draft: true, checks: [] }) } });
  ok(w.run());
  assert.equal(w.item().assessment, "Hold when checked");
  assert.match(w.item().why, /draft; evidence e1: fail; evidence e2: missing\. Gaps: no checks reported/);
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
  const w = world({ gh: { "o/r#1": { error: "gh-failed" } } });
  ok(w.run());
  const item = w.item();
  assert.equal(item.assessment, "Unknown when checked");
  assert.match(item.why, /GitHub not read: review threads and checks not checked/);
  assert.doesNotMatch(item.why, /\b0 unresolved/);
  assert.deepEqual({ ok: w.brief().coverage.github.ok, lastOk: w.brief().coverage.github.lastOk }, { ok: false, lastOk: null });
  assert.match(w.brief().coverage.github.error, /gh-failed/);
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
  w.events([
    created,
    { sequence: 2, workstreamId: "ws-x", revision: 2, records: [{ type: "checkpoint.recorded" }], recordedAt: "2026-12-03T07:55:00.000Z" },
    { sequence: 3, workstreamId: "ws-other", revision: 5, records: [{ type: "session.associated" }, { type: "title.set" }] },
  ]);
  w.worker("wkr-1", { state: "done", line: "finished", updated: "2026-12-03T07:58:00.000Z" });
  ok(w.run());
  const first = w.brief();
  assert.equal(JSON.parse(readFileSync(path.join(w.state, "cursors.json"), "utf8")).workstreams.after, 3);
  assert.equal(first.unassigned_activity_count, 3); // two unjoined records + one Worker change
  assert.deepEqual(w.item().what_changed.filter((line) => line.includes("workstream ws-x")), ["2026-12-03T07:55:00.000Z workstream ws-x: checkpoint.recorded (rev 2)"]);
  assert.deepEqual(w.item("workers", "wkr-1").what_changed, ["2026-12-03T07:58:00.000Z working → done"]);
  ok(w.run());
  assert.equal(byId(w.brief()), byId(first));
  assert.equal(w.brief().unassigned_activity_count, 3);
});

test("replay across a restart that lost the cursors: two reruns add no duplicate changes and never clear them", () => {
  const w = world({ workers: { "wkr-1": { state: "working", line: "starting", updated: "2026-12-03T07:50:00.000Z" } } });
  ok(w.run());
  const saved = readFileSync(path.join(w.state, "cursors.json"));
  w.events([created, { sequence: 2, workstreamId: "ws-other", revision: 3, records: [{ type: "title.set" }] }]);
  w.worker("wkr-1", { state: "done", line: "finished", updated: "2026-12-03T07:58:00.000Z" });
  w.set("gh.json", { "o/r#1": pr({ head: "c".repeat(40) }) });
  ok(w.run());
  const expected = byId(w.brief());
  writeFileSync(path.join(w.state, "cursors.json"), saved); // the pass died before its cursors landed
  ok(w.run());
  assert.equal(byId(w.brief()), expected);
  ok(w.run());
  assert.equal(byId(w.brief()), expected);
  assert.equal(w.brief().unassigned_activity_count, 2);
  assert.equal(w.item().what_changed.filter((line) => line.includes("head aaaaaaa → ccccccc")).length, 1);
});

test("review 6: a brief lost after the cursors landed is rebuilt from them without duplicates", () => {
  const w = world();
  ok(w.run());
  const stale = readFileSync(w.out);
  w.events([created, { sequence: 2, workstreamId: "ws-x", revision: 2, records: [{ type: "checkpoint.recorded" }], recordedAt: "2026-12-03T07:55:00.000Z" }]);
  ok(w.run());
  const expected = byId(w.brief());
  writeFileSync(w.out, stale); // the pass died after saving cursors, before publishing
  ok(w.run());
  assert.equal(byId(w.brief()), expected);
});

test("review 6: an expired Workstream history stays an unrecoverable gap until --seen", () => {
  const w = world();
  ok(w.run()); // cursor at 1
  w.events([{ sequence: 5, workstreamId: "ws-x", revision: 5, records: [{ type: "title.set" }] }]); // 2-4 expired
  ok(w.run());
  ok(w.run());
  assert.equal(w.brief().coverage.workstreams.ok, false);
  assert.match(w.brief().coverage.workstreams.error, /unrecoverable gap since sequence 1/);
  assert.equal(w.item().assessment, "Unknown when checked");
  assert.match(w.item().why, /Workstream history not fully read/);
  ok(w.run("--seen"));
  assert.equal(w.brief().coverage.workstreams.ok, true);
});

test("review 7: Workstream events are read from the store file without taking or waiting for its lock", () => {
  const l = live({ holdStoreLock: true, gh: "process.exit(1)" });
  const started = Date.now();
  ok(l.run());
  assert.ok(Date.now() - started < 4000, "must not wait for the store lock");
  assert.equal(l.brief().coverage.workstreams.ok, true);
  assert.ok(existsSync(path.join(l.storeDir, ".workstreams.lock")), "someone else's store lock is left alone");
  assert.equal(JSON.parse(readFileSync(path.join(l.state, "cursors.json"), "utf8")).workstreams.after, 1);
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

/** A process that takes the pass lock, says so, and is killed with SIGKILL while holding it. */
const crashWhileHolding = (lock) => spawnSync(process.execPath, ["--input-type=module", "-e",
  `import { writeSync } from "node:fs"; import { acquireLock } from ${JSON.stringify(pathToFileURL(COLLECT).href)};
   if (acquireLock(process.argv[1]) !== null) writeSync(1, "held"); process.kill(process.pid, "SIGKILL");`, lock], { encoding: "utf8" });

test("the lock prevents an overlapping pass", async () => {
  const { acquireLock, releaseLock } = await import(COLLECT);
  const w = world();
  mkdirSync(w.state, { recursive: true });
  const lock = path.join(w.state, "collect.lock");
  const owner = acquireLock(lock); // a live pass
  assert.notEqual(owner, null);
  assert.equal(w.run().status, 75);
  assert.equal(existsSync(w.out), false);
  releaseLock(lock, owner);
  ok(w.run());
});

test("review 5: the lock never evicts a live owner, however old its lock", async () => {
  const { acquireLock, releaseLock } = await import(COLLECT);
  const w = world();
  mkdirSync(w.state, { recursive: true });
  const lock = path.join(w.state, "collect.lock");
  const owner = acquireLock(lock);
  const old = new Date(Date.now() - 6 * 3600_000);
  utimesSync(lock, old, old);
  assert.equal(w.run().status, 75);
  releaseLock(lock, owner);
});

test("round 4: a holder killed with SIGKILL leaves nothing to recover: the next pass takes the lock", () => {
  const w = world();
  mkdirSync(w.state, { recursive: true });
  const crashed = crashWhileHolding(path.join(w.state, "collect.lock"));
  assert.equal(crashed.stdout, "held");
  assert.equal(crashed.signal, "SIGKILL");
  ok(w.run());
  assert.equal(w.item().assessment, "Ready for judgment when checked");
});

test("round 2 / 3: contenders in this process and in other processes: exactly one holds the lock at a time", async () => {
  const { acquireLock, releaseLock } = await import(COLLECT);
  const dir = mkdtempSync(path.join(tmpdir(), "cockpit-brief-lock-"));
  roots.push(dir);
  const lock = path.join(dir, "collect.lock");
  writeFileSync(lock, `${deadPid()} left-by-an-old-version`); // content is irrelevant to the kernel lock
  const a = acquireLock(lock);
  assert.notEqual(a, null, "A takes the lock");
  assert.equal(acquireLock(lock), null, "B in the same process is refused");
  assert.equal(crashWhileHolding(lock).stdout, "", "C in another process is refused");
  releaseLock(lock, a);
  const b = acquireLock(lock);
  assert.notEqual(b, null, "after A releases, B takes it");
  releaseLock(lock, b);
});

test("round 4: Sol's interleaving never gives two holders (A pauses on a dead lock; B recovers, holds, releases and exits; C takes it)", async () => {
  const { acquireLock, releaseLock } = await import(COLLECT);
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const dir = mkdtempSync(path.join(tmpdir(), "cockpit-brief-lock-"));
  roots.push(dir);
  const lock = path.join(dir, "collect.lock");
  writeFileSync(lock, "900001 dead-owner"); // left by a crashed pass
  // Participants run in this process under fake pids; process.kill answers for them, so B can "exit".
  const realPid = process.pid, realKill = process.kill, realRead = fs.readFileSync;
  const dead = new Set([900001]);
  let current = "test";
  const as = (who, pid, act) => {
    const before = [current, process.pid];
    current = who;
    Object.defineProperty(process, "pid", { value: pid, configurable: true });
    try { return act(); } finally { current = before[0]; Object.defineProperty(process, "pid", { value: before[1], configurable: true }); }
  };
  const held = new Map();
  const steps = [
    () => held.set("B", as("B", 900002, () => acquireLock(lock))), // 2. B recovers the dead lock and takes it
    () => { // 4. B releases and exits; C takes the lock
      as("B", 900002, () => releaseLock(lock, held.get("B")));
      held.delete("B");
      dead.add(900002);
      held.set("C", as("C", 900003, () => acquireLock(lock)));
    },
  ];
  // 1. and 3.: A's reads of the lock file are its pauses (after seeing the dead lock, after reading B's pid).
  fs.readFileSync = (...args) => {
    const value = realRead(...args);
    if (current === "A" && args[0] === lock && steps.length) as("test", realPid, steps.shift());
    return value;
  };
  process.kill = (pid, signal) => {
    if (pid < 900000) return realKill.call(process, pid, signal);
    if (dead.has(pid)) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    return true;
  };
  syncBuiltinESMExports();
  try {
    held.set("A", as("A", 900004, () => acquireLock(lock))); // 5. A judges and acts
    while (steps.length) steps.shift()(); // an implementation without those pauses meets B and C after A
  } finally {
    fs.readFileSync = realRead;
    process.kill = realKill;
    syncBuiltinESMExports();
  }
  const holders = [...held].filter(([, owner]) => owner !== null && owner !== undefined).map(([who]) => who);
  for (const [who, owner] of held) if (owner !== null && owner !== undefined) as(who, { A: 900004, C: 900003 }[who], () => releaseLock(lock, owner));
  assert.equal(holders.length, 1, `exactly one holder, got ${holders.join(", ")}`);
});

test("review 5: SIGTERM mid-pass still releases the lock", async () => {
  const l = live({ gh: "setTimeout(() => process.exit(1), 1500);" });
  const child = spawn(process.execPath, l.args, { env: l.env, stdio: "ignore" });
  const lock = path.join(l.state, "collect.lock");
  for (let i = 0; i < 100 && !existsSync(lock); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(existsSync(lock), "the pass holds its lock");
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
  const { acquireLock, releaseLock } = await import(COLLECT);
  const owner = acquireLock(lock);
  assert.notEqual(owner, null, "the next pass gets the lock");
  releaseLock(lock, owner);
});

test("review 4: no free text leaves the collector: comment bodies, payloads, Worker lines, check URLs, subprocess errors", () => {
  const failing = [
    { __typename: "CheckRun", name: "e2e", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/77/job/88?token=SECRET-QUERY#SECRET-FRAGMENT" },
    { __typename: "StatusContext", context: "deploy", state: "FAILURE", targetUrl: "https://ci.example/run?SECRET-URL" },
  ];
  const w = world({
    gh: { "o/r#1": pr({ checks: [...GREEN, ...failing], comments: [human("2026-12-02T10:00:00Z", "alice", { body: "SECRET-BODY-1" })] }) },
    workers: { "wkr-1": { state: "working", line: "SECRET-LINE-1", updated: "2026-12-03T07:50:00.000Z" } },
  });
  ok(w.run());
  w.set("gh.json", { "o/r#1": pr({ checks: [...GREEN, ...failing], comments: [
    human("2026-12-02T10:00:00Z", "alice", { body: "SECRET-BODY-1" }),
    human("2026-12-03T07:00:00Z", "bob", { body: "SECRET-BODY-2" }),
    { createdAt: "2026-12-03T07:10:00Z", author: { __typename: "Bot", login: "copilot" }, body: "SECRET-BODY-3" },
  ] }) });
  w.events([created, { sequence: 2, workstreamId: "ws-x", revision: 2, records: [{ type: "checkpoint.recorded", payload: { nextSessionPrompt: "SECRET-PROMPT" } }] }]);
  w.worker("wkr-1", { state: "done", line: "SECRET-LINE-2", updated: "2026-12-03T07:58:00.000Z" });
  ok(w.run());
  assert.ok(w.item().what_changed.some((line) => line.includes("1 new human comment(s) by bob")));
  assert.deepEqual(w.item().evidence_links, ["https://github.com/o/r/pull/1", "https://github.com/o/r/actions/runs/77"]);
  assert.match(w.item().why, /^2 failing check\(s\)(\.|$)/);
  for (const file of [w.out, path.join(w.state, "cursors.json")]) assert.doesNotMatch(readFileSync(file, "utf8"), /SECRET-/);

  const l = live({ workers: { "wkr-2": { state: "working", line: "SECRET-LINE-3", updated: "2026-12-03T05:00:00.000Z" } },
    gh: "process.stderr.write('error: token ghp_SECRETSTDERRSECRETSTDERR1234 SECRET-STDERR\\n'); process.exit(1);" });
  ok(l.run());
  assert.match(l.brief().coverage.github.error, /^o\/r#1: gh-failed$/);
  for (const file of [l.out, path.join(l.state, "cursors.json")]) assert.doesNotMatch(readFileSync(file, "utf8"), /SECRET/);
});

test("round 2 / 2: no check names, and a check link only as exactly .../actions/runs/<digits>", () => {
  const failing = [
    { __typename: "CheckRun", name: "Private customer account details", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/77/job/88/private-step?x=1#y" },
    { __typename: "CheckRun", name: "other", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/78-private" },
  ];
  const w = world({ gh: { "o/r#1": pr({ checks: [...GREEN, ...failing] }) } });
  ok(w.run());
  assert.deepEqual(w.item().evidence_links, ["https://github.com/o/r/pull/1", "https://github.com/o/r/actions/runs/77"]);
  assert.match(w.item().why, /^2 failing check\(s\)(\.|$)/);
  assert.doesNotMatch(readFileSync(w.out, "utf8"), /Private customer|private-step|78-private|"other"|: other/);
});

test("round 2 / 4: one GitHub read: a PR that turns draft between two reads cannot look Ready", () => {
  const states = [pr({ unresolved: 1 }), pr({ draft: true })]; // non-draft with an open thread, then draft with none
  const gh = `const fs = require("fs"), calls = __dirname + "/calls";
const n = fs.existsSync(calls) ? Number(fs.readFileSync(calls, "utf8")) : 0;
fs.writeFileSync(calls, String(n + 1));
const s = ${JSON.stringify(states)}[Math.min(n, 1)];
if (process.argv[2] === "pr") process.stdout.write(JSON.stringify(s.view));
else process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: process.argv.join(" ").includes("isDraft") ? s.pr : s.threads } } }));`;
  const l = live({ gh, cards: { plan, result: result() } });
  ok(l.run());
  const item = l.brief().lanes.embabel.items[0];
  assert.equal(item.assessment, "Hold when checked");
  assert.match(item.why, /^1 unresolved review thread/);
});

test("round 2 / 5: history past the cap says how many older changes are not shown", () => {
  const w = world();
  ok(w.run());
  const titles = Array.from({ length: 25 }, (_, i) => ({ sequence: i + 2, workstreamId: "ws-x", revision: i + 2, records: [{ type: "title.set" }], recordedAt: `2026-12-03T07:${String(i + 10)}:00.000Z` }));
  w.events([created, ...titles]);
  ok(w.run());
  const lines = w.item().what_changed;
  assert.equal(lines.length, 21);
  assert.equal(lines[0], "6 older change(s) not shown since 2026-12-03T07:10:00.000Z");
  ok(w.run());
  assert.deepEqual(w.item().what_changed, lines);
});

test("round 2 / 6: snapshot cards from loop-cards' snapshot() are accepted; a snapshot that no longer matches its name is not", () => {
  const w = world();
  const dir = path.join(w.root, "snapshots");
  const card = result();
  snapshot(plan, dir);
  snapshot(card, dir);
  const planFile = path.join(dir, `${offerRef(plan)}.json`);
  const enroll = (planRef) => writeFileSync(w.enroll, JSON.stringify([{ repo: "o/r", number: 1, item_id: "item-1", lane: "embabel", plan_ref: planRef, result_ref: path.join(dir, `${offerRef(card)}.json`) }]));
  enroll(planFile);
  ok(w.run());
  assert.equal(w.item().assessment, "Ready for judgment when checked");
  const tampered = JSON.parse(readFileSync(planFile, "utf8"));
  tampered.card.outcome = "something else";
  mkdirSync(path.join(w.root, "copy"));
  const copy = path.join(w.root, "copy", `${offerRef(plan)}.json`);
  writeFileSync(copy, JSON.stringify(tampered));
  enroll(copy);
  ok(w.run());
  assert.equal(w.item().assessment, "Unknown when checked");
  assert.match(w.item().why, /Plan snapshot does not match its name or schema/);
});

test("round 3 / 1: a snapshot counts only under its own offerRef name and with loop-cards' exact schema, kind and choices", () => {
  const w = world();
  const dir = path.join(w.root, "snapshots");
  snapshot(plan, dir);
  const good = path.join(dir, `${offerRef(plan)}.json`);
  const resultFile = path.join(w.root, "result.json");
  const enroll = (planRef) => writeFileSync(w.enroll, JSON.stringify([{ repo: "o/r", number: 1, item_id: "item-1", lane: "embabel", plan_ref: planRef, result_ref: resultFile }]));
  // (a) a valid snapshot under another name
  writeFileSync(path.join(w.root, "plan.json"), readFileSync(good));
  enroll("plan.json");
  ok(w.run());
  assert.equal(w.item().assessment, "Unknown when checked", "renamed snapshot");
  assert.match(w.item().why, /Plan snapshot does not match its name or schema/);
  // (b) changed choice meanings under the original name
  const changed = JSON.parse(readFileSync(good, "utf8"));
  changed.choices[0].meaning = "Build this and merge it.";
  mkdirSync(path.join(w.root, "copy"));
  const copy = path.join(w.root, "copy", `${offerRef(plan)}.json`);
  writeFileSync(copy, JSON.stringify(changed));
  enroll(copy);
  ok(w.run());
  assert.equal(w.item().assessment, "Unknown when checked", "changed choices");
  assert.match(w.item().why, /Plan snapshot does not match its name or schema/);
});

test("round 3 / 2: a malformed snapshot makes only its own item Unknown; the pass and the other items go on", () => {
  const w = world({ gh: { "o/r#1": pr(), "o/r#2": pr() } });
  const bad = path.join(w.root, `${"a".repeat(64)}.json`);
  writeFileSync(bad, JSON.stringify({ schema: "loop-card/1", kind: "plan", choices: [], card: null }));
  writeFileSync(w.enroll, JSON.stringify([
    { repo: "o/r", number: 1, item_id: "item-1", lane: "embabel", plan_ref: "plan.json", result_ref: "result.json" },
    { repo: "o/r", number: 2, item_id: "item-2", lane: "embabel", plan_ref: bad, result_ref: "result.json" },
  ]));
  ok(w.run());
  assert.equal(w.item().assessment, "Ready for judgment when checked");
  assert.equal(w.item("embabel", "item-2").assessment, "Unknown when checked");
  assert.match(w.item("embabel", "item-2").why, /Plan snapshot does not match its name or schema/);
});

test("round 3 / 3: a recoverer killed while holding the recovery lock does not stall later passes", () => {
  const w = world();
  mkdirSync(w.state, { recursive: true });
  writeFileSync(path.join(w.state, "collect.lock"), `${deadPid()} dead-owner`);
  writeFileSync(path.join(w.state, "collect.lock.recovery"), `${deadPid()} dead-recoverer`);
  ok(w.run());
  assert.equal(w.item().assessment, "Ready for judgment when checked");
  // A pass killed mid-way, in any state, also leaves no lock behind.
  assert.equal(crashWhileHolding(path.join(w.state, "collect.lock")).stdout, "held");
  ok(w.run());
});

test("round 5: like loop-cards, a snapshot that is a symlink is refused, and a card path that is not a regular file never blocks the pass", () => {
  const w = world();
  const dir = path.join(w.root, "snapshots");
  snapshot(plan, dir);
  const name = `${offerRef(plan)}.json`;
  const enroll = (planRef) => writeFileSync(w.enroll, JSON.stringify([{ repo: "o/r", number: 1, item_id: "item-1", lane: "embabel", plan_ref: planRef, result_ref: "result.json" }]));
  mkdirSync(path.join(w.root, "linked"));
  symlinkSync(path.join(dir, name), path.join(w.root, "linked", name));
  enroll(path.join(w.root, "linked", name));
  ok(w.run());
  assert.equal(w.item().assessment, "Unknown when checked", "symlinked snapshot");
  assert.match(w.item().why, /Plan snapshot is a symlink or not a regular file/);
  // A FIFO under a card path: a read would wait for a writer forever. It must be refused without blocking.
  mkdirSync(path.join(w.root, "fifo"));
  assert.equal(spawnSync("mkfifo", [path.join(w.root, "fifo", name)]).status, 0);
  enroll(path.join(w.root, "fifo", name));
  const run = spawnSync(process.execPath, [COLLECT, "--fixture", w.fixture, "--out", w.out, "--state", w.state, "--enroll", w.enroll, "--now", NOW], { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" });
  assert.equal(run.status, 0, "the pass finishes");
  assert.equal(w.item().assessment, "Unknown when checked", "FIFO card path");
  assert.match(w.item().why, /Plan card unreadable/);
});

test("round 6: a snapshot that vanishes between its read and its type check makes only its own item Unknown", async () => {
  const { collect } = await import(COLLECT);
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const w = world({ gh: { "o/r#1": pr(), "o/r#2": pr() } });
  const dir = path.join(w.root, "snapshots");
  snapshot(plan, dir);
  const vanishing = path.join(dir, `${offerRef(plan)}.json`);
  writeFileSync(w.enroll, JSON.stringify([
    { repo: "o/r", number: 1, item_id: "item-1", lane: "embabel", plan_ref: "plan.json", result_ref: "result.json" },
    { repo: "o/r", number: 2, item_id: "item-2", lane: "embabel", plan_ref: vanishing, result_ref: "result.json" },
  ]));
  // The read succeeds; the snapshot is gone by the time its type is checked.
  const realLstat = fs.lstatSync;
  fs.lstatSync = (file, ...rest) => {
    if (file === vanishing) throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${file}'`), { code: "ENOENT" });
    return realLstat(file, ...rest);
  };
  syncBuiltinESMExports();
  try { collect({ fixture: w.fixture, out: w.out, state: w.state, enroll: w.enroll, now: NOW }); } finally {
    fs.lstatSync = realLstat;
    syncBuiltinESMExports();
  }
  assert.equal(w.item().assessment, "Ready for judgment when checked");
  assert.equal(w.item("embabel", "item-2").assessment, "Unknown when checked");
  assert.match(w.item("embabel", "item-2").why, /Plan card unreadable/);
  assert.match(w.brief().coverage.cards.error, /item-2 plan: not-found/);
});

test("enrollment is validated at the boundary", () => {
  const w = world({ enroll: [{ repo: "o/r; rm -rf ~", number: 1, item_id: "x", lane: "l" }] });
  const run = w.run();
  assert.equal(run.status, 1);
  assert.match(run.stderr, /enrollment entry 0 needs/);
});
