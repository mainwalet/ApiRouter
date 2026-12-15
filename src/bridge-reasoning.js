/**
 * Reasoning controls across the four protocols.
 *
 *   chat       reasoning_effort: "minimal"|"low"|"medium"|"high"  (or reasoning:{effort})
 *   responses  reasoning: { effort }
 *   anthropic  thinking: { type: "enabled", budget_tokens }
 *   gemini     generationConfig.thinkingConfig: { thinkingBudget | thinkingLevel }
 *
 * A bridge used to drop all of them, so a client asking for deep reasoning got a
 * plain answer. They are now translated through one canonical form
 * `{ effort, budget }`. Because a model that does not reason rejects these fields
 * outright, they are only forwarded to a target that DECLARES the `reasoning`
 * capability (`withoutReasoning` strips them for every other target).
 */

const EFFORT_BUDGET = Object.freeze({ minimal: 1024, low: 1024, medium: 4096, high: 16384, xhigh: 24576 });
export const MIN_THINKING_BUDGET = 1024;

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function effortFromBudget(budget) {
  if (!Number.isFinite(budget) || budget <= 0) return null;
  if (budget <= 2048) return "low";
  if (budget <= 8192) return "medium";
  if (budget <= 16384) return "high";
  return "xhigh";
}

const normEffort = (value) => {
  const text = String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (text === "minimal" || text === "low" || text === "medium" || text === "high") return text;
  // "Ultra" (Codex's top level) and the other spellings of the maximum level.
  if (text === "xhigh" || text === "max" || text === "ultra" || text === "extrahigh" || text === "extrahighmax") return "xhigh";
  return null;
};

/** Canonical `{ effort, budget }` from a request in `clientProtocol`, or null when none was asked for. */
export function readReasoning(body, clientProtocol) {
  if (!isObject(body)) return null;
  let effort = null;
  let budget = null;

  if (clientProtocol === "openai-chat") {
    effort = normEffort(body.reasoning_effort ?? body.reasoning?.effort);
  } else if (clientProtocol === "openai-responses") {
    effort = normEffort(body.reasoning?.effort);
  } else if (clientProtocol === "anthropic") {
    const thinking = body.thinking;
    if (isObject(thinking) && thinking.type === "enabled" && Number.isFinite(thinking.budget_tokens)) budget = thinking.budget_tokens;
    else if (isObject(thinking) && thinking.type === "adaptive") effort = "medium";
  } else if (clientProtocol === "gemini") {
    const config = body.generationConfig ?? body.generation_config;
    const thinking = config?.thinkingConfig ?? config?.thinking_config;
    if (isObject(thinking)) {
      const value = thinking.thinkingBudget ?? thinking.thinking_budget;
      if (Number.isFinite(value) && value > 0) budget = value;
      effort = normEffort(thinking.thinkingLevel ?? thinking.thinking_level);
    }
  }

  if (!effort && budget === null) return null;
  return {
    effort: effort ?? effortFromBudget(budget),
    budget: budget ?? EFFORT_BUDGET[effort]
  };
}

/** A copy of the request without any reasoning control (for targets that do not declare `reasoning`). */
export function withoutReasoning(body) {
  if (!isObject(body)) return body;
  const hasTop = "reasoning_effort" in body || "reasoning" in body || "thinking" in body || "enable_thinking" in body;
  const config = body.generationConfig ?? body.generation_config;
  const hasGemini = isObject(config) && ("thinkingConfig" in config || "thinking_config" in config);
  if (!hasTop && !hasGemini) return body;

  const { reasoning_effort, reasoning, thinking, enable_thinking, ...rest } = body;
  if (hasGemini) {
    const key = body.generationConfig ? "generationConfig" : "generation_config";
    const { thinkingConfig, thinking_config, ...cleaned } = config;
    rest[key] = cleaned;
  }
  return rest;
}

/**
 * Only some OpenAI-style models accept an effort above "high". Every other
 * endpoint would answer 400 to it, so "xhigh" is sent as "high" there; the
 * thinking-budget protocols (Anthropic, Gemini) keep the larger budget.
 */
