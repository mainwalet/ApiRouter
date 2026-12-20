import test from "node:test";
import assert from "node:assert/strict";
import { HealthRegistry } from "../src/health.js";
import { withFallback, TIMEOUT_COOLDOWN_MS } from "../src/router.js";

const t = (provider, model, keyIndex) => ({ provider, model, keyIndex, pool: "text", protocols: ["openai-chat"] });
const timeout = () => Object.assign(new Error("Upstream request timed out"), { status: 408 });

const run = async (targets, slowModel) => {
  const health = new HealthRegistry();
  const before = Date.now();
  const result = await withFallback(
    targets,
    async (target) => {
      if (target.model === slowModel) throw timeout();
      return "done";
    },
    undefined,
    undefined,
    health,
    { plan: targets.map((target) => ({ target, phase: null })) }
  );
  return { result, health, before, after: Date.now() };
};

const restsFor = (run, target) => run.health.get(run.health.key(target)).cooldownUntil - run.before;

test("a timed-out model rests for 10 seconds, and no other model does", async () => {
  assert.equal(TIMEOUT_COOLDOWN_MS, 10_000);
  const slow = t("groq", "slow", 0);
  const fine = t("groq", "fine", 0);
  const outcome = await run([slow, fine], "slow");
  assert.equal(outcome.result, "done");

  const rest = restsFor(outcome, slow);
  assert.ok(rest >= 10_000 && rest <= 10_000 + (outcome.after - outcome.before), `rested ${rest} ms`);
  assert.ok(!(outcome.health.get(outcome.health.key(fine))?.cooldownUntil > 0), "the model that answered is not cooled");
});

test("a Gemini timeout rests every key of that model for 10 seconds too", async () => {
  const keys = [t("gemini", "slow", 0), t("gemini", "slow", 1), t("gemini", "slow", 2)];
  const outcome = await run([...keys, t("gemini", "ok", 0)], "slow");
  assert.equal(outcome.result, "done");
  for (const key of keys) {
    const rest = restsFor(outcome, key);
    assert.ok(rest >= 10_000 && rest <= 10_000 + (outcome.after - outcome.before), `key ${key.keyIndex} rested ${rest} ms`);
  }
});

test("a Gemini 503 still rests the model's other keys for a minute", async () => {
  const health = new HealthRegistry();
  const keys = [t("gemini", "busy", 0), t("gemini", "busy", 1)];
  const targets = [...keys, t("gemini", "ok", 0)];
  const before = Date.now();
  await withFallback(
    targets,
    async (target) => {
      if (target.model === "busy") throw Object.assign(new Error("overloaded"), { status: 503 });
      return "done";
    },
    undefined, undefined, health,
    { plan: targets.map((target) => ({ target, phase: null })) }
  );
  const rest = health.get(health.key(keys[1])).cooldownUntil - before;
  assert.ok(rest >= 60_000 && rest < 61_000, `rested ${rest} ms`);
});
