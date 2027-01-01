import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { terraformRelease } from "../../../packages/domain/src/terraform.ts";
import {
  configurationPath,
  extractConfiguration,
  phaseTimeoutMs,
  type PhaseCommand,
  type PhaseResult,
} from "../../../packages/runner-port/src/index.ts";
import { credentials } from "./credentials.ts";
import { parseValues, sensitiveValues, type Secret } from "./mask.ts";
import { ProtectedLog } from "./protected-log.ts";
import { digest, relay } from "./relay.ts";
import {
  confined,
  confinedUser,
  daemonDirectory,
  daemonFile,
  handOver,
  openOutput,
  readOutput,
  sweep,
} from "./sandbox.ts";

const execute = promisify(execFile);
const privateFile = { flag: "wx", mode: 0o600 };
const artifactLimit = 32 * 1024 * 1024;

async function materialize(command: PhaseCommand, root: string, archive: Uint8Array) {
  const config = join(root, "config");
  const cwd = join(config, configurationPath(command.workingDirectory));
  const tar = gunzipSync(archive, { maxOutputLength: 48 * 1024 * 1024 });
  for (const { name, content, executable } of extractConfiguration(tar)) {
    const path = join(config, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, { flag: "wx", mode: executable ? 0o700 : 0o600 });
  }
  const entries = await readdir(cwd);
  if (!entries.some((entry) => /\.tf(\.json)?$/.test(entry)))
    throw new Error("Missing configuration");
  if (entries.includes("errored.tfstate")) throw new Error("Remove stale recovery files");
  const base = command.origin + "/internal/tf-http-backend/v1/workspaces/" + command.workspaceId;
  const backend = {
    http: {
      address: base + "/state",
      update_method: "POST",
      lock_address: base + "/lock",
      lock_method: "POST",
      unlock_address: base + "/unlock",
      unlock_method: "DELETE",
    },
  };
  // Terraform merges override files in lexical order. Reject any later override
  // rather than permitting a different HTTP backend to inherit Basic auth.
  const override = "zzzz_terroir_override.tf.json";
  if (
    entries.some(
      (name) =>
        /_override\.tf(\.json)?$/.test(name) &&
        Buffer.compare(Buffer.from(name), Buffer.from(override)) >= 0,
    )
  )
    throw new Error("Conflicting override");
  await writeFile(
    join(cwd, override),
    JSON.stringify({
      terraform: { cloud: null, backend },
      ...(command.managementToken
        ? { variable: { management_token: { ephemeral: true, sensitive: true } } }
        : {}),
    }),
    privateFile,
  );
  return cwd;
}

function variables(command: PhaseCommand, env: Record<string, string>) {
  const values = [];
  for (const { category, key, value, hcl } of command.variables) {
    if (category === "env") {
      if (
        !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) ||
        /^(TF_|TFE_|TERRAFORM_CONFIG$|PLUGIN_UNIX_SOCKET_|LD_|DYLD_|NODE_|GIT_|GCE_METADATA|AWS_CONTAINER|SSL_|BASH|SHELLOPTS|ENV$|CDPATH$|XDG_|PYTHON)/i.test(
          key,
        ) ||
        Object.hasOwn(env, key) ||
        key === "__proto__"
      )
        throw new Error("Reserved environment variable");
      env[key] = value;
    } else {
      if (
        !/^[\p{L}_][\p{L}_\p{N}-]*$/u.test(key) ||
        (key === "management_token" && command.managementToken)
      )
        throw new Error("Invalid variable");
      const literal = JSON.stringify(value).replace(/[$%]\{/g, (s) => s[0] + s);
      values.push(key + " = " + (hcl ? value : literal));
    }
  }
  if (command.managementToken) env.TF_VAR_management_token = command.managementToken;
  return values.join("\n") + "\n";
}

