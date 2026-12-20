import { apiRequest, postJson, invalidateCache } from "./client.js";

/** startedAt is derived from uptime and jitters by a few ms on one process; more than this means a new process. */
const RESTARTED_AFTER_MS = 500;

/**
 * Ask the backend to restart its process.
 *
 * Resolves as soon as the server accepted the request (HTTP 202). The process
 * goes down a moment later, so callers follow up with `waitForRestart`.
 */
export async function restartServer() {
  const result = await postJson("/api/server/restart", {});
  invalidateCache();
  return result;
}

function bootInfo(system) {
  const startedAt = Date.parse(system?.startedAt);
  return { pid: system?.pid ?? null, startedAt: Number.isFinite(startedAt) ? startedAt : null };
}

/** Read the identity of the running process (never cached, never retried). */
export async function readBootInfo({ signal } = {}) {
  const system = await apiRequest("/api/system", { signal, retries: 0, timeoutMs: 4_000, conditional: false });
  return bootInfo(system);
}

/** True when `current` is a different process from `before`. */
export function isNewProcess(before, current) {
  if (!before || !current) return true;
  // A different pid is a different process. The pid alone is not enough: in a
  // container the restarted process often gets the same pid, so a later start
  // time counts too.
  if (before.pid != null && current.pid != null && before.pid !== current.pid) return true;
  if (before.startedAt != null && current.startedAt != null) {
    return current.startedAt - before.startedAt > RESTARTED_AFTER_MS;
  }
  return false;
}

/**
 * Poll until a NEW process answers.
 *
 * While the server restarts, requests fail (connection refused / 502 from the
 * host's proxy), which is expected here and is not an error. A response from
 * the OLD process, which can still answer for a moment, does not count either:
 * the process identity has to change.
 *
 * @returns {Promise<boolean>} true once the new process is up, false on timeout
 */
export async function waitForRestart(before, {
  signal,
  intervalMs = 1_500,
  timeoutMs = 120_000,
  initialDelayMs = 1_500,
  read = readBootInfo,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
} = {}) {
  const deadline = Date.now() + timeoutMs;
  await sleep(initialDelayMs);
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    try {
      const current = await read({ signal });
      if (isNewProcess(before, current)) return true;
    } catch {
      // Down or restarting: keep polling.
    }
    await sleep(intervalMs);
  }
  return false;
}
