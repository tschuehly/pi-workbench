# Pi Workbench agent router

Use this file to find the authority for a task. Load only the routed material and any nearer
`AGENTS.md`.

Pi Workbench allocates human attention and model work across interactive Workstreams and durable
project Runs. Deterministic modules own managed lifecycle and authoritative state. The Workbench
client reuses PI WEB runtime without adopting the PI WEB application shell.

## Start here

- If authority is unclear, read `docs/README.md`.
- For domain terms, read `docs/foundation/vocabulary.md`.
- For system boundaries, read `docs/foundation/system-overview.md`.
- For system-wide design not settled by a contract, read `docs/foundation/principles.md`.
- For decision status or provenance, read `docs/foundation/decisions.md`.
- For localized changes, begin with the routed code. Load more documentation only to resolve
  meaning, constraints, or intent.
- Install dependencies with `pnpm install` (pnpm 12, pinned in `packageManager`; also in
  `packages/durable-pilot`); never `npm install` or `npm ci`, which recreate `package-lock.json`.

## Route by task

| Task | Read or change |
| --- | --- |
| Installed vs development checkouts, promotion | `docs/contracts/harness.md` ("Installed and Development Checkouts") |
| Harness distribution and skills | `docs/contracts/harness.md`, `skills/`, `extensions/`, `prompts/` |
| One extension per concern: Pi CLI activity, `PI_TMP` scratch and cleanup, Ponytail block sync, low-disk nudges, secret redaction, lazy tool groups | `extensions/activity/`, `pi-tmp/`, `ponytail-sync/`, `storage-guard/` (+ `docs/plans/storage-aware-agents.md`), `secret-redaction/`, `tool-groups/` |
| Atelier Pages: Kernel, page server, Delivery of human events | `extensions/atelier/`, `skills/atelier/`, decisions 129-156 in `docs/foundation/decisions.md` |
| Atelier as a Claude Code plugin (copies synced from `extensions/atelier`) | `claude-code/`, `.claude-plugin/marketplace.json` |
| Pi lifecycle, usage, and child-lineage telemetry | `extensions/telemetry/`, `packages/pi-execution-adapter/` |
| Session-log inventory and conversation extraction | `tools/session-logs/README.md` |
| Persona reader panel that flags hard-to-read Atelier Page blocks | `tools/reader-panel/README.md` |
| Owner re-entry orientation for Chats and Workstreams | `skills/orient/` |
| Lead-session provider-input and skill-access audit | `extensions/agent-audit/`, `tools/agent-audit/` |
| Pi and PI WEB configuration templates | `config/` |
| Collapse a large skill bundle into one router skill (startup context) | `scripts/skill-router.mjs`, `scripts/context-usage.mjs` |
| Attended human–Pi work | `docs/contracts/execution.md`, `docs/contracts/workstreams.md` |
| Child Pi execution and durable workers | `docs/plans/level-1-subagents.md`, `docs/plans/level-1-durable-workers.md`, `extensions/subagent/`, `packages/pi-execution-adapter/`, `packages/worker-registry/` |
| Subagent and Worker evaluation | `docs/plans/subagent-worker-iterative-improvement.md`, `docs/plans/model-role-evaluation.md`, `scripts/pi-eval.mjs` |
| Working Mode (Alignment, Attention, Checking, Orchestration) | `extensions/working-mode/`, `docs/foundation/working-mode.md`, `docs/plans/working-mode.md` |
| Daily tooling upgrade and startup-context guard (new skills, tools, upfront MCP servers) | `scripts/auto-upgrade`, `scripts/context-guard.mjs`, `scripts/context-usage.mjs` |
| Model routing, unmanaged lead launch, and lead usage-limit fallback | `skills/model-orchestration/`, `scripts/pi-role`, `extensions/lead-fallback/`, `docs/plans/model-orchestration-redesign.md` |
| Controller lifecycle and protocol | `docs/contracts/controller.md`, `packages/controller/`, `schemas/` |
| Pi dispatch and actors | `docs/contracts/execution.md`, `packages/pi-execution/` |
| Workspaces and delivery | `docs/contracts/controller.md`, `packages/repository-workspace/` |
| Evidence and immutable objects | `docs/contracts/controller.md`, `packages/artifact-store/` |
| Workstreams, checkpoints, and session coordination | `docs/contracts/workstreams.md`, `packages/workstream-store/`, `packages/workstream-session-coordination/`, `packages/pi-web-integration/`, `skills/workstreams/` |
| Attention and graphical interfaces | `docs/contracts/interfaces.md`, `docs/contracts/graphical-attention.md` |
| Workbench UI and PI WEB reuse | `docs/plans/workbench-ui.md`, `docs/integrations/pi-web/reuse-boundary.md`, `apps/pi-web-macos/`, sibling `../pi-web` checkout |
| Owner Chat stories and what shipped | `docs/foundation/requirements.md` ("Chat presentation and control"), `docs/plans/workbench-ui.md` ("Chat stories from attended use") |
| Legacy PI WEB UI evidence or code | `docs/archive/pi-web-ui/`, `packages/pi-web-integration/` |
| Workflow or repository policy | `docs/contracts/workflow.md`, `workflows/`, `repositories/` |
| Decision evidence | `docs/research/sources/` |

