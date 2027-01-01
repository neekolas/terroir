import { request } from "node:http";
import { expect, test, vi } from "vitest";
import { MigrationError } from "./model.ts";
import { serve } from "./server.ts";

async function start(handle: Parameters<typeof serve>[0]["handle"], demo = false) {
  const server = await serve({ page: "page", script: "js", css: "css", demo, handle });
  const { origin, hash } = new URL(server.url);
  const headers = {
    origin,
    "content-type": "application/json",
    "x-terroir-session": hash.slice(1),
  };
  function post(body = "{}", overrides: Record<string, string> = {}) {
    return fetch(origin + "/api/select", {
      method: "POST",
      headers: { ...headers, ...overrides },
      body,
    });
  }
  function rawPost(overrides: Record<string, string>, first = "", last = "{}") {
    return new Promise<number | undefined>((resolve, reject) => {
      const req = request(
        origin + "/api/select",
        { method: "POST", headers: { ...headers, ...overrides } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      if (first) req.write(first);
      req.end(last);
    });
  }
  async function stop() {
    server.close();
    await server.done;
  }
  return { ...server, origin, headers, post, rawPost, stop };
}

test("only the local session can send actions, and static files never contain its key", async () => {
  const handle = vi.fn(async (action: string, body: unknown) => ({ action, body }));
  const s = await start(handle);
  try {
    expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#[-_a-zA-Z0-9]{43}$/);
    for (const [path, content] of [
      ["/", "page"],
      ["/app.js", "js"],
      ["/style.css", "css"],
    ]) {
      const res = await fetch(s.origin + path);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(await res.text()).toBe(content);
    }
    for (const [name, value] of [
      ["origin", "https://other.example"],
      ["x-terroir-session", "demo"],
    ]) {
      const res = await s.post("{}", { [name]: value });
      expect(res.status).toBe(403);
      expect(res.headers.has("access-control-allow-origin")).toBe(false);
    }
    expect(await s.rawPost({ host: "other.example" })).toBe(403);
    expect((await s.post("{}", { "content-type": "text/plain" })).status).toBe(415);
    expect((await s.post("{")).status).toBe(400);
    expect(handle).not.toHaveBeenCalled();
    expect(await (await s.post('{"teams":[]}')).json()).toEqual({
      action: "select",
      body: { teams: [] },
    });
  } finally {
    await s.stop();
  }
});

test("demo checks its header, bounds streamed JSON and returns only safe errors", async () => {
  const handle = vi.fn(async () => {
    throw new Error("private details");
  });
  const s = await start(handle, true);
  try {
    expect(s.headers["x-terroir-session"]).toBe("demo");
    expect((await s.post("{}", { "x-terroir-session": "" })).status).toBe(403);
    const tooLarge = JSON.stringify("a".repeat(1024 * 1024));
    expect((await s.post(tooLarge)).status).toBe(413);
    expect(await s.rawPost({}, tooLarge.slice(0, -2), tooLarge.slice(-2))).toBe(413);
    expect(handle).not.toHaveBeenCalled();
    expect(await (await s.post()).json()).toEqual({ error: "Migration request failed." });
    handle.mockRejectedValueOnce(new MigrationError("Choose a project."));
    expect(await (await s.post()).json()).toEqual({ error: "Choose a project." });
  } finally {
    await s.stop();
  }
});

test("an unused migration session shuts down", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const s = await start(async () => null);
    vi.advanceTimersByTime(30 * 60_000);
    await s.done;
  } finally {
    vi.useRealTimers();
  }
});

test("closing waits for a pending write and its reply", async () => {
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const s = await start(async () => {
    started();
    await pending;
    return { copied: 1 };
  });
  try {
    const reply = s.post();
    await entered;
    s.close();
    finish();
    expect(await (await reply).json()).toEqual({ copied: 1 });
    await s.done;
  } finally {
    finish();
    await s.stop();
  }
});
