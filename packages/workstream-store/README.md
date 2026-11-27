# Workstream Store

User-local sparse Workstream ledgers and deterministic projections behind the contract in
[`docs/contracts/workstreams.md`](../../docs/contracts/workstreams.md).

## Interface

`WorkstreamStore` exposes asynchronous `create`, `append`, `inspect`, `list`, `watch`, and `close`
operations. Mutation inputs are runtime-validated and typed by `src/index.d.ts`. Revisions are per
Workstream; observation sequences are store-wide and ordered.

```js
import {
  InMemoryWorkstreamAdapter,
  WorkstreamStore,
} from "@pi-workbench/workstream-store";

const store = new WorkstreamStore({ adapter: new InMemoryWorkstreamAdapter() });
await store.create({
  workstreamId: "ws-1",
  idempotencyKey: "create-ws-1",
  title: "Example",
  producer: "owner",
});
```

Use `InMemoryWorkstreamAdapter` for contract tests. `FileWorkstreamAdapter` atomically persists the
ledger database in a caller-selected user-local directory. `createUserLocalWorkstreamStore()` uses
`~/.pi-workbench/workstreams` by default. Do not point it into the repository or commit its data.

`FileWorkstreamAdapter` writes compact `formatVersion: 1` JSON; it reads compact and older
pretty-printed files alike. Only writers take the cross-process lock. A read sees the complete file before or after a
writer’s atomic rename, without waiting for that writer. A stuck lock still blocks writes.
The Store's own `inspect`, `list`, and `watch` reuse the last validated parsed file while
the open file keeps the same device, inode, size, and nanosecond mtime and ctime; any change,
deletion, read error, or write attempt drops the cached copy. Public `transaction(callback, {
readOnly: true })` callbacks always receive a fresh, mutable copy whose changes are discarded, and
custom adapters receive no new contract. Detection relies on nanosecond file timestamps (APFS, ext4);
on coarse-timestamp filesystems a same-size in-place rewrite that bypasses the lock could be missed.

## Records

The accepted semantic records cover pending/confirmed/failed session associations, checkpoint
replacement/failure/staleness, durable Human Task changes and answers, relevant link changes,
latest-wins grouping and title changes, and the Workstream-level overview (`overview.replaced`:
`goal`, `doneWhen`, `description`, `history`; latest wins, projected as `overview` with provenance).
A confirmation carries either a complete machine/project/workspace anchor or no anchor; when both
pending and confirmed records omit it, the latter supports self-association by an already-running
attended session and remains eligible for PI WEB's append-only anchor repair. Partial confirmation anchors are rejected. Raw transcripts and routine
activity are intentionally not accepted. Closure is available only through `close`.

Failed launches remain as `failed` sessions with their association anchor and a provenance-bearing `launchFailure`. Explicit pre-creation cancellation uses `session.cancelled`, which removes the pending association from current projection while retaining a ledger tombstone; an association key accepted by any `session.pending` record is permanently occupied and cannot be reused after cancellation, failure, or confirmation. Pending checkpoint and fork derivations may carry their typed `derivationKind` for owning-host reconciliation. `checkpoint.stale` must name the latest confirmed checkpoint; it creates a
provenance-bearing `checkpointStaleness` value that only a later `checkpoint.replaced` clears.
Neither state is inferred from Chat or tool activity.

`checkpoint.visiting` lets a session that is not a member of this Workstream leave its own latest
checkpoint here; it projects the session with status `visiting`, and a later one replaces it. A
visiting session is never an association: it does not occupy the session id for
`SESSION_ASSIGNED_ELSEWHERE`, `list({ sessionId })` ignores it, and a later association in this
Workstream turns it into a normal pending/active session that keeps the visiting checkpoint;
cancelling or failing that association leaves it visiting. `checkpoint.failed` and `checkpoint.stale`
apply to visiting sessions as to active ones. Summary `next`, `waitingOn`, and `lastCheckpointAt`
include visiting checkpoints.

Promote this store, the `workstreams` CLI, and the PI WEB plugin together and restart the PI WEB
UI/API service. Rolling back to a pre-visiting reader once visiting records exist is unsupported:
old readers drop visitors and may wrongly report `SESSION_ASSIGNED_ELSEWHERE`.

A replacement checkpoint may carry `waitingOn` (`owner`, `agent`, or `external`); projection
exposes `null` when it is absent. `nextSessionPrompt` is legacy and optional: when present it must
be non-empty and at most 2,000 characters, and projection exposes `null` when it is absent. Clients
never derive a prompt from `next`.

A typed Human Task declares `answerKind` (`yes-no`, `choice`, or `free-text`), explicit `options`,
and `materiality` (`material` or `non-material`). The projection preserves the task's
`sourceSessionId`, status, answer, and durable answer receipt. `human-task.answered` is a separate
revision-checked mutation; its exact retry returns the original Workstream receipt. Legacy
`title`/`detail` tasks remain accepted as non-answerable tasks with null typing fields and retain
their prior remove-on-resolution projection behavior.

Exact idempotent retries return the first receipt. Changed input under the same key, stale revisions,
illegal session transitions, unknown fields or records, and oversized mutations are rejected with a
`WorkstreamStoreError` carrying a stable `code`.

`watch` returns ordered retained mutation events. If `afterSequence` predates retained events, it
returns current snapshots with `mode: "snapshot"` so clients can reconcile deterministically.
