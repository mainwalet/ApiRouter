// Some upstream models (DeepSeek family) sometimes write a tool call as plain
// text in their own "DSML" markup instead of using the structured tool_calls
// field:
//
//   <｜DSML｜function_calls>
//   <｜DSML｜invoke name="exec">
//   <｜DSML｜parameter name="input" string="true">...</｜DSML｜parameter>
//   </｜DSML｜invoke>
//   </｜DSML｜function_calls>
//
// Clients such as Codex then print that markup as chat text and never run the
// tool. This module recognises the markup and turns it back into tool calls.
// Text without the marker passes through untouched.
//
// Other models write the same thing as <tool_call> text instead:
//
//   <tool_call>skills.read
//   <package>imagegen</package>          (arguments as XML tags, nested allowed)
//   </tool_call>
//
//   <tool_call>{"name":"exec","arguments":{...}}</tool_call>          (JSON body)
//   <tool_call>exec<arg_key>k</arg_key><arg_value>v</arg_value></tool_call>
//
// The closing tag is optional: a model that stops right after its last
// argument still gets its call run. A stray <think>/</think> tag is dropped.

const BAR = "[|｜]";
const OPEN = new RegExp(`<\\s*${BAR}\\s*DSML\\s*${BAR}\\s*(?:\\w+_)?calls\\s*>`, "i");
const CLOSE = new RegExp(`<\\s*/\\s*${BAR}\\s*DSML\\s*${BAR}\\s*(?:\\w+_)?calls\\s*>`, "i");
const INVOKE = new RegExp(
  `<\\s*${BAR}\\s*DSML\\s*${BAR}\\s*invoke\\s+name\\s*=\\s*"([^"]+)"\\s*>([\\s\\S]*?)<\\s*/\\s*${BAR}\\s*DSML\\s*${BAR}\\s*invoke\\s*>`,
  "gi"
);
const PARAM = new RegExp(
  `<\\s*${BAR}\\s*DSML\\s*${BAR}\\s*parameter\\s+name\\s*=\\s*"([^"]+)"([^>]*)>([\\s\\S]*?)<\\s*/\\s*${BAR}\\s*DSML\\s*${BAR}\\s*parameter\\s*>`,
  "gi"
);
// A tail that could still turn into the opening marker once more text arrives.
const PARTIAL_OPEN = new RegExp(`^<[\\s|｜]*(?:D(?:S(?:M(?:L[\\s|｜]*\\w*)?)?)?)?$`, "i");

// Some models also wrap their status lines in <commentary>...</commentary>, a
// channel marker that is meant for the client, not for the reader. The tags
// are dropped and the words inside are kept.
const COMMENTARY_TAG = /<\/?(?:commentary|think)>/gi;
const clean = (text) => text.replace(COMMENTARY_TAG, "");

const TOOL_OPEN = /<\s*tool_call\s*>/i;
const TOOL_CLOSE = /<\s*\/\s*tool_call\s*>/i;
// A tail that could still turn into one of the tags handled here.
const MARKERS = ["<tool_call>", "</tool_call>", "<think>", "</think>", "<commentary>", "</commentary>"];
const isPartialMarker = (tail) => {
  const t = tail.toLowerCase();
  return MARKERS.some((m) => m.length > t.length && m.startsWith(t));
};

function parseScalar(raw) {
  const trimmed = raw.trim();
  try { return JSON.parse(trimmed); } catch { return trimmed; }
}

const TAG_START = /<([A-Za-z_][\w.\-]*)>/g;

/** `<a>1</a><b><c>x</c></b>` -> { a: 1, b: { c: "x" } }. Text that merely looks like a tag stays a string. */
function parseXmlArgs(str) {
  const out = {};
  let pos = 0;
  while (pos < str.length) {
    TAG_START.lastIndex = pos;
    const open = TAG_START.exec(str);
    if (!open) break;
    const innerStart = open.index + open[0].length;
    const closeTag = `</${open[1]}>`;
    const end = str.indexOf(closeTag, innerStart);
    if (end < 0) { pos = innerStart; continue; }
    const inner = str.slice(innerStart, end);
    const nested = parseXmlArgs(inner);
    out[open[1]] = Object.keys(nested).length ? nested : parseScalar(inner);
    pos = end + closeTag.length;
  }
  return out;
}

