import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseManifest } from "../../apps/oidc-gateway/src/manifest.ts";
import { isNewerRelease, isRelease } from "../../packages/domain/src/release.ts";
import { Halt } from "./probes.ts";
import {
  client,
  digest,
  ensure,
  Unavailable,
  type Client,
  type Connection,
  type GatewayGrant,
  type Operation,
  type Status,
} from "./upgrade-api.ts";

export interface UpgradeOptions extends Connection {
  version: string;
  releaseDigest: string;
  vault: string;
  platformRoot?: string;
  fromCheckout?: boolean;
  confirmPlan?(runId: string): Promise<void>;
  statusOnly?: boolean;
  dryRun: boolean;
  resume: boolean;
  approve?: string;
  retry?: string;
  prepare(beforeCore: boolean): Promise<string[]>;
  refresh(): Promise<void>;
  archive(): Promise<Uint8Array>;
  deployCore(offline?: boolean): Promise<void>;
  deployGateway(expected: string): Promise<string>;
  report(message: string): void;
}
export interface UpgradeResult {
  phase: string;
  desired: string;
  running: string;
  blockers: string[];
  nextCommand: string | null;
  upgradeId?: string;
  runId?: string;
  changes?: string[];
  warnings?: string[];
  reviewedPlan?: { sha256: string; operations: string[] };
}

// The service owns upgrade state. This local record only covers actions
// outside its transaction boundary, including a crash with no working API.
interface Receipt {
  id: string;
  revision: number;
  installation: string;
  releaseDigest: string;
  core?: "started" | "deployed";
  reviewed?: { runId: string; plan: string };
  restore?: string[];
  off?: string[];
}
function journal(options: UpgradeOptions) {
  const path = join(options.vault, "upgrade.json");
  const installation = digest(JSON.stringify([options.origin, options.workspaceId]));
  const file = lstatSync(path, { throwIfNoEntry: false });
  ensure(!file || (file.isFile() && file.size <= 1024 * 1024), "Check the upgrade journal file.");
  let record: Receipt | null = file ? JSON.parse(readFileSync(path, "utf8")) : null;
  function matches(id: string, revision?: number) {
    return (
      record?.id === id &&
      record.installation === installation &&
      record.releaseDigest === options.releaseDigest &&
      (revision === undefined || record.revision === revision)
    );
  }
  return {
    matches,
    get record() {
      return record;
    },
    save(op: Operation, changes: Partial<Receipt> = {}) {
      const value = {
        ...(matches(op.id, op.revision) ? record : null),
        id: op.id,
        revision: op.revision,
        installation,
        releaseDigest: options.releaseDigest,
        ...changes,
      };
      const temporary = path + "." + randomUUID();
      writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx", flush: true });
      renameSync(temporary, path);
      record = value;
    },
  };
}

function command(options: UpgradeOptions, suffix = "") {
  const root = (options.platformRoot ?? options.vault.slice(0, -".private".length)).replaceAll(
    "'",
    "'\\''",
  );
  const cli = options.fromCheckout ? "terroir" : "npx @terroir-infra/cli@" + options.version;
  return cli + " upgrade '" + root + "'" + suffix;
}
const hex = /^[a-f0-9]{64}$/;
function pinned(options: UpgradeOptions, op: Operation) {
  return (
    op.workspaceId === options.workspaceId &&
    op.release === options.version &&
    op.releaseDigest === options.releaseDigest
  );
}
function check(
  options: UpgradeOptions,
  status: Status,
  phase: Operation["phase"],
  prior?: Operation,
) {
  const op = status.upgrade;
  ensure(
    op &&
      pinned(options, op) &&
      op.phase === phase &&
      (!prior || (op.id === prior.id && op.revision === prior.revision)),
    "Upgrade changed. Check the active release, owner and workspace with status before resuming.",
  );
  if (phase === "configuring" || phase === "verifying")
    ensure(
      status.running === options.version,
      "The control plane has not reached the selected release. Check deployment status.",
    );
  return op;
}

function summarize(
  options: UpgradeOptions,
  status: Status,
  blockers: string[] = [],
  suffix = " --resume",
): UpgradeResult {
  const op = status.upgrade;
  return {
    phase: op?.phase ?? "online",
    desired: op?.release ?? options.version,
    running: status.running,
    ...(op ? { upgradeId: op.id, ...(op.runId ? { runId: op.runId } : {}) } : {}),
    blockers,
    nextCommand: op ? command({ ...options, version: op.release }, suffix) : null,
  };
}

