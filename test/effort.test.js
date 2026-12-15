import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EffortState, DEFAULT_EFFORT, normalizeEffortLevel } from "../src/effort-state.js";
import { withEffort, readReasoning, chatEffort, responsesReasoning, effortLabel } from "../src/bridge-reasoning.js";

test("effort defaults to medium and accepts the four levels", () => {
  const state = new EffortState();
  assert.equal(DEFAULT_EFFORT, "medium");
  assert.equal(state.effort, "medium");
  for (const level of ["low", "medium", "high", "xhigh"]) assert.equal(state.set(level).effort, level);
  assert.equal(state.set("Extra High / Max").effort, "xhigh");
  assert.equal(state.set("max").effort, "xhigh");
  assert.equal(state.set("bogus"), null);
  assert.equal(state.effort, "xhigh");
  assert.equal(normalizeEffortLevel("minimal"), null);
});

test("effort survives a restart and ignores a corrupt file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "effort-"));
  const file = path.join(dir, "effort.json");
  new EffortState({ file }).set("high");
  assert.equal(new EffortState({ file }).effort, "high");
  fs.writeFileSync(file, "{not json");
  assert.equal(new EffortState({ file }).effort, "medium");
});

test("withEffort replaces the client's reasoning control in every protocol", () => {
  const chat = withEffort({ model: "m", reasoning_effort: "low", reasoning: { effort: "low" } }, "openai-chat", "high");
  assert.equal(chat.reasoning_effort, "high");
  assert.equal("reasoning" in chat, false);

  const responses = withEffort({ model: "m", reasoning: { effort: "low", summary: "auto" } }, "openai-responses", "xhigh");
  assert.deepEqual(responses.reasoning, { effort: "xhigh", summary: "auto" });

  const gemini = withEffort({ generationConfig: { temperature: 1, thinkingConfig: { thinkingLevel: "low" } } }, "gemini", "medium");
  assert.deepEqual(gemini.generationConfig, { temperature: 1, thinkingConfig: { thinkingBudget: 4096 } });

  const anthropic = withEffort({ max_tokens: 32000, temperature: 0.2, top_p: 0.9, messages: [] }, "anthropic", "high");
  assert.deepEqual(anthropic.thinking, { type: "enabled", budget_tokens: 16384 });
  assert.equal("temperature" in anthropic, false);
  assert.equal("top_p" in anthropic, false);
});

test("withEffort leaves Anthropic thinking alone when it cannot be requested correctly", () => {
  const small = { max_tokens: 1000, messages: [] };
  assert.equal(withEffort(small, "anthropic", "high"), small);
  const forced = { max_tokens: 32000, tool_choice: { type: "tool", name: "x" }, messages: [] };
  assert.equal(withEffort(forced, "anthropic", "high"), forced);
  const toolTurn = { max_tokens: 32000, messages: [{ role: "assistant", content: [{ type: "tool_use", id: "1", name: "x", input: {} }] }] };
  assert.equal(withEffort(toolTurn, "anthropic", "high"), toolTurn);
  const withThinking = { max_tokens: 32000, messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "t" }, { type: "tool_use", id: "1", name: "x", input: {} }] }] };
  assert.equal(withEffort(withThinking, "anthropic", "low").thinking.budget_tokens, 1024);
});

test("xhigh carries a bigger budget and only reaches models that accept it as an effort string", () => {
  const body = withEffort({ model: "m" }, "openai-chat", "xhigh");
  assert.deepEqual(readReasoning(body, "openai-chat"), { effort: "xhigh", budget: 24576 });
  assert.equal(chatEffort({ effort: "xhigh" }, { model: "gpt-5.2" }), "xhigh");
  assert.equal(chatEffort({ effort: "xhigh" }, { model: "deepseek-reasoner" }), "high");
  assert.equal(chatEffort({ effort: "medium" }, { model: "deepseek-reasoner" }), "medium");
  assert.deepEqual(responsesReasoning({ effort: "xhigh" }, { model: "llama-3" }), { effort: "high" });
  assert.equal(readReasoning({ thinking: { type: "enabled", budget_tokens: 30000 } }, "anthropic").effort, "xhigh");
});

