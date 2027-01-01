import { installAllows } from "../state/install";
import { initialRun, terraformRelease } from "@terroir-infra/domain";
import { claimUpgradeRun, type Upgrade } from "../state/gate";
import { sweepConfigurations } from "./configuration-store";
import { sealSecret } from "../artifacts";
import { fail, id, run, workspace, type Env, type Principal, type Row } from "../platform";
import {
  authorize,
  bool,
  configuration,
  references,
  remoteWorkspace,
  systemRunId,
  type Configuration,
  type RunRecord,
} from "./model";

function duration(value: string | undefined, fallback: number, max: number) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= max ? n : fallback;
}

function addresses(attrs: Row, key: string) {
  const values = attrs[key] ?? [];
  if (
    !Array.isArray(values) ||
    values.length > 256 ||
    values.some(
      (v) => typeof v !== "string" || v.length === 0 || v.length > 2048 || v.includes("\0"),
    )
  )
    fail(422, "Invalid " + key);
  return values as string[];
}

interface Automation {
  kind: NonNullable<RunRecord["automation"]>;
  triggerRevision?: number;
}

export async function prepareRun(
  env: Env,
  ws: string,
  creator: Principal,
  config: Configuration,
  attrs: Row,
  runId = id("run"),
  automation?: Automation,
  recoveryReceipt?: string,
  installation?: RunRecord["installation"],
) {
  const info = await remoteWorkspace(env, ws);
  if (!config.digest || config.workspaceId !== ws)
    fail(422, "Configuration is unavailable for this workspace");
  const planOnly = config.speculative || bool(attrs, "plan-only");
  const savePlan = bool(attrs, "save-plan");
  const autoApply = bool(
    attrs,
    "auto-apply",
    !planOnly && !savePlan && !info.bootstrap && info.autoApply,
  );
  const options = {
    isDestroy: bool(attrs, "is-destroy"),
    refresh: bool(attrs, "refresh", true),
    refreshOnly: bool(attrs, "refresh-only"),
    minimalRefresh: bool(attrs, "minimal-refresh"),
    allowEmptyApply: bool(attrs, "allow-empty-apply"),
    targetAddrs: addresses(attrs, "target-addrs"),
    replaceAddrs: addresses(attrs, "replace-addrs"),
  };
  if (
    (options.isDestroy &&
      (!info.allowDestroyPlan || (creator.kind === "ci" && creator.scope !== "apply"))) ||
    (planOnly && !automation && !info.speculativeEnabled) ||
    (info.bootstrap && (autoApply || planOnly || automation))
  )
    fail(403, "Workspace policy does not allow this run");
  if (options.minimalRefresh && !terraformRelease(info.terraformVersion)?.minimalRefresh)
    fail(422, "Terraform " + info.terraformVersion + " does not support minimal refresh.");
  if (
    (planOnly && (savePlan || autoApply || options.allowEmptyApply)) ||
    (savePlan && autoApply) ||
    (options.refreshOnly && (!options.refresh || options.isDestroy || options.minimalRefresh)) ||
    (options.minimalRefresh && !options.refresh) ||
    (options.replaceAddrs.length && (options.isDestroy || options.refreshOnly)) ||
    (attrs["terraform-version"] && attrs["terraform-version"] !== info.terraformVersion) ||
    bool(attrs, "allow-config-generation") ||
    addresses(attrs, "invoke-action-addrs").length
  )
    fail(422, "Unsupported combination of run options");
  if (!automation) {
    if (creator.kind === "ci" && planOnly && !config.speculative)
      fail(403, "A CI plan requires a speculative configuration");
    await authorize(env, creator, config.speculative || planOnly ? "plan" : "queue", ws);
    if (creator.kind === "ci" && creator.id !== config.creator)
      fail(403, "CI configuration belongs to another job");
    if (autoApply) await authorize(env, creator, "apply", ws);
  }
  // An agent starts work. A person's policy decides whether it may also approve it.
  if (creator.kind === "agent" && (autoApply || options.isDestroy))
    fail(403, "Agents cannot start destroy runs or runs that apply by themselves.");
  const message = attrs.message ?? "Queued via API";
  const variables = attrs.variables ?? [];
  if (typeof message !== "string" || message.length > 4096) fail(422, "Invalid run message");
  if (
    !Array.isArray(variables) ||
    variables.length > 256 ||
    variables.some(
      (v) =>
        typeof v?.key !== "string" ||
        !/^[A-Za-z_][\w-]*$/.test(v.key) ||
        typeof v.value !== "string",
    ) ||
    JSON.stringify(variables).length > 32768
  )
    fail(422, "Invalid run variables");
  const store = workspace(env, ws);
  const admissionGeneration = await store.generation();
  if (!planOnly) {
    const pending = await store.recovery();
    if (pending?.receiptId !== recoveryReceipt)
      fail(409, "Resolve the current recovery before queueing a run.");
  }
  const createdAt = new Date().toISOString();
  const record: RunRecord = {
    id: runId,
    workspaceId: ws,
    projectId: info.projectId,
    creator,
    createdAt,
    admissionGeneration,
    automation: automation?.kind,
    triggerRevision: automation?.triggerRevision,
    config,
    bootstrap: info.bootstrap,
    installation,
    message,
    ...initialRun({ planOnly, savePlan, autoApply }),
    options,
    terraformVersion: info.terraformVersion,
    workingDirectory: info.workingDirectory,
    sealedVariables: variables.length
      ? await sealSecret(env, runId, JSON.stringify(variables))
      : undefined,
    timestamps: { "pending-at": createdAt, "plan-queueable-at": createdAt },
    approvalDays: duration(env.APPROVAL_TIMEOUT_DAYS, 7, 30),
    plan: {
      id: id("receipt") + "-" + Date.now(),
      dispatch: { stage: "queued" },
      timeoutMinutes: 60,
    },
    apply: {
      id: id("receipt") + "-" + Date.now(),
      dispatch: { stage: "queued" },
      timeoutMinutes: duration(env.MAX_APPLY_MINUTES, 120, 1440),
    },
  };
  if (!(await installAllows(env, record, "plan")))
    fail(409, "Finish installation before queueing new runs.");
  return record;
}

