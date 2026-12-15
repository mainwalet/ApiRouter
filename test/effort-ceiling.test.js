import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startMockUpstream } from "../test-helpers/mock-upstream.js";
import { postJson, startRouter } from "../test-helpers/router-harness.js";
import { capEffort, clampWireEffort, lowerEffort, isEffortRejection } from "../src/bridge-reasoning.js";

// ---------------------------------------------------------------- unit

test("lowerEffort steps down one level and ends in none", () => {
  assert.equal(lowerEffort("xhigh"), "high");
  assert.equal(lowerEffort("high"), "medium");
  assert.equal(lowerEffort("medium"), "low");
  assert.equal(lowerEffort("low"), "none");
  assert.equal(lowerEffort("minimal"), "none");
});

test("isEffortRejection only matches complaints about the effort value", () => {
  assert.equal(isEffortRejection('{"error":{"message":"Invalid value: \'xhigh\'. Supported values are: \'low\', \'medium\', and \'high\'.","param":"reasoning_effort"}}'), true);
  assert.equal(isEffortRejection("reasoning.effort must be one of low, medium, high"), true);
  assert.equal(isEffortRejection("Unsupported value: reasoning_effort"), true);
  assert.equal(isEffortRejection('{"error":"messages must not be empty"}'), false);
  assert.equal(isEffortRejection("This model's maximum context length is 8192 tokens"), false);
});

test("capEffort brings a request down to a model's ceiling and never raises it", () => {
  assert.equal(capEffort({ reasoning_effort: "xhigh" }, "openai-chat", "high").reasoning_effort, "high");
  assert.equal(capEffort({ reasoning: { effort: "xhigh", summary: "auto" } }, "openai-responses", "medium").reasoning.effort, "medium");
  const low = { reasoning_effort: "low" };
  assert.equal(capEffort(low, "openai-chat", "high"), low);
  const none = capEffort({ model: "m", reasoning_effort: "high" }, "openai-chat", "none");
  assert.equal("reasoning_effort" in none, false);
  const anthropic = capEffort({ max_tokens: 64000, thinking: { type: "enabled", budget_tokens: 24576 }, messages: [] }, "anthropic", "medium");
  assert.equal(anthropic.thinking.budget_tokens, 4096);
});

test("a native xhigh is lowered to high for a model that does not take it, and kept for one that does", () => {
  assert.equal(clampWireEffort({ reasoning_effort: "xhigh" }, "openai-chat", { model: "deepseek-reasoner" }).reasoning_effort, "high");
  assert.equal(clampWireEffort({ reasoning: { effort: "xhigh" } }, "openai-responses", { model: "llama-3" }).reasoning.effort, "high");
  const keep = { reasoning_effort: "xhigh" };
  assert.equal(clampWireEffort(keep, "openai-chat", { model: "gpt-5.2" }), keep);
  assert.equal(clampWireEffort(keep, "openai-chat", { model: "gpt-6-astra" }), keep);
});

// ---------------------------------------------------------------- end to end

const okReply = (model) => ({
  status: 200,
  body: { id: "x", object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }] }
});

async function start(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "effort-ceiling-"));
  const upstream = await startMockUpstream(script);
  const router = await startRouter({
    GROQ_API_KEYS: "g0",
    GROQ_MODELS: "thinker",
    GROQ_BASE_URL: `${upstream.baseUrl}/v1`,
    MODEL_CONFIG_FILE: path.join(dir, "model-config.json")
  });
  const saved = await router.request("/api/model-config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "groq", model: "thinker", capabilities: ["text_input", "text_output", "streaming", "reasoning"] })
  });
  assert.ok(saved.status < 300, await saved.text());
  return { router, upstream };
}

const chat = (router, body) => router.request("/v1/chat/completions", postJson({
  model: "anything", messages: [{ role: "user", content: "hello" }], ...body
}));

test("a model that rejects the requested effort is retried on the same model with a lower one", async () => {
  // This model takes at most "medium".
  const rank = { low: 1, medium: 2, high: 3, xhigh: 4 };
  const { router, upstream } = await start((record) => {
    const asked = record.body?.reasoning_effort;
    if ((rank[asked] ?? 0) > 2) {
      return { status: 400, body: { error: { message: `Invalid value: '${asked}'. Supported values are: 'low' and 'medium'.`, param: "reasoning_effort" } } };
    }
    return okReply(record.body?.model);
  });
  try {
    const response = await chat(router, { reasoning_effort: "xhigh" });
    assert.equal(response.status, 200, await response.clone().text());
    const sent = upstream.apiRequests.map((record) => record.body.reasoning_effort);
    assert.deepEqual(sent, ["high", "medium"], "xhigh goes as high (model not known for xhigh), high is rejected, medium is accepted");

    // The ceiling is remembered: the next request goes straight to medium.
    const second = await chat(router, { reasoning_effort: "high" });
    assert.equal(second.status, 200);
    assert.equal(upstream.apiRequests.at(-1).body.reasoning_effort, "medium");
    assert.equal(upstream.apiRequests.length, 3, "no wasted attempt the second time");

    // A request that asks for less than the ceiling keeps what it asked for.
    const third = await chat(router, { reasoning_effort: "low" });
    assert.equal(third.status, 200);
    assert.equal(upstream.apiRequests.at(-1).body.reasoning_effort, "low");
  } finally {
    await router.close(); await upstream.close();
  }
});

test("the effort the request names is what reaches the model, not the panel's medium", async () => {
  const { router, upstream } = await start((record) => okReply(record.body?.model));
  try {
    const response = await chat(router, { reasoning_effort: "high" });
    assert.equal(response.status, 200);
    assert.equal(upstream.apiRequests.at(-1).body.reasoning_effort, "high");
    // No effort in the request -> the panel's default applies.
    const plain = await chat(router, {});
    assert.equal(plain.status, 200);
    assert.equal(upstream.apiRequests.at(-1).body.reasoning_effort, "medium");
  } finally {
    await router.close(); await upstream.close();
  }
});
