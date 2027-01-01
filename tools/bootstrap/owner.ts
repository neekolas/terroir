import { setTimeout as sleep } from "node:timers/promises";
import type { CliStatus } from "../../apps/cli/src/cli-types.ts";
import { type Owner, interactiveOwner, openBrowser } from "./owner-login.ts";
import { Halt } from "./probes.ts";
import { client, digest, ensure, signed } from "./upgrade-api.ts";

export { ownerConnection } from "./owner-login.ts";

type Installation = {
  installationId: string;
  fingerprint: string;
  workspaceId: string | null;
  configurationId: string | null;
  configDigest: string | null;
  runId: string | null;
  verifyRunId: string | null;
  verified: boolean;
};
type Resource = {
  id: string;
  attributes: Record<string, unknown> & { status: string };
  relationships?: Record<string, { data: { id: string } | null }>;
};
type Options = { fingerprint?: string; retry?: string; reason?: string };

const endpoint = "/api/v1/admin/install";
const runIdPattern = /^run-[A-Za-z0-9]+$/;

async function api<T>(owner: Owner, path: string, body?: unknown): Promise<T> {
  const response = await owner
    .request(path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "Content-Type": path === endpoint ? "application/json" : "application/vnd.api+json",
      },
      body: JSON.stringify(body),
    })
    .catch(() => null);
  ensure(response, "Connection lost. Inspect status before trying another operation.");
  ensure(
    response.status !== 401 && response.status !== 403,
    "Sign in again as the current organization owner.",
  );
  ensure(
    response.ok,
    "Owner operation failed. Inspect the installation and current run before continuing. HTTP " +
      response.status,
  );
  return response.json<T>().catch(() => {
    throw new Halt("Invalid owner API response. Check the hostname and Access configuration.");
  });
}

async function readInstallation(
  owner: Owner,
  installationId: string,
  fingerprint?: string,
  change?: Record<string, string>,
) {
  const data = await api<Installation>(owner, endpoint, change && { ...change, installationId });
  ensure(
    data?.installationId === installationId &&
      /^[a-f0-9]{64}$/.test(data.fingerprint) &&
      (fingerprint === undefined || data.fingerprint === fingerprint),
    "Wrong installation or recovery key. Check the hostname and key fingerprint.",
  );
  ensure(
    typeof data.verified === "boolean" &&
      (data.workspaceId === null || /^ws-[\w-]+$/.test(data.workspaceId)) &&
      (data.runId === null || runIdPattern.test(data.runId)) &&
      (data.verifyRunId === null || runIdPattern.test(data.verifyRunId)) &&
      (!data.runId || (data.configurationId && /^cv-[\w-]+$/.test(data.configurationId))) &&
      (!data.verified || (data.workspaceId && data.runId && data.verifyRunId)),
    "Unexpected installation metadata. Inspect status before continuing.",
  );
  return data;
}

export async function installedWorkspace(
  owner: Owner,
  installationId: string,
  fingerprint?: string,
) {
  const installation = await readInstallation(owner, installationId, fingerprint);
  ensure(
    installation.verified && installation.workspaceId,
    "Finish installation before continuing.",
  );
  return installation.workspaceId;
}

async function upload(owner: Owner, workspaceId: string, archive: Uint8Array) {
  const { data } = await api<{ data: Resource }>(
    owner,
    "/api/v2/workspaces/" + workspaceId + "/configuration-versions",
    {
      data: {
        type: "configuration-versions",
        attributes: { "auto-queue-runs": false, speculative: false, provisional: false },
      },
    },
  );
  ensure(
    /^cv-[\w-]+$/.test(data?.id) &&
      data.attributes?.status === "pending" &&
      data.attributes["auto-queue-runs"] === false &&
      data.attributes.speculative === false &&
      data.attributes.provisional === false,
    "Expected a new bootstrap configuration without automatic execution.",
  );
  const response = await signed(
    owner.origin,
    data.attributes["upload-url"],
    "/configuration-versions/" + data.id + "/upload",
    archive,
  );
  await response.body?.cancel();
  return data.id;
}

function result(phase: string, message: string, runId?: string, blocker?: string): CliStatus {
  return {
    phase,
    message,
    runId,
    desired: null,
    running: null,
    nextCommand: null,
    blockers: blocker ? [blocker] : [],
  };
}

const runUrl = (owner: Owner, ws: string, runId: string) =>
  owner.origin + "/workspaces/" + ws + "/runs/" + runId;