export async function startRun(
  env: Env,
  ws: string,
  creator: Principal,
  config: Configuration,
  attrs: Row,
  runId = id("run"),
  automation?: Automation,
  upgrade?: Upgrade,
  installation?: RunRecord["installation"],
) {
  const record = await prepareRun(
    env,
    ws,
    creator,
    config,
    attrs,
    runId,
    automation,
    undefined,
    installation,
  );
  if (upgrade) {
    if (
      !record.bootstrap ||
      record.workspaceId !== upgrade.workspaceId ||
      record.creator.id !== upgrade.ownerId ||
      record.config.upgradeId !== upgrade.id ||
      record.config.id !== upgrade.configurationId ||
      record.config.digest !== upgrade.configDigest
    )
      fail(409, "Run does not match the pinned bootstrap configuration");
    await claimUpgradeRun(env, upgrade, runId);
    record.upgradeId = upgrade.id;
  }
  const actor = run(env, runId);
  // Terroir's own runs are bounded by their schedules and triggers. Ask the
  // workspace, because addressing the new run would already store it.
  if (
    !automation &&
    !upgrade &&
    !installation &&
    (await workspace(env, ws).refusesRun(runId, record.planOnly || record.savePlan))
  )
    fail(429, "This workspace has too many unfinished runs. Wait for some to finish.");
  if (!(await actor.start(record))) {
    const old = await actor.snapshot();
    if (
      !old ||
      old.workspaceId !== ws ||
      old.upgradeId !== upgrade?.id ||
      old.creator.id !== creator.id ||
      old.config.id !== config.id
    )
      fail(409, "Duplicate run key");
    return old;
  }
  return record;
}

async function findConfiguration(env: Env, ws: string, committedOnly: boolean) {
  const heads = await workspace(env, ws).configurationHeads();
  const selected = committedOnly ? heads.applied : heads.available;
  return selected ? configuration(env, selected.id) : null;
}

export async function defaultConfiguration(
  env: Env,
  ws: string,
  committedOnly: boolean,
  destroyRequester?: Principal,
) {
  const config = await findConfiguration(env, ws, committedOnly);
  if (config) return config;
  if (!committedOnly && destroyRequester && destroyRequester.kind !== "ci") {
    await authorize(env, destroyRequester, "queue", ws);
    const info = await remoteWorkspace(env, ws);
    if (
      !info.bootstrap &&
      info.allowDestroyPlan &&
      (await workspace(env, ws).canSkipEmptyDestroy(ws))
    )
      fail(422, "Configuration version is missing");
  }
  fail(422, "No configuration is available for this workspace");
}

export async function startSystemRun(
  env: Env,
  ws: string,
  source: NonNullable<RunRecord["automation"]> | "manual-check",
  key: string,
  autoApply: boolean,
  triggerRevision?: number,
) {
  const kind = source === "manual-check" ? "drift" : source;
  const runId = await systemRunId(ws, kind, key);
  if (await run(env, runId).snapshot()) return runId;
  // Automatic slots can precede the first apply. Manual checks and trigger
  // deliveries still need an error, as does any unreadable committed version.
  const config =
    source === "drift" || source === "scheduled"
      ? await findConfiguration(env, ws, true)
      : await defaultConfiguration(env, ws, true);
  if (!config) return null;
  const actor: Principal = {
    kind: "organization",
    id: "system-" + kind,
    name: "Terroir",
    owner: false,
  };
  const drift = kind === "drift";
  await startRun(
    env,
    ws,
    actor,
    config,
    {
      message:
        kind === "trigger"
          ? "Triggered by upstream state"
          : drift
            ? "Drift check"
            : "Scheduled run",
      "plan-only": drift,
      "refresh-only": drift,
      "auto-apply": !drift && autoApply,
    },
    runId,
    { kind, triggerRevision },
  );
  return runId;
}

export async function sweepRuns(env: Env, ws: string) {
  await sweepConfigurations(env, ws);
  const refs = await references(env, ws, "runs", 0, 20);
  await Promise.all(refs.ids.map((ref) => run(env, ref).reconcile()));
}