import { withEffort as withEffortFix, withDefaultGeminiThinking as withDefaultGeminiFix, chatEffort as chatEffortFix } from "../src/bridge-reasoning.js";

test("default (medium) panel effort leaves Gemini 3.x on its lowest-thinking default", () => {
  const target = { provider: "gemini", model: "gemini-3-flash-preview" };
  const out = withDefaultGeminiFix(withEffortFix({ model: "x", messages: [] }, "openai-chat", "medium", target), "openai-chat", target);
  assert.equal(out.reasoning_effort, "low");
  const high = withDefaultGeminiFix(withEffortFix({ model: "x", messages: [] }, "openai-chat", "high", target), "openai-chat", target);
  assert.equal(high.reasoning_effort, "high");
});

test("xhigh is only sent to models that accept it", () => {
  for (const model of ["gpt-5", "gpt-5-mini", "gpt-5.1", "gpt-oss-120b"]) assert.equal(chatEffortFix({ effort: "xhigh" }, { model }), "high");
  for (const model of ["gpt-5.2", "gpt-5.1-codex-max"]) assert.equal(chatEffortFix({ effort: "xhigh" }, { model }), "xhigh");
});

import { withRequestedEffort } from "../src/bridge-reasoning.js";

test("the effort the client sends wins over the panel effort", () => {
  const chat = withRequestedEffort({ model: "m", reasoning_effort: "high" }, "openai-chat", "medium");
  assert.equal(chat.reasoning_effort, "high");

  const responses = withRequestedEffort({ model: "m", reasoning: { effort: "xhigh", summary: "auto" } }, "openai-responses", "medium");
  assert.deepEqual(responses.reasoning, { effort: "xhigh", summary: "auto" });

  const low = withRequestedEffort({ model: "m", reasoning: { effort: "low" } }, "openai-responses", "xhigh");
  assert.equal(low.reasoning.effort, "low");
});

test("Ultra from the client is treated as xhigh and is not replaced by the panel", () => {
  const responses = withRequestedEffort({ model: "m", reasoning: { effort: "ultra" } }, "openai-responses", "medium");
  assert.equal(responses.reasoning.effort, "xhigh");
  const chat = withRequestedEffort({ model: "m", reasoning_effort: "Ultra" }, "openai-chat", "low");
  assert.equal(chat.reasoning_effort, "xhigh");
});

test("client thinking budgets are kept as sent", () => {
  const anthropic = { max_tokens: 32000, messages: [], thinking: { type: "enabled", budget_tokens: 16000 }, temperature: 1 };
  assert.equal(withRequestedEffort(anthropic, "anthropic", "low"), anthropic);
  const gemini = { generationConfig: { thinkingConfig: { thinkingBudget: 20000 } } };
  assert.equal(withRequestedEffort(gemini, "gemini", "low"), gemini);
});

test("the panel effort is only the fallback when the request carries none", () => {
  const chat = withRequestedEffort({ model: "m" }, "openai-chat", "high");
  assert.equal(chat.reasoning_effort, "high");
  const responses = withRequestedEffort({ model: "m" }, "openai-responses", "low");
  assert.deepEqual(responses.reasoning, { effort: "low" });
  const anthropic = withRequestedEffort({ max_tokens: 32000, messages: [] }, "anthropic", "high");
  assert.deepEqual(anthropic.thinking, { type: "enabled", budget_tokens: 16384 });
});

test("a request effort of high shows as high on the log card even with the panel on medium", () => {
  const body = withRequestedEffort({ model: "m", reasoning: { effort: "high" } }, "openai-responses", "medium", { model: "gpt-6-astra" });
  assert.equal(effortLabel(body, "openai-responses", { model: "gpt-6-astra" }, "openai-chat"), "high");
});