async function providerCredentials(command: PhaseCommand, env: Record<string, string>) {
  // TFE_TOKEN applies even to provider aliases with a different hostname.
  // The provider also supports Terraform's host-specific credential store.
  // Keep it in the disposable home outside the configuration and saved plan.
  const host = new URL(command.origin).host;
  env.TFE_HOSTNAME = host;
  const directory = join(env.HOME, ".terraform.d");
  await mkdir(directory, { mode: 0o700 });
  await writeFile(
    join(directory, "credentials.tfrc.json"),
    JSON.stringify({
      credentials: { [host]: { token: command.managementToken ?? command.token } },
    }),
    privateFile,
  );
}

function count(result: PhaseResult, json: string) {
  const plan = JSON.parse(json) as {
    resource_changes?: { change: { actions: string[]; importing?: unknown } }[];
    resource_drift?: { address: string; type: string; change: { actions: string[] } }[];
  };
  // Refresh-only plans report out-of-band changes separately. Only copy the
  // public resource identity and actions. Never carry provider state into a receipt.
  result.driftedResourceCount = plan.resource_drift?.length ?? 0;
  result.driftedResources = [];
  let budget = 128 * 1024 - 2;
  for (const { address, type, change } of plan.resource_drift ?? []) {
    const item = { address, type, actions: change.actions };
    budget -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (budget < 0 || result.driftedResources.length >= 100) break;
    result.driftedResources.push(item);
  }
  for (const { change } of plan.resource_changes ?? []) {
    const { actions } = change;
    if (actions.includes("create")) result.resourceAdditions++;
    if (actions.includes("update")) result.resourceChanges++;
    if (actions.includes("delete")) result.resourceDestructions++;
    if (actions.includes("create") && actions.includes("delete")) result.resourceReplacements++;
    if (change.importing) result.resourceImports++;
  }
}

