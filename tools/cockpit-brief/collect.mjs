#!/usr/bin/env node
// Cockpit return brief (README.md): one bounded, read-only, model-free pass over Workstream events, Worker status files
// and enrolled PRs, published as one atomically replaced JSON brief. It never starts, steers, retries or approves work.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { CHOICES, SCHEMA, kindOf, offerRef, validatePlan, validateResult } from "../../extensions/atelier/loop-cards.mjs";

const STALE_WORKER_MS = 2 * 3600_000;
const GH_TIMEOUT_MS = 60_000; // SIGTERM on expiry; gh holds no lock of ours
const MAX_CHANGES = 20;
// shortcut: recovery locks nest at most this deep; a pass skips only if recoverers were killed at every level.
const MAX_RECOVERY_DEPTH = 3;
const STORE_FORMAT_VERSION = 1; // packages/workstream-store/src/adapters.js FORMAT_VERSION
const ORDER = ["Hold", "Unknown", "Ready for judgment", "Waiting", "Routine", "Closed"];
// One read-only query for every readiness field, so they all describe one moment. No check names, no bodies.
const PR_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
headRefOid state isDraft mergeStateStatus reviewDecision autoMergeRequest{enabledAt}
commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename ... on CheckRun{status conclusion detailsUrl} ... on StatusContext{state targetUrl}}}}}}}
reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved comments(last:20){nodes{createdAt author{__typename login}}}}}
comments(last:50){nodes{createdAt author{__typename login}}}
reviews(last:50){nodes{submittedAt author{__typename login}}}}}}`;
const MERGE_HOLD = {
  DIRTY: "merge conflicts with the base branch",
  BLOCKED: "GitHub blocks the merge: required reviews or checks are not satisfied",
  BEHIND: "the branch is behind its base branch and needs an update",
};
const ERROR_CATEGORIES = ["gh-failed", "timeout", "parse-error", "not-found", "read-failed"];
const USAGE = "usage: collect.mjs --out FILE --state DIR [--enroll FILE] [--fixture DIR] [--seen] [--now ISO]";

/** A source failure that publishes only its fixed category, never the underlying message. */
class SourceError extends Error {
  constructor(category) { super(category); this.category = category; }
}

export function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--seen") opts.seen = true;
    else if (["--out", "--state", "--enroll", "--fixture", "--now"].includes(arg) && argv[i + 1] !== undefined) opts[arg.slice(2)] = argv[++i];
    else throw new Error(`unknown or incomplete argument '${arg}'\n${USAGE}`);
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
  const owner = acquireLock(lock);
  if (!owner) return { skipped: true };
  try {
    const stateFile = path.join(opts.state, "cursors.json");
    const state = { items: {}, prs: {}, workers: null, workstreams: null, lastOk: {}, unassigned: 0, ...readJson(stateFile) };
    const enroll = opts.enroll ? readEnrollment(opts.enroll) : [];
    if (opts.seen) { // Thomas acknowledged: what changed, and any history gap, restart from here
      state.items = {}; state.unassigned = 0;
      if (state.workstreams) delete state.workstreams.gapSince;
      for (const pr of Object.values(state.prs)) pr.baselineHead = pr.last?.head;
    }
    const src = opts.fixture ? fixtureSources(opts.fixture) : liveSources();
    const note = (key, text, at = nowIso) => {
      const item = (state.items[key] ??= { changes: [] });
      const changes = [...item.changes, `${at} ${text}`];
      // Past the cap the oldest lines go, but their count and earliest time stay visible.
      for (const dropped of changes.splice(0, Math.max(0, changes.length - MAX_CHANGES))) {
        const time = dropped.split(" ")[0];
        item.omitted = { count: (item.omitted?.count ?? 0) + 1, since: item.omitted && item.omitted.since < time ? item.omitted.since : time };
      }
      item.changes = changes;
    };
    const coverage = {};
    const attempt = (source, read) => {
      let error = null;
      try { error = read() ?? null; } catch (cause) { error = category(cause); }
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
    // Cursors first: the brief is a pure function of them, so a pass that dies in between is rebuilt by the next one.
    writeAtomic(stateFile, state);
    writeAtomic(opts.out, brief);
    return { brief };
  } finally {
    releaseLock(lock, owner);
  }
}

/** The Workstream store file, read without its lock: the store replaces the file by rename, so any read is one whole generation. */
function readStore(file) {
  let database;
  try { database = JSON.parse(readFileSync(file, "utf8")); } catch (error) { throw new SourceError(fileCategory(error)); }
  if (database?.formatVersion !== STORE_FORMAT_VERSION || !Number.isSafeInteger(database.nextSequence) || !Array.isArray(database.events)) {
    throw new SourceError("parse-error");
  }
  return database;
}

function readWorkstreams(src, state, enroll, note) {
  const database = src.store();
  const gap = () => (state.workstreams.gapSince === undefined ? null : `unrecoverable gap since sequence ${state.workstreams.gapSince}: expired history was not replayed`);
  const after = state.workstreams?.after;
  if (after === undefined) { // first pass: baseline at the current sequence; history before it is not "since"
    state.workstreams = { after: database.nextSequence - 1 };
    return null;
  }
  // Mirrors WorkstreamStore.watch: replay needs every event after the cursor to still be retained.
  const firstRetained = database.events.length ? database.events[0].sequence : database.nextSequence;
  if (after < firstRetained - 1) state.workstreams.gapSince ??= after;
  const byWorkstream = new Map(enroll.filter((e) => e.workstream_id).map((e) => [e.workstream_id, e]));
  for (const event of database.events.filter((e) => e.sequence > after)) {
    const types = (event.records ?? []).map((record) => token(record.type));
    const entry = byWorkstream.get(event.workstreamId);
    if (entry) note(prKey(entry), `workstream ${token(event.workstreamId)}: ${types.join(", ")} (rev ${Number(event.revision)})`, isoOrNow(event.recordedAt));
    else state.unassigned += types.length;
  }
  state.workstreams.after = Math.max(after, database.nextSequence - 1);
  return gap();
}

function readWorkers(src, state, workers, note, now) {
  const first = state.workers === null;
  const seen = {};
  let unreadable = 0;
  let names;
  try { names = readdirSync(src.statusDir); } catch (error) { throw new SourceError(fileCategory(error)); }
  for (const name of names) {
    if (!name.endsWith(".json")) continue; // the writer's temp files end in .tmp
    const id = token(name.slice(0, -".json".length));
    const file = path.join(src.statusDir, name);
    let status;
    try { status = JSON.parse(readFileSync(file, "utf8")); } catch { unreadable++; continue; }
    // Only state and time leave this function: the status line is free text and is never read.
    const current = { state: token(status.state), updated: isoOrNull(status.updated) };
    seen[id] = current;
    const before = state.workers?.[id];
    if (!first && before?.updated !== current.updated) {
      note(workerKey(id), `${before ? `${before.state} → ` : ""}${current.state}`, current.updated ?? undefined);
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
  try { obs = observePr(src, entry); } catch (cause) { return { entry, key, error: category(cause), pr, cards }; }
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
      if (pr.last[field] !== undefined && pr.last[field] !== current[field]) note(key, `${field} ${pr.last[field] || "none"} → ${current[field] || "none"}`);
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
    let card;
    try { card = JSON.parse(readFileSync(path.resolve(baseDir, ref), "utf8")); } catch (cause) {
      cards[`${kind}Error`] = true;
      cards.errors.push(`${entry.item_id} ${kind}: ${fileCategory(cause)}`);
      continue;
    }
    if (isObject(card) && Object.hasOwn(card, "schema")) {
      card = unwrapSnapshot(card, kind, ref);
      if (card === null) { cards[`${kind}Mismatch`] = true; continue; }
    }
    cards[kind] = card;
  }
  return cards;
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * A loop-cards snapshot `{schema, kind, choices, card}` counts only as exactly what loop-cards' snapshot() writes: the
 * file is named `<offerRef>.json` of its card, and schema, kind and choices are the module's own. Otherwise null.
 */
function unwrapSnapshot(envelope, kind, ref) {
  try {
    const { schema, kind: declared, choices, card } = envelope;
    const intact = Object.keys(envelope).sort().join(",") === "card,choices,kind,schema" && isObject(card)
      && schema === SCHEMA && declared === kind && kindOf(card) === kind && isDeepStrictEqual(choices, CHOICES[kind])
      && path.basename(ref) === `${offerRef(card)}.json`;
    return intact ? card : null;
  } catch {
    return null; // a malformed envelope only makes this item Unknown
  }
}

/** loop-cards decides: the Result must approve exactly this Plan's offerRef and validate against it. */
function checkCards(plan, result) {
  try {
    const planOk = isObject(plan) && validatePlan(plan).length === 0;
    const refOk = planOk && isObject(result) && result.approved_plan_ref === offerRef(plan);
    const resultOk = refOk && validateResult(result, plan).length === 0;
    return { planOk, refOk, resultOk };
  } catch {
    return { planOk: false, refOk: false, resultOk: false }; // a card loop-cards cannot check is never Ready
  }
}

const evidenceText = (result) => {
  if (!result) return "none";
  if (!Array.isArray(result.verified) || typeof result.candidate_ref !== "string") return "malformed";
  const count = (status) => result.verified.filter((row) => row?.status === status).length;
  return `${short(result.candidate_ref)}: ${count("pass")} pass, ${count("fail")} fail, ${count("missing")} missing`;
};

function observePr(src, entry) {
  const graph = src.pr(entry.repo, entry.number);
  if (!graph?.headRefOid || !graph?.reviewThreads?.nodes) throw new SourceError("parse-error");
  const commit = graph.commits?.nodes?.[0]?.commit;
  const contexts = commit?.statusCheckRollup?.contexts;
  const threads = graph.reviewThreads.nodes;
  const unresolved = threads.filter((thread) => !thread.isResolved).length;
  const complete = graph.reviewThreads.pageInfo?.hasNextPage === false;
  const raw = [
    ...threads.flatMap((thread) => thread.comments?.nodes ?? []).map((c) => [c.createdAt, c.author]),
    ...(graph.comments?.nodes ?? []).map((c) => [c.createdAt, c.author]),
    ...(graph.reviews?.nodes ?? []).map((r) => [r.submittedAt, r.author]),
  ];
  // A review and its first thread comment share author and time: count that action once.
  const comments = [...new Map(raw.filter(([at]) => isoOrNull(at)).map(([at, author]) => {
    const login = token(author?.login ?? "ghost");
    return [`${login}@${at}`, { at, login, human: author?.__typename === "User" }];
  })).values()];
  return {
    url: `https://github.com/${entry.repo}/pull/${entry.number}`,
    head: token(graph.headRefOid), headsAgree: commit?.oid === graph.headRefOid,
    state: token(graph.state), draft: graph.isDraft === true,
    merge: graph.mergeStateStatus ? token(graph.mergeStateStatus) : "", review: graph.reviewDecision ? token(graph.reviewDecision) : "",
    autoMerge: graph.autoMergeRequest === undefined ? null : Boolean(graph.autoMergeRequest), // null: not read
    checks: summarizeChecks(contexts?.nodes ?? []),
    checksComplete: !commit?.statusCheckRollup || contexts?.pageInfo?.hasNextPage === false,
    unresolved, threadsComplete: complete, unresolvedText: `${unresolved}${complete ? "" : "+"}`, comments,
  };
}

