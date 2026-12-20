import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OneModelStore, KeyPacer, withOneModel, ONE_MODEL_FAILURE_COOLDOWN_MS } from "../src/one-model.js";
import { HealthRegistry } from "../src/health.js";

const target = (model, keyIndex = 0) => ({ provider: "p", model, keyIndex, apiKey: "k", baseUrl: "http://x" });

test("the default failure cooldown is 10 seconds", () => {
  assert.equal(ONE_MODEL_FAILURE_COOLDOWN_MS, 10_000);
  assert.equal(new OneModelStore().get().failureCooldownMs, 10_000);
});

test("the failure cooldown can be changed, is validated, and survives a restart", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "om-"));
  const file = path.join(dir, "one-model.json");
  try {
    const store = new OneModelStore({ file });
    const events = [];
    store.onChange((event) => events.push(event));
    assert.equal(store.set({ failureCooldownMs: 30_000 }), true);
    assert.equal(store.get().failureCooldownMs, 30_000);
    assert.equal(events.at(-1).scope, "cooldowns");
    assert.deepEqual(events.at(-1).changedKeys, []);
    assert.equal(store.set({ failureCooldownMs: 30_000 }), false, "no change, no event");

    for (const bad of [0, -5, 1.5, 86_400_001, "10", null]) {
      assert.throws(() => store.set({ failureCooldownMs: bad }), /failure cooldown/);
    }
    assert.equal(store.get().failureCooldownMs, 30_000, "a refused value changes nothing");

    assert.equal(new OneModelStore({ file }).get().failureCooldownMs, 30_000);

    // A change to the selection keeps the setting.
    store.set({ provider: "p", models: ["m1"] });
    assert.equal(store.get().failureCooldownMs, 30_000);
    assert.equal(new OneModelStore({ file }).get().failureCooldownMs, 30_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a file with an invalid saved value falls back to the default", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "om-"));
  const file = path.join(dir, "one-model.json");
  try {
    fs.writeFileSync(file, JSON.stringify({ version: 3, enabled: false, provider: "p", models: ["m1"], failureCooldownMs: -3, cooldowns: {} }));
    assert.equal(new OneModelStore({ file }).get().failureCooldownMs, 10_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed unpaced key rests for the configured time, then is tried again", async () => {
  const health = new HealthRegistry();
  const pacer = new KeyPacer();
  const calls = [];
  let failFirst = true;
  const invoke = async (t) => {
    calls.push(t.model);
    if (t.model === "m1" && failFirst) { failFirst = false; const e = new Error("boom"); e.status = 500; throw e; }
    return { ok: t.model };
  };
  const started = Date.now();
  // One model, one key: after the failure the key rests 150 ms and is called again.
  const result = await withOneModel([target("m1")], invoke, {
    pacer, models: ["m1"], health, failureCooldownMs: () => 150, checkpoint() {}
  });
  const waited = Date.now() - started;
  assert.deepEqual(result, { ok: "m1" });
  assert.deepEqual(calls, ["m1", "m1"]);
  assert.ok(waited >= 140, `the key should rest about 150 ms, rested ${waited} ms`);
  assert.ok(waited < 3000, `and not the old 5 minutes (${waited} ms)`);
});

test("with two models, a failed key is passed over for the configured time while model 2 answers", async () => {
  const health = new HealthRegistry();
  const pacer = new KeyPacer();
  const calls = [];
  const invoke = async (t) => {
    calls.push(t.model);
    if (t.model === "m1") { const e = new Error("boom"); e.status = 500; throw e; }
    return { ok: t.model };
  };
  const first = await withOneModel([target("m1"), target("m2")], invoke, {
    pacer, models: ["m1", "m2"], health, failureCooldownMs: () => 60_000, checkpoint() {}
  });
  assert.deepEqual(first, { ok: "m2" });
  calls.length = 0;
  const second = await withOneModel([target("m1"), target("m2")], invoke, {
    pacer, models: ["m1", "m2"], health, failureCooldownMs: () => 60_000, checkpoint() {}
  });
  assert.deepEqual(second, { ok: "m2" });
  assert.deepEqual(calls, ["m2"], "m1 is still resting");
});

test("PUT /api/one-model sets and reports the failure cooldown, and refuses a bad one", async () => {
  const { startRouter } = await import("../test-helpers/router-harness.js");
  const putJson = (body) => ({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "om-api-"));
  const router = await startRouter({
    GROQ_API_KEYS: "g0", GROQ_MODELS: "gm", GROQ_BASE_URL: "http://127.0.0.1:9/v1",
    ONE_MODEL_FILE: path.join(dir, "one-model.json")
  });
  try {
    const initial = await (await router.request("/api/one-model")).json();
    assert.equal(initial.failureCooldownMs, 10_000);

    const saved = await router.request("/api/one-model", putJson({ failureCooldownMs: 25_000 }));
    assert.equal(saved.status, 200);
    const body = await saved.json();
    assert.equal(body.changed, true);
    assert.equal(body.failureCooldownMs, 25_000);
    assert.equal((await (await router.request("/api/one-model")).json()).failureCooldownMs, 25_000);

    for (const bad of [0, -1, 1.5, "10", 86_400_001, null]) {
      const refused = await router.request("/api/one-model", putJson({ failureCooldownMs: bad }));
      assert.equal(refused.status, 400, `failureCooldownMs ${JSON.stringify(bad)} must be refused`);
    }
    assert.equal((await (await router.request("/api/one-model")).json()).failureCooldownMs, 25_000);
  } finally {
    await router.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
