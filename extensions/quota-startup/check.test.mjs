import assert from "node:assert/strict";
import test from "node:test";
import { checkClaudeQuota, noticeForQuotaCheck } from "./check.mjs";

function runner(steps) {
  return async () => {
    const next = steps.shift();
    if (next instanceof Error) throw next;
    return next;
  };
}

test("classifies fresh, sign-in, rate-limited and unavailable Claude telemetry", async () => {
  for (const [payload, expected] of [
    [{ providers: [{ provider: "claude", state: { status: "fresh" } }] }, "fresh"],
    [{ providers: [{ provider: "claude", state: { status: "auth_required", remedy: "/login anthropic" } }] }, "sign-in-required"],
    [{ providers: [{ provider: "claude", state: { status: "rate_limited" } }] }, "rate-limited"],
    [{ providers: [] }, "unavailable"],
  ]) {
    assert.equal((await checkClaudeQuota(runner([{ code: 0, stdout: JSON.stringify(payload), stderr: "" }]))).status, expected);
  }
});

test("names /login anthropic for a missing sign-in and keeps rate limits silent at startup", () => {
  assert.match(noticeForQuotaCheck({ status: "sign-in-required", remedy: "/login anthropic" }, false).message, /run \/login anthropic/);
  assert.equal(noticeForQuotaCheck({ status: "rate-limited" }, false), undefined);
  assert.equal(noticeForQuotaCheck({ status: "fresh" }, false), undefined);
});

test("reports a failed or malformed snapshot without throwing", async () => {
  assert.equal((await checkClaudeQuota(runner([new Error("spawn node ENOENT")]))).status, "unavailable");
  assert.equal((await checkClaudeQuota(runner([{ code: 0, stdout: "not-json", stderr: "" }]))).status, "unavailable");
});