async function waitForRun(
  owner: Owner,
  workspaceId: string,
  configurationId: string,
  runId: string,
  mode: "install" | "apply" | "verify",
) {
  const url = runUrl(owner, workspaceId, runId);
  const interactive = interactiveOwner();
  const installation = mode !== "apply";
  const wait = installation
    ? "Run install again to continue."
    : "Check the existing run in Terroir.";
  const deadline = Date.now() + 20 * 60_000;
  let opened = false;
  if (interactive)
    console.error(
      mode === "verify" ? "Checking for unexpected changes…" : "Preparing a remote plan…",
    );
  do {
    const { data: run } = await api<{ data: Resource }>(owner, "/api/v2/runs/" + runId);
    const attrs = run?.attributes;
    ensure(
      run?.id === runId &&
        run.relationships?.workspace?.data?.id === workspaceId &&
        run.relationships["configuration-version"]?.data?.id === configurationId &&
        attrs?.["auto-apply"] === false &&
        attrs["is-destroy"] === false &&
        attrs["plan-only"] === false,
      "Run does not match this workspace and configuration.",
    );
    switch (attrs.status) {
      case "planned":
        if (mode === "verify")
          return result(
            "drift",
            url,
            runId,
            "Unexpected changes after installation. Inspect the plan and discard it before repair.",
          );
        if (!interactive)
          return result(
            "approval",
            url,
            runId,
            "An organization owner must review and approve this plan in Terroir. " + wait,
          );
        if (!opened) {
          console.error("Review the plan in Terroir and approve it as the organization owner.");
          openBrowser(url);
          opened = true;
        }
        break;
      case "applied":
        ensure(
          mode !== "verify",
          "The verification run was applied. Inspect the changes before continuing.",
        );
        if (await client({ ...owner, workspaceId }).published()) return;
        break;
      case "planned_and_finished":
        ensure(
          mode !== "install" && attrs["has-changes"] === false,
          "Expected a completed apply followed by a clean verification plan. Inspect " + url,
        );
        if (await client({ ...owner, workspaceId }).published()) return;
        break;
      case "confirmed":
      case "applying":
        ensure(mode !== "verify", "An unexpected verification apply was started. Inspect " + url);
        break;
      case "pending":
      case "planning":
        break;
      default:
        return result(
          "stopped",
          url,
          runId,
          "The run stopped. Inspect its outcome and reconcile any pending recovery before retrying.",
        );
    }
    await sleep(2500);
  } while (Date.now() < deadline);
  return result("waiting", url, runId, "Still waiting for the run and state publication. " + wait);
}

export async function submitOrganization(owner: Owner, workspaceId: string, archive: Uint8Array) {
  const cv = await upload(owner, workspaceId, archive);
  const { data } = await api<{ data: Resource }>(owner, "/api/v2/runs", {
    data: {
      type: "runs",
      attributes: { "auto-apply": false, message: "Configure organization" },
      relationships: {
        workspace: { data: { type: "workspaces", id: workspaceId } },
        "configuration-version": { data: { type: "configuration-versions", id: cv } },
      },
    },
  });
  ensure(runIdPattern.test(data?.id), "Check the run queue before submitting another change.");
  return { cv, data };
}

async function apply(owner: Owner, workspaceId: string, archive: Uint8Array) {
  const { cv, data } = await submitOrganization(owner, workspaceId, archive);
  return (
    (await waitForRun(owner, workspaceId, cv, data.id, "apply")) ??
    result("complete", runUrl(owner, workspaceId, data.id), data.id)
  );
}

export async function runOrganization(
  owner: Owner,
  installationId: string,
  archive: Uint8Array,
  action: "install" | "apply" | "status",
  options: Options = {},
): Promise<CliStatus> {
  const { retry, reason } = options;
  let state = await readInstallation(owner, installationId, options.fingerprint);
  const change = async (fields: Record<string, string>) => {
    const updated = await readInstallation(owner, installationId, state.fingerprint, fields);
    ensure(
      !state.workspaceId || updated.workspaceId === state.workspaceId,
      "The bootstrap workspace changed. Check the installation.",
    );
    return updated;
  };
  if (action === "status") {
    const runId = state.verifyRunId ?? state.runId;
    const url = runId && state.workspaceId ? runUrl(owner, state.workspaceId, runId) : owner.origin;
    return {
      ...result(
        state.verified ? "managed" : runId ? "installing" : "deployed",
        state.verified ? owner.origin : url,
        runId ?? undefined,
      ),
      fingerprint: state.fingerprint,
    };
  }
  if (state.verified) {
    ensure(!retry, "This installation is complete. A retry is not available.");
    if (action === "install") return result("managed", "Already installed at " + owner.origin);
    return apply(owner, state.workspaceId!, archive);
  }
  ensure(action === "install", "Finish installation before applying organization changes.");
  const configDigest = digest(archive);
  if (!state.workspaceId) state = await change({ action: "prepare" });
  const ws = state.workspaceId;
  ensure(ws, "Could not prepare the reserved bootstrap workspace.");
  if (retry) {
    ensure(
      reason && reason.trim() && retry === (state.verifyRunId ?? state.runId),
      "An explicit retry needs the current failed run ID and a reason.",
    );
    state = await change({
      action: "retry",
      expectedRunId: retry,
      reason,
      configDigest,
      configurationId: await upload(owner, ws, archive),
    });
  } else if (!state.verifyRunId) {
    ensure(
      !state.runId || state.configDigest === configDigest,
      "The initial configuration changed. Restore the same files before resuming.",
    );
    // A lost queue response can leave a pinned ID before the run exists.
    // Reuse the server's reservation. Never replay an approval.
    state = await change({
      action: "run",
      configDigest,
      ...(state.runId ? {} : { configurationId: await upload(owner, ws, archive) }),
    });
  }
  const { runId, configurationId } = state;
  ensure(
    runId && configurationId && state.configDigest === configDigest,
    "Installation configuration mismatch. Inspect the original run before continuing.",
  );
  if (!state.verifyRunId) {
    const pending = await waitForRun(owner, ws, configurationId, runId, "install");
    if (pending) return pending;
  }
  state = await change({ action: "verify" });
  ensure(
    state.runId === runId &&
      state.configurationId === configurationId &&
      state.verifyRunId &&
      state.verifyRunId !== runId,
    "Unexpected verification run. Inspect installation status.",
  );
  const pending = await waitForRun(owner, ws, configurationId, state.verifyRunId, "verify");
  if (pending) return pending;
  const done = await change({ action: "complete" });
  ensure(
    done.verified && done.verifyRunId === state.verifyRunId && done.runId === runId,
    "Could not confirm installation.",
  );
  return {
    ...result(
      "managed",
      "Installed at " + owner.origin + ". Manage your organization in platform-bootstrap.",
      runId,
    ),
    fingerprint: done.fingerprint,
  };
}
