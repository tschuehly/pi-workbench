# Quota startup check

Checks Claude quota telemetry once when an interactive Pi process starts. Healthy telemetry is silent. The check reads Claude's row of the Workbench provider-usage snapshot (`packages/durable-pilot/src/provider-usage.ts`, cached by `skills/model-orchestration/scripts/quota-snapshot-cache.mjs`), which uses Pi's own `anthropic` sign-in. When that sign-in is missing or cannot be refreshed, it tells you to run `/login anthropic`. It never stores credentials. Non-interactive Pi modes do not prompt.

Use `/quota-check` to rerun the check. A failed check does not block Pi or attended child launches; model orchestration reports degraded quota telemetry until a later successful check.