const pause = () => sleep(2000);
async function drain(api: Client, op: Operation) {
  const deadline = Date.now() + 5 * 60_000;
  do {
    const gate = await api.maintenance();
    ensure(
      gate.enabled && gate.revision === op.revision,
      "Maintenance revision changed during the drain.",
    );
    if (!gate.partial && !gate.blockers.length && gate.ready) return true;
    if (!gate.partial) await pause();
  } while (Date.now() < deadline);
  return false;
}

async function waitForRun(
  options: UpgradeOptions,
  api: Client,
  status: Status,
  local: ReturnType<typeof journal>,
) {
  const op = check(options, status, "configuring");
  let approved = false;
  const deadline = Date.now() + 30 * 60_000;
  do {
    const run = await api.run(op);
    switch (run.attributes.status) {
      case "planned": {
        if (approved) break;
        ensure(
          run.attributes.actions?.["is-confirmable"],
          "Plan is stale or no longer confirmable. Inspect the bootstrap run.",
        );
        const plan = await api.review(run);
        const hash = plan.sha256;
        options.report(
          "Planned operations (values redacted). Review the configuration before approving.",
        );
        for (const text of plan.operations) options.report("  " + text);
        options.report("Run " + run.id + " · saved plan SHA-256 " + hash);
        let approval = options.approve;
        if (!approval) {
          local.save(op, { reviewed: { runId: run.id, plan: hash } });
          if (options.resume || !options.confirmPlan)
            return {
              ...summarize(
                options,
                status,
                ["An organization owner must review and approve the saved plan."],
                " --resume --approve " + run.id,
              ),
              reviewedPlan: plan,
            };
          await options.confirmPlan(run.id);
          approval = run.id;
        }
        const reviewed = local.record?.reviewed;
        ensure(
          approval === run.id && reviewed?.runId === run.id && reviewed.plan === hash,
          "Review this exact saved plan first with --resume and no approval flag.",
        );
        await api.approve(op, hash);
        approved = true;
        break;
      }
      case "applied":
        if (await api.published()) return null;
        break;
      case "pending":
      case "planning":
      case "confirmed":
      case "applying":
        break;
      case "canceled":
      case "discarded":
      case "errored":
      case "force_canceled":
        return summarize(
          options,
          status,
          [
            "Bootstrap run " +
              run.id +
              " " +
              run.attributes.status +
              ". Inspect the outcome and reconcile any uncertain apply before requesting a new plan.",
          ],
          " --resume --retry " + op.id,
        );
      default:
        throw new Halt("Unexpected bootstrap run state. Inspect the run before resuming.");
    }
    await pause();
  } while (Date.now() < deadline);
  return summarize(options, status, [
    "The bootstrap run or state publication is still in progress.",
  ]);
}

// A previous activation covers one exact workspace, phase, project, audience
// and set of destinations. Never treat a new or changed grant as approved.
function fingerprint(grant: GatewayGrant) {
  const { workspaceId, projectId, phase, audience, aws, gcp } = grant;
  const { grants } = parseManifest({
    version: 1,
    grants: [{ workspaceId, projectId, phase, audience, aws, gcp }],
  });
  return digest(JSON.stringify(grants[0]));
}

// The account behind a grant can refuse the check. That affects one workspace
// phase, so leave it off instead of keeping the organization in maintenance.
async function restoreGrant(api: Client, grant: GatewayGrant, expected: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await pause();
    try {
      await api.changeGrant(grant, expected);
      return true;
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error;
    }
    // A lost reply does not show whether the grant is on. An unfinished check
    // would also block the end of the upgrade.
    const { grants } = await api.gateway();
    const current = grants.find(
      (g) => g.workspaceId === grant.workspaceId && g.phase === grant.phase,
    );
    if (current?.enabled) return true;
    if (current?.state === "verifying") await api.changeGrant(current);
  }
  return false;
}

