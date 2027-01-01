import { createHash, randomUUID } from "node:crypto";
import {
  MigrationError,
  type Api,
  type Progress,
  type Resource,
  type Target,
  type Workspace,
} from "./model.ts";

const stages = [
  "locking-source",
  "locking-target",
  "reserving",
  "uploading",
  "verifying",
  "unlocking",
  "verified",
] as const;

export interface Receipt extends Progress {
  stage: (typeof stages)[number];
  scope: string;
  lockId: string;
  ownerId: string;
  targetId: string;
  sourceStateId: string | null;
  targetStateId?: string;
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new MigrationError(message);
}

function sha256(data: Uint8Array | string) {
  return createHash("sha256").update(data).digest("hex");
}

function snapshot(raw: Uint8Array, head: Resource, workspace: Workspace) {
  // Inspect the metadata only. Re-encoding JSON could round Terraform numbers.
  const state = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  const { serial, lineage } = state ?? {};
  const md5 = createHash("md5").update(raw).digest("hex");
  const digest = sha256(raw);
  const a = head.attributes;
  check(
    state?.version === 4 &&
      Number.isSafeInteger(serial) &&
      serial >= 0 &&
      typeof lineage === "string" &&
      lineage.length &&
      lineage.length <= 256,
    "Expected Terraform v4 state with a lineage and serial.",
  );
  check(
    a.serial === serial &&
      (workspace.serial === undefined || workspace.serial === serial) &&
      (a.lineage == null || a.lineage === lineage) &&
      (a.md5 == null || a.md5 === md5) &&
      (a.sha256 == null || a.sha256 === digest) &&
      (a.size == null || a.size === raw.length),
    "The downloaded source state differs from its metadata.",
  );
  return { serial, lineage, md5, sha256: digest, bytes: raw.length };
}

async function download(api: Api, state: Resource, limit: number) {
  const url = state.attributes["hosted-state-download-url"];
  check(typeof url === "string" && url, "Raw state download is unavailable.");
  const raw = await api.download(url, limit);
  check(raw.length > 0 && raw.length <= limit, "State is empty or exceeds the transfer limit.");
  return raw;
}

function path(ws: Target) {
  check(/^ws-[\w-]+$/.test(ws.id), "Invalid workspace ID.");
  return "/workspaces/" + ws.id;
}

async function inspect(api: Api, ws: Target, version: string, reason: string) {
  const resource = await api.get(path(ws));
  check(
    resource?.id === ws.id &&
      resource.type === "workspaces" &&
      resource.attributes.name === ws.name &&
      resource.attributes["terraform-version"] === version &&
      resource.relationships?.organization?.data?.id === api.endpoint.org,
    "Workspace identity or Terraform version changed. Review the migration again.",
  );
  const a = resource.attributes;
  const permission = a.permissions as Record<string, unknown> | undefined;
  check(
    permission?.["can-read-state-versions"] === true && permission["can-read-run"] !== false,
    "State and run read permission is required.",
  );
  check(
    a.locked === false ||
      (a.locked === true && (a["locked-reason"] ?? a["lock-reason"]) === reason),
    "A different or unverifiable lock protects the workspace.",
  );
  const head = await api.get(path(ws) + "/current-state-version");
  // Both HCP and Enterprise may hide inaccessible state behind a 404.
  const ref = resource.relationships["current-state-version"]?.data;
  check(
    head
      ? head.type === "state-versions" &&
          ref?.id === head.id &&
          head.attributes.status === "finalized" &&
          head.attributes.intermediate !== true &&
          (!head.relationships?.workspace || head.relationships.workspace.data?.id === ws.id)
      : ref === null && !a["resource-count"],
    "Current state is unavailable, incomplete or inconsistent.",
  );
  return {
    locked: a.locked,
    head,
    attributes: a,
    project: resource.relationships?.project?.data?.id,
  };
}

