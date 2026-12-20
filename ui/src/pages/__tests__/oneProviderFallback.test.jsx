import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("../../hooks/useApi.js", () => ({ useApi: vi.fn() }));
vi.mock("../../context/ToastContext.jsx", () => ({ useToast: () => ({ success() {}, error() {} }) }));
vi.mock("../../context/ConnectionContext.jsx", () => ({ useConnection: () => ({ generation: 0 }) }));

import { useApi } from "../../hooks/useApi.js";
import OneProviderFallback, {
  parseCooldownMinutes, parseFailureSeconds, describeFailureCooldown, DEFAULT_FAILURE_COOLDOWN_MS
} from "../OneProviderFallback.jsx";

const candidate = (provider, model, extra = {}) => ({
  provider, model, pools: ["text"], keyCount: 2, disabled: false, selected: false, rank: null, ...extra
});

const key = (keyIndex, extra = {}) => ({
  provider: "groq", model: "m1", rank: 1, pool: "text", keyIndex, keyId: `${extra.model ?? "m1"}::text:${keyIndex}`,
  ready: true, cooldownUntil: 0, cooldownMs: 0,
  status: "healthy", lastStatus: 200, successes: 3, failures: 1, latencyMs: 420, ...extra
});

function render(data) {
  useApi.mockReturnValue({ data, error: null, loading: false, reload() {}, refreshing: false, lastUpdatedAt: Date.now() });
  return renderToStaticMarkup(<OneProviderFallback />);
}

const base = {
  enabled: false, active: false, provider: null, models: [], switchedOff: false,
  candidates: [candidate("groq", "m1"), candidate("groq", "m3"), candidate("mistral", "m2", { keyCount: 1 })],
  keys: []
};

const on = (keys, extra = {}) => render({
  ...base, enabled: true, active: true, provider: "groq", models: ["m1", "m3"],
  candidates: [
    candidate("groq", "m1", { selected: true, rank: 1 }), candidate("groq", "m3", { selected: true, rank: 2 }),
    candidate("mistral", "m2")
  ],
  keys, ...extra
});

describe("One Provider Fallback page", () => {
  beforeEach(() => useApi.mockReset());

  it("is off by default: offers Turn on, disabled until a provider and a model are chosen", () => {
    const markup = render(base);
    expect(markup).toContain("One Provider Fallback");
    expect(markup).not.toContain("One Model Fallback");
    expect(markup).toContain("Turn on");
    expect(markup).not.toContain("Turn off");
    expect(markup).toMatch(/<button[^>]*disabled[^>]*>Turn on<\/button>/);
    expect(markup).toContain("Normal fallback is in use");
    expect(markup).toContain("Choose a provider first");
  });

  it("offers every provider as a tappable card with its model and key counts", () => {
    const markup = render(base);
    expect(markup).toContain('role="radiogroup"');
    expect(markup).toContain('aria-label="Provider to use"');
    expect(markup.match(/role="radio"/g)).toHaveLength(2);
    expect(markup).toMatch(/2 models · 4 keys/);
    expect(markup).toMatch(/1 model · 1 key/);
    expect(markup).not.toContain("<select");
  });

  it("with a provider on: shows its models to tap and add, and the order built so far", () => {
    const markup = on([key(0)]);
    expect(markup).toContain('aria-label="Available models"');
    expect(markup).toContain('aria-label="Remove m1 from the list"');
    expect(markup).toContain('aria-label="Remove m3 from the list"');
    expect(markup).toContain("✓ Added");
    expect(markup).not.toContain("mistral");
    expect(markup).toContain("Add all");
    expect(markup).not.toContain('aria-label="Search models"');
  });

  it("always shows a Save button, on or off", () => {
    expect(render(base)).toMatch(/<button[^>]*>Save<\/button>/);
    expect(on([key(0)])).toMatch(/<button[^>]*>Save<\/button>/);
  });

  it("offers a search box once a provider has many models", () => {
    const many = Array.from({ length: 8 }, (_, i) => candidate("groq", `model-${i}`));
    const markup = render({
      ...base, enabled: true, active: true, provider: "groq", models: ["model-0"], candidates: many, keys: [key(0)]
    });
    expect(markup).toContain('aria-label="Search models"');
    expect(markup).toContain('aria-label="Add model-5"');
  });

  it("when on: lists the models in order with move/remove controls, offers Turn off, and shows the key cooldowns", () => {
    const markup = on([
      key(0, { ready: false, cooldownUntil: Date.now() + 45_000 }), key(1),
      key(0, { model: "m3", rank: 2 })
    ]);
    expect(markup).toContain("Turn off");
    expect(markup).not.toContain(">Turn on<");
    expect(markup).toContain("No other provider is used as a fallback");
    expect(markup).toContain('aria-label="Models in order"');
    expect(markup.indexOf("m1")).toBeLessThan(markup.indexOf("m3"));
    expect(markup).toContain('aria-label="Move m3 up"');
    expect(markup).toContain('aria-label="Remove m1"');
    expect(markup).toMatch(/cooling/);
    expect(markup).toMatch(/ready/);
    expect(markup).toContain("#0");
    expect(markup).toContain("#1");
  });

  it("warns when every chosen model is switched off in the Control Panel", () => {
    const markup = on([key(0)], { switchedOff: true });
    expect(markup).toContain("switched off in the Control Panel");
  });

  it("explains the model order, the way back to model 1 and the per-key cooldown", () => {
    const markup = render(base);
    expect(markup).toContain("Models in order");
    expect(markup).toContain("Back to model 1");
    expect(markup).toContain("Same cooldown for every key (minutes)");
    expect(markup).toContain("only a key whose call fails (any error) cools, for 10 seconds");
    expect(markup).toContain("a different value per key");
    expect(markup).toContain("keeps going until a key answers");
  });

  it("shows one cooldown input per key, naming its model, empty when none is set and in minutes when set", () => {
    const markup = on([key(0), key(1, { cooldownMs: 60_000 }), key(0, { model: "m3", rank: 2 })]);
    expect(markup).toContain('aria-label="Cooldown in minutes for m1 key 0 (empty for none)"');
    expect(markup).toContain('aria-label="Cooldown in minutes for m1 key 1 (empty for none)"');
    expect(markup).toContain('aria-label="Cooldown in minutes for m3 key 0 (empty for none)"');
    expect(markup).toContain('placeholder="none"');
    expect(markup).toMatch(/value="1"/);
    expect(markup).toContain("Apply to all");
  });

  it("offers no cooldown editing before the mode has models to edit", () => {
    const markup = render(base);
    expect(markup).not.toContain("Apply to all");
    expect(markup).not.toContain("Cooldown in minutes for");
  });
});