function warnings(options: UpgradeOptions, grants: GatewayGrant[]) {
  if (!grants.length) return {};
  return {
    warnings: [
      ...grants.map(
        (g) =>
          "Cloud access is off for " +
          g.workspaceId +
          " (" +
          g.audience +
          "). Its identity check with " +
          [g.aws && "AWS", g.gcp && "Google Cloud"].filter(Boolean).join(" or ") +
          " failed.",
      ),
      "To turn it back on, repair the trust in that cloud account. If the trust is correct, check the gateway Worker. Then choose Verify & enable at " +
        options.origin +
        "/oidc.",
    ],
  };
}

async function verifyGateway(
  options: UpgradeOptions,
  api: Client,
  op: Operation,
  local: ReturnType<typeof journal>,
) {
  const expected = op.gatewayDigest;
  ensure(
    expected && hex.test(expected),
    "No verified gateway manifest in the committed bootstrap state.",
  );
  const current = await api.gateway();
  const replace = current.digest !== expected || current.version !== op.release;
  if (replace && !local.record?.restore) {
    const restore = current.grants.filter((g) => g.enabled && !g.needsRevocation).map(fingerprint);
    local.save(op, { restore });
  }
  for (const g of current.grants) {
    if (g.needsRevocation || g.state === "verifying" || (replace && g.enabled))
      await api.changeGrant(g);
  }
  if (replace) {
    options.report("Deploying the approved cloud grant gateway.");
    ensure(
      (await options.deployGateway(expected)) === expected,
      "Gateway deployment did not match the committed manifest.",
    );
  }
  const deployed = await api.gateway();
  ensure(
    deployed.digest === expected &&
      deployed.version === op.release &&
      !deployed.grants.some((g) => g.needsRevocation),
    "Verify gateway version, bindings and revocations before resuming.",
  );
  const off: GatewayGrant[] = [];
  for (const g of deployed.grants) {
    if (g.enabled || !local.record?.restore?.includes(fingerprint(g))) continue;
    if (!(await restoreGrant(api, g, expected))) off.push(g);
  }
  local.save(op, { off: off.map(fingerprint) });
  return off;
}

