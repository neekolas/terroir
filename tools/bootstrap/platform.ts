// The local directory holds reviewed configuration only. The deployment
// credential is never handed to the organization API or a Terraform process.
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BootstrapOptions, CliStatus } from "../../apps/cli/src/cli-types.ts";
import { parseManifest } from "../../apps/oidc-gateway/src/manifest.ts";
import { deploy } from "./deploy.ts";
import { installedWorkspace, ownerConnection, runOrganization } from "./owner.ts";
import { privateParent } from "./private-directory.ts";
import { Halt, probe, workers } from "./probes.ts";
import { recoveryDirPath } from "./recovery-file.ts";
import { cloudToken, confirm, interactive, askPath } from "./prompt.ts";
import { addAgentSignIn, deploymentBindings, provision, teardownPlan } from "./provision.ts";
import { describeLogin, inspectLogin, selectLogin } from "./provision-access.ts";
import { cloudflare } from "./provision-api.ts";
import { releaseIdentity, type Release } from "./runtime.ts";
import {
  archive,
  initialize,
  lockedRelease,
  readInstallation,
  refresh,
  uploadFiles,
  verifyInstallation,
  type Installation,
} from "./scaffold.ts";
import { infisicalOrigin } from "./vault.ts";
import { upgrade } from "./upgrade.ts";
import { client, digest, ensure, type Connection } from "./upgrade-api.ts";

function next(release: Release, step: string, root: string) {
  const cli =
    release.source === "checkout" ? "terroir" : "npx @terroir-infra/cli@" + release.version;
  return cli + " " + step + " '" + root.replaceAll("'", "'\\''") + "'";
}

function preview(
  config: Installation,
  release: Release,
  configurationDigest: string,
  resources: string[],
) {
  const changes = [
    "Release " + release.version + " (" + release.source + ") " + release.digest,
    "Hostname " +
      config.hostname +
      " · organization " +
      config.organization +
      " · owner " +
      config.owner,
    "Recovery " +
      config.recovery +
      (config.recovery === "cloudflare-only"
        ? " (no independent backup, losing the key makes encrypted state unrecoverable)"
        : ""),
    ...(config.vault
      ? [
          "Vault " +
            infisicalOrigin() +
            " / " +
            config.vault.project +
            " / " +
            config.vault.environment +
            " " +
            config.vault.path,
        ]
      : []),
    ...resources,
  ];
  ensure(
    changes.every((line) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line)),
    "Unexpected control character in the deployment preview.",
  );
  const hash = digest(JSON.stringify([config.id, changes, configurationDigest]));
  return { changes, digest: hash };
}

async function installCloud(
  root: string,
  config: Installation,
  release: Release,
  input: BootstrapOptions,
  bytes: Uint8Array,
) {
  const { dryRun, account, idp } = input;
  // Stop before creating resources, not when the deployment starts.
  if (!dryRun) privateParent();
  const files = uploadFiles(root);
  const configurationDigest = digest(bytes);
  let recoveryDir: string | undefined;
  if (
    config.recovery === "file" &&
    (!config.cloud?.fingerprint || input.recoveryDir !== undefined)
  ) {
    const location = input.recoveryDir ?? (interactive() ? await askPath() : undefined);
    recoveryDir = recoveryDirPath(root, location);
  }
  const token = await cloudToken();
  const resources = await provision(root, config, token, {
    dryRun,
    recoveryDir,
    account,
    idp,
    releaseDigest: release.digest,
    async confirm(lines) {
      if (dryRun) return;
      ensure(
        config.recovery !== "infisical" ||
          config.cloud?.fingerprint ||
          process.env.INFISICAL_TOKEN ||
          interactive(),
        "Inject a temporary INFISICAL_TOKEN for the deployment process.",
      );
      const review = preview(config, release, configurationDigest, lines);
      if (input.confirm !== undefined) {
        ensure(
          input.confirm === review.digest,
          "Deployment or configuration changed. Review a new dry run before confirming.",
        );
      } else {
        if (!interactive())
          throw new Halt(
            "Run install --dry-run --json and authorize the reviewed digest with --confirm.",
          );
        console.error(review.changes.join("\n"));
        await confirm("Create these resources in your Cloudflare account?");
      }
    },
    deploy: (bindings) => deploy(bindings, token, release, "initial"),
  });
  if (dryRun)
    return {
      phase: "preflight",
      desired: release.version,
      running: null,
      blockers: [],
      files,
      ...preview(config, release, configurationDigest, resources),
      configurationDigest,
      nextCommand: next(release, "install", root),
    };
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.INFISICAL_TOKEN;
}

