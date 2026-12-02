#!/usr/bin/env node
// Cockpit return brief (README.md): one bounded, read-only, model-free pass over Workstream events, Worker status files
// and enrolled PRs, published as one atomically replaced JSON brief. It never starts, steers, retries or approves work.
import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { redact } from "../../extensions/secret-redaction/redact.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const STALE_WORKER_MS = 2 * 3600_000;
const STALE_LOCK_MS = 30 * 60_000; // a pass is bounded far below this; guards against a reused pid
const CMD_TIMEOUT_MS = 30_000;
const MAX_CHANGES = 20;
const MAX_WATCH_BATCHES = 100;
const ORDER = ["Hold", "Unknown", "Ready for judgment", "Waiting", "Routine", "Closed"];
const VIEW_FIELDS = "headRefOid,state,isDraft,mergeStateStatus,reviewDecision,url,statusCheckRollup,autoMergeRequest";
// Read-only query. Authors and timestamps only: no body field is ever requested.
const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved comments(last:20){nodes{createdAt author{__typename login}}}}}
comments(last:50){nodes{createdAt author{__typename login}}}
reviews(last:50){nodes{submittedAt author{__typename login}}}}}}`;
const USAGE = "usage: collect.mjs --out FILE --state DIR [--enroll FILE] [--fixture DIR] [--seen] [--now ISO] [--workstreams-bin PATH]";

export function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--seen") opts.seen = true;
    else if (["--out", "--state", "--enroll", "--fixture", "--now", "--workstreams-bin"].includes(arg) && argv[i + 1] !== undefined) {
      opts[arg.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[++i];
    } else throw new Error(`unknown or incomplete argument '${arg}'\n${USAGE}`);
  }
  if (!opts.out || !opts.state) throw new Error(USAGE);
  return opts;
}

/** One pass. Returns { skipped: true } when another pass holds the lock. */
export function collect(opts) {
  const now = opts.now ? new Date(opts.now) : new Date();
  const nowIso = now.toISOString();
  mkdirSync(opts.state, { recursive: true, mode: 0o700 });
  const lock = path.join(opts.state, "collect.lock");
  if (!acquireLock(lock)) return { skipped: true };
  try {
    const stateFile = path.join(opts.state, "cursors.json");
    const state = { items: {}, prs: {}, workers: null, workstreams: null, lastOk: {}, unassigned: 0, ...readJson(stateFile) };
    const enroll = opts.enroll ? readEnrollment(opts.enroll) : [];
    if (opts.seen) { // Thomas acknowledged: what changed restarts from here
      state.items = {}; state.unassigned = 0;
      for (const pr of Object.values(state.prs)) pr.baselineHead = pr.last?.head;
    }
    const src = opts.fixture ? fixtureSources(opts.fixture) : liveSources(opts);
    const note = (key, text, at = nowIso) => {
      const item = (state.items[key] ??= { changes: [] });
      item.changes = [...item.changes, `${at} ${text}`].slice(-MAX_CHANGES);
    };
    const coverage = {};
    const attempt = (source, read) => {
      let error = null;
      try { error = read() ?? null; } catch (cause) { error = message(cause); }
      if (error === null) state.lastOk[source] = nowIso;
      coverage[source] = { ok: error === null, lastOk: state.lastOk[source] ?? null, error };
    };

    attempt("workstreams", () => readWorkstreams(src, state, enroll, note));
    const workers = new Map();
    attempt("workers", () => readWorkers(src, state, workers, note, now));
    const baseDir = opts.enroll ? path.dirname(path.resolve(opts.enroll)) : process.cwd();
    const prs = enroll.map((entry) => readPr(src, state, entry, note, baseDir));
    const failed = prs.filter((pr) => pr.error).map((pr) => `${pr.entry.repo}#${pr.entry.number}: ${pr.error}`);
    attempt("github", () => (enroll.length === 0 ? "no PRs enrolled" : failed.length ? failed.join("; ") : null));
    const unreadable = prs.flatMap((pr) => pr.cards.errors);
    attempt("cards", () => (unreadable.length ? unreadable.join("; ") : null));
    if (enroll.length === 0) coverage.github.ok = null;

    const lanes = {};
    const add = (lane, item) => (lanes[lane] ??= { items: [] }).items.push(item);
    for (const pr of prs) add(pr.entry.lane, prItem(pr, state, coverage));
    for (const item of workerItems(state, workers, coverage.workers)) add("workers", item);
    for (const lane of Object.values(lanes)) {
      lane.items.sort((a, b) => ORDER.indexOf(a.assessment) - ORDER.indexOf(b.assessment));
      // An assessment holds for the moment the sources were read, never as current readiness.
      lane.items = lane.items.map(({ assessment, ...item }) => ({ ...item, assessment: `${assessment} when checked`, checkedAt: nowIso }));
    }

    const brief = { generatedAt: nowIso, coverage, lanes, unassigned_activity_count: state.unassigned };
    writeAtomic(opts.out, brief); // brief before cursors: a crash in between replays the same changes into the old state
    writeAtomic(stateFile, state);
    return { brief };
  } finally {
    rmSync(lock, { force: true });
  }
}

