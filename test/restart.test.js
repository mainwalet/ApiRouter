import test from "node:test";
import assert from "node:assert/strict";
import { createRestarter, resolveRestartMode, isSupervised, SUPERVISED_EXIT_CODE } from "../src/restart.js";
import { startRouter, postJson } from "../test-helpers/router-harness.js";

const noExists = () => false;
const quiet = { log() {}, warn() {}, error() {} };

test("a supervisor in the environment selects exit mode", () => {
  for (const env of [{ RENDER: "true" }, { pm_id: "0" }, { INVOCATION_ID: "x" }, { KUBERNETES_SERVICE_HOST: "10.0.0.1" }]) {
    assert.equal(isSupervised(env, { exists: noExists }), true);
    assert.equal(resolveRestartMode(env, { exists: noExists }), "exit");
  }
  assert.equal(resolveRestartMode({}, { exists: () => true }), "exit", "inside a container");
});

test("with no supervisor the server respawns itself", () => {
  assert.equal(resolveRestartMode({}, { exists: noExists }), "respawn");
});

test("RESTART_MODE overrides detection", () => {
  assert.equal(resolveRestartMode({ RENDER: "true", RESTART_MODE: "respawn" }, { exists: noExists }), "respawn");
  assert.equal(resolveRestartMode({ RESTART_MODE: "EXIT" }, { exists: noExists }), "exit");
  assert.equal(resolveRestartMode({ RESTART_MODE: "bogus" }, { exists: noExists }), "respawn");
});

function fakeServer() {
  const calls = [];
  return {
    calls,
    close(cb) { calls.push("close"); setImmediate(cb); },
    closeIdleConnections() { calls.push("closeIdle"); },
    closeAllConnections() { calls.push("closeAll"); }
  };
}

const waitFor = async (predicate) => {
  for (let i = 0; i < 100 && !predicate(); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(predicate(), "timed out");
};

test("exit mode stops work, closes the server and exits non-zero without respawning", async () => {
  const server = fakeServer();
  const exits = [];
  let stopped = 0;
  const spawned = [];
  const restarter = createRestarter({
    stopBackground: () => { stopped += 1; },
    getServer: () => server,
    env: { RESTART_MODE: "exit" },
    exit: (code) => exits.push(code),
    spawnProcess: (...args) => { spawned.push(args); },
    log: quiet,
    flushMs: 1
  });
  assert.deepEqual(restarter.restart(), { accepted: true, mode: "exit" });
  await waitFor(() => exits.length > 0);
  assert.equal(stopped, 1);
  assert.deepEqual(server.calls.slice(0, 2), ["close", "closeIdle"]);
  assert.deepEqual(exits, [SUPERVISED_EXIT_CODE]);
  assert.equal(spawned.length, 0);
});

test("respawn mode starts the same command detached, then exits 0", async () => {
  const server = fakeServer();
  const exits = [];
  const spawned = [];
  const child = { unrefCalled: false, once() {}, unref() { this.unrefCalled = true; } };
  const restarter = createRestarter({
    stopBackground() {},
    getServer: () => server,
    env: { RESTART_MODE: "respawn", PORT: "1234" },
    argv: ["/usr/bin/node", "/app/src/server.js"],
    execArgv: ["--no-warnings"],
    execPath: "/usr/bin/node",
    exit: (code) => exits.push(code),
    spawnProcess: (cmd, args, options) => { spawned.push({ cmd, args, options }); return child; },
    log: quiet,
    flushMs: 1
  });
  restarter.restart();
  await waitFor(() => exits.length > 0);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, "/usr/bin/node");
  assert.deepEqual(spawned[0].args, ["--no-warnings", "/app/src/server.js"]);
  assert.equal(spawned[0].options.detached, true);
  assert.equal(spawned[0].options.env.PORT, "1234");
  assert.equal(child.unrefCalled, true);
  assert.deepEqual(exits, [0]);
});

test("a second restart request while one is running is refused", () => {
  const restarter = createRestarter({
    stopBackground() {}, getServer: () => fakeServer(), env: { RESTART_MODE: "exit" },
    exit() {}, log: quiet, flushMs: 60_000
  });
  assert.equal(restarter.restart().accepted, true);
  assert.deepEqual(restarter.restart(), { accepted: false });
});

test("a failing respawn still exits so the host can recover", async () => {
  const server = fakeServer();
  const exits = [];
  createRestarter({
    stopBackground() {}, getServer: () => server, env: { RESTART_MODE: "respawn" },
    exit: (code) => exits.push(code),
    spawnProcess: () => { throw Object.assign(new Error("nope"), { code: "ENOENT" }); },
    log: quiet, flushMs: 1
  }).restart();
  await waitFor(() => exits.length > 0);
  assert.deepEqual(exits, [SUPERVISED_EXIT_CODE]);
});

test("POST /api/server/restart answers 202 and the process then exits", async () => {
  const router = await startRouter({ RESTART_MODE: "exit" });
  try {
    const wrongMethod = await router.request("/api/server/restart");
    assert.equal(wrongMethod.status, 405);

    const response = await router.request("/api/server/restart", postJson({}));
    assert.equal(response.status, 202);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.restarting, true);
    assert.equal(body.mode, "exit");

    const code = await Promise.race([
      router.exited,
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 8000))
    ]);
    assert.equal(code, SUPERVISED_EXIT_CODE, "the server did not exit after the restart request");
  } finally {
    await router.close();
  }
});

test("the restart endpoint requires the router key when one is set", async () => {
  const router = await startRouter({ APIROUTER_API_KEYS: "secret-key", RESTART_MODE: "exit" });
  try {
    const denied = await router.request("/api/server/restart", postJson({}));
    assert.equal(denied.status, 401);
    await new Promise((r) => setTimeout(r, 500));
    const stillUp = await router.request("/healthz");
    assert.equal(stillUp.status, 200, "an unauthenticated call must not restart the server");
  } finally {
    await router.close();
  }
});