/** A check link is published only cut to exactly https://github.com/<owner>/<repo>/actions/runs/<digits>; otherwise none. */
export function checkLink(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const run = parsed.protocol === "https:" && parsed.host === "github.com" ? /^\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/(\d+)(?:\/|$)/.exec(parsed.pathname) : null;
  return run ? `https://github.com/${run[1]}/${run[2]}/actions/runs/${run[3]}` : null;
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
      const link = checkLink(check.detailsUrl ?? check.targetUrl);
      if (link && !checks.failing.includes(link)) checks.failing.push(link);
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
    if (!obs.headsAgree) gaps.push("checks were read for another commit than the PR head");
    if (!obs.checksComplete) gaps.push("checks not fully read");
    if (obs.unresolved > 0) blockers.push(`${obs.unresolvedText} unresolved review thread(s)`);
    if (obs.checks.failed) blockers.push(`${obs.checks.failed} failing check(s)`);
    if (obs.draft) blockers.push("draft");
    if (obs.review === "CHANGES_REQUESTED") blockers.push("changes requested");
    if (MERGE_HOLD[obs.merge]) blockers.push(MERGE_HOLD[obs.merge]);
    else if (obs.merge !== "CLEAN") gaps.push(`merge state ${obs.merge || "missing"}: not confirmed clean`);
    if (obs.autoMerge) blockers.push("automatic merge is armed: it could land without Thomas's verdict");
    else if (obs.autoMerge === null) gaps.push("automatic merge state not read");
    if (!obs.threadsComplete) gaps.push("review threads not fully read");
    if (obs.checks.total === 0) gaps.push("no checks reported");
    if (obs.checks.skipped) gaps.push(`${obs.checks.skipped} check(s) skipped`);
    if (obs.checks.pending) gaps.push(`${obs.checks.pending} check(s) pending`);
  }
  const { plan, result } = cards;
  const { planOk, refOk, resultOk } = checkCards(plan, result);
  if (cards.planError) gaps.push("Plan card unreadable");
  else if (cards.planMismatch) gaps.push("Plan snapshot does not match its name or schema");
  else if (!plan) gaps.push("no Plan joined");
  else if (!planOk) gaps.push("Plan card invalid");
  if (cards.resultError) gaps.push("Result card unreadable");
  else if (cards.resultMismatch) gaps.push("Result snapshot does not match its name or schema");
  else if (!result) gaps.push("no Result joined");
  else if (planOk && !refOk) gaps.push("Result's approved Plan ref does not match the joined Plan");
  else if (planOk && !resultOk) gaps.push("Result card invalid against its Plan");
  if ([plan, result].some((card) => isObject(card) && card.item_id !== entry.item_id)) gaps.push(`cards are not all for ${entry.item_id}`);
  if (resultOk) {
    // Held as loop-cards' renderResult holds: a non-pass row, a clean-VM pass of another revision, a missing clean review.
    for (const row of result.verified) {
      if (row.status !== "pass") blockers.push(`evidence ${row.id}: ${row.status}`);
      else if (row.produced_by.kind === "vm-clean" && row.produced_by.revision !== result.candidate_ref) blockers.push(`evidence ${row.id}: ran on a different revision`);
    }
    const atHead = (result.reviews ?? []).filter((review) => review.head === result.candidate_ref);
    if (plan.requires_clean_review && !(atHead.length && atHead.every((review) => review.open_findings === 0))) blockers.push("no clean independent review at this head");
    if (obs && result.candidate_ref !== obs.head) gaps.push(`stale head: Result checked ${short(result.candidate_ref)}, PR head is ${short(obs.head)}`);
  }
  if (blockers.length) return ["Hold", `${blockers.join("; ")}${gaps.length ? `. Gaps: ${gaps.join("; ")}` : ""}`];
  if (gaps.length) return ["Unknown", gaps.join("; ")];
  return ["Ready for judgment", `Result for ${short(obs.head)}: all ${result.verified.length} promised evidence row(s) pass; ${obs.checks.passed} check(s) green, 0 unresolved review threads, merge state clean, not draft`];
}

