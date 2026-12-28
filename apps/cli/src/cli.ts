#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { Halt } from "../../../tools/bootstrap/probes.ts";
import { help, known, type Command } from "./cli-help.ts";
import type { BootstrapOptions, CliStatus } from "./cli-types.ts";

class Usage extends Error {}

const initFlags = [
  "account",
  "hostname",
  "org",
  "owner",
  "starter",
  "recovery",
  "vault-project",
  "vault-env",
  "vault-path",
  "mfa",
];
const installFlags = [
  "recovery-file",
  "dry-run",
  "deploy-only",
  "account",
  "idp",
  "confirm",
  "reason",
  "retry",
];

function options(step: Command, args: string[], json: boolean): BootstrapOptions {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      tokens: true,
      options: {
        ...Object.fromEntries(initFlags.map((name) => [name, { type: "string" as const }])),
        "recovery-file": { type: "string" },
        "deploy-only": { type: "boolean" },
        account: { type: "string" },
        idp: { type: "string" },
        confirm: { type: "string" },
        reason: { type: "string" },
        "dry-run": { type: "boolean" },
        resume: { type: "boolean" },
        approve: { type: "string" },
        retry: { type: "string" },
        "pq-seed-file": { type: "string" },
      },
    });
  } catch {
    // Node's usage errors can contain the supplied argument, including accidental secrets.
    throw new Usage("Check the option names and their values.");
  }
  const { values, tokens, positionals } = parsed;
  const flags: string[] = tokens.filter((t) => t.kind === "option").map((t) => t.name);
  if (new Set(flags).size !== flags.length) throw new Usage("Supply each option only once.");
  const { "dry-run": dryRun = false, resume = false, approve, retry } = values;
  const file = values["pq-seed-file"];
  if (step === "fingerprint") {
    if (!file || positionals.length || flags.length !== 1)
      throw new Usage("Supply only --pq-seed-file and the path to the private file.");
    return { step, target: file, json, dryRun, resume };
  }
  const [target, fingerprint] = positionals;
  if (!target || positionals.length !== (step === "seed" ? 2 : 1))
    throw new Usage(
      step === "seed" ? "Supply the directory and public fingerprint." : "Supply exactly one path.",
    );
  const common = { step, target, json, dryRun, resume };
  if (step === "init" || step === "install") {
    const allowed = step === "init" ? initFlags : installFlags;
    if (flags.some((name) => !allowed.includes(name)))
      throw new Usage("Unexpected option for this command.");
    if (step === "init") {
      if (flags.includes("account") && flags.includes("hostname"))
        throw new Usage("Choose --account for workers.dev or --hostname for a custom domain.");
      const inputs = Object.fromEntries(
        tokens.flatMap((t) =>
          t.kind === "option" && t.value !== undefined ? [[t.name, t.value]] : [],
        ),
      );
      return { ...common, flags: inputs };
    }
    const { confirm, reason, account, idp, "deploy-only": deployOnly } = values;
    if (confirm !== undefined && (!/^[a-f0-9]{64}$/.test(confirm) || dryRun))
      throw new Usage("Supply the reviewed deployment digest without --dry-run.");
    if (
      (retry !== undefined || reason !== undefined) &&
      (!retry ||
        !/^run-[a-zA-Z0-9]+$/.test(retry) ||
        !reason?.trim() ||
        reason.length > 500 ||
        dryRun ||
        deployOnly ||
        confirm !== undefined)
    )
      throw new Usage("A retry requires a stopped run ID and --reason. Inspect the outcome first.");
    return {
      ...common,
      confirm,
      deployOnly,
      retry,
      reason,
      account,
      idp,
      recoveryFile: values["recovery-file"],
    };
  }
  if (
    step === "upgrade" &&
    flags.some((f) => !["resume", "approve", "retry", "dry-run"].includes(f))
  )
    throw new Usage("Unexpected upgrade option.");
  if (step === "seed" && !/^[a-f0-9]{64}$/.test(fingerprint))
    throw new Usage("Use the public SHA-256 from init, in lowercase hexadecimal.");
  if (file !== undefined || (step !== "upgrade" && flags.length))
    throw new Usage("Unexpected option for this command.");
  if (dryRun && resume) throw new Usage("Choose either --dry-run or --resume.");
  if (approve !== undefined || retry !== undefined) {
    if (!resume || (approve !== undefined && retry !== undefined))
      throw new Usage("Use --resume with either --approve or --retry.");
    if (approve !== undefined && !/^run-[a-zA-Z0-9]+$/.test(approve))
      throw new Usage("Supply the reviewed run ID after --approve.");
    if (retry !== undefined && !/^upgrade-[1-9A-HJ-NP-Za-km-z]{16}$/.test(retry))
      throw new Usage("Supply the interrupted upgrade ID after --retry.");
  }
  return { step, target, fingerprint, json, dryRun, resume, approve, retry };
}