function kill(group: number | undefined, signal: NodeJS.Signals) {
  if (!group) return;
  try {
    process.kill(-group, signal);
  } catch (error) {
    // macOS reports EPERM for a group that holds only exited processes.
    if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

export async function phase(
  command: PhaseCommand,
  signal: AbortSignal,
  force: AbortSignal,
): Promise<PhaseResult> {
  const result: PhaseResult = {
    exitCode: 1,
    started: false,
    hasChanges: false,
    resourceAdditions: 0,
    resourceChanges: 0,
    resourceDestructions: 0,
    resourceReplacements: 0,
    resourceImports: 0,
  };
  const timing: NonNullable<PhaseResult["timing"]> = {};
  result.timing = timing;
  const local = !!process.env.LOCAL_RUNNER_ORIGIN;
  const root = join(local ? process.env.TERROIR_TMP! : "/work", command.runId);
  // Terraform owns root. The binary, the inputs and the plan that is shown,
  // uploaded or applied stay here, where only the daemon can write.
  const kept = root + "-runner";
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    HOME: root,
    TMPDIR: root,
    TF_INPUT: "0",
    TF_IN_AUTOMATION: "1",
    CHECKPOINT_DISABLE: "1",
  };
  if (local && process.env.SSL_CERT_FILE) env.SSL_CERT_FILE = process.env.SSL_CERT_FILE;
  const secrets = new Set([
    command.token,
    command.relaySecret,
    Buffer.from("run:" + command.token).toString("base64"),
  ]);
  const protectedLog =
    command.protectedLogs || command.managementToken || command.variables.some((v) => v.sensitive)
      ? {
          init: new ProtectedLog("init", command.terraformVersion),
          phase: new ProtectedLog(command.phase, command.terraformVersion),
        }
      : undefined;
  if (command.managementToken) secrets.add(command.managementToken);
  // Leave time for cleanup and for the control plane to collect a successful
  // result. Optional log reads and delivery must never consume that window.
  const remaining = command.boundAt + phaseTimeoutMs(command) - Date.now() - 10_000;
  const logSignal = protectedLog
    ? AbortSignal.any([
        signal,
        remaining > 0 ? AbortSignal.timeout(remaining) : AbortSignal.abort(),
      ])
    : signal;
  const io = relay(command, secrets, signal, logSignal);
  let created = false;
  let close = () => {};
  let stage = "preparation";
  let pending: ProtectedLog | undefined;
  let finishLog: ((success: boolean) => Promise<void>) | undefined;
  try {
    if (
      !terraformRelease(command.terraformVersion) ||
      !/^run-[a-zA-Z0-9-]+$/.test(command.runId) ||
      !/^ws-[a-zA-Z0-9-]+$/.test(command.workspaceId)
    )
      throw new Error("Invalid command");
    await mkdir(root, { mode: 0o700 });
    created = true;
    await daemonDirectory(kept);
    const verifying = performance.now();
    const terraform = local ? process.env.LOCAL_TERRAFORM_PATH! : join(kept, "terraform");
    if (!local)
      await execute("/bin/sh", ["/opt/runner/install.sh", command.terraformVersion], {
        cwd: kept,
        env: { ...env, HOME: kept, TMPDIR: kept },
        signal,
      });
    const version = await execute(...confined(terraform, ["version", "-json"]), {
      ...confinedUser,
      cwd: kept,
      env,
      signal,
    });
    const reported = JSON.parse(version.stdout) as { terraform_version: string; platform: string };
    const platform = reported.platform;
    if (!platform || reported.terraform_version !== command.terraformVersion)
      throw new Error("Version mismatch");
    timing.verify = Math.round(performance.now() - verifying);
    const cwd = await materialize(command, root, await io.download("config", command.configDigest));
    const saved = command.savedPlan;
    const lock = join(cwd, ".terraform.lock.hcl");
    const file = join(kept, "saved.tfplan");
    if (command.phase === "apply") {
      if (!saved || saved.imageDigest !== command.imageDigest || saved.platform !== platform)
        throw new Error("Runner pin changed");
      await writeFile(file, await io.download("plan", saved.planDigest), daemonFile);
      if (saved.lockKey !== null) {
        const providerLock = await io.download("lock", saved.lockDigest);
        if (providerLock.length > 0) await writeFile(lock, providerLock, { mode: 0o600 });
      } else if (saved.lockDigest !== digest(new Uint8Array())) {
        throw new Error("Missing provider lock");
      }
    }

    // Deep local worktrees can exceed the kernel's Unix socket path limit.
    // The fresh Terraform cache is private to this phase and working directory.
    if (local) {
      await mkdir(join(cwd, ".terraform"), { mode: 0o700 });
      env.PLUGIN_UNIX_SOCKET_DIR = ".terraform";
      // Older plugins (including restapi 2.0.1) use os.TempDir instead.
      env.TMPDIR = ".terraform";
    }
    env.TF_HTTP_USERNAME = "run";
    env.TF_HTTP_PASSWORD = command.token;
    const inputs = variables(command, env);
    await providerCredentials(command, env);
    await handOver(root);
    close = await credentials(command, env, secrets);
    const invoke = async (args: string[]) => {
      signal.throwIfAborted();
      const events = args[0] === "init" ? protectedLog?.init : protectedLog?.phase;
      pending = events;
      if (events) args.splice(1, 0, "-json");
      const child = spawn(...confined(terraform, args), {
        ...confinedUser,
        cwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const completed = once(child, "close");
      let timeout: NodeJS.Timeout | undefined;
      let swept: Promise<void> | undefined;
      const terminate = () => {
        if (swept) return;
        clearTimeout(timeout);
        kill(child.pid, "SIGKILL");
        swept = sweep();
        swept.catch(() => {});
      };
      // Nothing that Terraform started may outlive it, or hold its pipes open.
      child.once("exit", terminate);
      const interrupt = () => {
        if (force.aborted) return;
        kill(child.pid, "SIGINT");
        timeout = setTimeout(terminate, 45_000);
      };
      signal.addEventListener("abort", interrupt, { once: true });
      force.addEventListener("abort", terminate, { once: true });
      let write = Promise.resolve();
      const drain = async (stream: NodeJS.ReadableStream, name: string) => {
        stream.setEncoding("utf8");
        for await (const text of stream) {
          if (events) {
            if (!signal.aborted && !io.logsIncomplete) {
              if (name === "stderr") {
                events.stderr(String(text));
                continue;
              }
              const messages = events.write(String(text));
              if (messages) await io.log(messages, true);
            }
            continue;
          }
          write = write.then(() => io.log(String(text), false, name));
          await write;
        }
      };
      try {
        const [[code]] = await Promise.all([
          completed,
          drain(child.stdout, "stdout"),
          drain(child.stderr, "stderr"),
        ]);
        signal.throwIfAborted();
        await io.log("", true);
        await io.log("", true, "stderr");
        return code;
      } finally {
        signal.removeEventListener("abort", interrupt);
        force.removeEventListener("abort", terminate);
        terminate();
        await swept;
        await completed;
      }
    };

    const show = async (args: string[], format: "human" | "json" = "json", stop = logSignal) => {
      stop.throwIfAborted();
      const { stdout } = await execute(
        ...confined(terraform, ["show", format === "human" ? "-no-color" : "-json", ...args]),
        {
          ...confinedUser,
          cwd,
          env,
          signal: stop,
          killSignal: "SIGKILL",
          timeout: 60_000,
          maxBuffer: format === "human" ? 4 * 1024 * 1024 : artifactLimit,
        },
      );
      return stdout;
    };
    // Terraform saves a plan even when planning fails. It holds secrets that
    // a data source returned in this run and that no state has yet.
    const planned = join(root, "saved.tfplan");
    let planJson: string | undefined;
    const known = async (): Promise<Secret[] | null> => {
      if (!command.formerSecrets) return null;
      const protectedInputs = new Set(
        command.variables
          .filter((v) => v.sensitive && v.category === "terraform")
          .map((v) => v.key),
      );
      let found = [
        ...[...secrets].map((value) => ({ value, hcl: false })),
        ...command.variables.filter((v) => v.sensitive),
        ...command.formerSecrets,
      ];
      if (!result.started) return found;
      const documents: string[][] = [[]];
      if (command.phase === "apply") {
        documents.push([file]);
        // A refused checkpoint can hold the only record of a new secret.
        const refused = await readOutput(join(cwd, "errored.tfstate"), artifactLimit);
        if (refused) {
          const copy = join(kept, "errored.tfstate");
          await writeFile(copy, refused, daemonFile);
          documents.push([copy]);
        }
      } else if (planJson) {
        found = found.concat(sensitiveValues(parseValues(planJson), protectedInputs));
      } else {
        const bytes = await readOutput(planned, artifactLimit);
        if (bytes) {
          const copy = join(kept, "errored.tfplan");
          await writeFile(copy, bytes, daemonFile);
          documents.push([copy]);
        }
      }
      const shown = [];
      for (const args of documents)
        shown.push(sensitiveValues(parseValues(await show(args)), protectedInputs));
      return found.concat(...shown);
    };
    // Only the human rendering of the pinned plan may enter the mask. Never
    // substitute show -json, or turn a failed log read into a failed apply.
    finishLog = async (success) => {
      const log = pending;
      pending = undefined;
      if (!log || signal.aborted || io.logsIncomplete) return;
      if (logSignal.aborted) {
        result.logsIncomplete = true;
        return;
      }
      const found = log.canShowDetails ? await known().catch(() => null) : null;
      const complete = success && log === protectedLog?.phase;
      const plan =
        complete && found && planJson && result.hasChanges
          ? await show([file], "human").catch(() => null)
          : "";
      const details = await log
        .details(found, plan ?? "", logSignal)
        .catch(() => "Unable to mask Terraform details.\n");
      if (details) await io.log(details, true);
      if (plan === null) await io.log("Could not display the full plan.\n", true);
      if (complete) await io.log(log.success(result), true);
    };

    if (protectedLog) {
      // The stock cloud client skips the first three apply log lines.
      await io.log(
        (command.phase === "apply" ? "Terroir remote apply\n" : "") +
          "Terroir masks known secrets.\nInitializing Terraform.\n",
        true,
      );
    } else if (command.phase === "apply")
      await io.log(
        "Terroir remote apply\nWorkspace " + command.workspaceId + "\nRun " + command.runId + "\n",
      );
    stage = "init";
    const initializing = performance.now();
    if (
      (await invoke([
        "init",
        "-no-color",
        "-input=false",
        "-lock=false",
        ...(saved ? ["-lockfile=readonly"] : []),
      ])) !== 0
    )
      throw new Error("Initialization failed");
    await finishLog(true);
    const lockBytes = (await readOutput(lock, artifactLimit)) ?? Buffer.alloc(0);
    if (saved && digest(lockBytes) !== saved.lockDigest) throw new Error("Lock changed");

    timing.init = Math.round(performance.now() - initializing);
    stage = "phase authorization";
    await io.preflight();
    const executing = performance.now();
    stage = command.phase;
    if (command.phase === "apply") {
      result.started = true;
      try {
        if ((await invoke(["apply", "-input=false", "-no-color", file])) !== 0)
          throw new Error("Apply failed");
      } catch (error) {
        if (force.aborted) throw error;
        // A network failure may leave the only copy of a refused checkpoint
        // here. Never promote it, and never follow a link from untrusted code.
        const backup = await openOutput(join(cwd, "errored.tfstate"), command.maxBodyBytes).catch(
          () => null,
        );
        if (backup) {
          try {
            stage = "recovery upload";
            if (backup.size > 0) {
              await io.stage(backup.file, backup.size, force);
              stage = "apply";
            }
          } finally {
            await backup.file.close();
          }
        }
        throw error;
      }
    } else {
      const { isDestroy, refreshOnly, refresh, minimalRefresh, targetAddrs, replaceAddrs } =
        command.options;
      const args = [
        "plan",
        "-input=false",
        "-no-color",
        "-lock=false",
        "-detailed-exitcode",
        "-out=" + planned,
      ];
      if (isDestroy) args.push("-destroy");
      if (refreshOnly) args.push("-refresh-only");
      if (refresh === false) args.push("-refresh=false");
      if (minimalRefresh) args.push("-minimal-refresh");
      for (const target of targetAddrs ?? []) args.push("-target=" + target);
      for (const target of replaceAddrs ?? []) args.push("-replace=" + target);
      if (inputs.trim()) {
        const path = join(kept, "inputs.tfvars");
        await writeFile(path, inputs, daemonFile);
        args.push("-var-file=" + path);
      }
      result.started = true;
      const code = await invoke(args);
      if (code !== 0 && code !== 2) throw new Error("Plan failed");
      result.hasChanges = code === 2;
      stage = "plan publication";
      // Show the bytes that are uploaded, not a file that a provider can change
      // when this command loads it again.
      const planBytes = await readOutput(planned, artifactLimit);
      if (!planBytes) throw new Error("Missing saved plan");
      await writeFile(file, planBytes, daemonFile);
      planJson = await show([file], "json", signal);
      count(result, planJson);
      stage = "saved plan upload";
      const plan = await io.upload("plan", planBytes);
      stage = "plan JSON upload";
      const json = await io.upload("plan-json", Buffer.from(planJson));
      stage = "provider lock upload";
      const provider = lockBytes.length ? await io.upload("lock", lockBytes) : null;
      result.savedPlan = {
        planKey: plan.key,
        planDigest: plan.digest,
        planJsonKey: json.key,
        lockKey: provider?.key ?? null,
        lockDigest: provider?.digest ?? digest(lockBytes),
        platform,
        imageDigest: command.imageDigest,
      };
    }
    timing.execution = Math.round(performance.now() - executing);
    await finishLog(true);
    result.exitCode = 0;
  } catch {
    result.error = signal.aborted
      ? "Runner stopped"
      : stage === "phase authorization"
        ? "Could not verify the current inputs and permissions. Check the workspace and queue a fresh plan."
        : "Runner failed during " + stage;
    await finishLog?.(false).catch(() => {});
    await io.log(result.error + "\n", true).catch(() => {});
  } finally {
    if (io.logsIncomplete) result.logsIncomplete = true;
    close();
    if (created) {
      await sweep();
      await rm(root, { recursive: true, force: true });
      await rm(kept, { recursive: true, force: true });
    }
  }
  return result;
}
