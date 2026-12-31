import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const run = promisify(execFile);
const unknown = { state: "unknown", lastSuccessfulAt: null };

// An account timestamp can advance even when an individual feed fails.
// A slow snapshot may finish later in the provider. Never send another sync.
export async function readSyncSignals(provider, timeoutMs = 3000) {
  let timer;
  try {
    const snapshot = await Promise.race([
      provider.get({ fresh: true }),
      new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })
    ]);
    if (!snapshot) return { state: "checking" };
    if (snapshot.status.stale) return { state: "stale" };
    return { state: "available", capturedAt: snapshot.capturedAt, accounts: snapshot.library.accountSync(),
      feedRefresh: { ...unknown, ...snapshot.library.feedRequestErrors() } };
  } catch {
    return { state: "unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

function compareSyncTimes(before, current) {
  const prior = new Map(before.map(a => [a.accountId, a.lastSyncAt]));
  const accounts = current.map(({ accountId, lastSyncAt }) => {
    const previousSyncAt = prior.get(accountId) ?? null;
    const advanced = previousSyncAt && lastSyncAt ? Date.parse(lastSyncAt) > Date.parse(previousSyncAt) : null;
    return { accountId, previousSyncAt, lastSyncAt, advanced };
  });
  const all = accounts.length && accounts.length === prior.size && accounts.every(a => a.advanced === true);
  const state = all ? "advanced" : accounts.some(a => a.advanced) ? "partially_advanced" :
    accounts.some(a => a.advanced !== null) ? "no_advance_observed" : "unknown";
  return { state, accounts };
}

export async function observeAccountSync(provider, before, waits) {
  if (before.state !== "available") return { state: "baseline_" + before.state };
  const deadline = performance.now() + 8000;
  let result = { state: "unknown" };
  for (const wait of waits) {
    if (performance.now() + wait >= deadline) break;
    if (wait) await delay(wait);
    const after = await readSyncSignals(provider, Math.max(1, deadline - performance.now()));
    if (after.state !== "available") {
      result = { state: "snapshot_" + after.state };
      if (after.state === "checking") break;
      continue;
    }
    result = { ...compareSyncTimes(before.accounts, after.accounts), capturedAt: after.capturedAt,
      feedRefresh: after.feedRefresh };
    if (!result.accounts.some(a => a.advanced === false)) break;
  }
  return result;
}

export function statusProbes({ tunnelClient, healthPort = "38472" } = {}) {
  return {
    async reeder() {
      try {
        const { stdout } = await run("/usr/bin/osascript", [
          "-l", "JavaScript", "-e",
          'ObjC.import("AppKit"); $.NSRunningApplication.runningApplicationsWithBundleIdentifier("com.reederapp.5.macOS").count > 0'
        ], { timeout: 2500 });
        return stdout.trim() === "true" ? "running" : stdout.trim() === "false" ? "not_running" : "unknown";
      } catch {
        return "unknown";
      }
    },
    async tunnel() {
      if (!tunnelClient || !/^\d{1,5}$/u.test(healthPort)) return "unknown";
      try {
        const health = await fetch(`http://127.0.0.1:${healthPort}/healthz`, { signal: AbortSignal.timeout(1500) });
        await health.body?.cancel();
        if (!health.ok) return "unhealthy";
      } catch {
        return "health_endpoint_unreachable";
      }
      try {
        await run(tunnelClient, ["health", "--port", healthPort, "--require-control-plane-poll"], { timeout: 2500 });
        return "ready";
      } catch {
        return "readiness_unverified";
      }
    }
  };
}

export async function getStatus(provider, management, probes, writeTools) {
  const snapshot = provider.get().then(
    ({ capturedAt, status, library }) => ({ state: status.stale ? "stale" : "available", capturedAt,
      ageSeconds: Math.max(0, Math.floor((Date.now() - Date.parse(capturedAt)) / 1000)),
      accountSync: library.accountSync(), requestErrors: library.feedRequestErrors() }),
    () => ({ state: "unavailable", capturedAt: null, ageSeconds: null })
  );
  // Diagnose slow captures without blocking the status tool. The provider
  // completes its normal capture and preserves the last verified snapshot.
  let timeout;
  const pending = new Promise(resolve => {
    timeout = setTimeout(() => resolve({ state: "checking", capturedAt: null, ageSeconds: null }), 5000);
  });
  const [localSnapshot, reeder, tunnel, uiReadiness, capabilities] = await Promise.all([
    Promise.race([snapshot, pending]).finally(() => clearTimeout(timeout)),
    probes?.reeder() ?? "unknown",
    probes?.tunnel() ?? "unknown",
    writeTools.length ? management.readiness?.() ?? "unknown" : "disabled",
    management?.capabilities?.()
  ]);
  const { accountSync = [], requestErrors, ...snapshotStatus } = localSnapshot;
  const baseline = management?.lastRefreshBaseline;
  const sinceRequest = baseline && localSnapshot.state === "available" &&
    Date.parse(localSnapshot.capturedAt) >= Date.parse(management.lastRefreshRequestedAt)
    ? compareSyncTimes(baseline, accountSync) : undefined;
  return {
    snapshot: snapshotStatus,
    history: { state: provider.historyAvailable ? "available" : "unavailable" },
    tunnel: { state: tunnel },
    reeder: { state: reeder, accountSync,
      feedRefresh: { ...unknown, ...requestErrors,
        ...(management?.canRefresh ? { lastRequestedAt: management.lastRefreshRequestedAt } : {}),
        ...(sinceRequest ? { sinceRequest } : {}) },
      iCloudSync: unknown },
    writes: { tools: writeTools, uiReadiness, ...capabilities, ...(management ? { busy: management.busy === true } : {}) }
  };
}
