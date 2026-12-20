import fs from "node:fs";
import path from "node:path";
import { targetId } from "./health.js";

/**
 * One Provider Fallback.
 *
 * When switched on, the gateway serves every request from ONE provider the
 * operator picked and from nothing else: no other provider is ever used as a
 * fallback. The operator gives that provider an ordered list of models (model 1,
 * model 2, ... as many as wanted) and each model has its own keys. A request
 * walks them like this:
 *
 *   - Model 1 leads. Its keys are tried first; a key that is cooling, or that
 *     fails, is passed over. When every key of model 1 has failed or is cooling,
 *     model 2 is tried, then model 3, and so on in the saved order.
 *   - Every request starts again from model 1, so as soon as a key of an earlier
 *     model is out of its cooldown it is used again.
 *   - The operator can set ONE cooldown for every key (or one per key), in
 *     minutes. Then, the moment a call is made with a key, it goes into that
 *     cooldown (+1%: 1 minute = 1.01 minutes) whether the call succeeds or
 *     fails, and is called again once it is over.
 *   - With NO cooldown set nothing is paced: the key that answered last leads the
 *     next request. Only a key that FAILS (any error) cools, for the failure
 *     cooldown (10 seconds unless the operator changed it), and is passed over
 *     until then.
 *   - A cooling key is never called. When every key of every model is cooling,
 *     the request waits for the first cooldown to end and tries again, and keeps
 *     doing so with no limit until a key answers, the client goes away, or the
 *     mode is changed. Only a request-level 4xx (the request itself is bad) is
 *     not retried.
 *
 * The operator's pacing cooldown lives in `KeyPacer` (this mode's own rule, gone
 * when the mode is switched off). The failure cooldown is recorded in the health
 * registry, so a key that failed is not called by any mode until then.
 *
 * The file holds ids, a flag, the model order and per-key cooldown numbers,
 * never credentials. The failure cooldown is saved there too.
 */

// A cooldown is a pacing rule, not a ban: a day is the most it can be set to.
// A key the operator gave a cooldown cools for that time plus 1% after every
// call, success or failure (1 minute set = 1.01 minutes), so the upstream's own
// window is certainly over when the key is called again.
export const ONE_MODEL_COOLDOWN_MARGIN = 1.01;
// A key with NO cooldown set is not paced: it is called again at once after a
// success. After a failure it cools for the failure cooldown (any error, any
// status): this default, unless the operator changed it in the Control Panel.
export const ONE_MODEL_FAILURE_COOLDOWN_MS = 10 * 1000;
export const ONE_MODEL_MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * A key's id inside the chosen provider: its model and key index, "model::N".
 * There is one model registry, so the id carries no pool segment.
 */
export const oneModelKeyId = (target) => `${target?.model}::${target?.keyIndex}`;
const KEY_ID_PATTERN = /^(.{1,300})::(\d{1,4})$/;

/*
 * LEGACY, migration only. Ids persisted before the pools were unified carried a
 * pool segment: "model::text:0" / "model::vision:0", and before a provider could
 * have several models just "text:0". They are accepted when a saved file is read
 * and when a client sends one, and are rewritten to the current form; nothing
 * the active router does reads or produces a pool segment.
 */
const LEGACY_POOLED_KEY_ID_PATTERN = /^(.{1,300})::(?:text|vision):(\d{1,4})$/;
const LEGACY_BARE_KEY_ID_PATTERN = /^(?:text|vision):(\d{1,4})$/;
const validCooldown = (value) =>
  Number.isSafeInteger(value) && value >= 1 && value <= ONE_MODEL_MAX_COOLDOWN_MS;

// Waiting is done in short slices so a client that goes away, a paused gateway or
// a provider that was switched off is noticed within a second.
const WAIT_SLICE_MS = 1000;

const normProvider = (value) => String(value ?? "").trim().toLowerCase();
const normModel = (value) => String(value ?? "").trim();

/** Cleans a model list: trimmed strings, no blanks, no duplicates, order kept. */
function normModels(value) {
  const list = Array.isArray(value) ? value : [];
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    const model = normModel(entry);
    if (!model || seen.has(model)) continue;
    seen.add(model);
    out.push(model);
  }
  return out;
}

/**
 * Turns a saved or requested key id into the current "model::index" form.
 * Legacy pooled ids ("model::text:0", "model::vision:0") lose their pool
 * segment, and an even older bare "text:0" belongs to the first model.
 * Returns null for anything else.
 */