export async function transfer(
  source: Api,
  destination: Api,
  workspace: Workspace,
  target: Target,
  receipt: Receipt | undefined,
  save: (r: Receipt) => void,
  maxBytes: number,
): Promise<Receipt> {
  try {
    check(
      !workspace.blockers.length &&
        target.name.toLowerCase() !== "platform-bootstrap" &&
        source.endpoint.origin !== destination.endpoint.origin &&
        Number.isSafeInteger(maxBytes) &&
        maxBytes > 0,
      "Resolve the migration blockers before transferring state.",
    );
    const scope = sha256(
      JSON.stringify([
        source.endpoint.origin,
        source.endpoint.org,
        workspace.id,
        workspace.name,
        workspace.projectId,
        workspace.sourceVersion,
        workspace.version,
        workspace.mode,
        workspace.directory,
        workspace.stateId,
        destination.endpoint.origin,
        destination.endpoint.org,
        target.id,
        target.name,
      ]),
    );
    // Only remember the public token identifier. Another login by the same
    // owner cannot release this lock or reuse the pending upload.
    const ownerId = sha256(destination.endpoint.token.split(".")[0]);
    let r: Receipt = receipt ?? {
      stage: "locking-source",
      id: workspace.id,
      scope,
      lockId: randomUUID(),
      ownerId,
      targetId: target.id,
      sourceStateId: workspace.stateId,
    };
    check(
      r.id === workspace.id &&
        r.targetId === target.id &&
        r.scope === scope &&
        r.sourceStateId === workspace.stateId &&
        /^[a-f0-9-]{36}$/.test(r.lockId) &&
        stages.includes(r.stage) &&
        (r.targetStateId === undefined ||
          (workspace.stateId && /^sv-[\w-]+$/.test(r.targetStateId))),
      "The migration receipt does not match this transfer.",
    );
    const reason = "Terroir migration " + r.lockId;
    check(
      r.stage === "verified" || r.ownerId === ownerId,
      "Resume with the original Terroir owner token for this lock.",
    );
    function persist(stage: Receipt["stage"], evidence: Partial<Receipt> = {}) {
      r = { ...r, ...evidence, stage };
      save(r);
    }
    async function readSource() {
      const side = await inspect(
        source,
        workspace,
        workspace.sourceVersion ?? workspace.version,
        reason,
      );
      check(
        side.project === workspace.projectId &&
          (side.attributes["working-directory"] ?? "") === workspace.directory,
        "Source project or working directory changed. Review the migration again.",
      );
      check(
        (side.head?.id ?? null) === workspace.stateId,
        "Source state changed. Refresh unstarted states or reconcile the existing transfer.",
      );
      check(side.locked || r.stage === "locking-source", "The source lock was lost.");
      return side;
    }
    async function readTarget() {
      const side = await inspect(destination, target, workspace.version, reason);
      const a = side.attributes;
      check(
        a["iac-managed"] === true &&
          a["execution-mode"] === workspace.mode &&
          (a["working-directory"] ?? "") === workspace.directory &&
          a["auto-apply"] === false &&
          a["global-remote-state"] === false &&
          a["project-remote-state"] === false,
        "Destination settings differ from the reviewed Terraform configuration.",
      );
      const base = path(target);
      const [history, staged, runs] = await Promise.all([
        destination.list(base + "/state-versions"),
        destination.list(base + "/staged-states"),
        destination.list(base + "/runs"),
      ]);
      check(
        side.head
          ? side.head.id === r.targetStateId &&
              history.length === 1 &&
              history[0].id === side.head.id
          : history.length === 0,
        "Destination state conflicts with this transfer.",
      );
      check(!staged.length && !runs.length, "Destination has staged state or run history.");
      check(
        side.locked ||
          ["locking-source", "locking-target", "unlocking", "verified"].includes(r.stage),
        "The destination lock was lost.",
      );
      return side;
    }
    const from = path(workspace);
    const to = path(target);
    // A lock alone cannot rule out queued runs or saved plans.
    async function idle() {
      check(
        !(await source.list(from + "/runs?filter[status_group]=non_final")).length,
        "Finish or discard pending source runs before migrating.",
      );
    }
    let [origin, dest] = await Promise.all([readSource(), readTarget(), idle()]);
    if (r.stage === "locking-source") {
      if (!origin.locked) {
        persist("locking-source");
        await source.post(from + "/actions/lock", { reason });
      }
      persist("locking-target");
      origin = await readSource();
    }
    if (r.stage === "locking-target") {
      if (!dest.locked) {
        await destination.post(to + "/actions/lock", { reason });
      }
      persist("reserving");
      dest = await readTarget();
    }
    if (origin.head) {
      const raw = await download(source, origin.head, maxBytes);
      const { sha256: digest, bytes, ...metadata } = snapshot(raw, origin.head, workspace);
      check(
        (!r.sha256 && r.stage === "reserving") || (r.sha256 === digest && r.bytes === bytes),
        "The source bytes changed since the previous attempt.",
      );
      if (!dest.head) {
        check(
          r.stage === "reserving" || r.stage === "uploading",
          "Previously written destination state is missing.",
        );
        await readSource();
        await idle();
        // A lost POST can repeat the same declaration under the same lock.
        // After a PUT, retry only the recorded ticket or verify its exact head.
        let ticket: Resource | null;
        if (r.stage === "uploading") {
          check(r.targetStateId, "Missing upload receipt.");
          ticket = await destination.get("/state-versions/" + r.targetStateId);
          check(
            ticket?.id === r.targetStateId,
            "The upload expired. Check destination history and locks.",
          );
        } else {
          persist("reserving", { sha256: digest, bytes });
          ticket = await destination.post(to + "/state-versions", {
            data: { type: "state-versions", attributes: { ...metadata, force: false } },
          });
        }
        check(
          ticket?.type === "state-versions" &&
            /^sv-[\w-]+$/.test(ticket.id) &&
            ticket.attributes.status === "pending",
          "The destination did not reserve the upload.",
        );
        const url = ticket.attributes["hosted-state-upload-url"];
        check(typeof url === "string" && url, "The signed state upload is unavailable.");
        persist("uploading", { targetStateId: ticket.id });
        await destination.upload(url, raw);
        persist("verifying");
        dest = await inspect(destination, target, workspace.version, reason);
      }
      const a = dest.head?.attributes;
      check(
        dest.head &&
          dest.head.id === r.targetStateId &&
          a &&
          a["is-current"] === true &&
          a["marker-pending"] === false &&
          a.serial === metadata.serial &&
          a.lineage === metadata.lineage &&
          a.sha256 === digest &&
          sha256(await download(destination, dest.head, maxBytes)) === digest,
        "Destination state verification failed. Keep the workspaces locked.",
      );
    }
    await idle();
    await readSource();
    dest = await readTarget();
    check((dest.head?.id ?? null) === (r.targetStateId ?? null), "Destination state changed.");
    if (dest.locked) {
      check(r.stage !== "verified", "The destination was locked again after migration.");
      persist("unlocking");
      await destination.post(to + "/actions/unlock");
      const final = await inspect(destination, target, workspace.version, reason);
      check(
        !final.locked && final.head?.id === r.targetStateId,
        "The destination lock or state changed while releasing it.",
      );
    }
    // The source remains locked until the operator completes cutover.
    persist("verified");
    return r;
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    // JSON parser errors and transport diagnostics may include secrets.
    throw new MigrationError(
      "Transfer interrupted. Check the workspace locks and resume with the same credentials.",
    );
  }
}
