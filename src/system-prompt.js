/**
 * The ApiRouter system prompt: default rules prepended to every chat request.
 *
 * It goes in front of whatever system prompt the client already sent, in the
 * client's own protocol field (`system`, `instructions`, `systemInstruction`
 * or a leading system message), so a client's own prompt comes AFTER it and wins
 * a same-level conflict ("follow the later instruction").
 *
 *   SYSTEM_PROMPT=off        turn the injection off
 *   SYSTEM_PROMPT_DYNAMIC=off  send the whole prompt on every request instead of only the sections it needs
 *   SYSTEM_PROMPT_FILE=path  use the text in that file instead of the built-in one
 *
 * Applied once: a request that already carries the prompt is left alone.
 */
import { readFileSync } from "node:fs";
import { applyFallbackNotice } from "./intent-detect.js";
import { createPromptSelector, loadSectionRules } from "./prompt-sections.js";

// The built-in prompt lives in prompts/system-prompt.md and is read once at startup.
const BUILT_IN_PROMPT_FILE = new URL("../prompts/system-prompt.md", import.meta.url);
export const DEFAULT_SYSTEM_PROMPT = readFileSync(BUILT_IN_PROMPT_FILE, "utf8").trim();

const SECTION_RULES_FILE = new URL("../prompts/sections.json", import.meta.url);

/**
 * The prompt for one request. By default only the sections the request needs are sent (see
 * prompt-sections.js and prompts/sections.json); `dynamic: false` sends the whole prompt every time.
 * @returns {(body: object) => string}
 */
export function createRequestPromptSelector(prompt, { dynamic = true } = {}) {
  if (!prompt) return () => "";
  if (!dynamic) return () => prompt;
  return createPromptSelector(prompt, loadSectionRules(SECTION_RULES_FILE));
}

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** The text to inject: "" when switched off, the file's text when SYSTEM_PROMPT_FILE is set, else the built-in. */
export function loadSystemPrompt({ enabled = true, file = "" } = {}) {
  if (!enabled) return "";
  if (!file) return DEFAULT_SYSTEM_PROMPT;
  let text;
  try { text = readFileSync(file, "utf8").trim(); }
  catch (error) { throw new Error(`Cannot read SYSTEM_PROMPT_FILE "${file}": ${error.code || error.message}`); }
  if (!text) throw new Error(`SYSTEM_PROMPT_FILE "${file}" is empty. Remove it to use the built-in prompt, or set SYSTEM_PROMPT=off.`);
  return text;
}

// The system-level text a request already carries, in any of the four protocols.
function systemFields(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return JSON.stringify([
    body.system,
    body.instructions,
    body.systemInstruction,
    body.system_instruction,
    messages.filter((message) => isObject(message) && (message.role === "system" || message.role === "developer"))
  ]);
}

/** True when the request already starts with this prompt (its first line is the marker). */
export function hasSystemPrompt(body, prompt) {
  if (!isObject(body) || !prompt) return false;
  const firstLine = prompt.split(/\r?\n/, 1)[0].trim();
  if (!firstLine) return false;
  return systemFields(body).includes(JSON.stringify(firstLine).slice(1, -1));
}

/**
 * Prepends the prompt in the client's own protocol field. Returns true when the body changed;
 * false when there is nothing to add, the body is not an object, or the prompt is already there.
 */
export function applySystemPrompt(protocol, body, prompt) {
  if (!prompt || !isObject(body) || hasSystemPrompt(body, prompt)) return false;
  return applyFallbackNotice(protocol, body, prompt);
}