export function normalizeKeyId(id, models = []) {
  const text = String(id ?? "");
  if (KEY_ID_PATTERN.test(text)) return text;
  const pooled = LEGACY_POOLED_KEY_ID_PATTERN.exec(text);
  if (pooled) return `${pooled[1]}::${pooled[2]}`;
  const bare = LEGACY_BARE_KEY_ID_PATTERN.exec(text);
  if (bare && models.length > 0) return `${models[0]}::${bare[1]}`;
  return null;
}

const modelOfKeyId = (id) => KEY_ID_PATTERN.exec(id)?.[1] ?? null;

export class OneModelStore {
  /** @param file path to persist to ("" / null disables persistence, as in tests) */
  constructor({ file = null } = {}) {
    this.file = file ? path.resolve(file) : null;
    this.enabled = false;
    this.provider = "";
    // The models of the provider, in priority order: the first leads.
    this.models = [];
    // "model::keyIndex" -> cooldown ms. A key with no entry has no cooldown.
    this.cooldowns = new Map();
    // How long a key with no cooldown of its own rests after a failure, in ms.
    this.failureCooldownMs = ONE_MODEL_FAILURE_COOLDOWN_MS;
    this.listeners = new Set();
    this.load();
  }

  load() {
    if (!this.file) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
      // Saved on its own: it must survive a restart even before a provider is chosen.
      if (validCooldown(parsed?.failureCooldownMs)) this.failureCooldownMs = parsed.failureCooldownMs;
      const provider = normProvider(parsed?.provider);
      // A file written when only one model could be chosen has `model`, not `models`.
      const models = normModels(Array.isArray(parsed?.models) ? parsed.models : [parsed?.model]);
      // A provider chosen with no model yet (mode off) is kept too, so the choice survives a restart.
      if (provider && provider.length <= 100
        && models.every((model) => model.length <= 300)) {
        this.provider = provider;
        this.models = models;
        this.enabled = parsed?.enabled === true && models.length > 0;
        for (const [rawId, ms] of Object.entries(parsed?.cooldowns ?? {})) {
          const id = normalizeKeyId(rawId, models);
          if (!id || !models.includes(modelOfKeyId(id)) || !validCooldown(ms)) continue;
          // "model::text:0" and "model::vision:0" now name the same key: keep the longer pause.
          this.cooldowns.set(id, Math.max(ms, this.cooldowns.get(id) ?? 0));
        }
      }
    } catch (error) {
      // A missing file is the normal first run; a corrupt one must not stop the
      // gateway, and is not overwritten until the operator's next change.
      if (error?.code !== "ENOENT") console.warn(`one provider: ignoring unreadable ${path.basename(this.file)}`);
    }
  }

  get() {
    return { enabled: this.enabled, provider: this.provider, models: [...this.models], failureCooldownMs: this.failureCooldownMs };
  }

  /** Cooldown the operator set on this key, in ms; 0 means none. */
  cooldownFor(target) {
    return this.cooldowns.get(oneModelKeyId(target)) ?? 0;
  }

  /** Every key cooldown that is set, as { "model::keyIndex": ms }. */
  getCooldowns() {
    return Object.fromEntries(this.cooldowns);
  }

  /** The selection while the mode is ON and a provider with models is chosen, otherwise null. */
  active() {
    return this.enabled && this.provider && this.models.length > 0
      ? { provider: this.provider, models: [...this.models] }
      : null;
  }

  /** True for a target of the chosen provider whose model is in the list. */
  matches(target) {
    return Boolean(target)
      && target.provider === this.provider
      && this.models.includes(target.model);
  }

  /** Position of the target's model in the list (0 = leads), or -1. */
  modelRank(target) {
    return target ? this.models.indexOf(target.model) : -1;
  }

  /**
   * Called after every real change with { enabled, provider, models, scope,
   * reset, changedKeys }. `scope` is "selection" when the mode, the provider or
   * the model list changed, and "cooldowns" when only key cooldowns did
   * (`changedKeys` lists those keys). `reset` is true when the mode was turned on
   * or off or the provider changed, so nothing learned before still applies.
   */
  onChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Updates the selection, the on/off flag, the model list and/or key cooldowns,
   * and persists it. `models` is the whole ordered list (`model` is shorthand for
   * a list of one). `cooldowns` is a partial { "model::keyIndex": ms | null }:
   * a number sets that key's cooldown, null (or 0) removes it, a key left out is
   * untouched. Choosing a different provider clears every cooldown, and dropping a
   * model from the list clears that model's. `failureCooldownMs` is how long a key
   * with no cooldown of its own rests after a failure. Memory only changes once the write has
   * landed, so a failed save leaves the running state as it was. Returns false when
   * nothing changed.
   */
  set({ enabled = this.enabled, provider = this.provider, models, model, cooldowns = {}, failureCooldownMs = this.failureCooldownMs } = {}) {
    const requestedModels = models !== undefined ? models : (model !== undefined ? [model] : this.models);
    if (models !== undefined && !Array.isArray(models)) throw new Error("models must be a list");
    const nextModels = normModels(requestedModels);
    const next = { enabled: Boolean(enabled), provider: normProvider(provider), models: nextModels };
    if (next.provider.length > 100 || nextModels.some((entry) => entry.length > 300)) {
      throw new Error("provider or model is too long");
    }
    if (next.enabled && (!next.provider || nextModels.length === 0)) {
      throw new Error("choose a provider and at least one model first");
    }

    const providerChanged = next.provider !== this.provider;
    const modelsChanged = nextModels.length !== this.models.length
      || nextModels.some((entry, index) => entry !== this.models[index]);
    const nextCooldowns = new Map();
    if (!providerChanged) {
      for (const [id, ms] of this.cooldowns) if (nextModels.includes(modelOfKeyId(id))) nextCooldowns.set(id, ms);
    }
    for (const [rawId, ms] of Object.entries(cooldowns ?? {})) {
      const id = normalizeKeyId(rawId, nextModels);
      if (!id) throw new Error(`invalid key id "${String(rawId).slice(0, 20)}"`);
      if (ms === null || ms === 0) nextCooldowns.delete(id);
      else if (validCooldown(ms)) nextCooldowns.set(id, ms);
      else throw new Error("a cooldown must be a whole number of milliseconds from 1 to 86400000");
    }

    if (!validCooldown(failureCooldownMs)) {
      throw new Error("the failure cooldown must be a whole number of milliseconds from 1 to 86400000");
    }
    const failureChanged = failureCooldownMs !== this.failureCooldownMs;
    const changedKeys = [...new Set([...this.cooldowns.keys(), ...nextCooldowns.keys()])]
      .filter((id) => this.cooldowns.get(id) !== nextCooldowns.get(id));
    const enabledChanged = next.enabled !== this.enabled;
    const selectionChanged = enabledChanged || providerChanged || modelsChanged;
    if (!selectionChanged && changedKeys.length === 0 && !failureChanged) return false;

    this.persist({ ...next, failureCooldownMs }, nextCooldowns);
    this.enabled = next.enabled;
    this.provider = next.provider;
    this.models = nextModels;
    this.cooldowns = nextCooldowns;
    this.failureCooldownMs = failureCooldownMs;

    const event = {
      ...this.get(),
      scope: selectionChanged ? "selection" : "cooldowns",
      reset: enabledChanged || providerChanged,
      changedKeys
    };
    for (const listener of this.listeners) {
      try { listener(event); }
      catch (error) { console.warn(`one provider: listener failed (${error?.message || error})`); }
    }
    return true;
  }

  /**
   * Follows a change made to a provider's model list on the Providers page.
   * When `provider` is the chosen one, the models that were removed leave the
   * list (with their cooldowns), the ones that were added are appended at the
   * end (the order already chosen is untouched), and the mode switches itself
   * off if nothing is left to serve. Any other provider is ignored.
   * Returns true when the saved selection changed.
   */
  syncProviderModels(provider, { added = [], removed = [] } = {}) {
    if (!this.provider || normProvider(provider) !== this.provider) return false;
    const gone = new Set(normModels(removed));
    const kept = this.models.filter((model) => !gone.has(model));
    const fresh = normModels(added).filter((model) => !kept.includes(model) && model.length <= 300);
    const nextModels = [...kept, ...fresh];
    return this.set({
      enabled: this.enabled && nextModels.length > 0,
      provider: this.provider,
      models: nextModels
    });
  }

  /** Drops listed models that the provider no longer has (a stale saved list would refuse every save). */
  pruneUnavailable(provider, available) {
    if (!this.provider || normProvider(provider) !== this.provider) return false;
    const have = new Set(normModels(available));
    const removed = this.models.filter((model) => !have.has(model));
    return removed.length > 0 ? this.syncProviderModels(provider, { removed }) : false;
  }

  persist(state = this.get(), cooldowns = this.cooldowns) {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 3, ...state, cooldowns: Object.fromEntries(cooldowns) }, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