function readWorkstreams(src, state, enroll, note) {
  const byWorkstream = new Map(enroll.filter((e) => e.workstream_id).map((e) => [e.workstream_id, e]));
  const start = state.workstreams?.after;
  if (start === undefined) { // first pass: baseline at the current sequence; history before it is not "since"
    state.workstreams = { after: src.watch(Number.MAX_SAFE_INTEGER).nextSequence };
    return null;
  }
  let after = start;
  for (let batch = 0; batch < MAX_WATCH_BATCHES; batch++) {
    const result = src.watch(after);
    if (!Number.isSafeInteger(result?.nextSequence)) throw new Error("watch returned no nextSequence");
    if (result.mode !== "replay") {
      state.workstreams = { after: result.nextSequence };
      return `event history expired: sequences ${after + 1}-${result.nextSequence} not replayed (snapshot only)`;
    }
    for (const event of result.events) {
      const types = (event.records ?? []).map((record) => token(record.type));
      const entry = byWorkstream.get(event.workstreamId);
      if (entry) note(prKey(entry), `workstream ${token(event.workstreamId)}: ${types.join(", ")} (rev ${Number(event.revision)})`, event.recordedAt);
      else state.unassigned += types.length;
    }
    state.workstreams = { after: result.nextSequence };
    if (result.events.length === 0 || result.nextSequence === after) return null;
    after = result.nextSequence;
  }
  return `more than ${MAX_WATCH_BATCHES} event batches; the rest follow next pass`;
}

function readWorkers(src, state, workers, note, now) {
  const first = state.workers === null;
  const seen = {};
  let unreadable = 0;
  for (const name of readdirSync(src.statusDir)) {
    if (!name.endsWith(".json")) continue; // the writer's temp files end in .tmp
    const id = name.slice(0, -".json".length);
    const file = path.join(src.statusDir, name);
    let status;
    try { status = JSON.parse(readFileSync(file, "utf8")); } catch { unreadable++; continue; }
    const current = { state: token(status.state), updated: String(status.updated ?? "") };
    seen[id] = current;
    const before = state.workers?.[id];
    if (!first && before?.updated !== current.updated) {
      note(workerKey(id), `${before ? `${before.state} → ` : ""}${current.state}: ${clip(redact(String(status.line ?? "")))}`, current.updated || undefined);
      state.unassigned += 1; // Workers are not joined to enrolled items
    }
    const ageMs = now - Date.parse(current.updated);
    workers.set(id, { ...current, ageMs, stale: current.state === "working" && !(ageMs <= STALE_WORKER_MS), file });
  }
  state.workers = seen;
  return unreadable ? `${unreadable} status file(s) unreadable` : null;
}

