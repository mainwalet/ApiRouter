import test from "node:test";
import assert from "node:assert/strict";
import { extractDsmlCalls, DsmlStreamFilter } from "../src/dsml-tool-calls.js";
import { openAIJsonToResponses, streamToResponses } from "../src/codex-bridge.js";

async function collect(iterable) {
  const out = [];
  for await (const item of iterable) out.push(item);
  return out;
}
async function* events(...items) { for (const item of items) yield item; }
const parseData = (frames) => frames
  .flatMap((frame) => String(frame).split("\n\n"))
  .map((block) => block.split("\n").find((line) => line.startsWith("data: ")))
  .filter(Boolean)
  .map((line) => line.slice(6))
  .filter((data) => data !== "[DONE]")
  .map((data) => JSON.parse(data));
const chunk = (content, finish = null) =>
  JSON.stringify({ choices: [{ index: 0, delta: content === null ? {} : { content }, finish_reason: finish }] });

const SCRIPT = 'const r = await tools.exec({command:"Get-Content -Raw x.md"});\nconsole.log(r.output);';
const BLOCK = [
  "<｜DSML｜function_calls>",
  '<｜DSML｜invoke name="exec">',
  `<｜DSML｜parameter name="input" string="true">${SCRIPT}</｜DSML｜parameter>`,
  "</｜DSML｜invoke>",
  "</｜DSML｜function_calls>"
].join("\n");

test("extractDsmlCalls turns DSML text into a tool call and keeps the prose", () => {
  const { text, calls } = extractDsmlCalls(`Checking the skill first.\n${BLOCK}`);
  assert.equal(text, "Checking the skill first.\n");
  assert.deepEqual(calls, [{ name: "exec", args: { input: SCRIPT } }]);
});

test("extractDsmlCalls also accepts the spaced ASCII-bar form and non-string parameters", () => {
  const src = '< | DSML |  calls>\n< | DSML |  invoke name="read">\n< | DSML |  parameter name="n" string="false">3</ | DSML |  parameter>\n</ | DSML |  invoke>\n</ | DSML |  calls>';
  const { text, calls } = extractDsmlCalls(src);
  assert.equal(text, "");
  assert.deepEqual(calls, [{ name: "read", args: { n: 3 } }]);
});

test("extractDsmlCalls leaves ordinary text, including angle brackets, alone", () => {
  for (const src of ["plain answer", "use a <div> and 1 < 2", "<DSML> is a word"]) {
    assert.deepEqual(extractDsmlCalls(src), { text: src, calls: [] });
  }
});

test("DsmlStreamFilter gives the same result however the text is chunked", () => {
  const whole = `Hello.\n${BLOCK}`;
  for (const size of [1, 3, 7, 50, whole.length]) {
    const filter = new DsmlStreamFilter();
    let text = "";
    const calls = [];
    for (let i = 0; i < whole.length; i += size) {
      const out = filter.push(whole.slice(i, i + size));
      text += out.text;
      calls.push(...out.calls);
    }
    const end = filter.flush();
    text += end.text;
    calls.push(...end.calls);
    assert.equal(text, "Hello.\n", `size ${size}`);
    assert.deepEqual(calls, [{ name: "exec", args: { input: SCRIPT } }], `size ${size}`);
  }
});

test("DsmlStreamFilter releases a held '<' that turns out to be ordinary text", () => {
  const filter = new DsmlStreamFilter();
  let text = filter.push("a <").text;
  text += filter.push("b and c").text;
  text += filter.flush().text;
  assert.equal(text, "a <b and c");
});

test("non-streaming Responses output carries the DSML call as a real tool call", () => {
  const json = { choices: [{ finish_reason: "stop", message: { content: `On it.\n${BLOCK}` } }], usage: { prompt_tokens: 5, completion_tokens: 5 } };
  const response = openAIJsonToResponses(json, "m", { customTools: new Set(["exec"]) });
  assert.equal(response.output[0].type, "message");
  assert.equal(response.output[0].content[0].text, "On it.\n");
  assert.equal(response.output[1].type, "custom_tool_call");
  assert.equal(response.output[1].name, "exec");
  assert.equal(response.output[1].input, SCRIPT);
});

test("streaming Responses output carries the DSML call as a real tool call", async () => {
  const text = `On it.\n${BLOCK}`;
  const pieces = text.match(/[\s\S]{1,9}/g);
  const frames = await collect(streamToResponses("openai-chat", events(...pieces.map((p) => chunk(p)), chunk(null, "stop"), "[DONE]"), "m", { customTools: new Set(["exec"]) }));
  const all = parseData(frames);
  const shown = all.filter((e) => e.type === "response.output_text.delta").map((e) => e.delta).join("");
  assert.equal(shown, "On it.\n");
  assert.ok(!shown.includes("DSML"));
  const done = all.find((e) => e.type === "response.completed");
  const tool = done.response.output.find((item) => item.type === "custom_tool_call");
  assert.equal(tool.name, "exec");
  assert.equal(tool.input, SCRIPT);
});

