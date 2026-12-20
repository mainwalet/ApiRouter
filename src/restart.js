import fs from "node:fs";
import { spawn } from "node:child_process";

/**
 * Server restart, triggered from the Control Panel.
 *
 * Two ways a process can "restart":
 *
 *   exit     stop cleanly and exit, and let whatever supervises the process
 *            bring it back (Render, PM2, systemd, Kubernetes, a Docker restart
 *            policy). Respawning here as well would leave two processes
 *            fighting over the port, so this is the default whenever a
 *            supervisor is detected. The exit code is non-zero on purpose:
 *            "restart: on-failure" policies ignore a clean exit.
 *   respawn  start a fresh copy of this same command, then exit. Used when
 *            nothing supervises the process (plain `node src/server.js` on a
 *            laptop), where a bare exit would just stop the server for good.
 *
 * Force a mode with RESTART_MODE=exit|respawn.
 */

/** Exit code used in "exit" mode so on-failure restart policies fire. */
export const SUPERVISED_EXIT_CODE = 1;

const RESPONSE_FLUSH_MS = 250;
const CONNECTION_GRACE_MS = 3_000;
const FORCE_EXIT_MS = 10_000;

export function isSupervised(env = process.env, { exists = fs.existsSync } = {}) {
  return Boolean(
    env.RENDER ||
    env.pm_id ||
    env.INVOCATION_ID ||
    env.KUBERNETES_SERVICE_HOST ||
    exists("/.dockerenv")
  );
}

export function resolveRestartMode(env = process.env, deps = {}) {
  const forced = String(env.RESTART_MODE || "").trim().toLowerCase();
  if (forced === "exit" || forced === "respawn") return forced;
  return isSupervised(env, deps) ? "exit" : "respawn";
}

/**
 * @param {object} deps
 * @param {() => void} deps.stopBackground   stop timers, monitors and open streams
 * @param {() => import("node:http").Server} deps.getServer
 */
export function createRestarter({
  stopBackground,
  getServer,
  env = process.env,
  argv = process.argv,
  execArgv = process.execArgv,
  execPath = process.execPath,
  exit = (code) => process.exit(code),
  spawnProcess = spawn,
  log = console,
  flushMs = RESPONSE_FLUSH_MS,
  graceMs = CONNECTION_GRACE_MS,
  forceMs = FORCE_EXIT_MS,
  modeDeps = {}
}) {
  let restarting = false;

  const finish = (mode) => {
    if (mode === "respawn") {
      try {
        const child = spawnProcess(execPath, [...execArgv, ...argv.slice(1)], {
          detached: true,
          stdio: "inherit",
          env
        });
        child.once?.("error", (error) => log.error?.("restart: could not start the new process: " + (error?.code || error?.message)));
        child.unref?.();
        log.log?.("restart: new process started, exiting this one");
        exit(0);
        return;
      } catch (error) {
        log.error?.("restart: could not start the new process: " + (error?.code || error?.message));
        exit(SUPERVISED_EXIT_CODE);
        return;
      }
    }
    log.log?.("restart: exiting so the process supervisor starts a fresh instance");
    exit(SUPERVISED_EXIT_CODE);
  };

  const run = (mode) => {
    try { stopBackground(); } catch (error) { log.warn?.("restart: background stop failed: " + (error?.message || error)); }

    const server = getServer();
    const forceTimer = setTimeout(() => {
      log.warn?.("restart: connections did not close in time, forcing");
      finish(mode);
    }, forceMs);
    forceTimer.unref?.();

    const graceTimer = setTimeout(() => server.closeAllConnections?.(), graceMs);
    graceTimer.unref?.();

    server.close(() => {
      clearTimeout(forceTimer);
      clearTimeout(graceTimer);
      finish(mode);
    });
    // Idle keep-alive sockets would otherwise hold close() open until the grace period.
    server.closeIdleConnections?.();
  };

  return {
    /** @returns {{ accepted: boolean, mode?: "exit" | "respawn" }} */
    restart() {
      if (restarting) return { accepted: false };
      restarting = true;
      const mode = resolveRestartMode(env, modeDeps);
      log.log?.(`restart: requested from the Control Panel (mode: ${mode})`);
      // Let the 202 response reach the browser before the listener closes.
      const timer = setTimeout(() => run(mode), flushMs);
      timer.unref?.();
      return { accepted: true, mode };
    },
    get restarting() { return restarting; }
  };
}
