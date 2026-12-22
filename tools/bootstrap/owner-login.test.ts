import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test, vi } from "vitest";
import { browserToken } from "./owner-login.ts";

vi.mock("node:child_process", () => ({ execFile: () => ({ unref() {} }) }));

// Organization owner. Another server can forward the browser to the real
// installation. The login code it gets there must not reach the other server.
test("the owner login gives its code only to the server that issued it", async () => {
  const redeemed: string[] = [];
  const server = createServer(async (req, res) => {
    let input = "";
    for await (const chunk of req) input += chunk;
    redeemed.push(new URLSearchParams(input).get("code")!);
    res.end(JSON.stringify({ access_token: "token" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No local test address");
  const origin = "http://127.0.0.1:" + address.port;
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  async function login(...issuers: string[]) {
    log.mockClear();
    const result = browserToken(origin).then(
      (token) => token,
      (error: Error) => error.message,
    );
    const url = await vi.waitFor(() => {
      const line = log.mock.calls.flat().find((text) => String(text).startsWith(origin));
      if (!line) throw new Error("Login has not started");
      return new URL(line);
    });
    const callback = new URL(url.searchParams.get("redirect_uri")!);
    callback.searchParams.set("state", url.searchParams.get("state")!);
    callback.searchParams.set("code", "code");
    for (const issuer of issuers) callback.searchParams.append("iss", issuer);
    await (await fetch(callback)).text();
    return result;
  }
  try {
    expect(await login("https://tf.example.org")).toMatch(/different server/);
    expect(await login(origin, "https://tf.example.org")).toMatch(/different server/);
    expect(await login()).toMatch(/did not identify itself/);
    expect(redeemed).toEqual([]);
    expect(await login(origin)).toBe("token");
    expect(redeemed).toEqual(["code"]);
  } finally {
    log.mockRestore();
    server.close();
    server.closeAllConnections();
  }
});
