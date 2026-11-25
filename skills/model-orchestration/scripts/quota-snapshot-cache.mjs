#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const QUOTA_CACHE_MAX_AGE_MS = 10 * 60 * 1000;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 50;
const QUOTA_COMMAND_TIMEOUT_MS = positiveTimeout(process.env.PI_WORKBENCH_ROUTING_TIMEOUT_MS, 15_000);

export function readCachedQuotaSnapshot(options = {}) {
  const cachePath = options.cachePath ?? process.env.PI_WORKBENCH_QUOTA_CACHE ?? defaultCachePath();
  const maxAgeMs = options.maxAgeMs ?? QUOTA_CACHE_MAX_AGE_MS;
  const now = options.now ?? (() => Date.now());
  const run = options.run ?? runProviderUsage;
  const force = options.force === true;

  const cached = force ? undefined : readFreshCache(cachePath, maxAgeMs, now());
  if (cached !== undefined) return cached;

  fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
  const lockPath = `${cachePath}.lock`;
  acquireLock(lockPath, now);
  try {
    const filledWhileWaiting = force ? undefined : readFreshCache(cachePath, maxAgeMs, now());
    if (filledWhileWaiting !== undefined) return filledWhileWaiting;

    const result = normalizeResult(run());
    writeCache(cachePath, { version: 1, checkedAt: now(), ...result });
    return result;
  } finally {
    fs.rmSync(lockPath, { recursive: true, force: true });
  }
}

function defaultCachePath() {
  const root = process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache");
  return path.join(root, "pi-workbench", "provider-usage.json");
}

// Pi Workbench's native snapshot (Codex, Claude, Grok, Copilot) from Pi's own sign-ins; it replaced quota-axi.
// PI_WORKBENCH_PROVIDER_USAGE replaces it with another node script (tests).
const PROVIDER_USAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../packages/durable-pilot/src/provider-usage.ts");

function runProviderUsage() {
  const result = spawnSync(process.execPath, [process.env.PI_WORKBENCH_PROVIDER_USAGE || PROVIDER_USAGE], { encoding: "utf8", timeout: QUOTA_COMMAND_TIMEOUT_MS });
  return {
    status: Number.isInteger(result.status) ? result.status : 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr || result.error?.message || "",
  };
}

function positiveTimeout(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function normalizeResult(result) {
  return {
    status: Number.isInteger(result?.status) ? result.status : 1,
    stdout: typeof result?.stdout === "string" ? result.stdout : "",
    stderr: typeof result?.stderr === "string" ? result.stderr : "",
  };
}

function readFreshCache(cachePath, maxAgeMs, now) {
  try {
    const cached = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (cached?.version !== 1 || !Number.isFinite(cached.checkedAt) || now - cached.checkedAt >= maxAgeMs || now < cached.checkedAt) return undefined;
    return normalizeResult(cached);
  } catch {
    return undefined;
  }
}

function writeCache(cachePath, entry) {
  const temporary = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(entry), { mode: 0o600 });
  fs.renameSync(temporary, cachePath);
}

function acquireLock(lockPath, now) {
  for (;;) {
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
      return;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const age = now() - fs.statSync(lockPath).mtimeMs;
        if (age >= LOCK_STALE_MS) {
          fs.rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch (statError) {
        if (statError?.code === "ENOENT") continue;
        throw statError;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_WAIT_MS);
    }
  }
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const force = process.argv[2] === "--force" && process.argv.length === 3;
  if (process.argv.length > (force ? 3 : 2)) {
    console.error("usage: quota-snapshot-cache.mjs [--force]");
    process.exit(2);
  }
  const result = readCachedQuotaSnapshot({ force });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.status;
}