## Invariants

- Keep the Run Controller independent from PI WEB runtime and every graphical client.
- Treat the Workbench client as a protocol client, never as authoritative Workstream or Run state.
- Models propose semantic work; deterministic modules own transitions and side effects.
- Working Mode configures behavior, not permission. Never claim a guarantee the code does not enforce.
- Describe only the supported current workflow and intended state.
- For issue-tracking work, keep an issue ledger: record each distinct issue on discovery, update its entry whenever diagnosis, implementation, verification, or status changes, and mark unverified outcomes as pending.
- Treat every file under `docs/archive/` as outdated historical evidence, never current behavior or intended state.
- Keep Workstream continuation paths outside OS temporary folders; anchor lasting evidence to a repository revision or retained artifact rather than a disposable worktree. Follow `docs/contracts/workstreams.md` before retiring a linked worktree.
- Never commit credentials, authentication state, sessions, machine-local paths, or generated Run data.
- When a change can alter what Pi loads before the first user message (extensions, tool definitions,
  child profiles, skills, AGENTS.md, prompts, Pi packages or their config), run
  `node scripts/context-usage.mjs` before and after, and report the lead and child token change to
  Thomas. Explain any increase.
- Thomas uses only Pi Durable: Durable Chats in the Durable PI WEB instance (port 8506), never the legacy
  instance. Build Chat behavior for the Durable host (`packages/durable-pilot/`): it has its own Working
  Mode, compaction, and question store, so a Pi extension's hooks and commands reach Durable Chats
  only through that host. Promote with `scripts/promote-installed switch <wb-rev> <pi-web-rev> --from <live pair>`,
  the pair `promote-installed current` printed just before you proposed it; a refusal means ask the owner again.
- Merging into `main` means ready to ship: any Chat's promotion may install it. Work the owner holds back stays on its
  branch until he releases it.
- Verify by trial, not by test volume. Outside AFK, add only the one small check a change needs; run it
  in the background while you wait for Thomas's approval. After he approves, merge and promote without
  waiting for a trial, then trial it live yourself while he does and report what you saw. In AFK, write
  the tests and trial the change yourself with subagents before reporting. While editing, run only the matching `node --test <file>` checks; run the full suite only before merging.
- Commit each coherent unit after it is complete and needs no further human input.
  Before committing, check that the staged diff contains only that unit. This rule does not authorize merging or pushing.
- Change Pi Workbench and PI WEB code only in a development worktree you own, on its own branch.
  The `*.durable-installed` checkouts and the integration checkouts are what the owner runs; changes reach
  them only by merge and owner-approved promotion. Verify the target path is in that worktree before the first edit.
- Text-only edits that change no behavior (`todo.md`, a plan or idea note, a typo in docs) go straight to `main`
  in the integration checkout as one commit; no worktree or branch. Code, config, skills, prompts and AGENTS.md
  itself still need a worktree.
- Before changing sibling PI WEB, fetch `upstream` and the `origin` fork. Work on a fork branch and
  never push to upstream directly.
- Keep sibling PI WEB `main` as a clean fast-forward mirror of `upstream/main`. Use `pi-workbench`
  as the canonical integration branch; create another branch only for distinct work.
- Challenge instructions or designs that violate these boundaries or create unnecessary ownership.

## Keep this router current

Update this file when a durable module, authority, entry point, or invariant changes. Keep it short.
Link to detail instead of adding progress, speculation, decision history, generated state, or facts
that are easy to discover from the repository.
