# Provider usage panel

**Status:** implemented on branch `usage-panel` in Pi Workbench and the PI WEB fork, not yet tested or
promoted (2026-11-25). Gemini is deferred.

A gauge icon in the Workbench top bar opens a popover with the subscription limits of Codex, Claude,
Grok and GitHub Copilot. The same snapshot replaces `quota-axi` for model routing and the Claude quota
startup check. It reads Pi's own sign-ins from `~/.pi/agent/auth.json`; CodexBar is not needed.

## Pieces

| Piece | Where | Does |
| --- | --- | --- |
| Snapshot | `packages/durable-pilot/src/provider-usage.ts` | Fetches the four providers in parallel (10 s each) and prints one JSON snapshot in quota-axi's shape plus display fields |
| Cache | `skills/model-orchestration/scripts/quota-snapshot-cache.mjs` | Runs the snapshot at most once per 10 minutes under a lock; `--force` refetches. Cache file `~/.cache/pi-workbench/provider-usage.json` |
| Routing | `skills/model-orchestration/scripts/resolve-runtime-binding.mjs` | Unchanged logic; reads the cache as it read quota-axi |
| Startup check | `extensions/quota-startup/`, Durable `/quota-check` | Claude's row; a missing sign-in names `/login anthropic`. The Keychain and `claude auth login` repair is gone |
| Route | PI WEB fork `src/server/workbenchUsageRoutes.ts` | `GET /api/workbench/usage[?refresh=1]` runs the cache script from the checkout in `PI_WEB_DURABLE_HOST` |
| Panel | PI WEB fork `src/client/src/components/WorkbenchUsagePanel.ts` | Gauge icon in both top bars of `WorkbenchWindowTabs`; reads only while open |

## Data source per provider

| Provider (`provider` id) | Request | Credential | Windows |
| --- | --- | --- | --- |
| Codex (`openai`, alias row `codex`) | `GET chatgpt.com/backend-api/wham/usage`, `ChatGPT-Account-Id` | Pi `openai-codex`, else `openai` OAuth | `rate_limit.primary_window` / `secondary_window`: `used_percent`, `reset_at`, `limit_window_seconds` (lane by length); `credits.balance` |
| Claude (`claude`) | `GET api.anthropic.com/api/oauth/usage`, `anthropic-beta: oauth-2025-04-20` | Pi `anthropic` OAuth | `five_hour`, `seven_day` (or `seven_day_oauth_apps`), `seven_day_opus` → `model:opus`, `seven_day_sonnet` → `model:sonnet`; `extra_usage` cents |
| Grok (`xai`) | `GET cli-chat-proxy.grok.com/v1/billing?format=credits`, `x-xai-token-auth: xai-grok-cli` | Pi `xai` OAuth (refreshable), else `xai-auth` (pi-xai-oauth; not refreshed here) | `config.creditUsagePercent` (else `onDemandUsed/onDemandCap`), reset `currentPeriod.end`; amounts are `{ val }` cents |
| Copilot (`copilot`) | `GET api.github.com/copilot_internal/user`, `Authorization: token …`, VS Code editor headers | Pi `github-copilot` login's GitHub token (`refresh`), else `gh auth token` | `quota_snapshots.premium_interactions` / `chat` `percent_remaining`, `quota_reset_date` |

Status per row: `fresh`, `auth_required` (with the `/login …` remedy), `rate_limited` (HTTP 429,
`Retry-After` in the message) or `unavailable`. One failing provider never hides the others.

## Tokens and refresh

An OAuth login that expires within five minutes is refreshed through pi-ai's `Models.getAuth`, with
`PiAuthStore` as the credential store. That is Pi's own `auth.json` lock and format, so Pi, Durable
hosts and the snapshot refresh a rotating token only once. Tokens stay in the snapshot process: they
are never written to the snapshot, the cache, errors or the browser.

CodexBar, by contrast, never refreshes tokens it does not own. For Codex and Claude it delegates the
refresh to the vendor CLI (`codex app-server`, `claude /status`), and it caches its own copies in its
Keychain. Run from Pi, its CLI returned no data for any of these providers (no browser cookies, no
`~/.codex/auth.json`, and macOS blocks Node from CodexBar's data folders).

## Refresh cadence

- The cache keeps a snapshot for 10 minutes, the window the routing resolver already used. CodexBar
  defaults to an adaptive 2–30 minutes; older installs use 5 minutes, with a minimum of 1 minute.
- The panel fetches only when opened. Its **Refresh** button forces a new snapshot.
- Claude's usage endpoint returns 429 when polled too often. CodexBar then blocks background fetches
  until `Retry-After` (5 minutes by default) and keeps the last values on screen as stale. Here a 429
  shows as `rate_limited` until the next snapshot. Shortcut: the snapshot does not carry the last good
  values forward; add that if 429s show up in practice.

## Not done

- Gemini (deferred by Thomas). Its source would be `cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota`
  with a Pi `google-gemini-cli` login, as `@javargasm/pi-usage-bars` does.
- Grid layout with tiles has no top bar, so the icon is not reachable there.
- Muse quota for review panels still reads CodexBar's widget file (`references/checking.md`).
- Copilot free-tier fallback keys (`monthly_quotas`, `limited_user_quotas`) are not read.
- Nothing was run: no unit tests, no live trial, no `check-layout` screenshots.