describe("parseCooldownMinutes", () => {
  it("maps empty and zero to no cooldown, minutes to milliseconds", () => {
    expect(parseCooldownMinutes("")).toBeNull();
    expect(parseCooldownMinutes("   ")).toBeNull();
    expect(parseCooldownMinutes("0")).toBeNull();
    expect(parseCooldownMinutes("1")).toBe(60_000);
    expect(parseCooldownMinutes(" 5 ")).toBe(300_000);
    expect(parseCooldownMinutes("0.5")).toBe(30_000);
    expect(parseCooldownMinutes("1.25")).toBe(75_000);
    expect(parseCooldownMinutes("1440")).toBe(86_400_000);
  });

  it("rejects anything that is not a number of minutes up to a day", () => {
    for (const bad of ["abc", "-5", "1e3", "1441", "6 0", "1.234", "1,5"]) {
      expect(parseCooldownMinutes(bad)).toBeUndefined();
    }
  });
});

describe("failure cooldown setting", () => {
  it("defaults to 10 seconds and parses seconds", () => {
    expect(DEFAULT_FAILURE_COOLDOWN_MS).toBe(10_000);
    expect(parseFailureSeconds("")).toBe(10_000);
    expect(parseFailureSeconds("30")).toBe(30_000);
    expect(parseFailureSeconds("0.5")).toBe(500);
    expect(parseFailureSeconds("86400")).toBe(86_400_000);
  });

  it("rejects text, too little and too much", () => {
    for (const bad of ["abc", "-1", "1.25", "0", "0.05", "86401", "1e3"]) {
      expect(parseFailureSeconds(bad)).toBeUndefined();
    }
  });

  it("describes the time in seconds or whole minutes", () => {
    expect(describeFailureCooldown(10_000)).toBe("10 seconds");
    expect(describeFailureCooldown(1_000)).toBe("1 second");
    expect(describeFailureCooldown(90_000)).toBe("90 seconds");
    expect(describeFailureCooldown(120_000)).toBe("2 minutes");
  });

  it("shows the saved value in an editable field, 10 seconds when the gateway sent none", () => {
    const markup = render(base);
    expect(markup).toContain("When a key fails, rest it for:");
    expect(markup).toContain('aria-label="Seconds a key rests after a failed call');
    expect(markup).toContain('value="10"');
  });

  it("follows the value the gateway saved, in the page's text too", () => {
    const markup = render({ ...base, failureCooldownMs: 45_000 });
    expect(markup).toContain('value="45"');
    expect(markup).toContain("cools, for 45 seconds");
  });
});
