# Cockpit return brief collector

`collect.mjs` prepares the Cockpit "since you last looked" brief before Thomas returns. One pass observes what changed, assesses each enrolled item by fixed rules, and publishes one JSON file. It is a plain Node script: no model, no Pi process, no dependencies.

```sh
node tools/cockpit-brief/collect.mjs --out <served-dir>/brief.json --state <private-dir> --enroll enroll.json
```

## Safe under the no-unattended-agents rule

The collector only observes and publishes. It never starts, steers, retries or approves work, never opens or reopens a chat, never sends a notification, and never wakes an agent. Its only subprocesses are read-only `gh pr view` and `gh api graphql` queries. Scheduling it (see `com.tschuehly.cockpit-brief.plist.example`, not installed) runs this script and nothing else.

## What it reads

| Source | Read | Published |
|---|---|---|
| Workstream store | `~/.pi-workbench/workstreams/workstreams.json` (or `$PI_WORKBENCH_WORKSTREAM_DIR`), read directly, see below | event sequence, workstream id, record types, revision. Payloads are never read out. |
| Worker status files | `~/.pi-workbench/workers/status/*.json` | state, update time, age, and a "possibly stale" flag for `working` with no update for over 2 h (a status file is a report, not proof of liveness). The free-text status line is never published. |
| Enrolled PRs | `gh pr view --json headRefOid,state,isDraft,mergeStateStatus,reviewDecision,statusCheckRollup,autoMergeRequest`, plus one GraphQL query for the head, review threads, comments and reviews | head, state, draft, merge state, review decision, whether an automatic merge is armed, check counts, failing check names, unresolved-thread count, and new human comments since the cursor as a count and author logins. No body field is requested. A check link is published only as a `https://github.com/<owner>/<repo>/actions/runs/<id>…` path without query or fragment. |
| Plan and Result cards | the enrollment's `plan_ref` / `result_ref` (loop-cards JSON, paths relative to the enrollment file) | evidence ids, row status `pass`/`fail`/`missing`, `candidate_ref`, `item_id`. No `observed` text. |

**Why the store file and not `workstreams watch`:** the CLI takes the store's `mkdir` lock (`packages/workstream-store/src/adapters.js`), and killing it on a timeout would strand that lock for every Workstream writer. The store replaces its file by write-then-rename, so a lock-free read always sees one complete generation. The collector checks `formatVersion` 1 and mirrors `WorkstreamStore.watch`: replay when every event after the cursor is still retained, otherwise an unrecoverable gap.

Enrollment (`--enroll`): `[{repo: "owner/name", number, item_id, lane, workstream_id?, plan_ref?, result_ref?, plan_ref_sha?}]`. A Workstream event joins an item only through its `workstream_id`; everything not joined is counted in `unassigned_activity_count`, never guessed into a lane. Worker changes are listed in the `workers` lane and counted as unassigned.

Source errors are published only as fixed categories: `gh-failed`, `timeout`, `parse-error`, `not-found`, `read-failed`. Telemetry and session logs are not read: they can hold prompt text.

## What it writes

- `--state`: private cursors (`cursors.json`, temp file then rename) and `collect.lock`. Keep it outside the served directory.
- `--out`: the brief, written after the cursors by the same temp-file rename (mode 600). The brief is a pure function of the cursors, so a pass that dies between the two writes is rebuilt by the next pass without duplicates. Shape: `{generatedAt, coverage: {workstreams|workers|github|cards: {ok, lastOk, error}}, lanes: {<lane>: {items: [{item_id, what_changed[], why, evidence_links[], needs_thomas, revision?, evidence_may_be_stale?, assessment, checkedAt}]}}, unassigned_activity_count}`.

**Lock.** A pass links a complete `pid token` file into place; a second pass exits 75 without writing. A lock is taken over only when its pid is dead, by renaming it to a unique name and rechecking that it is the lock judged dead (so two recoverers cannot both win). A live owner is never evicted, however old its lock. SIGTERM lets the synchronous pass finish and release the lock; `gh` calls time out after 60 s with SIGTERM.

## Assessment rules (grill D15)

Every assessment is worded as of its observation, e.g. `"assessment": "Ready for judgment when checked"` with `checkedAt` (the pass's `generatedAt`). It is never a claim about readiness now. Green checks, a Worker reporting `done` or Workstream activity never make an item Ready on their own.

- **Ready for judgment** only when a valid Plan and Result are joined, both name the enrolled `item_id`, the Result's `approved_plan_ref` equals the Plan's `offerRef` from `extensions/atelier/loop-cards.mjs` (optionally `sha256:`-prefixed; or the enrollment's `plan_ref_sha`), both cards pass that module's `validatePlan` / `validateResult` (exact evidence coverage, `produced_by` on every row), every row is `pass` and none is a clean-VM run of another revision, a Plan with `requires_clean_review` has a clean review at the candidate, `candidate_ref` equals the PR head read by both GitHub queries, checks are green, no review thread is unresolved, the merge state is `CLEAN`, no automatic merge is armed and the PR is not a draft. `needs_thomas` is true only here. Thomas, not the collector, gives the verdict.
- **Hold** plus any gap for a known blocker: an unresolved thread, a failing check, a draft, changes requested, merge state `DIRTY`, `BLOCKED` or `BEHIND`, an armed automatic merge ("it could land without Thomas's verdict"), a `fail`/`missing` evidence row, a clean-VM pass of another revision, or a missing clean review where the Plan requires one. These three are the holds loop-cards' `renderResult` shows; it does not export them, so the collector repeats those rules.
- **Unknown** plus the gap: no Plan or Result joined, an unreadable card, a card that fails loop-cards validation, cards for another item, a Result approving another Plan, a stale head (`candidate_ref` is not the head), a head that changed between the two GitHub reads, thread paging not confirmed complete, a skipped, pending or absent check, a merge state other than the above (`UNKNOWN`, `UNSTABLE`, missing), an automatic-merge state that was not read, an unreadable source, or unread Workstream history for a joined item. A failed source is never reported as zero findings.
- **Closed** for a merged or closed PR.

`what_changed` accumulates timestamped lines since the baseline (the first pass, or the last `--seen`): first observation, head moves ("evidence may be stale"), field changes, new human comments, joined Workstream events, Worker transitions. A rerun over the same input adds nothing. An expired Workstream history keeps `coverage.workstreams` at `unrecoverable gap since sequence <cursor>` until `--seen`. Only `--seen` clears either; polling or opening the page never does.

## Tests

`node --test tools/cockpit-brief/collect.test.mjs` runs the script against fixtures (`--fixture <dir>`: `workstreams.json` in the store's own format, `workers/*.json`, `gh.json` `{"owner/name#n": {view, threads} | {error: "<category>"}}`) and, for the live paths, against a temporary `HOME` with a fake `gh` on `PATH`. `--now <iso>` pins the clock.
