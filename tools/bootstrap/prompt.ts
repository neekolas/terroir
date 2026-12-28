import { createInterface } from "node:readline/promises";
import { Halt } from "./probes.ts";

export const interactive = () =>
  Boolean(process.stdin.isTTY && process.stderr.isTTY && !process.argv.includes("--json"));

export async function secret(prompt: string): Promise<string> {
  if (!interactive())
    throw new Halt(
      "A credential is required. Use the host's secret injection or resume in an interactive terminal.",
    );
  const input = process.stdin;
  const wasRaw = input.isRaw;
  // A terminal helper may paste the token as soon as it sees the prompt.
  input.setRawMode(true);
  try {
    process.stderr.write(prompt + " (hidden) ");
    const value = await new Promise<string>((resolve, reject) => {
      let line = "";
      function finish(ok: boolean) {
        input.off("data", read);
        input.off("end", stop);
        input.off("error", stop);
        if (ok && line.trim()) resolve(line.trim());
        else reject(new Halt("Credential input cancelled."));
      }
      function stop() {
        finish(false);
      }
      function read(bytes: Buffer) {
        for (const c of bytes.toString("utf8")) {
          if (c === "\r" || c === "\n") return finish(true);
          if (c === "\x03" || c === "\x04" || line.length > 8192) return stop();
          if (c === "\x7f" || c === "\b") line = line.slice(0, -1);
          else if (c >= " ") line += c;
        }
      }
      input.on("data", read);
      input.once("end", stop);
      input.once("error", stop);
      input.resume();
    });
    return value;
  } finally {
    input.setRawMode(wasRaw);
    input.pause();
    process.stderr.write("\n");
  }
}

export async function confirm(message: string, stopped = "Stopped by operator.") {
  if (!interactive()) throw new Halt("Review the deployment using install --dry-run --json first.");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(message + " [y/N] ");
    if (!/^y(es)?$/i.test(answer.trim())) throw new Halt(stopped);
  } finally {
    rl.close();
  }
}

export async function askPath() {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (
      await rl.question(
        "Where should the plaintext recovery key be saved? Enter an existing private folder outside the platform directory. ",
      )
    ).trim();
  } finally {
    rl.close();
  }
}

export async function cloudToken(readOnly = false, unattended = false) {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (token) return token;
  if (unattended || !interactive())
    throw new Halt(
      "Inject a temporary CLOUDFLARE_API_TOKEN for this process. Do not pass it as an argument.",
    );
  console.error(
    readOnly
      ? "Use a temporary API token with Zero Trust organization and identity provider read access."
      : "Create a temporary deployment token at https://dash.cloudflare.com/profile/api-tokens",
  );
  return secret("Cloudflare API token");
}