async function gatewayManifest(connection: Connection, expected: string) {
  const response = await connection.request(
    "/api/v2/workspaces/" + connection.workspaceId + "/current-state-version-outputs",
    { redirect: "manual" },
  );
  ensure(response.ok, "Could not read the committed gateway output.");
  const { data } = await response.json<{
    data: { attributes: { name: string; value: unknown } }[];
  }>();
  const manifest = parseManifest(
    data.find((row) => row.attributes.name === "gateway_manifest")?.attributes.value,
  );
  ensure(
    digest(JSON.stringify(manifest)) === expected,
    "Gateway output changed. Inspect the committed state.",
  );
  return manifest;
}

async function upgradePlatform(
  root: string,
  config: Installation,
  release: Release,
  input: BootstrapOptions,
): Promise<CliStatus> {
  const changes = refresh(root, release, true);
  if (input.dryRun)
    return {
      phase: "preflight",
      desired: release.version,
      running: null,
      blockers: [],
      changes,
      digest: release.digest,
      nextCommand: next(release, "upgrade", root),
      message: "Offline file preview. The deployment and remote plan require owner sign-in.",
    };
  ensure(
    config.cloud?.deployed && config.cloud.fingerprint,
    "Finish installation before upgrading.",
  );
  privateParent();
  const owner = await ownerConnection("https://" + config.hostname);
  const workspaceId = await installedWorkspace(owner, config.id, config.cloud.fingerprint);
  const connection = { ...owner, workspaceId };
  const token = await cloudToken();
  const report = (message: string) => {
    if (!input.json) console.error(message);
  };
  let bindings = await deploymentBindings(config, token);
  const vault = join(root, ".terroir");
  if (!existsSync(vault)) mkdirSync(vault, { mode: 0o700 });
  ensure(lstatSync(vault).isDirectory(), "Use a regular .terroir directory for upgrade progress.");
  const api = client(connection);
  async function drained() {
    const gate = await api.maintenance();
    ensure(
      gate.enabled && gate.ready && !gate.partial && !gate.blockers.length,
      "Wait for the maintenance drain before deployment.",
    );
  }
  const warnings: string[] = [];
  const result = await upgrade({
    ...input,
    ...connection,
    version: release.version,
    releaseDigest: release.digest,
    vault,
    platformRoot: root,
    fromCheckout: release.source === "checkout",
    confirmPlan:
      interactive() && !input.json
        ? (runId) =>
            confirm(
              "Approve this saved plan for " + runId + "?",
              "Plan left pending. Maintenance is active. Revoke the deployment token and review the run with " +
                next(release, "upgrade", root) +
                " --resume",
            )
        : undefined,
    report,
    async prepare(beforeCore) {
      if (!input.resume) archive(root);
      // The core learns about the sign-in when it is deployed, so not later.
      if (beforeCore) bindings = await addAgentSignIn(config, token, report);
      await workers(bindings, token, "attached");
      return changes;
    },
    async refresh() {
      refresh(root, release, false);
    },
    async archive() {
      if (input.resume) refresh(root, release, false);
      verifyInstallation(root, release);
      return archive(root);
    },
    async deployCore(offline) {
      if (!offline) await drained();
      await deploy(bindings, token, release, "core");
      await workers(bindings, token, "attached");
      // Print it now, because the plan can still be declined after this.
      await probe(bindings, (message) => (input.json ? warnings.push(message) : report(message)));
    },
    async deployGateway(expected) {
      const manifest = await gatewayManifest(connection, expected);
      await drained();
      await deploy(bindings, token, release, "gateway", manifest);
      return expected;
    },
  });
  return {
    ...result,
    warnings: [...(result.warnings ?? []), ...warnings],
    message:
      result.phase === "online"
        ? "Revoke the deployment token at Cloudflare. Commit the reviewed module and release changes."
        : "Keep the updated directory. Revoke the temporary deployment token and use a fresh one to resume.",
  };
}