function readPr(src, state, entry, note, baseDir) {
  const key = prKey(entry);
  const pr = (state.prs[`${entry.repo}#${entry.number}`] ??= {});
  const cards = readCards(entry, baseDir);
  let obs;
  try { obs = observePr(src, entry); } catch (cause) { return { entry, key, error: message(cause), pr, cards }; }
  const current = {
    head: obs.head, state: obs.state, draft: obs.draft, merge: obs.merge, review: obs.review,
    checks: checksText(obs.checks), unresolved: obs.unresolvedText, evidence: evidenceText(cards.result),
    auto_merge: obs.autoMerge === null ? "unknown" : obs.autoMerge ? "armed" : "off",
  };
  const newest = obs.comments.reduce((max, c) => (c.at > max ? c.at : max), pr.commentsCursor ?? "");
  if (pr.last === undefined) {
    note(key, `first observed at ${short(obs.head)}: ${obs.state.toLowerCase()}, checks ${current.checks}, ${current.unresolved} unresolved threads`);
    pr.baselineHead = obs.head;
  } else {
    if (pr.last.head !== obs.head) note(key, `head ${short(pr.last.head)} → ${short(obs.head)}: evidence may be stale`);
    for (const field of ["state", "draft", "merge", "review", "checks", "unresolved", "evidence", "auto_merge"]) {
      if (pr.last[field] !== current[field]) note(key, `${field} ${pr.last[field] || "none"} → ${current[field] || "none"}`);
    }
    const fresh = obs.comments.filter((c) => c.human && c.at > (pr.commentsCursor ?? ""));
    if (fresh.length) note(key, `${fresh.length} new human comment(s) by ${[...new Set(fresh.map((c) => c.login))].join(", ")}`);
  }
  pr.last = current;
  pr.commentsCursor = newest;
  return { entry, key, obs, pr, cards };
}

/** Plan and Result card snapshots (loop-cards format), joined only by the enrollment's explicit refs. */
function readCards(entry, baseDir) {
  const cards = { errors: [] };
  for (const kind of ["plan", "result"]) {
    const ref = entry[`${kind}_ref`];
    if (ref === undefined) continue;
    try { cards[kind] = JSON.parse(readFileSync(path.resolve(baseDir, ref), "utf8")); } catch (cause) {
      cards[`${kind}Error`] = true;
      cards.errors.push(`${entry.item_id} ${kind}: ${message(cause)}`);
    }
  }
  return cards;
}

const rowsOf = (result) => (Array.isArray(result?.verified) ? result.verified : []);
const evidenceText = (result) => {
  if (!result) return "none";
  const count = (status) => rowsOf(result).filter((row) => row?.status === status).length;
  return `${short(result.candidate_ref) || "no candidate"}: ${count("pass")} pass, ${count("fail")} fail, ${count("missing")} missing`;
};

function observePr(src, entry) {
  const view = src.prView(entry.repo, entry.number);
  const graph = src.prThreads(entry.repo, entry.number);
  if (!view?.headRefOid || !graph?.reviewThreads?.nodes) throw new Error("incomplete pull request data");
  const threads = graph.reviewThreads.nodes;
  const unresolved = threads.filter((thread) => !thread.isResolved).length;
  const complete = !graph.reviewThreads.pageInfo?.hasNextPage;
  const raw = [
    ...threads.flatMap((thread) => thread.comments?.nodes ?? []).map((c) => [c.createdAt, c.author]),
    ...(graph.comments?.nodes ?? []).map((c) => [c.createdAt, c.author]),
    ...(graph.reviews?.nodes ?? []).map((r) => [r.submittedAt, r.author]),
  ];
  // A review and its first thread comment share author and time: count that action once.
  const comments = [...new Map(raw.filter(([at]) => typeof at === "string").map(([at, author]) => {
    const login = token(author?.login ?? "ghost");
    return [`${login}@${at}`, { at, login, human: author?.__typename === "User" }];
  })).values()];
  return {
    url: /^https:\/\/github\.com\//.test(view.url ?? "") ? view.url : `https://github.com/${entry.repo}/pull/${entry.number}`,
    head: String(view.headRefOid), state: token(view.state), draft: view.isDraft === true,
    merge: token(view.mergeStateStatus ?? ""), review: token(view.reviewDecision ?? ""),
    autoMerge: view.autoMergeRequest === undefined ? null : Boolean(view.autoMergeRequest), // null: not read
    checks: summarizeChecks(view.statusCheckRollup ?? []),
    unresolved, threadsComplete: complete, unresolvedText: `${unresolved}${complete ? "" : "+"}`, comments,
  };
}