const XHIGH_EFFORT_MODEL = /(?:^|[/:])gpt-5\.(?:[2-9]|\d{2,})(?![\d])|(?:^|[/:])gpt-(?:[6-9]|\d{2,})(?![\d])|codex-max/i;
const wireEffort = (effort, target) => {
  if (effort !== "xhigh") return effort;
  return XHIGH_EFFORT_MODEL.test(String(target?.model ?? "")) ? "xhigh" : "high";
};

/** `reasoning_effort` for an OpenAI chat request. */
export const chatEffort = (reasoning, target = null) => (reasoning?.effort ? wireEffort(reasoning.effort, target) : null);

/** Responses `reasoning` object. */
export const responsesReasoning = (reasoning, target = null) => (reasoning?.effort ? { effort: wireEffort(reasoning.effort, target) } : null);

/** Gemini `thinkingConfig`. */
export const geminiThinking = (reasoning) => (reasoning ? { thinkingBudget: reasoning.budget } : null);

/**
 * Anthropic `thinking`, or null when it cannot be requested correctly: the
 * budget must be at least 1024 and leave room in `max_tokens` for the visible
 * answer (at most three quarters of it). The caller decides whether thinking
 * is compatible with the rest of the request.
 */
export function anthropicThinking(reasoning, maxTokens) {
  if (!reasoning) return null;
  const budget = Math.min(reasoning.budget, Math.floor((Number(maxTokens) || 0) * 0.75));
  if (!(budget >= MIN_THINKING_BUDGET)) return null;
  return { type: "enabled", budget_tokens: budget };
}

/**
 * Gemini 3.x cannot switch thinking off, and when a request says nothing the
 * model thinks at full depth: a first byte can then take longer than the
 * connect timeout, so the call is lost to a 408. A request that did not ask for
 * any reasoning control therefore gets the lowest thinking budget by default.
 * A client that asks for reasoning (any protocol) keeps exactly what it asked for.
 */
const GEMINI_DEFAULT_THINKING_BUDGET = MIN_THINKING_BUDGET;
const GEMINI_THINKING_MODEL = /^gemini-(?:[3-9]|\d{2,})/i;
const GEMINI_NON_TEXT_MODEL = /(?:image|tts|live|transcribe|omni|banana|lyria|veo|embed)/i;

