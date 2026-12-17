// Node >=22.18. Hold a loopback lease for the lifetime of a local process tree.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { resolve } from "node:path";

const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error("Usage: node tools/lane.ts <command> [args...]");

function reserve(port: number) {
  return new Promise<Server>((accept, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => accept(server));
  });
}

async function lease() {
  for (let port = 21000; port < 22000; port += 10) {
    const held: Server[] = [];
    try {
      // Other lanes keep the first socket bound. Check the application ports too.
      for (let i = 0; i <= 6; i++) held.push(await reserve(port + i));
      const guard = held.shift()!;
      return { guard, port };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    } finally {
      for (const server of held) server.close();
    }
  }
  throw new Error("No free local lane");
}

const { guard, port } = await lease();
const root = resolve(".terroir");
mkdirSync(root, { recursive: true, mode: 0o700 });
const dir = mkdtempSync(resolve(root, "lane-"));
const id = "terroir-" + randomUUID().slice(0, 12);
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(TF_|TFE_|CLOUDFLARE_|CF_|AWS_|GOOGLE_|GITHUB_|GH_TOKEN$|ARM_|AZURE_)/.test(key))
    delete env[key];
}
const config = resolve(dir, "terraform.rc");
writeFileSync(config, "disable_checkpoint = true\n", { mode: 0o600 });
Object.assign(env, {
  TERROIR_LANE: id,
  TERROIR_TMP: dir,
  COMPOSE_PROJECT_NAME: id,
  PORT: String(port + 1),
  TERROIR_API_PORT: String(port + 1),
  TERROIR_WEB_PORT: String(port + 2),
  TERROIR_TLS_PORT: String(port + 3),
  TERROIR_INSPECTOR_PORT: String(port + 4),
  TERROIR_GATEWAY_PORT: String(port + 5),
  TERROIR_MOCK_PORT: String(port + 6),
  TF_CLI_CONFIG_FILE: config,
  TF_IN_AUTOMATION: "1",
  CHECKPOINT_DISABLE: "1",
  PLAYWRIGHT_OUTPUT_DIR: resolve(dir, "traces"),
  TMPDIR: dir,
  TEMP: dir,
  TMP: dir,
});
console.error(`[${id}] API ${port + 1} web ${port + 2} TLS ${port + 3} scratch ${dir}`);
try {
  const child = spawn(command, args, { env, stdio: "inherit", detached: true });
  const forward = (signal: NodeJS.Signals) => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => forward(signal));
  }
  child.once("exit", () => forward("SIGTERM"));
  process.exitCode = await new Promise<number>((done, reject) => {
    child.once("error", reject);
    child.once("close", (code) => done(code ?? 1));
  });
} finally {
  guard.close();
  rmSync(dir, { recursive: true, force: true });
}