function prItem({ entry, key, obs, error, pr, cards }, state, coverage) {
  const historyGap = entry.workstream_id && !coverage.workstreams.ok ? ["Workstream history not fully read"] : [];
  const [assessment, reason] = assessPr({ entry, obs, cards, gaps: historyGap });
  const head = obs?.head ?? pr.last?.head;
  const candidate = typeof cards.result?.candidate_ref === "string" ? cards.result.candidate_ref : undefined;
  // With a Result, staleness is exact; without one, a head move since the baseline is the only signal.
  const staleHead = Boolean(head && (candidate ? candidate !== head : pr.baselineHead && head !== pr.baselineHead));
  const why = [
    reason,
    error ? `error: ${error}; last good GitHub read ${coverage.github.lastOk ?? "never"}` : null,
    staleHead ? "evidence may be stale: the PR head is not the one the evidence was gathered on" : null,
  ].filter(Boolean).join(". ");
  return {
    item_id: entry.item_id, what_changed: changesOf(state, key), assessment, why,
    evidence_links: [`https://github.com/${entry.repo}/pull/${entry.number}`, ...(obs?.checks.failing.slice(0, 5) ?? [])],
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
      item_id: id, what_changed: changesOf(state, workerKey(id)), assessment, why,
      evidence_links: w ? [pathToFileURL(w.file).href] : [], needs_thomas: w?.state === "needs-you",
    };
  });
}