/**
 * The per-key pacing cooldown, plus which key of each model answered last. In
 * memory only: after a restart every key is ready and the first key leads, which
 * is the safe direction (the upstream's own limits still apply).
 */
export class KeyPacer {
  constructor() {
    this.readyAtById = new Map();
    this.goodKeyIndexByModel = new Map();
  }

  readyAt(target) {
    return this.readyAtById.get(targetId(target)) ?? 0;
  }

  isReady(target, now = Date.now()) {
    return this.readyAt(target) <= now;
  }

  /**
   * Called the moment a call is made with a key that has a cooldown set: it cools
   * for `cooldownMs` from now. A key with no cooldown is never claimed.
   */
  claim(target, now = Date.now(), cooldownMs = 0) {
    if (cooldownMs > 0) this.readyAtById.set(targetId(target), now + cooldownMs);
  }

  /**
   * Gives a claim back. Used when the call was never really made against the key
   * (the model was switched off, the target refused the request itself), or when
   * the operator changed that key's cooldown: it is ready again at once.
   */
  release(target) {
    this.readyAtById.delete(targetId(target));
  }

  /** The key that answered last for this model leads that model's next request. */
  markGood(target) {
    this.goodKeyIndexByModel.set(target.model, target.keyIndex);
  }

  preferredKeyIndex(model) {
    return this.goodKeyIndexByModel.get(model);
  }