const DEFAULT_PANEL_EFFORT = "medium";
function isGeminiThinkingTarget(target) {
  if (!target || String(target.provider || "").toLowerCase() !== "gemini") return false;
  const model = String(target.model || "").replace(/^models\//, "");
  return GEMINI_THINKING_MODEL.test(model) && !GEMINI_NON_TEXT_MODEL.test(model);
}

export function withDefaultGeminiThinking(body, clientProtocol, target) {
  if (!isObject(body) || !target) return body;
  if (String(target.provider || "").toLowerCase() !== "gemini") return body;
  const model = String(target.model || "").replace(/^models\//, "");
  if (!GEMINI_THINKING_MODEL.test(model) || GEMINI_NON_TEXT_MODEL.test(model)) return body;
  if (readReasoning(body, clientProtocol)) return body;
  // An explicit "off"/"none" or any other reasoning field is the client's choice.
  if ("reasoning_effort" in body || "reasoning" in body || "thinking" in body || "enable_thinking" in body) return body;

  const budget = GEMINI_DEFAULT_THINKING_BUDGET;
  if (clientProtocol === "openai-chat") return { ...body, reasoning_effort: "low" };
  if (clientProtocol === "openai-responses") return { ...body, reasoning: { effort: "low" } };
  if (clientProtocol === "anthropic") return { ...body, thinking: { type: "enabled", budget_tokens: budget } };
  if (clientProtocol === "gemini") {
    const key = body.generation_config && !body.generationConfig ? "generation_config" : "generationConfig";
    const config = isObject(body[key]) ? body[key] : {};
    if ("thinkingConfig" in config || "thinking_config" in config) return body;
    return { ...body, [key]: { ...config, thinkingConfig: { thinkingBudget: budget } } };
  }
  return body;
}

/**
 * Applies the effort selected in the Control Panel to a request, in the
 * client's own protocol, so the existing bridges translate it for whichever
 * provider answers. The panel's choice replaces whatever the client sent. Call
 * it only for a target that declares `reasoning` (see server.js).
 *
 * Anthropic extended thinking is left as the client had it when it cannot be
 * requested correctly: a forced tool choice, an earlier tool-use turn without
 * its thinking block, or too small a `max_tokens` for the 1024 minimum budget.
 */
export function withEffort(body, clientProtocol, effort, target = null) {
  if (!isObject(body) || !Object.hasOwn(EFFORT_BUDGET, effort)) return body;
  // Gemini 3.x thinks at full depth when nothing is set and can time out on the first byte, so
  // for it the panel's default (medium) must not override the lowest-budget default. An explicit
  // choice above the default still applies.
  if (effort === DEFAULT_PANEL_EFFORT && isGeminiThinkingTarget(target) && !readReasoning(body, clientProtocol)
    && !("reasoning_effort" in body || "reasoning" in body || "thinking" in body || "enable_thinking" in body)) return body;
  const budget = EFFORT_BUDGET[effort];

  if (clientProtocol === "openai-chat") {
    const { reasoning, ...rest } = body;
    return { ...rest, reasoning_effort: effort };
  }
  if (clientProtocol === "openai-responses") {
    return { ...body, reasoning: { ...(isObject(body.reasoning) ? body.reasoning : {}), effort } };
  }
  if (clientProtocol === "gemini") {
    const key = body.generation_config && !body.generationConfig ? "generation_config" : "generationConfig";
    const { thinkingConfig, thinking_config, ...config } = isObject(body[key]) ? body[key] : {};
    return { ...body, [key]: { ...config, thinkingConfig: { thinkingBudget: budget } } };
  }
  if (clientProtocol === "anthropic") {
    const thinking = anthropicThinking({ effort, budget }, body.max_tokens);
    if (!thinking) return body;
    const forcedTool = body.tool_choice?.type === "any" || body.tool_choice?.type === "tool";
    const blocks = (message) => (Array.isArray(message?.content) ? message.content : []);
    const toolTurnWithoutThinking = (Array.isArray(body.messages) ? body.messages : []).some((message) =>
      message?.role === "assistant"
      && blocks(message).some((block) => block?.type === "tool_use")
      && !blocks(message).some((block) => block?.type === "thinking" || block?.type === "redacted_thinking"));
    if (forcedTool || toolTurnWithoutThinking) return body;
    // Thinking requires the default temperature and no top_p / top_k.
    const { temperature, top_p, top_k, ...rest } = body;
    return { ...rest, thinking };
  }
  return body;
}

/**
 * The effort the CLIENT asked for wins; the Control Panel's effort is only the fallback for a
 * request that carries none. (`withEffort` always overwrites, which made a client asking for
 * "high" / "ultra" run at the panel's "medium".)
 *
 *   - the request names an effort or a thinking budget -> kept as sent. For the OpenAI
 *     protocols the value is only normalised ("ultra" -> "xhigh"); the Anthropic / Gemini
 *     budgets are left untouched.
 *   - the request names nothing -> the panel effort is applied exactly like `withEffort`.
 *
 * Call it only for a target that declares `reasoning` (see server.js).
 */
export function withRequestedEffort(body, clientProtocol, panelEffort, target = null) {
  if (!isObject(body)) return body;
  const asked = readReasoning(body, clientProtocol);
  if (!asked) return withEffort(body, clientProtocol, panelEffort, target);

  if (clientProtocol === "openai-chat") {
    const level = asked.effort;
    if (body.reasoning_effort === level && !("reasoning" in body)) return body;
    const { reasoning, ...rest } = body;
    return { ...rest, reasoning_effort: level };
  }
  if (clientProtocol === "openai-responses") {
    if (body.reasoning?.effort === asked.effort) return body;
    return { ...body, reasoning: { ...(isObject(body.reasoning) ? body.reasoning : {}), effort: asked.effort } };
  }
  return body;
}

// ------------------------------------------------------------ model effort ceilings
//
// Not every model accepts every level. A request that asks for more than a model takes is
// brought down to what it takes: statically (xhigh is only sent to models known to accept it),
// and by what the upstream itself says (`isEffortRejection` -> `lowerEffort` -> `capEffort`).

const EFFORT_ORDER = Object.freeze(["minimal", "low", "medium", "high", "xhigh"]);
const effortRank = (effort) => EFFORT_ORDER.indexOf(effort);

/** The next level down, or "none" when there is nothing lower (the control itself is unsupported). */
export function lowerEffort(effort) {
  const rank = effortRank(effort);
  if (rank <= 1) return "none";
  return EFFORT_ORDER[rank - 1];
}

/**
 * True when an upstream 400 complains about the reasoning effort VALUE (or the field itself):
 * "reasoning_effort must be one of low, medium, high", "Unsupported value: 'xhigh'" ...
 */
export function isEffortRejection(message) {
  const text = String(message ?? "");
  if (!/reasoning[_.\s-]?effort|\beffort\b|\bxhigh\b|reasoning\.effort/i.test(text)) return false;
  return /invalid|unsupported|not supported|not support|must be one of|unknown|unrecognized|unrecognised|not allowed|supported values|expected one of|enum|does not support/i.test(text);
}

/**
 * Bring the request's effort down to `ceiling` ("low" | "medium" | "high"), or remove the
 * reasoning control altogether for "none". A request already at or below the ceiling is
 * returned untouched. Works in the client's own protocol, like `withEffort`.
 */
export function capEffort(body, clientProtocol, ceiling, target = null) {
  if (!isObject(body) || !ceiling) return body;
  if (ceiling === "none") return withoutReasoning(body);
  if (effortRank(ceiling) < 0) return body;
  const asked = readReasoning(body, clientProtocol);
  if (!asked) return body;
  const effort = asked.effort ?? effortFromBudget(asked.budget);
  if (!(effortRank(effort) > effortRank(ceiling))) return body;

  if (clientProtocol === "openai-chat") {
    const { reasoning, ...rest } = body;
    return { ...rest, reasoning_effort: ceiling };
  }
  if (clientProtocol === "openai-responses") {
    return { ...body, reasoning: { ...(isObject(body.reasoning) ? body.reasoning : {}), effort: ceiling } };
  }
  const budget = EFFORT_BUDGET[ceiling];
  if (clientProtocol === "gemini") {
    const key = body.generation_config && !body.generationConfig ? "generation_config" : "generationConfig";
    const { thinkingConfig, thinking_config, ...config } = isObject(body[key]) ? body[key] : {};
    return { ...body, [key]: { ...config, thinkingConfig: { thinkingBudget: budget } } };
  }
  if (clientProtocol === "anthropic") {
    const thinking = anthropicThinking({ effort: ceiling, budget }, body.max_tokens);
    return thinking ? { ...body, thinking } : body;
  }
  return body;
}

/**
 * A request that goes to an OpenAI-style endpoint WITHOUT translation is sent as it is, so an
 * "xhigh" would reach a model that only takes up to "high". The bridges already lower it
 * (`wireEffort`); this does the same for the native passthrough.
 */
export function clampWireEffort(body, clientProtocol, target = null) {
  if (!isObject(body)) return body;
  if (clientProtocol === "openai-chat" && body.reasoning_effort === "xhigh") {
    const effort = wireEffort("xhigh", target);
    return effort === "xhigh" ? body : { ...body, reasoning_effort: effort };
  }
  if (clientProtocol === "openai-responses" && body.reasoning?.effort === "xhigh") {
    const effort = wireEffort("xhigh", target);
    return effort === "xhigh" ? body : { ...body, reasoning: { ...body.reasoning, effort } };
  }
  return body;
}

/**
 * The effort a request will really carry to its upstream, for the log card: "low", "medium",
 * "high" or "xhigh", or null when no reasoning control is sent. It reads the finished body
 * (after the panel's choice and the Gemini default), and shows "high" where an OpenAI-style
 * endpoint would be sent "xhigh" as "high".
 */
export function effortLabel(body, clientProtocol, target = null, upstreamProtocol = null) {
  try {
    const reasoning = readReasoning(body, clientProtocol);
    const effort = reasoning?.effort ?? effortFromBudget(reasoning?.budget);
    if (!effort) return null;
    const effortWire = upstreamProtocol === "openai-chat" || upstreamProtocol === "openai-responses";
    return effortWire ? wireEffort(effort, target) : effort;
  } catch {
    return null;
  }
}
