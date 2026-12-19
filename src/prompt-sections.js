/**
 * Request-aware system prompt: send only the parts of a big prompt the request needs.
 *
 * The prompt is split at its #, ## and ### headings (headings inside code fences are
 * ignored). prompts/sections.json says which sections are optional and which words in
 * the recent user messages (or in the client's tool names) switch them on. A section no
 * rule names is core and is always sent, so the safety rules and the core behaviour are
 * never dropped. A prompt with no matching headings (a custom SYSTEM_PROMPT_FILE) is sent whole.
 */
import { readFileSync } from "node:fs";
import { textOfContent } from "./intent-detect.js";

const FLAGS = "iu";
const RECENT_USER_TURNS = 3;
const CLIP = 1500; // chars kept from each end of a long message, so a pasted log cannot trigger everything
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function loadSectionRules(file) {
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(parsed?.rules)) throw new Error(`${file}: expected a "rules" array`);
  return parsed.rules.map((rule) => ({
    ...rule,
    heading: new RegExp(rule.heading, FLAGS),
    when: rule.when === undefined ? null : new RegExp(rule.when, FLAGS),
    includeIfAnyIncluded: rule.includeIfAnyIncluded ? new RegExp(rule.includeIfAnyIncluded, FLAGS) : null
  }));
}

/** Splits markdown into blocks at H1-H3 headings outside code fences. Joining the blocks' text with "\n" gives the input back. */
export function parseSections(text) {
  const raw = [];
  let current = { level: 0, title: "", lines: [] };
  let fence = "";
  for (const line of String(text).split("\n")) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line);
    if (mark) fence = !fence ? mark[1][0] : fence === mark[1][0] ? "" : fence;
    const heading = !fence && !mark ? /^(#{1,3}) +(.+?)\s*$/.exec(line) : null;
    if (heading) {
      if (current.lines.length) raw.push(current);
      current = { level: heading[1].length, title: heading[2], lines: [] };
    }
    current.lines.push(line);
  }
  if (current.lines.length) raw.push(current);

  // Each block's ancestors: the nearest earlier heading of every shallower level.
  const open = []; // indexes of the headings still open
  return raw.map((block, index) => {
    if (block.level > 0) {
      while (open.length && raw[open[open.length - 1]].level >= block.level) open.pop();
    }
    const parentIdx = block.level > 0 ? [...open] : [];
    if (block.level > 0) open.push(index);
    return { level: block.level, title: block.title, text: block.lines.join("\n"), parentIdx, parents: parentIdx.map((i) => raw[i].title) };
  });
}

function assignRules(blocks, rules) {
  const atLevel = []; // the rule in force at each heading level above the current block
  for (const block of blocks) {
    if (block.level === 0) { block.rule = null; continue; }
    const own = rules.find((rule) => (!rule.level || rule.level === block.level) && rule.heading.test(block.title)) ?? null;
    let rule = own;
    if (!rule) for (let l = block.level - 1; l >= 1 && !rule; l -= 1) rule = atLevel[l] ?? null;
    block.rule = rule;
    block.own = Boolean(own);
    atLevel.length = block.level + 1;
    atLevel[block.level] = rule;
  }
}

function toolNames(body) {
  const names = [];
  const add = (tool) => {
    const name = tool?.name ?? tool?.function?.name;
    if (typeof name === "string") names.push(name);
    if (Array.isArray(tool?.functionDeclarations)) tool.functionDeclarations.forEach(add);
  };
  for (const list of [body.tools, body.functions]) if (Array.isArray(list)) list.slice(0, 200).forEach(add);
  return names;
}

const clip = (text) => (text.length > CLIP * 2 ? `${text.slice(0, CLIP)}\n${text.slice(-CLIP)}` : text);

/** What decides the sections: the last few user messages plus the names of the tools the client offers. */
export function requestTriggerText(body, turns = RECENT_USER_TURNS) {
  if (!isObject(body)) return "";
  const texts = [];
  for (const list of [body.messages, body.input, body.contents]) {
    if (typeof list === "string") { texts.push(clip(list)); continue; }
    if (!Array.isArray(list)) continue;
    let taken = 0;
    for (let i = list.length - 1; i >= 0 && taken < turns; i -= 1) {
      const entry = list[i];
      if (!isObject(entry) || String(entry.role ?? "user").toLowerCase() !== "user") continue;
      const text = textOfContent(entry.content ?? entry.parts);
      if (!text.trim()) continue;
      texts.push(clip(text));
      taken += 1;
    }
  }
  return [...texts, ...toolNames(body)].join("\n");
}

/**
 * @param {string} prompt the full prompt text
 * @param {Array} rules from loadSectionRules
 * @returns {(body: object) => string} the prompt for one request; `.explain(body)` says which sections were chosen
 */
export function createPromptSelector(prompt, rules) {
  const blocks = parseSections(prompt);
  assignRules(blocks, rules);

  function choose(body) {
    const trigger = requestTriggerText(body);
    const included = blocks.map((block) => {
      const rule = block.rule;
      if (!rule) return true;
      if (rule.withChildren && block.own) return false; // decided below, from its sections
      if (rule.includeIfAnyIncluded) return false;      // decided below
      return rule.when ? rule.when.test(trigger) : true;
    });
    blocks.forEach((block, i) => {
      if (block.rule?.withChildren && block.own) {
        included[i] = blocks.some((other, j) => included[j] && other.parentIdx.includes(i));
      }
    });
    blocks.forEach((block, i) => {
      if (block.rule?.includeIfAnyIncluded && block.own) {
        const wanted = block.rule.includeIfAnyIncluded;
        included[i] = blocks.some((other, j) => included[j] && j !== i && [other.title, ...other.parents].some((t) => wanted.test(t)));
      }
    });
    return included;
  }

  const select = (body) => {
    const included = choose(body);
    return blocks.filter((_, i) => included[i]).map((block) => block.text).join("\n").trim();
  };
  select.explain = (body) => {
    const included = choose(body);
    const groups = [...new Set(blocks.filter((b, i) => included[i] && b.rule).map((b) => b.rule.id))];
    const text = select(body);
    return { groups, chars: text.length, fullChars: prompt.length, sections: included.filter(Boolean).length, totalSections: blocks.length };
  };
  select.blocks = blocks;
  return select;
}