export async function platform(input: BootstrapOptions): Promise<CliStatus> {
  process.umask(0o077);
  const { step } = input;
  if (step === "check-login") {
    const login = await inspectLogin(
      cloudflare(await cloudToken(true, input.json)),
      input.account!,
      input.idp,
    );
    return {
      phase: "login-configured",
      desired: null,
      running: null,
      blockers: [],
      nextCommand: null,
      login,
      message:
        "Account " +
        login.account +
        " / " +
        describeLogin(login) +
        "\nTest owner sign-in in Zero Trust. Use init --idp " +
        login.idp +
        " for this provider.",
    };
  }
  const root = resolve(input.target);
  ensure(!/[\p{Cc}\p{Cf}]/u.test(root), "Choose a path without control characters.");
  const release = releaseIdentity();
  ensure(
    !existsSync(root + ".private"),
    "Found a legacy private directory. Use the original installer and preserve its receipts.",
  );
  if (step === "init") return initialize(root, release, input.flags ?? {}, input.json);
  ensure(
    lstatSync(root, { throwIfNoEntry: false })?.isDirectory(),
    "Use the generated platform directory.",
  );
  const config = readInstallation(root);
  if (config.workersDevAccount && input.account !== undefined)
    ensure(
      input.account === config.workersDevAccount,
      "Use the workers.dev account selected during init.",
    );
  if (step === "install") selectLogin(config, input);
  ensure(
    input.recoveryDir === undefined || config.recovery === "file",
    "Only --recovery file accepts --recovery-dir.",
  );
  if (step === "teardown-plan") {
    verifyInstallation(root, release);
    return {
      phase: "inventory",
      desired: release.version,
      running: null,
      nextCommand: null,
      blockers: [],
      changes: await teardownPlan(config, await cloudToken()),
    };
  }
  if (step === "upgrade") return upgradePlatform(root, config, release, input);
  ensure(
    step === "status" || step === "install" || step === "apply",
    "Use install, apply, status or upgrade with this directory.",
  );
  const locked = lockedRelease(root);
  const desired = locked.version;
  const url = "https://" + config.hostname;
  const resume = next(locked, "install", root);
  const base = { desired, running: null, blockers: [], nextCommand: resume };
  if (
    step === "status" &&
    (!config.cloud?.deployed || (!interactive() && !process.env.TERROIR_OWNER_TOKEN))
  ) {
    return {
      ...base,
      phase: config.cloud?.deployed ? "deployed" : config.cloud ? "provisioning" : "prepared",
      fingerprint: config.cloud?.fingerprint,
      digest: locked.digest,
      message: "Local configuration only. Use owner sign-in to check the live service.",
    };
  }
  if (step !== "status") verifyInstallation(root, release);
  const bytes = step === "status" ? new Uint8Array() : archive(root);
  let deployedNow = false;
  if (!config.cloud?.deployed) {
    ensure(
      step === "install" && !input.retry,
      "Run install to deploy before configuring the organization.",
    );
    const result = await installCloud(root, config, release, input, bytes);
    if (result) return result;
    deployedNow = true;
  } else if (input.dryRun) {
    return {
      ...base,
      phase: "deployed",
      files: uploadFiles(root),
      configurationDigest: digest(bytes),
      message: "Deployment already recorded. Sign in as owner to check the service.",
    };
  }
  ensure(
    config.cloud?.deployed && config.cloud.fingerprint,
    "Incomplete deployment. Resume install before owner sign-in.",
  );
  const handoff =
    "Revoke temporary Cloudflare and vault credentials at their issuers. Keep this updated directory and resume install as the owner.";
  if (
    input.deployOnly ||
    (step === "install" && !interactive() && !process.env.TERROIR_OWNER_TOKEN)
  )
    return {
      ...base,
      phase: "deployed",
      url,
      fingerprint: config.cloud.fingerprint,
      message: handoff,
    };
  if (deployedNow && interactive())
    await confirm("Revoke temporary Cloudflare and vault credentials. Ready for owner sign-in?");
  const owner = await ownerConnection(url);
  const result = await runOrganization(owner, config.id, bytes, step, {
    fingerprint: config.cloud.fingerprint,
    retry: input.retry,
    reason: input.reason,
  });
  if (step === "status" && result.phase === "managed") {
    const workspaceId = await installedWorkspace(owner, config.id, config.cloud.fingerprint);
    const status = await client({ ...owner, workspaceId }).status();
    if (status.upgrade)
      return {
        ...result,
        phase: status.upgrade.phase,
        desired: status.upgrade.release,
        running: status.running,
        upgradeId: status.upgrade.id,
        runId: status.upgrade.runId ?? undefined,
        nextCommand:
          next({ ...locked, version: status.upgrade.release }, "upgrade", root) + " --resume",
      };
    result.running = status.running;
  }
  return {
    ...result,
    desired,
    configurationDigest: step === "status" ? undefined : digest(bytes),
    nextCommand: step === "install" && result.phase !== "managed" ? resume : result.nextCommand,
  };
}