test("streaming a function (non-custom) tool emits arguments as JSON", async () => {
  const text = '<｜DSML｜function_calls><｜DSML｜invoke name="shell"><｜DSML｜parameter name="cmd" string="true">ls</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜function_calls>';
  const frames = await collect(streamToResponses("openai-chat", events(chunk(text), chunk(null, "stop"), "[DONE]"), "m", {}));
  const done = parseData(frames).find((e) => e.type === "response.completed");
  const tool = done.response.output.find((item) => item.type === "function_call");
  assert.equal(tool.name, "shell");
  assert.deepEqual(JSON.parse(tool.arguments), { cmd: "ls" });
});

test("<commentary> tags are dropped and their words kept, however the text is chunked", () => {
  const whole = "I'll help.\n<commentary> Starting image generation. </commentary>\nDone <b>.";
  for (const size of [1, 2, 5, 11, whole.length]) {
    const filter = new DsmlStreamFilter();
    let text = "";
    for (let i = 0; i < whole.length; i += size) text += filter.push(whole.slice(i, i + size)).text;
    text += filter.flush().text;
    assert.equal(text, "I'll help.\n Starting image generation. \nDone <b>.", `size ${size}`);
  }
  assert.equal(extractDsmlCalls("a <commentary>b</commentary> c").text, "a b c");
});

test("streaming Responses output shows commentary text without its tags", async () => {
  const frames = await collect(streamToResponses("openai-chat", events(chunk("Hi <comm"), chunk("entary>working</commentary>"), chunk(null, "stop"), "[DONE]"), "m", {}));
  const shown = parseData(frames).filter((e) => e.type === "response.output_text.delta").map((e) => e.delta).join("");
  assert.equal(shown, "Hi working");
});

// ---- <tool_call> text format (seen from Codex with a DeepSeek-style model) ----

const SKILL_CALL = [
  "Reading the imagegen skill to prepare for image generation.</think><tool_call>skills.read",
  "<authority>",
  "<kind>filesystem</kind>",
  "</authority>",
  "<package>imagegen</package>",
  "<main_resource>imagegen/SKILL.md</main_resource>"
].join("\n");
const SKILL_ARGS = { authority: { kind: "filesystem" }, package: "imagegen", main_resource: "imagegen/SKILL.md" };

test("extractDsmlCalls turns an unclosed <tool_call> with XML arguments into a call and drops </think>", () => {
  const { text, calls } = extractDsmlCalls(SKILL_CALL);
  assert.equal(text, "Reading the imagegen skill to prepare for image generation.");
  assert.deepEqual(calls, [{ name: "skills.read", args: SKILL_ARGS }]);
});

test("extractDsmlCalls reads JSON and arg_key/arg_value <tool_call> bodies", () => {
  assert.deepEqual(
    extractDsmlCalls('<tool_call>{"name":"exec","arguments":{"command":"ls"}}</tool_call>').calls,
    [{ name: "exec", args: { command: "ls" } }]
  );
  assert.deepEqual(
    extractDsmlCalls("<tool_call>exec<arg_key>command</arg_key><arg_value>ls -la</arg_value><arg_key>n</arg_key><arg_value>3</arg_value></tool_call>").calls,
    [{ name: "exec", args: { command: "ls -la", n: 3 } }]
  );
});

test("a <tool_call> that holds no usable call is kept as text", () => {
  const src = "Use <tool_call> to call tools, like this: <tool_call> 123 </tool_call> done.";
  const { text, calls } = extractDsmlCalls(src);
  assert.equal(calls.length, 0);
  assert.ok(text.includes("123"));
});

test("DsmlStreamFilter handles <tool_call> text however it is chunked, and flush finishes an unclosed one", () => {
  for (const size of [1, 2, 5, 13, SKILL_CALL.length]) {
    const filter = new DsmlStreamFilter();
    let text = "";
    const calls = [];
    for (let i = 0; i < SKILL_CALL.length; i += size) {
      const out = filter.push(SKILL_CALL.slice(i, i + size));
      text += out.text;
      calls.push(...out.calls);
    }
    const end = filter.flush();
    text += end.text;
    calls.push(...end.calls);
    assert.equal(text, "Reading the imagegen skill to prepare for image generation.", `size ${size}`);
    assert.deepEqual(calls, [{ name: "skills.read", args: SKILL_ARGS }], `size ${size}`);
  }
});
