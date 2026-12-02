# Cockpit return brief collector

`collect.mjs` prepares the Cockpit "since you last looked" brief before Thomas returns. One pass observes what changed, assesses each enrolled item by fixed rules, and publishes one JSON file. It is a plain Node script: no model, no Pi process, no dependencies.

```sh
node tools/cockpit-brief/collect.mjs --out <served-dir>/brief.json --state <private-dir> --enroll enroll.json
```

## Safe under the no-unattended-agents rule

The collector only observes and publishes. It never starts, steers, retries or approves work, never opens or reopens a chat, never sends a notification, and never wakes an agent. Its only subprocesses are `workstreams watch` and read-only `gh pr view` / `gh api graphql` queries. Scheduling it (see `com.tschuehly.cockpit-brief.plist.example`, not installed) runs this script and nothing else.

## What it reads

| Source | Read | Kept |
|---|---|---|
| Workstream store | `workstreams watch --after <cursor>`, paged | event sequence, workstream id, record types, revision. Payloads are dropped. |
| Worker status files | `~/.pi-workbench/workers/status/*.json` | state, the latest status line (redacted, 200 chars), update time. A `working` file with no update for over 2 h is flagged "possibly stale": a status file is a report, not proof of liveness. |
| Enrolled PRs | `gh pr view --json headRefOid,state,isDraft,mergeStateStatus,reviewDecision,url,statusCheckRollup`, plus one GraphQL query for review threads, comments and reviews | head, state, draft, merge state, review decision, check counts and failing-check links, unresolved-thread count, and new human comments since the cursor as a count and author logins. No body field is requested. |
| Plan and Result cards | the enrollment's `plan_ref` / `result_ref` (loop-cards JSON, paths relative to the enrollment file) | promised evidence ids, verified row ids and `pass`/`fail`/`missing` status, `candidate_ref`, `item_id`. No `observed` text. |

Enrollment (`--enroll`): `[{repo: "owner/name", number, item_id, lane, workstream_id?, plan_ref?, result_ref?}]`. A Workstream event joins an item only through its `workstream_id`; everything not joined is counted in `unassigned_activity_count`, never guessed into a lane. Worker changes are listed in the `workers` lane and counted as unassigned.

Telemetry and session logs are not read: they can hold prompt text.

## What it writes

- `--out`: the brief, written to a temp file and renamed into place (mode 600). Shape: `{generatedAt, coverage: {workstreams|workers|github|cards: {ok, lastOk, error}}, lanes: {<lane>: {items: [{item_id, what_changed[], assessment, why, evidence_links[], needs_thomas, revision?, evidence_may_be_stale?}]}}, unassigned_activity_count}`.
- `--state`: private cursors (`cursors.json`, the same atomic write) and `collect.lock`. Keep it outside the served directory.

A pass holding the lock makes another pass exit 75 without writing; a lock whose process is gone, or older than 30 minutes, is taken over. Every subprocess has a 30 s timeout.

## Assessment rules (grill D15)

Green checks, a Worker reporting `done` or Workstream activity never make an item Ready on their own.

- **Ready for judgment** only when a Plan and Result are joined, every promised evidence row is `pass`, `candidate_ref` equals the current PR head, checks are green, no review thread is unresolved and the PR is not a draft. `needs_thomas` is true only here. Thomas, not the collector, gives the verdict.
- **Hold** plus any gap for a known blocker: an unresolved thread, a failing check, a draft, changes requested, merge conflicts, or a `fail`/`missing` evidence row (including a promised id with no row).
- **Unknown** plus the gap: no Plan or Result joined, an unreadable card or source, a stale head (`candidate_ref` is not the head), a skipped, pending or absent check, more than 100 review threads, or unread Workstream history for a joined item. A failed source is never reported as zero findings.
- **Closed** for a merged or closed PR.

`what_changed` accumulates timestamped lines since the baseline (the first pass, or the last `--seen`): first observation, head moves ("evidence may be stale"), field changes, new human comments, joined Workstream events, Worker transitions. A rerun over the same input adds nothing, including a rerun after a crash that published the brief but lost the cursors. Only `--seen` clears it; polling or opening the page never does.

## Tests

`node --test tools/cockpit-brief/collect.test.mjs` runs the script against fixtures (`--fixture <dir>`: `workstreams.json` `{events, firstRetained?, limit?}` or `{error}`, `workers/*.json`, `gh.json` `{"owner/name#n": {view, threads} | {error}}`). `--now <iso>` pins the clock.