  /** Forgets every cooldown and the preferred keys (used when the provider changes). */
  clear() {
    this.readyAtById.clear();
    this.goodKeyIndexByModel.clear();
  }

  /** Reporting view: when the key is next ready, as an epoch ms (0 = ready now). */
  describe(target, now = Date.now()) {
    const readyAt = this.readyAt(target);
    return { cooldownUntil: readyAt > now ? readyAt : 0, ready: readyAt <= now };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const NOT_A_REQUEST_FAULT = new Set([401, 402, 403, 404, 408, 409, 425, 429]);

/** A 4xx that blames the request itself (not the key): trying it again later cannot help. */
const isRequestFault = (status) => status >= 400 && status < 500 && !NOT_A_REQUEST_FAULT.has(status);

/** Same rule as the normal walk: every key refused with the same request-level 4xx. */
function sharedClientErrorStatus(failures) {
  if (failures.length === 0) return null;
  const status = failures[0].status;
  if (!isRequestFault(status)) return null;
  return failures.every((failure) => failure.status === status) ? status : null;
}

/**
 * Serves one request from the models of ONE provider, in priority order.
 *
 * `targets` are the provider's targets for the listed models (one per key and
 * model). `models` is the priority order: the first model's keys are tried first,
 * then the second's, and so on. A key that is cooling, or that already failed for
 * this request, is passed over, so the request moves to the next model; it only
 * comes back to an earlier model's key once that key is ready. `invoke(target)`
 * makes the upstream call and throws on failure, exactly as in `withFallback`.
 *
 * `checkpoint()` is called before every call and during every wait; it throws to
 * end the request (client gone, gateway shut down, mode switched off).
 */
export async function withOneModel(
  targets,
  invoke,
  {
    pacer,
    models = null,
    cooldownFor = () => 0,
    failureCooldownMs = () => ONE_MODEL_FAILURE_COOLDOWN_MS,
    health = null,
    checkpoint = () => {},
    onSkip = null
  } = {}
) {
  const list = [...(Array.isArray(targets) ? targets : [])];
  if (list.length === 0) {
    const err = new Error("No fully configured routing targets available");
    err.status = 503;
    throw err;
  }

  // Model by model in the saved order (a model that is not listed goes last, by
  // name); inside a model the key that answered last leads, then key order.
  const order = Array.isArray(models) ? models : [];
  const rankOf = (target) => {
    const at = order.indexOf(target.model);
    return at === -1 ? order.length : at;
  };
  const byModel = new Map();
  for (const target of list) {
    if (!byModel.has(target.model)) byModel.set(target.model, []);
    byModel.get(target.model).push(target);
  }
  const ordered = [...byModel.entries()]
    .sort((a, b) => rankOf(a[1][0]) - rankOf(b[1][0]) || a[0].localeCompare(b[0]))
    .flatMap(([model, keys]) => {
      const sorted = keys.sort((a, b) => (a.keyIndex ?? 0) - (b.keyIndex ?? 0));
      const preferred = pacer.preferredKeyIndex?.(model);
      const at = sorted.findIndex((target) => target.keyIndex === preferred);
      return at > 0 ? [...sorted.slice(at), ...sorted.slice(0, at)] : sorted;
    });

  // A key is cooling when its own pacing cooldown has not ended OR the health
  // registry has it in a cooldown (a 429/quota/timeout seen by any mode or probe).
  // A cooling key is never called: it is passed over until it is ready again.
  const readyAtOf = (target) => Math.max(
    pacer.readyAt(target),
    Number(health?.get?.(targetId(target))?.cooldownUntil) || 0
  );

  // Keys that must not be called again for this request: the request itself is
  // at fault (asking again cannot help), or the target refused it for its own
  // reasons. Every other failed key is only cooling and is called again once it
  // is ready.
  const blocked = new Set();
  const failures = [];
  const skipped = [];
  let reportedWait = false;

  const canTry = (target) => !blocked.has(targetId(target));

  for (;;) {
    checkpoint();
    const remaining = ordered.filter(canTry);
    if (remaining.length === 0) break;
    const now = Date.now();
    const target = remaining.find((candidate) => readyAtOf(candidate) <= now);

    if (!target) {
      // Every key that is left is cooling: wait for the first one to be ready and
      // go on. The loop only ends with an answer, a request-level error, or when
      // the client goes away / the mode is changed (checkpoint throws).
      const readyAt = Math.min(...remaining.map((candidate) => readyAtOf(candidate)));
      if (!reportedWait) {
        reportedWait = true;
        if (typeof onSkip === "function") onSkip(remaining[0], { phase: null, reason: "cooldown" });
      }
      await sleep(Math.min(WAIT_SLICE_MS, Math.max(5, readyAt - now)));
      continue;
    }

    const id = targetId(target);
    // A key with a cooldown set cools the moment the call is made, success or not
    // (the operator's time plus 1%).
    const pacing = cooldownFor(target);
    pacer.claim(target, now, pacing > 0 ? Math.round(pacing * ONE_MODEL_COOLDOWN_MARGIN) : 0);
    const startedAt = Date.now();

    try {
      const result = await invoke(target, { phase: null });
      health?.markSuccess(target, { latencyMs: Date.now() - startedAt });
      pacer.markGood?.(target);
      return result;
    } catch (error) {
      const status = Number(error?.status || 0);
      failures.push({ target, status, message: error?.message || String(error) });

      // The client went away (or the gateway was shut down): the request is over.
      if (error?.retryable === false) throw error;

      // The target refused the request for its own reasons, or was switched off:
      // not a use of the key, so it costs no cooldown, and it is not a failure.
      if (error?.skipCooldown) {
        pacer.release(target);
        blocked.add(id);
        skipped.push(error);
        continue;
      }

      // The request itself is at fault: asking again after a cooldown cannot help.
      if (isRequestFault(status)) blocked.add(id);

      // A key with a cooldown set is already cooling for exactly that time, so a
      // failure adds nothing to it. A key with none cools for the failure cooldown
      // (10 seconds unless changed in the Control Panel) after ANY failure, and is not called again until then: the next request passes it
      // over to the next key or model. A success never cools an unpaced key.
      health?.markFailure(target, status, { cooldownMs: pacing > 0 ? 0 : failureCooldownMs() });
      // With nothing to cool the key (no health registry, no pacing cooldown) it
      // would be called again at once: it counts as used for this request.
      if (!health && pacing <= 0) blocked.add(id);
    }
  }

  // Not one key was really called (the model was switched off, or every key
  // refused the request itself): say that, rather than "every key failed".
  if (skipped.length === failures.length) {
    const last = skipped[skipped.length - 1];
    const err = new Error(last?.message || "No routing targets are currently available");
    err.status = Number(last?.status) || 503;
    err.errorType = last?.errorType;
    err.failures = failures;
    throw err;
  }

  const clientStatus = sharedClientErrorStatus(failures);
  const err = new Error(clientStatus ? failures[failures.length - 1].message : "Every key of every model of the selected provider failed");
  err.status = clientStatus ?? 502;
  err.errorType = clientStatus ? undefined : "one_model_failed";
  err.failures = failures;
  throw err;
}