function liveSources() {
  const gh = (args) => {
    let output;
    try {
      output = execFileSync("gh", args, {
        encoding: "utf8", timeout: GH_TIMEOUT_MS, killSignal: "SIGTERM", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
      });
    } catch (error) {
      throw new SourceError(error.code === "ENOENT" ? "not-found" : error.code === "ETIMEDOUT" || error.signal ? "timeout" : "gh-failed");
    }
    try { return JSON.parse(output); } catch { throw new SourceError("parse-error"); }
  };
  const storeDir = process.env.PI_WORKBENCH_WORKSTREAM_DIR ?? path.join(homedir(), ".pi-workbench", "workstreams");
  return {
    store: () => readStore(path.join(storeDir, "workstreams.json")),
    statusDir: path.join(homedir(), ".pi-workbench", "workers", "status"),
    pr: (repo, number) => {
      const [owner, name] = repo.split("/");
      const pullRequest = gh(["api", "graphql", "-f", `query=${PR_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`])?.data?.repository?.pullRequest;
      if (!pullRequest) throw new SourceError("not-found");
      return pullRequest;
    },
  };
}

/** Test mode: the same reads from fixture JSON (README.md names the files). */
function fixtureSources(dir) {
  const gh = (repo, number) => {
    const entry = JSON.parse(readFileSync(path.join(dir, "gh.json"), "utf8"))[`${repo}#${number}`];
    if (!entry || entry.error) throw new SourceError(ERROR_CATEGORIES.includes(entry?.error) ? entry.error : "not-found");
    return entry;
  };
  return {
    store: () => readStore(path.join(dir, "workstreams.json")),
    statusDir: path.join(dir, "workers"),
    pr: (repo, number) => gh(repo, number).pr,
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

/**
 * Take the pass lock: a complete `pid token` file linked into place; the link fails while any lock exists, so a lock
 * is never replaced, only created. A live owner is never evicted, however old its lock. Returns this owner's token, or
 * null when another pass holds the lock (or is recovering it).
 */
export function acquireLock(file, depth = 0) {
  const token = randomBytes(16).toString("hex");
  const temporary = `${file}.${token}.tmp`;
  writeFileSync(temporary, `${process.pid} ${token}`, { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { linkSync(temporary, file); return token; } catch (error) { if (error.code !== "EEXIST") throw error; }
      const seen = readLock(file);
      if (seen && alive(seen.pid)) return null;
      if (depth >= MAX_RECOVERY_DEPTH || !recoverDeadLock(file, depth)) return null;
    }
    return null;
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Remove a dead owner's lock while holding `<lock>.recovery`, itself a lock of the same kind, held only for a recheck
 * and an unlink. Safe for any number of contenders: while the dead lock exists nobody can create one (link fails), its
 * owner cannot release it, and only the one recovery holder may remove it; then every contender races on the link,
 * which exactly one wins. A recovery lock left by a killed recoverer is recovered the same way, one level up.
 */
function recoverDeadLock(file, depth) {
  const recovery = `${file}.recovery`;
  const token = acquireLock(recovery, depth + 1);
  if (!token) return false;
  try {
    const seen = readLock(file);
    if (seen && !alive(seen.pid)) unlinkSync(file);
    return true;
  } finally {
    releaseLock(recovery, token);
  }
}

/** Release only our own lock. While its owner lives, nobody else removes or replaces it, so read-then-unlink is safe. */
export function releaseLock(file, token) {
  if (readLock(file)?.raw === `${process.pid} ${token}`) unlinkSync(file);
}

function readLock(file) {
  try { const raw = readFileSync(file, "utf8"); return { raw, pid: Number(raw.split(" ")[0]) }; } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true; // unreadable owner: never assume it is dead
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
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

const category = (error) => (ERROR_CATEGORIES.includes(error?.category) ? error.category : "read-failed");
const fileCategory = (error) => (error?.code === "ENOENT" ? "not-found" : error instanceof SyntaxError ? "parse-error" : "read-failed");
const isoOrNull = (value) => (typeof value === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value) ? value : null);
const isoOrNow = (value) => isoOrNull(value) ?? undefined;
const prKey = (entry) => `pr:${entry.lane}/${entry.item_id}`;
const changesOf = (state, key) => {
  const item = state.items[key];
  return [...(item?.omitted ? [`${item.omitted.count} older change(s) not shown since ${item.omitted.since}`] : []), ...(item?.changes ?? [])];
};
const workerKey = (id) => `worker:${id}`;
const short = (sha) => String(sha ?? "").slice(0, 7);
const token = (value) => (/^[\w.:@\[\]-]{1,100}$/.test(String(value)) ? String(value) : "other");

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  // launchd stops a job with SIGTERM: finish the synchronous pass, whose finally releases the lock, then exit.
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => { process.exitCode = 128 + (signal === "SIGTERM" ? 15 : 2); });
  try {
    const result = collect(parseArgs(process.argv.slice(2)));
    if (result.skipped) {
      console.error("cockpit-brief: skipped, another pass holds the lock");
      process.exitCode = 75;
    }
  } catch (error) {
    console.error(`cockpit-brief: ${error instanceof SourceError ? error.category : String(error?.message ?? error).split("\n")[0].slice(0, 200)}`);
    process.exitCode = 1;
  }
}