/** Parse the body of one <tool_call> element into [{ name, args }] (empty when it is not a call). */
export function parseToolCallBody(body) {
  const text = String(body ?? "").trim();
  if (!text) return [];
  const asArgs = (value) => {
    if (typeof value === "string") { try { value = JSON.parse(value); } catch { return {}; } }
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  };
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text);
      const name = obj?.name ?? obj?.function?.name;
      if (typeof name !== "string" || !name) return [];
      return [{ name, args: asArgs(obj.arguments ?? obj.parameters ?? obj.function?.arguments ?? {}) }];
    } catch { return []; }
  }
  const head = /^([A-Za-z_][\w.\-:]*)/.exec(text);
  if (!head) return [];
  const rest = text.slice(head[0].length);
  // After the name only arguments may follow (tags or JSON); plain words mean this is prose.
  if (rest.trim() && !/^[<{]/.test(rest.trim())) return [];
  const pairs = [...rest.matchAll(/<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/gi)];
  if (pairs.length) {
    const args = {};
    for (const [, key, value] of pairs) args[key.trim()] = parseScalar(value);
    return [{ name: head[1], args }];
  }
  if (rest.trim().startsWith("{")) return [{ name: head[1], args: asArgs(rest.trim()) }];
  return [{ name: head[1], args: parseXmlArgs(rest) }];
}

function findOpen(buf) {
  const dsml = OPEN.exec(buf);
  const tool = TOOL_OPEN.exec(buf);
  if (dsml && (!tool || dsml.index <= tool.index)) return { index: dsml.index, length: dsml[0].length, kind: "dsml" };
  if (tool) return { index: tool.index, length: tool[0].length, kind: "tool" };
  return null;
}
const closeFor = (kind) => (kind === "dsml" ? CLOSE : TOOL_CLOSE);
const parseBlock = (kind, body) => (kind === "dsml" ? parseDsmlInvokes(body) : parseToolCallBody(body));

function parseValue(raw, attrs) {
  const isString = /string\s*=\s*"true"/i.test(attrs);
  if (isString) return raw;
  const trimmed = raw.trim();
  try { return JSON.parse(trimmed); } catch { return trimmed; }
}

/** Parse the invoke elements inside one DSML calls block into [{ name, args }]. */
export function parseDsmlInvokes(block) {
  const calls = [];
  for (const invoke of block.matchAll(INVOKE)) {
    const args = {};
    for (const param of invoke[2].matchAll(PARAM)) args[param[1]] = parseValue(param[3], param[2]);
    calls.push({ name: invoke[1], args });
  }
  return calls;
}

/** Non-streaming: split a full text into its remaining text and its tool calls written as text. */
export function extractDsmlCalls(text) {
  if (typeof text !== "string") return { text, calls: [] };
  if (!findOpen(text)) return { text: clean(text), calls: [] };
  const calls = [];
  let rest = "";
  let cursor = text;
  for (;;) {
    const open = findOpen(cursor);
    if (!open) { rest += cursor; break; }
    rest += cursor.slice(0, open.index);
    const afterOpen = cursor.slice(open.index + open.length);
    const close = closeFor(open.kind).exec(afterOpen);
    const body = close ? afterOpen.slice(0, close.index) : afterOpen;
    const parsed = parseBlock(open.kind, body);
    if (!parsed.length) {
      // Nothing usable inside: keep the original text rather than lose it.
      rest += cursor.slice(open.index, open.index + open.length) + body + (close ? close[0] : "");
    } else {
      calls.push(...parsed);
    }
    cursor = close ? afterOpen.slice(close.index + close[0].length) : "";
  }
  return { text: rest.trim() ? clean(rest) : "", calls };
}

/**
 * Streaming: feed text deltas in, get back text that is safe to show and any
 * tool calls that completed. Text that might be the start of a DSML marker is
 * held back until it is clear.
 */
export class DsmlStreamFilter {
  constructor() {
    this.buf = "";
    this.kind = null; // "dsml" | "tool" while inside a block, else null
  }

  push(delta) {
    this.buf += delta;
    let text = "";
    const calls = [];
    for (;;) {
      if (this.kind) {
        const close = closeFor(this.kind).exec(this.buf);
        if (!close) break;
        const body = this.buf.slice(0, close.index);
        const parsed = parseBlock(this.kind, body);
        if (parsed.length) calls.push(...parsed);
        else text += body;
        this.buf = this.buf.slice(close.index + close[0].length);
        this.kind = null;
        continue;
      }
      const open = findOpen(this.buf);
      if (open) {
        text += this.buf.slice(0, open.index);
        this.buf = this.buf.slice(open.index + open.length);
        this.kind = open.kind;
        continue;
      }
      const lt = this.buf.lastIndexOf("<");
      const tail = lt >= 0 ? this.buf.slice(lt) : "";
      if (lt >= 0 && tail.length < 48 && (PARTIAL_OPEN.test(tail) || isPartialMarker(tail))) {
        text += this.buf.slice(0, lt);
        this.buf = this.buf.slice(lt);
      } else {
        text += this.buf;
        this.buf = "";
      }
      break;
    }
    return { text: clean(text), calls };
  }

  /** End of stream: release anything still held (an unclosed block still becomes its call). */
  flush() {
    let text = "";
    const calls = [];
    if (this.kind) {
      const parsed = parseBlock(this.kind, this.buf);
      if (parsed.length) calls.push(...parsed);
      else text = this.buf;
    } else {
      text = this.buf;
    }
    this.buf = "";
    this.kind = null;
    return { text: clean(text), calls };
  }
}
