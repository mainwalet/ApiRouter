import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { DEFAULT_SYSTEM_PROMPT, createRequestPromptSelector, applySystemPrompt } from "../src/system-prompt.js";
import { parseSections, requestTriggerText } from "../src/prompt-sections.js";

const select = createRequestPromptSelector(DEFAULT_SYSTEM_PROMPT);
const ask = (...texts) => ({
  messages: texts.flatMap((text, i) => (i === texts.length - 1 ? [{ role: "user", content: text }] : [{ role: "user", content: text }, { role: "assistant", content: "ok" }]))
});

test("parseSections: the blocks join back into the exact text and headings inside code fences do not split", () => {
  const text = "intro\n# One\nbody\n```sh\n# a comment, not a heading\n## also not\n```\n## Two\n### Three\nx\n#### Four stays in Three\ny";
  const blocks = parseSections(text);
  assert.equal(blocks.map((b) => b.text).join("\n"), text);
  assert.deepEqual(blocks.map((b) => b.title), ["", "One", "Two", "Three"]);
  assert.deepEqual(blocks[3].parents, ["One", "Two"]);
  assert.equal(parseSections(DEFAULT_SYSTEM_PROMPT).map((b) => b.text).join("\n"), DEFAULT_SYSTEM_PROMPT);
});

test("every request carries the core and the safety rules, and a chat with no technical words stays small", () => {
  for (const body of [ask("tell me a joke"), ask("Ata ki"), { messages: [] }, {}, null]) {
    const prompt = select(body);
    assert.ok(prompt.startsWith("You are an AI assistant accessed via an API."));
    assert.ok(prompt.includes("<SAFETY_BOUNDARY>") || prompt.includes("SAFETY_BOUNDARY"), "safety boundary");
    assert.ok(prompt.includes("# Personality"));
    assert.ok(!prompt.includes("mcp__codex_apps__gmail_read_email"));
    assert.ok(!prompt.includes("exec_command"));
    assert.ok(prompt.length < DEFAULT_SYSTEM_PROMPT.length / 20, `${prompt.length} chars`);
  }
});

test("a coding request gets the command and patch tools, not Gmail, Slack or Drive", () => {
  const prompt = select(ask("fix the bug in server.js and run the tests"));
  assert.ok(prompt.includes("exec_command") && prompt.includes("apply_patch"));
  for (const tool of ["gmail_read_email", "slack_", "google_drive_", "chatgpt_space_"]) assert.ok(!prompt.includes(tool), tool);
  assert.ok(prompt.length < DEFAULT_SYSTEM_PROMPT.length / 10);
});

test("only the app a request names is added", () => {
  const mail = select(ask("search my gmail for invoices"));
  assert.ok(mail.includes("mcp__codex_apps__gmail_read_email"));
  assert.ok(!mail.includes("mcp__codex_apps__google_drive_") && !mail.includes("mcp__codex_apps__slack_"));

  const drive = select(ask("open the budget spreadsheet in google drive"));
  assert.ok(drive.includes("mcp__codex_apps__google_drive_") && !drive.includes("mcp__codex_apps__gmail_"));
});

test("web, git, skills and image sections come in only when asked for", () => {
  assert.ok(select(ask("what is the latest news about Node 24?")).includes("Namespace: web"));
  assert.ok(!select(ask("tell me a joke")).includes("Namespace: web"));
  assert.ok(select(ask("commit and push this branch")).includes("### Git"));
  assert.ok(!select(ask("tell me a joke")).includes("### Git"));
  assert.ok(select(ask("use the skill in SKILL.md")).includes("Skill roots"));
  assert.ok(select(ask("make me a logo")).includes("image_gen"));
  assert.ok(!select(ask("fix the bug")).includes("image_gen"));
});

test("the last few user messages count, so 'ok do it' keeps the topic", () => {
  const prompt = select(ask("check my gmail inbox", "ok do it"));
  assert.ok(prompt.includes("mcp__codex_apps__gmail_read_email"));
  const old = select(ask("check my gmail inbox", "thanks", "and", "tell me a joke"));
  assert.ok(!old.includes("mcp__codex_apps__gmail_read_email"));
});

test("tool names the client offers count as part of the request, in any protocol shape", () => {
  const body = { messages: [{ role: "user", content: "hello" }], tools: [{ type: "function", function: { name: "exec_command" } }] };
  assert.ok(select(body).includes("exec_command"));
  assert.match(requestTriggerText({ contents: [{ role: "user", parts: [{ text: "hi" }] }], tools: [{ functionDeclarations: [{ name: "gmail_search" }] }] }), /gmail_search/);
  assert.match(requestTriggerText({ input: [{ role: "user", content: [{ type: "input_text", text: "ls the files" }] }] }), /ls the files/);
  assert.match(requestTriggerText({ system: "x", messages: [{ role: "user", content: [{ type: "text", text: "hello there" }] }] }), /hello there/);
});

test("a long pasted message cannot trigger on words buried in its middle", () => {
  const log = `fix this ${"lorem ipsum ".repeat(600)} gmail slack google drive ${"dolor sit ".repeat(600)} thanks`;
  const prompt = select(ask(log));
  assert.ok(!prompt.includes("mcp__codex_apps__gmail_read_email"));
});

test("every tool of the built-in prompt belongs to a family rule", () => {
  for (const block of select.blocks) {
    if (block.level === 3 && /^mcp__codex_apps__/.test(block.title)) assert.ok(block.own, block.title);
  }
});

