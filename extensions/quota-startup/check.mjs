import path from "node:path";
import { fileURLToPath } from "node:url";
import { nodeBin } from "../background-bash/node-bin.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const QUOTA_CACHE_SCRIPT = path.resolve(here, "../../skills/model-orchestration/scripts/quota-snapshot-cache.mjs");

/** Claude's row of the Workbench provider-usage snapshot, read with Pi's own `anthropic` sign-in. */
export async function checkClaudeQuota(run) {
  return runAndClassify(run, nodeBin(), [QUOTA_CACHE_SCRIPT]);
}

export function noticeForQuotaCheck(check, manual) {
  if (check.status === "fresh") {
    return manual ? { level: "info", message: "Claude quota telemetry is fresh." } : undefined;
  }
  if (check.status === "rate-limited") {
    return manual
      ? { level: "warning", message: "Claude quota endpoint is rate limited. Child launches can proceed with degraded telemetry; retry /quota-check after the ten-minute cache expires." }
      : undefined;
  }
  if (check.status === "sign-in-required") {
    return { level: "warning", message: `Claude quota telemetry needs a Pi sign-in: run ${check.remedy ?? "/login anthropic"}, then /quota-check.` };
  }
  return {
    level: "warning",
    message: `Claude quota startup check could not inspect telemetry: ${check.diagnostic ?? "unknown error"}\nRun /quota-check after the ten-minute cache expires to retry.`,
  };
}

async function runAndClassify(run, command, args) {
  const execution = await safeRun(run, command, args);
  if (execution.error || execution.result?.code !== 0) {
    return unavailable(diagnosticFor(execution, `${command} failed.`));
  }

  try {
    return classify(JSON.parse(execution.result.stdout));
  } catch (error) {
    return unavailable(`provider usage returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function classify(report) {
  const provider = Array.isArray(report?.providers)
    ? report.providers.find((candidate) => candidate?.provider === "claude")
    : undefined;
  if (!provider) return unavailable("Claude quota telemetry is absent.");

  const state = provider.state ?? {};
  if (state.status === "fresh" && state.stale !== true) return { status: "fresh", diagnostic: undefined };
  if (state.status === "auth_required") {
    return { status: "sign-in-required", diagnostic: state.error ?? "Claude sign-in is required.", remedy: state.remedy };
  }
  if (state.status === "rate_limited") {
    return { status: "rate-limited", diagnostic: state.error ?? "Claude quota endpoint rate limited" };
  }
  return unavailable(state.error ?? `Claude quota telemetry is ${String(state.status ?? "unavailable")}.`);
}

async function safeRun(run, command, args) {
  try {
    return { result: await run(command, args) };
  } catch (error) {
    return { error };
  }
}

function diagnosticFor(execution, fallback) {
  if (execution.error) return execution.error instanceof Error ? execution.error.message : String(execution.error);
  return String(execution.result?.stderr || execution.result?.stdout || fallback).trim();
}

function unavailable(diagnostic) {
  return { status: "unavailable", diagnostic };
}