function status(phase: string): CliStatus {
  return { phase, desired: null, running: null, blockers: [], nextCommand: null };
}

async function execute(step: Command, args: string[], json: boolean): Promise<CliStatus> {
  if (step === "pull-state" || step === "fingerprint") {
    const { fingerprint, pullState, RecoveryError, RecoveryUsageError } =
      await import("./recovery.ts");
    try {
      if (step === "fingerprint")
        return {
          ...status(step),
          fingerprint: await fingerprint(options(step, args, json).target),
        };
      return { ...status("recovered"), message: await pullState([step, ...args]) };
    } catch (error) {
      if (error instanceof RecoveryUsageError)
        throw new Usage("Check the recovery flags and writer fence.");
      if (error instanceof RecoveryError) throw new Halt(error.message);
      throw error;
    }
  }
  if (step === "instructions") {
    if (args.length) throw new Usage("Instructions take no arguments.");
    const { agentInstructions } = await import("../../../tools/bootstrap/agent-instructions.ts");
    return { ...status("instructions"), message: agentInstructions };
  }
  const input = options(step, args, json);
  if (step === "gateway-digest") {
    const { deployment } = await import("../../oidc-gateway/build.ts");
    return { ...status(step), digest: deployment(input.target).digest };
  }
  if (
    step === "init" ||
    step === "install" ||
    step === "apply" ||
    step === "teardown-plan" ||
    existsSync(resolve(input.target, "terroir.json")) ||
    existsSync(resolve(input.target, "terroir.lock.json"))
  ) {
    const { platform } = await import("../../../tools/bootstrap/platform.ts");
    return platform(input);
  }
  const { bootstrap } = await import("../../../tools/bootstrap/index.ts");
  return bootstrap(input);
}

function render(result: CliStatus) {
  if (result.phase === "fingerprint") return result.fingerprint;
  if (result.phase === "gateway-digest") return result.digest;
  if (result.phase === "help" || result.phase === "version" || result.phase === "instructions")
    return result.message;
  return [
    "Phase   " + result.phase,
    result.desired && "Desired release   " + result.desired,
    result.running && "Running release   " + result.running,
    result.upgradeId && "Upgrade   " + result.upgradeId,
    result.runId && "Run   " + result.runId,
    result.fingerprint && "Public key SHA-256   " + result.fingerprint,
    result.message,
    result.url && "Open    " + result.url,
    ...(result.files ?? []).map((f) => "  " + f),
    result.digest && "Review SHA-256   " + result.digest,
    ...(result.changes ?? []).map((line) => "  " + line),
    ...(result.warnings ?? []).map((line) => "Warning   " + line),
    ...result.blockers.map((line) => "Blocked   " + line),
    result.nextCommand && "Next   " + result.nextCommand,
  ]
    .filter(Boolean)
    .join("\n");
}

function report(result: CliStatus, json: boolean, code = 0) {
  if (json) console.log(JSON.stringify(result));
  else if (code) console.error(render(result));
  else console.log(render(result));
  return code;
}

async function main(argv: string[]) {
  const json = argv.includes("--json");
  const words = argv.filter((word) => word !== "--json");
  const [name, ...args] = words;
  const step = known(name) ? name : undefined;
  const hint = "terroir " + (step ? step + " " : "") + "--help";
  try {
    if (argv.length - words.length > 1) throw new Usage("Supply --json only once.");
    if (!words.length || name === "--help" || name === "-h" || name === "help") {
      if (args.length > 1 || (args.length && !known(args[0])))
        throw new Usage("Unknown help topic.");
      return report(
        { ...status("help"), message: help(known(args[0]) ? args[0] : undefined) },
        json,
      );
    }
    if ((name === "-V" || name === "--version") && !args.length) {
      const { version } = JSON.parse(
        readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8"),
      );
      if (!version) throw new Halt("CLI package metadata is missing its release version.");
      return report({ ...status("version"), message: version, desired: version }, json);
    }
    if (!step) throw new Usage("Unknown command.");
    if (args.includes("--help") || args.includes("-h"))
      return report({ ...status("help"), message: help(step) }, json);
    const result = await execute(step, args, json);
    return report(result, json, result.blockers.length ? 3 : 0);
  } catch (error) {
    if (error instanceof Usage)
      return report({ ...status("usage"), message: error.message, nextCommand: hint }, json, 2);
    if (error instanceof Halt)
      return report(
        { ...status("blocked"), blockers: [error.message], nextCommand: hint },
        json,
        3,
      );
    // No raw exceptions, argv, environment, state or provider responses cross this boundary.
    const message =
      step === "gateway-digest"
        ? "Check the manifest path and cloud grants."
        : step === "fingerprint"
          ? "Check the private seed file and its encoding."
          : step === "pull-state"
            ? "Check the escrow seed, R2 read access, object integrity and unused output path."
            : "Inspect the last operation and run status before continuing.";
    return report({ ...status("failed"), message, nextCommand: hint }, json, 1);
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
