import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const unknown = { state: "unknown", lastSuccessfulAt: null };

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

export async function getStatus(provider, management, probes) {
  const snapshot = provider.get().then(
    ({ capturedAt, status }) => ({ state: status.stale ? "stale" : "available", capturedAt,
      ageSeconds: Math.max(0, Math.floor((Date.now() - Date.parse(capturedAt)) / 1000)) }),
    () => ({ state: "unavailable", capturedAt: null, ageSeconds: null })
  );
  // Diagnose slow captures without blocking the status tool. The provider
  // completes its normal capture and preserves the last verified snapshot.
  let timeout;
  const pending = new Promise(resolve => {
    timeout = setTimeout(() => resolve({ state: "checking", capturedAt: null, ageSeconds: null }), 5000);
  });
  const writeTools = management?.operations ?? [];
  const [localSnapshot, reeder, tunnel, uiReadiness] = await Promise.all([
    Promise.race([snapshot, pending]).finally(() => clearTimeout(timeout)),
    probes?.reeder() ?? "unknown",
    probes?.tunnel() ?? "unknown",
    writeTools.length ? management.readiness?.() ?? "unknown" : "disabled"
  ]);
  return {
    snapshot: localSnapshot,
    history: { state: provider.historyAvailable ? "available" : "unavailable" },
    tunnel: { state: tunnel },
    reeder: { state: reeder, feedRefresh: management?.canRefresh
      ? { ...unknown, lastRequestedAt: management.lastRefreshRequestedAt } : unknown, iCloudSync: unknown },
    writes: { tools: writeTools, uiReadiness }
  };
}
