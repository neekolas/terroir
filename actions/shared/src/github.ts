import { appendFileSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

// Only these deliberately authored diagnostics are safe to put on the runner's
// command stream. Fetch errors, child stderr and remote bodies can hold secrets.
export class Diagnostic extends Error {}
export function requireThat(valid: unknown, message: string): asserts valid {
  if (!valid) throw new Diagnostic(message);
}
export function execute(fn: () => Promise<void>, cleanup = false) {
  fn().catch((error: unknown) => {
    const message =
      error instanceof Diagnostic
        ? error.message
        : "Unexpected response or runner failure. Inspect the run in Terroir.";
    console.log(
      cleanup
        ? "::warning::Could not clean up speculative plan. " + message
        : "::error::" + message,
    );
    if (!cleanup) process.exitCode = 1;
  });
}

export function env(name: string) {
  const value = process.env[name];
  requireThat(value, `Missing ${name}. Check GitHub Actions permissions and runner version.`);
  return value;
}
export function input(key: string, fallback?: string) {
  const value = process.env["INPUT_" + key.toUpperCase()]?.trim() || fallback;
  requireThat(value !== undefined, "Missing input " + key);
  return value;
}
export function flag(key: string, fallback = false) {
  const value = input(key, String(fallback)).toLowerCase();
  requireThat(["true", "false"].includes(value), key + " must be true or false");
  return value === "true";
}
export function integer(key: string, min: number, max: number, fallback: number) {
  const value = Number(input(key, String(fallback)));
  requireThat(
    Number.isInteger(value) && value >= min && value <= max,
    `${key} must be between ${min} and ${max}`,
  );
  return value;
}
export function output(name: string, value: string, dest = "GITHUB_OUTPUT") {
  const delimiter = randomUUID();
  requireThat(!value.includes(delimiter) && /^[a-zA-Z0-9_-]+$/.test(name), "Invalid output");
  appendFileSync(env(dest), `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
}

export function mask(secret: string) {
  requireThat(
    typeof secret === "string" && !!secret && !/[\r\n]/.test(secret) && !secret.includes("##["),
    "Invalid credential",
  );
  console.log("::add-mask::" + secret.replaceAll("%", "%25"));
}

export function event(permission: string) {
  const type = env("GITHUB_EVENT_NAME");
  const repo = env("GITHUB_REPOSITORY");
  const sha = env("GITHUB_SHA");
  requireThat(
    /^[\w.-]+\/[\w.-]+$/.test(repo) && /^[a-f0-9]{40}$/.test(sha),
    "Expected GitHub repository and commit",
  );
  const mutation = permission === "apply" || permission === "queue";
  if (mutation) {
    requireThat(
      type === "push" &&
        env("GITHUB_REF") === "refs/heads/main" &&
        env("GITHUB_REF_PROTECTED").toLowerCase() === "true",
      "Only protected main pushes can queue or apply changes",
    );
  }
  if (type === "pull_request") {
    const { pull_request: pr } = JSON.parse(readFileSync(env("GITHUB_EVENT_PATH"), "utf8"));
    requireThat(
      Number.isSafeInteger(pr?.number) &&
        pr.number > 0 &&
        pr.head?.repo?.full_name === repo &&
        pr.base?.repo?.full_name === repo &&
        Number.isSafeInteger(pr.base.repo.id) &&
        pr.head.repo.id === pr.base.repo.id &&
        /^[a-f0-9]{40}$/.test(pr.head.sha),
      "Expected a trusted same-repository pull request",
    );
    return { repo, sha, pr: pr.number as number, head: pr.head.sha as string };
  }
  requireThat(type === "push" || type === "workflow_dispatch", "Unsupported GitHub event");
  return { repo, sha, pr: undefined, head: sha };
}
