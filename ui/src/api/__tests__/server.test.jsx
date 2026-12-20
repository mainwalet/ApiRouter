import { afterEach, describe, expect, it, vi } from "vitest";

import { isNewProcess, restartServer, waitForRestart } from "../server.js";

describe("restart api", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("POSTs /api/server/restart", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, restarting: true }), {
      status: 202,
      headers: { "content-type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await restartServer();
    const [url, options] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("/api/server/restart");
    expect(options.method).toBe("POST");
    expect(result.restarting).toBe(true);
  });
});

describe("isNewProcess", () => {
  const old = { pid: 10, startedAt: 1_000_000 };

  it("treats jitter on the same process as not restarted", () => {
    expect(isNewProcess(old, { pid: 10, startedAt: 1_000_003 })).toBe(false);
  });

  it("detects a later start time", () => {
    expect(isNewProcess(old, { pid: 10, startedAt: 1_030_000 })).toBe(true);
  });

  it("detects a new pid even when the start times are close", () => {
    expect(isNewProcess(old, { pid: 11, startedAt: 1_000_900 })).toBe(true);
  });

  it("detects a restart that kept the same pid (containers)", () => {
    expect(isNewProcess(old, { pid: 10, startedAt: 1_004_000 })).toBe(true);
  });

  it("falls back to the pid when start times are missing", () => {
    expect(isNewProcess({ pid: 10, startedAt: null }, { pid: 11, startedAt: null })).toBe(true);
    expect(isNewProcess({ pid: 10, startedAt: null }, { pid: 10, startedAt: null })).toBe(false);
  });

  it("accepts any answer when the previous identity is unknown", () => {
    expect(isNewProcess(null, { pid: 1, startedAt: 5 })).toBe(true);
  });
});

describe("waitForRestart", () => {
  const sleep = () => Promise.resolve();

  it("keeps polling through failures and the old process, then succeeds", async () => {
    const before = { pid: 10, startedAt: 1_000_000 };
    const answers = [
      () => { throw new Error("connection refused"); },
      () => ({ pid: 10, startedAt: 1_000_001 }),
      () => { throw new Error("502"); },
      () => ({ pid: 11, startedAt: 1_060_000 })
    ];
    const read = vi.fn(async () => answers.shift()());
    const ok = await waitForRestart(before, { read, sleep, timeoutMs: 60_000 });
    expect(ok).toBe(true);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("gives up after the timeout", async () => {
    const read = vi.fn(async () => { throw new Error("down"); });
    const ok = await waitForRestart({ pid: 1, startedAt: 1 }, { read, sleep, timeoutMs: 0 });
    expect(ok).toBe(false);
  });
});