test("a prompt with none of these headings is sent whole, and DYNAMIC=off sends the whole built-in prompt", () => {
  const custom = "You are a test prompt.\n\n# Rules\nBe brief.\n\n## Tools\nUse them.";
  assert.equal(createRequestPromptSelector(custom)(ask("anything")), custom);
  assert.equal(createRequestPromptSelector(DEFAULT_SYSTEM_PROMPT, { dynamic: false })(ask("tell me a joke")), DEFAULT_SYSTEM_PROMPT);
  assert.equal(createRequestPromptSelector("")(ask("x")), "");
});

test("config: dynamic by default, SYSTEM_PROMPT_DYNAMIC=off turns it off", () => {
  assert.equal(loadConfig({}).systemPromptDynamic, true);
  assert.equal(loadConfig({ SYSTEM_PROMPT_DYNAMIC: "off" }).systemPromptDynamic, false);
  assert.equal(loadConfig({ SYSTEM_PROMPT_DYNAMIC: "on" }).systemPromptDynamic, true);
});

test("the chosen sections go in front of the client's own prompt, once", () => {
  const body = { messages: [{ role: "system", content: "be terse" }, { role: "user", content: "fix the bug in app.js" }] };
  assert.equal(applySystemPrompt("openai-chat", body, select(body)), true);
  assert.ok(body.messages[0].content.includes("exec_command"));
  assert.equal(body.messages[1].content, "be terse");
  assert.equal(applySystemPrompt("openai-chat", body, select(body)), false);
});

// ------------------------------------------------------------------ end to end

import { startMockUpstream } from "../test-helpers/mock-upstream.js";
import { startRouter, postJson } from "../test-helpers/router-harness.js";

const completion = { id: "c1", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };

async function systemTextsSentUpstream(env, userTexts) {
  const mock = await startMockUpstream(() => ({ status: 200, body: completion }));
  const router = await startRouter({ GROQ_API_KEYS: "k0", GROQ_MODELS: "m", GROQ_BASE_URL: `${mock.baseUrl}/v1`, ...env });
  try {
    const seen = [];
    for (const text of userTexts) {
      const before = mock.requests.length;
      const response = await router.request("/v1/chat/completions", postJson({ model: "m", messages: [{ role: "user", content: text }] }));
      assert.equal(response.status, 200, await response.clone().text());
      const sent = mock.requests.slice(before).find((r) => r.body?.messages)?.body.messages ?? [];
      seen.push(sent.filter((m) => m.role === "system").map((m) => m.content).join("\n"));
    }
    return seen;
  } finally {
    await router.close();
    await mock.close();
  }
}

test("e2e: each request reaches the provider with only the prompt sections it needs", async () => {
  const [joke, coding, mail] = await systemTextsSentUpstream({}, ["tell me a joke", "fix the bug in app.js", "search my gmail for invoices"]);
  assert.ok(joke.startsWith("You are an AI assistant accessed via an API.") && joke.length < 25000);
  assert.ok(!joke.includes("exec_command"));
  assert.ok(coding.includes("exec_command") && !coding.includes("gmail_read_email"));
  assert.ok(mail.includes("mcp__codex_apps__gmail_read_email") && !mail.includes("exec_command"));
});

test("e2e: SYSTEM_PROMPT_DYNAMIC=off sends the whole prompt, SYSTEM_PROMPT=off sends none", async () => {
  const [whole] = await systemTextsSentUpstream({ SYSTEM_PROMPT_DYNAMIC: "off" }, ["tell me a joke"]);
  assert.equal(whole, DEFAULT_SYSTEM_PROMPT);
  const [none] = await systemTextsSentUpstream({ SYSTEM_PROMPT: "off" }, ["tell me a joke"]);
  assert.equal(none, "");
});

// ------------------------------------------------------------------ Playground

test("e2e: the Playground gets the prompt too, with the key pinned and on a custom endpoint", async () => {
  const mock = await startMockUpstream(() => ({ status: 200, body: completion }));
  const router = await startRouter({
    GROQ_API_KEYS: "k0", GROQ_MODELS: "m", GROQ_BASE_URL: `${mock.baseUrl}/v1`,
    PLAYGROUND_ALLOW_PRIVATE_HOSTS: "1"
  });
  const systemOf = (record) => (record.body?.messages ?? []).filter((m) => m.role === "system").map((m) => m.content).join("\n");
  try {
    // Auto Route off: the Playground pins provider and key.
    let before = mock.requests.length;
    const pinned = await router.request("/v1/chat/completions", postJson(
      { model: "m", messages: [{ role: "system", content: "be terse" }, { role: "user", content: "fix the bug in app.js" }] },
      { "x-multi-ai-pin-provider": "groq", "x-multi-ai-pin-key-index": "0" }
    ));
    assert.equal(pinned.status, 200, await pinned.clone().text());
    const pinnedSystem = systemOf(mock.requests.slice(before).find((r) => r.body?.messages));
    assert.ok(pinnedSystem.startsWith("You are an AI assistant accessed via an API."));
    assert.ok(pinnedSystem.includes("exec_command"));
    assert.ok(pinnedSystem.endsWith("be terse"), "the tester's own system prompt still follows");

    // Custom endpoint mode.
    before = mock.requests.length;
    const custom = await router.request("/api/playground/custom", postJson({
      protocol: "openai-chat", baseUrl: `${mock.baseUrl}/v1`, apiKey: "ck", model: "cm",
      request: { messages: [{ role: "user", content: "tell me a joke" }] }
    }));
    assert.equal(custom.status, 200, await custom.clone().text());
    const customSystem = systemOf(mock.requests.slice(before).find((r) => r.body?.messages));
    assert.ok(customSystem.startsWith("You are an AI assistant accessed via an API."));
    assert.ok(!customSystem.includes("exec_command"), "a joke needs only the core");
  } finally {
    await router.close();
    await mock.close();
  }
});