export function summarizeChecks(rollup) {
  const checks = { passed: 0, failed: 0, pending: 0, skipped: 0, total: rollup.length, failing: [] };
  for (const check of rollup) {
    const verdict = check.__typename === "StatusContext" ? check.state : check.status !== "COMPLETED" ? "PENDING" : check.conclusion;
    if (["SUCCESS", "NEUTRAL"].includes(verdict)) checks.passed++;
    else if (verdict === "SKIPPED") checks.skipped++; // a skipped job proves nothing
    else if (!verdict || ["PENDING", "EXPECTED"].includes(verdict)) checks.pending++;
    else {
      checks.failed++;
      const url = check.detailsUrl ?? check.targetUrl;
      if (/^https:\/\//.test(url ?? "") && checks.failing.length < 5) checks.failing.push(url);
    }
  }
  return checks;
}

const checksText = (c) => `${c.passed} passed, ${c.failed} failed, ${c.pending} pending, ${c.skipped} skipped`;

/**
 * Rule-based, never a model (grill D15). Green checks alone never make Ready: it needs a joined Plan and a Result whose
 * every promised row passes for the current head. Hold names known blockers (plus any gap); Unknown names the gaps.
 */
export function assessPr({ entry, obs, cards, gaps: sourceGaps = [] }) {
  if (obs && obs.state !== "OPEN") return ["Closed", `pull request ${obs.state.toLowerCase()}`];
  const blockers = [];
  const gaps = [...sourceGaps];
  if (!obs) gaps.push("GitHub not read: review threads and checks not checked");
  else {
    if (obs.unresolved > 0) blockers.push(`${obs.unresolvedText} unresolved review thread(s)`);
    if (obs.checks.failed) blockers.push(`${obs.checks.failed} failing check(s)`);
    if (obs.draft) blockers.push("draft");
    if (obs.review === "CHANGES_REQUESTED") blockers.push("changes requested");
    if (obs.merge === "DIRTY") blockers.push("merge conflicts");
    if (obs.autoMerge) blockers.push("automatic merge is armed: it could land without Thomas's verdict");
    else if (obs.autoMerge === null) gaps.push("automatic merge state not read");
    if (!obs.threadsComplete) gaps.push("more than 100 review threads: not all checked");
    if (obs.checks.total === 0) gaps.push("no checks reported");
    if (obs.checks.skipped) gaps.push(`${obs.checks.skipped} check(s) skipped`);
    if (obs.checks.pending) gaps.push(`${obs.checks.pending} check(s) pending`);
  }
  const { plan, result } = cards;
  if (cards.planError) gaps.push("Plan card unreadable");
  else if (!plan) gaps.push("no Plan joined");
  if (cards.resultError) gaps.push("Result card unreadable");
  else if (!result) gaps.push("no Result joined");
  else {
    const rows = rowsOf(result);
    if (rows.length === 0) gaps.push("Result has no verified rows");
    for (const row of rows) {
      if (row?.status === "fail" || row?.status === "missing") blockers.push(`evidence ${token(row.id)}: ${row.status}`);
      else if (row?.status !== "pass") gaps.push(`evidence ${token(row?.id)}: unrecognized status`);
    }
    if (plan) {
      const promised = Array.isArray(plan.evidence) ? plan.evidence.map((e) => e?.id) : [];
      const ids = rows.map((row) => row?.id);
      for (const id of promised) if (!ids.includes(id)) blockers.push(`evidence ${token(id)}: missing (no Result row)`);
      if (promised.length === 0) gaps.push("Plan promises no evidence");
      if (ids.some((id, i) => !promised.includes(id) || ids.indexOf(id) !== i)) gaps.push("Result rows do not match the Plan's promised evidence");
    }
    if (result.item_id !== undefined && result.item_id !== entry.item_id) gaps.push("Result is for another item");
    if (!result.candidate_ref) gaps.push("Result names no candidate");
    else if (obs && result.candidate_ref !== obs.head) gaps.push(`stale head: Result checked ${short(result.candidate_ref)}, PR head is ${short(obs.head)}`);
  }
  if (blockers.length) return ["Hold", `${blockers.join("; ")}${gaps.length ? `. Gaps: ${gaps.join("; ")}` : ""}`];
  if (gaps.length) return ["Unknown", gaps.join("; ")];
  return ["Ready for judgment", `Result for ${short(obs.head)}: all ${rowsOf(result).length} promised evidence row(s) pass; ${obs.checks.passed} check(s) green, 0 unresolved review threads, not draft`];
}

function prItem({ entry, key, obs, error, pr, cards }, state, coverage) {
  const historyGap = entry.workstream_id && !coverage.workstreams.ok ? ["Workstream history not fully read"] : [];
  const [assessment, reason] = assessPr({ entry, obs, cards, gaps: historyGap });
  const head = obs?.head ?? pr.last?.head;
  const candidate = cards.result?.candidate_ref;
  // With a Result, staleness is exact; without one, a head move since the baseline is the only signal.
  const staleHead = Boolean(head && (candidate ? candidate !== head : pr.baselineHead && head !== pr.baselineHead));
  const why = [
    reason,
    error ? `error: ${error}; last good GitHub read ${coverage.github.lastOk ?? "never"}` : null,
    staleHead ? "evidence may be stale: the PR head is not the one the evidence was gathered on" : null,
  ].filter(Boolean).join(". ");
  return {
    item_id: entry.item_id, what_changed: state.items[key]?.changes ?? [], assessment, why,
    evidence_links: obs ? [obs.url, ...obs.checks.failing] : [`https://github.com/${entry.repo}/pull/${entry.number}`],
    needs_thomas: assessment === "Ready for judgment",
    revision: head ? short(head) : null, evidence_may_be_stale: staleHead,
  };
}

function workerItems(state, workers, coverage) {
  const ids = new Set([
    ...Object.keys(state.items).filter((key) => key.startsWith("worker:")).map((key) => key.slice("worker:".length)),
    ...[...workers].filter(([, w]) => w.stale).map(([id]) => id),
  ]);
  return [...ids].sort().map((id) => {
    const w = workers.get(id);
    const hours = w ? `${Math.round(w.ageMs / 360_000) / 10} h` : "";
    const [assessment, why] = !w ? ["Unknown", coverage.ok ? "status file no longer present" : "status files not read this pass"]
      : w.stale ? ["Unknown", `possibly stale: reports working but no update for ${hours}; a status file is a report, not proof the Worker is alive`]
      : ["failed", "blocked", "needs-you"].includes(w.state) ? ["Hold", `reported ${w.state} ${hours} ago`]
      : ["working", "waiting"].includes(w.state) ? ["Waiting", `reported ${w.state} ${hours} ago`]
      : ["Routine", `reported ${w.state} ${hours} ago`];
    return {
      item_id: id, what_changed: state.items[workerKey(id)]?.changes ?? [], assessment, why,
      evidence_links: w ? [pathToFileURL(w.file).href] : [], needs_thomas: w?.state === "needs-you",
    };
  });
}

function liveSources(opts) {
  const run = (command, args) => {
    try {
      return execFileSync(command, args, {
        encoding: "utf8", timeout: CMD_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
      });
    } catch (error) {
      const detail = String(error.stderr ?? "").split("\n").find((line) => line.trim() && !line.startsWith("hint:") && !line.startsWith("  ")) || error.code || error.message;
      throw new Error(`${path.basename(command)} failed: ${clip(String(detail))}`);
    }
  };
  const watchScript = path.join(here, "..", "..", "skills", "workstreams", "scripts", "workstreams.mjs");
  const watch = (after) => {
    const args = ["watch", "--after", String(after)];
    if (opts.workstreamsBin) return JSON.parse(run(opts.workstreamsBin, args));
    try { return JSON.parse(run("workstreams", args)); } catch (error) {
      if (!/ENOENT/.test(error.message)) throw error;
      return JSON.parse(run(process.execPath, [watchScript, ...args]));
    }
  };
  return {
    watch,
    statusDir: path.join(homedir(), ".pi-workbench", "workers", "status"),
    prView: (repo, number) => JSON.parse(run("gh", ["pr", "view", String(number), "--repo", repo, "--json", VIEW_FIELDS])),
    prThreads: (repo, number) => {
      const [owner, name] = repo.split("/");
      const result = JSON.parse(run("gh", ["api", "graphql", "-f", `query=${THREADS_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`]));
      return result?.data?.repository?.pullRequest;
    },
  };
}

/** Test mode: the same reads from fixture JSON (README.md names the files). */
function fixtureSources(dir) {
  const read = (name) => JSON.parse(readFileSync(path.join(dir, name), "utf8"));
  const gh = (repo, number) => {
    const entry = read("gh.json")[`${repo}#${number}`];
    if (!entry || entry.error) throw new Error(entry?.error ?? "no fixture");
    return entry;
  };
  return {
    watch(after) { // mirrors WorkstreamStore.watch
      const fixture = read("workstreams.json");
      if (fixture.error) throw new Error(fixture.error);
      const events = fixture.events ?? [];
      const last = events.at(-1)?.sequence ?? 0;
      if (after < (fixture.firstRetained ?? events[0]?.sequence ?? last + 1) - 1) return { mode: "snapshot", snapshots: [], nextSequence: last };
      const batch = events.filter((event) => event.sequence > after).slice(0, fixture.limit ?? Infinity);
      return { mode: "replay", events: batch, nextSequence: batch.at(-1)?.sequence ?? last };
    },
    statusDir: path.join(dir, "workers"),
    prView: (repo, number) => gh(repo, number).view,
    prThreads: (repo, number) => gh(repo, number).threads,
  };
}

function readEnrollment(file) {
  const list = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(list)) throw new Error("enrollment must be a JSON array");
  return list.map((entry, index) => {
    const valid = entry && /^[\w.-]+\/[\w.-]+$/.test(entry.repo) && Number.isSafeInteger(entry.number) && entry.number > 0
      && typeof entry.item_id === "string" && entry.item_id !== "" && typeof entry.lane === "string" && entry.lane !== ""
      && ["workstream_id", "plan_ref", "result_ref"].every((field) => entry[field] === undefined || (typeof entry[field] === "string" && entry[field] !== ""));
    if (!valid) throw new Error(`enrollment entry ${index} needs {repo: "owner/name", number, item_id, lane[, workstream_id, plan_ref, result_ref]}`);
    return entry;
  });
}

