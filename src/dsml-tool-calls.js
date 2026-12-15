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
const COMMENTARY_TAG = /<\/?commentary>/gi;
const PARTIAL_COMMENTARY = /^<\/?(?:c(?:o(?:m(?:m(?:e(?:n(?:t(?:a(?:r(?:y)?)?)?)?)?)?)?)?)?)?$/i;
const clean = (text) => text.replace(COMMENTARY_TAG, "");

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

/** Non-streaming: split a full text into its remaining text and its DSML tool calls. */
export function extractDsmlCalls(text) {
  if (typeof text !== "string") return { text, calls: [] };
  if (!OPEN.test(text)) return { text: clean(text), calls: [] };
  const calls = [];
  let rest = "";
  let cursor = text;
  for (;;) {
    const open = OPEN.exec(cursor);
    if (!open) { rest += cursor; break; }
    rest += cursor.slice(0, open.index);
    const afterOpen = cursor.slice(open.index + open[0].length);
    const close = CLOSE.exec(afterOpen);
    const body = close ? afterOpen.slice(0, close.index) : afterOpen;
    const parsed = parseDsmlInvokes(body);
    if (!parsed.length) {
      // Nothing usable inside: keep the original text rather than lose it.
      rest += cursor.slice(open.index, open.index + open[0].length) + body + (close ? close[0] : "");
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
    this.inBlock = false;
  }

  push(delta) {
    this.buf += delta;
    let text = "";
    const calls = [];
    for (;;) {
      if (this.inBlock) {
        const close = CLOSE.exec(this.buf);
        if (!close) break;
        const body = this.buf.slice(0, close.index);
        const parsed = parseDsmlInvokes(body);
        if (parsed.length) calls.push(...parsed);
        else text += body;
        this.buf = this.buf.slice(close.index + close[0].length);
        this.inBlock = false;
        continue;
      }
      const open = OPEN.exec(this.buf);
      if (open) {
        text += this.buf.slice(0, open.index);
        this.buf = this.buf.slice(open.index + open[0].length);
        this.inBlock = true;
        continue;
      }
      const lt = this.buf.lastIndexOf("<");
      const tail = lt >= 0 ? this.buf.slice(lt) : "";
      if (lt >= 0 && tail.length < 48 && (PARTIAL_OPEN.test(tail) || PARTIAL_COMMENTARY.test(tail))) {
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

  /** End of stream: release anything still held. */
  flush() {
    let text = "";
    const calls = [];
    if (this.inBlock) {
      const parsed = parseDsmlInvokes(this.buf);
      if (parsed.length) calls.push(...parsed);
      else text = this.buf;
    } else {
      text = this.buf;
    }
    this.buf = "";
    this.inBlock = false;
    return { text: clean(text), calls };
  }
}
