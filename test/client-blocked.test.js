import test from "node:test";
import assert from "node:assert/strict";
import { startMockUpstream } from "../test-helpers/mock-upstream.js";
import { startRouter, postJson } from "../test-helpers/router-harness.js";

/**
 * A provider whose firewall answers HTTP 200 with an HTML page (AgentRouter's
 * "unauthorized client" block, a Cloudflare challenge) must be recognised as a
 * block of the whole provider: one blocked call, then its other models are
 * skipped and the next provider answers, and later requests do not touch it.
 */

const html = () => ({
  status: 200,
  headers: { "content-type": "text/html; charset=utf-8" },
  body: "<html><body>Just a moment...</body></html>"
});
const okChat = () => ({
  status: 200,
  body: { id: "x", object: "chat.completion", model: "g", choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
});
const chat = () => postJson({ model: "any", messages: [{ role: "user", content: "hello" }] });
const posts = (mock) => mock.requests.filter((r) => r.method === "POST").length;

test("an HTML 200 blocks the whole provider briefly and the next provider answers", async () => {
  const blocked = await startMockUpstream(html);
  const good = await startMockUpstream(okChat);
  const router = await startRouter({
    AGENTROUTER_API_KEYS: "k0",
    AGENTROUTER_MODELS: "model-a,model-b,model-c",
    AGENTROUTER_BASE_URL: blocked.baseUrl,
    GROQ_API_KEYS: "g0",
    GROQ_MODELS: "gm",
    GROQ_BASE_URL: `${good.baseUrl}/v1`
  });
  try {
    const first = await router.request("/v1/chat/completions", chat());
    assert.equal(first.status, 200, await first.clone().text());

    // One blocked call: not one per model, and no second look at the same target.
    assert.equal(posts(blocked), 1, "the blocked provider should be called once");
    assert.equal(posts(good), 1);

    // Within the cooldown the provider is not called at all.
    const second = await router.request("/v1/chat/completions", chat());
    assert.equal(second.status, 200);
    assert.equal(posts(blocked), 1, "a blocked provider must be skipped during its cooldown");
    assert.equal(posts(good), 2);
  } finally {
    await router.close();
    await blocked.close();
    await good.close();
  }
});

test("the failure names the User-Agent of the real client it forwarded", async () => {
  const blocked = await startMockUpstream(html);
  const router = await startRouter({
    AGENTROUTER_API_KEYS: "k0",
    AGENTROUTER_MODELS: "model-a",
    AGENTROUTER_BASE_URL: blocked.baseUrl
  });
  try {
    const response = await router.request("/v1/chat/completions", {
      ...chat(),
      headers: { "content-type": "application/json", "user-agent": "my-client/1.2" }
    });
    const text = await response.text();
    assert.match(text, /User-Agent: my-client\/1\.2/);
    assert.equal(blocked.requests.find((r) => r.method === "POST").headers["user-agent"], "my-client/1.2");
  } finally {
    await router.close();
    await blocked.close();
  }
});

test("when every provider is blocked the failure says so", async () => {
  const blocked = await startMockUpstream(html);
  const router = await startRouter({
    AGENTROUTER_API_KEYS: "k0",
    AGENTROUTER_MODELS: "model-a,model-b",
    AGENTROUTER_BASE_URL: blocked.baseUrl
  });
  try {
    const response = await router.request("/v1/chat/completions", chat());
    assert.ok(response.status >= 500);
    const text = await response.text();
    assert.match(text, /Blocked by agentrouter/i);
    assert.match(text, /HTML page/i);
    assert.match(text, /sent with User-Agent: \S+/i, "the caller identity that went upstream is named");
    assert.equal(posts(blocked), 1);
  } finally {
    await router.close();
    await blocked.close();
  }
});