function acquireLock(file) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch (error) {
      if (error.code !== "EEXIST" || !lockIsStale(file)) return false;
      rmSync(file, { force: true });
    }
  }
  return false;
}

function lockIsStale(file) {
  let pid, ageMs;
  try { pid = Number(readFileSync(file, "utf8")); ageMs = Date.now() - statSync(file).mtimeMs; } catch { return true; } // vanished: retry
  if (ageMs > STALE_LOCK_MS) return true;
  if (!(pid > 0)) return false; // being written right now
  try { process.kill(pid, 0); return false; } catch (error) { return error.code === "ESRCH"; }
}

function writeAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch (error) { if (error.code === "ENOENT") return {}; throw error; }
}

const prKey = (entry) => `pr:${entry.lane}/${entry.item_id}`;
const workerKey = (id) => `worker:${id}`;
const short = (sha) => String(sha ?? "").slice(0, 7);
const clip = (text) => (text.length > 200 ? `${text.slice(0, 199)}…` : text);
const token = (value) => (/^[\w.:@\[\]-]{1,100}$/.test(String(value)) ? String(value) : "other");
const message = (error) => clip(redact(error instanceof Error ? error.message : String(error)));

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const result = collect(parseArgs(process.argv.slice(2)));
    if (result.skipped) {
      console.error("cockpit-brief: skipped, another pass holds the lock");
      process.exitCode = 75;
    }
  } catch (error) {
    console.error(`cockpit-brief: ${message(error)}`);
    process.exitCode = 1;
  }
}