async function execute(options: UpgradeOptions, api: Client): Promise<UpgradeResult> {
  const local = journal(options);
  let status: Status;
  try {
    status = await api.status();
  } catch (error) {
    if (!(error instanceof Unavailable) || options.statusOnly || options.dryRun || !options.resume)
      throw error;
    const id = local.record?.id;
    if (!id || !local.matches(id) || local.record?.core !== "started") throw error;
    ensure(
      options.retry === id,
      "Core deployment was interrupted. Verify maintenance and the prior deployment stopped before offline repair with --resume --retry " +
        id,
    );
    await options.deployCore(true);
    status = await api.status();
    const restored = check(options, status, "core");
    ensure(
      restored.id === id && local.matches(id, restored.revision),
      "Maintenance changed during offline repair.",
    );
    ensure(status.running === options.version, "Check the repaired deployment before resuming.");
    local.save(restored, { core: "deployed" });
  }
  if (options.statusOnly)
    return summarize(options, status, status.upgrade ? ["An upgrade is in progress."] : []);
  ensure(
    options.version === status.running || isNewerRelease(options.version, status.running),
    "Downgrades are unsupported. Use the installed release or a newer version.",
  );
  if (!status.upgrade && options.resume) {
    const done = status.completed;
    ensure(
      done &&
        pinned(options, done) &&
        local.matches(done.id, done.revision) &&
        status.running === options.version,
      "No matching upgrade to resume. Check status.",
    );
    // The previous process may have stopped before it reported these.
    const { off } = local.record!;
    const grants = off?.length ? (await api.gateway()).grants : [];
    return {
      ...summarize(options, status),
      ...warnings(
        options,
        grants.filter((g) => !g.enabled && !g.needsRevocation && off!.includes(fingerprint(g))),
      ),
    };
  }
  if (status.upgrade && !options.resume)
    return summarize(options, status, [
      "An upgrade is already in progress. Resume the pinned release.",
    ]);
  // Change nothing for an upgrade that belongs to another release.
  const active = status.upgrade && check(options, status, status.upgrade.phase);
  const deployed =
    active && local.matches(active.id, active.revision) && local.record?.core === "deployed";
  const changes = await options.prepare(
    !active || active.phase === "draining" || (active.phase === "core" && !deployed),
  );
  if (options.dryRun)
    return {
      ...summarize(options, status),
      phase: "preflight",
      changes,
      nextCommand: command(options),
    };
  if (!status.upgrade) {
    status = await api.transition("begin", null, {
      release: options.version,
      releaseDigest: options.releaseDigest,
      workspaceId: options.workspaceId,
    });
    local.save(check(options, status, "draining"));
  }
  let op = check(options, status, status.upgrade!.phase);
  if (!local.matches(op.id, op.revision)) {
    ensure(
      op.phase !== "core" || options.retry === op.id,
      "Inspect the interrupted core deployment before resuming with --retry " + op.id,
    );
    local.save(op);
  }
  ensure(
    !options.retry || (options.retry === op.id && ["core", "configuring"].includes(op.phase)),
    "Retry does not match this upgrade.",
  );
  ensure(
    !options.approve || options.approve === op.runId,
    "Approval does not match the pinned bootstrap run.",
  );
  options.report("Upgrade " + op.id + " · " + op.phase);
  if (op.phase === "draining") {
    if (!(await drain(api, op)))
      return summarize(options, status, [
        "Waiting for active work to drain. Inspect maintenance blockers and resume.",
      ]);
    status = await api.transition("drained", op);
    op = check(options, status, "core", op);
  }
  if (op.phase === "core") {
    if (local.record?.core !== "deployed") {
      if (local.record?.core === "started" && !options.retry)
        return summarize(
          options,
          status,
          [
            "Interrupted core deployment. Confirm it has stopped and inspect migrations before retrying.",
          ],
          " --resume --retry " + op.id,
        );
      local.save(op, { core: "started" });
      options.report("Deploying the core and checking the new API.");
      await options.deployCore();
    }
    status = await api.status();
    check(options, status, "core", op);
    ensure(
      status.running === options.version,
      "The new core is not active yet. Check deployment health before resuming.",
    );
    local.save(op, { core: "deployed" });
    await options.refresh();
    const configDigest = digest(await options.archive());
    status = await api.transition("configure", op, { configDigest });
    op = check(options, status, "configuring", op);
  } else if (op.phase === "configuring" && options.retry) {
    const configDigest = digest(await options.archive());
    status = await api.transition("retry", op, { configDigest });
    op = check(options, status, "configuring");
    local.save(op);
  }
  if (op.phase === "configuring") {
    const archive = await options.archive();
    ensure(
      digest(archive) === op.configDigest,
      "Configuration changed. Restore the pinned files before resuming.",
    );
    if (await api.missing(op)) {
      options.report("Planning the bootstrap configuration.");
      const queued = await api.queue(op, archive);
      status = await api.status();
      op = check(options, status, "configuring", op);
      ensure(
        queued.configurationId === op.configurationId && queued.runId === op.runId,
        "Run does not match the upgrade.",
      );
    }
    const blocked = await waitForRun(options, api, status, local);
    if (blocked) return blocked;
    status = await api.transition("verify", op);
    op = check(options, status, "verifying", op);
  }
  ensure(op.phase === "verifying", "Unexpected upgrade phase.");
  const off = await verifyGateway(options, api, op, local);
  status = await api.transition("finish", op, { gatewayDigest: op.gatewayDigest! });
  ensure(
    !status.upgrade && status.completed?.id === op.id && status.running === options.version,
    "Check upgrade completion with status.",
  );
  return { ...summarize(options, status), ...warnings(options, off) };
}

export async function upgrade(options: UpgradeOptions): Promise<UpgradeResult> {
  ensure(
    isRelease(options.version) &&
      hex.test(options.releaseDigest) &&
      /^ws-[\w-]+$/.test(options.workspaceId),
    "Check the release and bootstrap workspace.",
  );
  ensure(
    !(options.resume && options.dryRun) &&
      !(options.approve && options.retry) &&
      (!(options.approve || options.retry) || options.resume),
    "Use --resume with exactly one approval or retry option.",
  );
  const api = client(options);
  if (options.statusOnly || options.dryRun) return execute(options, api);
  const lock = join(options.vault, "upgrade.lock");
  try {
    writeFileSync(lock, String(process.pid), { mode: 0o600, flag: "wx" });
  } catch {
    throw new Halt(
      "Cannot acquire upgrade.lock in the upgrade directory. Remove a stale lock only after verifying the previous process has stopped.",
    );
  }
  try {
    return await execute(options, api);
  } finally {
    unlinkSync(lock);
  }
}
