import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { openObjectKey, publicKeyForSeed, sha256Hex } from "@terroir/crypto";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, unlink } from "node:fs/promises";
import { parseArgs } from "node:util";

const usage =
  "pull-state --account-id ID --bucket NAME --workspace-id ID --version-id ID --sha256 HEX --pq-seed-file FILE --out FILE --writers-fenced";
const version = /^sv-[a-zA-Z0-9_-]+$/;
const digest = /^[0-9a-f]{64}$/;
const decoder = new TextDecoder("utf-8", { fatal: true });
const maxMetadata = 8192;
// A rollback can replace a one-digit serial with a safe integer of up to 16 digits.
const maxState = 95 * 1024 * 1024 + 16;

class RecoveryError extends Error {}

interface Proof {
  workspace: string;
  id: string;
  sha256: string;
}

interface Marker {
  schema: number;
  id: string;
  workspaceId: string;
  sha256: string;
  receiptId: string | null;
  previousId: string | null;
  sequence: number;
  serial: number;
  lineage: string;
  md5: string;
  key: string;
}

async function readSeed(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 46 || info.mode & 0o077) {
      throw new RecoveryError("Use a private seed file with permissions 0600 or 0400.");
    }
    const seed = (await file.readFile("utf8")).trimEnd();
    publicKeyForSeed(seed);
    return seed;
  } finally {
    await file.close();
  }
}

// Publish only complete, verified bytes. link() fails if any file (including a
// symlink) already occupies the destination, even if created during recovery.
async function save(path: string, bytes: Uint8Array) {
  const temp = path + "." + randomUUID() + ".tmp";
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await link(temp, path);
  } finally {
    await unlink(temp);
  }
}

async function inventory(client: S3Client, bucket: string, workspace: string) {
  const prefix = `state/${workspace}/`;
  const keys = new Set<string>();
  let token: string | undefined;
  do {
    const page = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
    );
    for (const { Key } of page.Contents ?? []) {
      if (!Key?.startsWith(prefix) || keys.has(Key))
        throw new RecoveryError("Inconsistent object listing.");
      keys.add(Key);
    }
    if (page.IsTruncated && (!page.NextContinuationToken || page.NextContinuationToken === token)) {
      throw new RecoveryError("Incomplete object listing.");
    }
    token = page.NextContinuationToken;
  } while (token);
  const candidates = new Set<string>();
  const receipts = new Set<string>();
  let history = 0;
  for (const key of keys) {
    const [id, file, ...extra] = key.slice(prefix.length).split("/");
    if (id === "receipts") receipts.add(key.replace(/\.pqkey\.json$/, ""));
    if (id === "history") {
      const n = /^(\d+)\.json(?:\.pqkey\.json)?$/.exec(file);
      if (!n) throw new RecoveryError("Unexpected history path.");
      history = Math.max(history, Number(n[1]));
    }
    if (!/^(terraform\.tfstate|(?:metadata|commit|abort)\.json)(\.pqkey\.json)?$/.test(file))
      continue;
    if (!version.test(id) || extra.length) throw new RecoveryError("Unexpected state path.");
    candidates.add(id);
  }

  const ids = new Set<string>();
  const aborted = new Map<string, boolean>();
  const staged = new Set<string>();
  for (const id of candidates) {
    const base = prefix + id + "/";
    const body = (name: string) => keys.has(base + name);
    const envelope = (name: string) => keys.has(base + name + ".pqkey.json");
    const present = (name: string) => body(name) || envelope(name);
    const complete = (name: string) => body(name) && envelope(name);
    if (present("abort.json")) {
      if (
        !complete("abort.json") ||
        present("commit.json") ||
        present("metadata.json") ||
        (body("terraform.tfstate") && !envelope("terraform.tfstate"))
      ) {
        throw new RecoveryError(
          "Incomplete or conflicting abort record. Reconcile the outbox before recovery.",
        );
      }
      aborted.set(id, envelope("terraform.tfstate"));
    } else if (present("commit.json")) {
      if (!complete("commit.json") || !complete("terraform.tfstate"))
        throw new RecoveryError(
          "Incomplete committed version. Reconcile the outbox before recovery.",
        );
      ids.add(id);
    } else {
      if (!complete("metadata.json"))
        throw new RecoveryError("Missing upload outcome. Reconcile the outbox before recovery.");
      staged.add(id);
    }
  }
  if (history > ids.size)
    throw new RecoveryError(
      "A history entry has no commit marker. Reconcile the outbox before recovery.",
    );
  return { ids, aborted, staged, receipts };
}

export async function recover(
  client: S3Client,
  bucket: string,
  proof: Proof,
  seedPath: string,
  out: string,
) {
  const seed = await readSeed(seedPath);
  async function get(key: string, max: number, ssecKey?: Uint8Array) {
    const response = await client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ...(ssecKey
          ? {
              SSECustomerAlgorithm: "AES256",
              SSECustomerKey: Buffer.from(ssecKey).toString("base64"),
            }
          : {}),
      }),
    );
    if (!response.Body || response.ContentLength === undefined || response.ContentLength > max) {
      throw new RecoveryError("Invalid object length.");
    }
    return response.Body.transformToByteArray();
  }

  async function unwrap(key: string) {
    const sidecar = decoder.decode(await get(key + ".pqkey.json", maxMetadata));
    return openObjectKey(seed, { bucket, key, mode: "sse-c" }, sidecar);
  }

  async function read(key: string, max: number) {
    const { ssecKey, sha256, size } = await unwrap(key);
    try {
      if (size > max) throw new RecoveryError("Object exceeds the recovery limit.");
      const bytes = await get(key, size, ssecKey);
      if (bytes.length !== size || sha256Hex(bytes) !== sha256)
        throw new RecoveryError("Object integrity check failed.");
      return bytes;
    } finally {
      ssecKey.fill(0);
    }
  }

  const { ids, aborted, staged, receipts } = await inventory(client, bucket, proof.workspace);
  // A crashed writer can leave only a key envelope. Require the workspace's
  // authenticated, terminal decision even if the body never arrived.
  for (const [candidate, hasEnvelope] of aborted) {
    const prefix = `state/${proof.workspace}/${candidate}/`;
    const marker = JSON.parse(decoder.decode(await read(prefix + "abort.json", maxMetadata)));
    const key = prefix + "terraform.tfstate";
    if (
      marker.schema !== 1 ||
      marker.workspaceId !== proof.workspace ||
      marker.id !== candidate ||
      marker.key !== key ||
      typeof marker.sha256 !== "string" ||
      !digest.test(marker.sha256)
    ) {
      throw new RecoveryError("Invalid abort record.");
    }
    if (hasEnvelope) {
      const { ssecKey, sha256 } = await unwrap(key);
      ssecKey.fill(0);
      if (sha256 !== marker.sha256)
        throw new RecoveryError("Abort record does not match the reserved object.");
    }
  }
  for (const candidate of staged) {
    // The outbox may have committed locally before it could write a marker.
    // Only an authenticated refusal proves the staged write was rejected.
    const prefix = `state/${proof.workspace}/${candidate}/`;
    const info = JSON.parse(decoder.decode(await read(prefix + "metadata.json", 65536)));
    if (
      info.workspaceId !== proof.workspace ||
      info.id !== candidate ||
      typeof info.failure !== "string" ||
      !info.failure
    ) {
      throw new RecoveryError("Unresolved state candidate. Reconcile the outbox before recovery.");
    }
  }
  // Every committed version must belong to the single chain ending at the
  // externally proven head. Unmarked uploads do not establish commitment.
  let id: string | null = proof.id;
  let head: Marker | undefined;
  while (id !== null) {
    if (!ids.delete(id)) throw new RecoveryError("Missing or repeated commit marker.");
    const prefix = `state/${proof.workspace}/${id}/`;
    const marker: Marker = JSON.parse(
      decoder.decode(await read(prefix + "commit.json", maxMetadata)),
    );
    if (
      marker.schema !== 1 ||
      marker.workspaceId !== proof.workspace ||
      marker.id !== id ||
      marker.key !== prefix + "terraform.tfstate" ||
      marker.sequence !== ids.size + 1 ||
      typeof marker.lineage !== "string" ||
      !Number.isSafeInteger(marker.serial) ||
      marker.serial < 0 ||
      !digest.test(marker.sha256) ||
      !/^[0-9a-f]{32}$/.test(marker.md5) ||
      (marker.previousId !== null && !version.test(marker.previousId))
    ) {
      throw new RecoveryError("Invalid or conflicting commit history.");
    }
    if (marker.receiptId !== null) {
      const path = `state/${proof.workspace}/receipts/${marker.receiptId}/${marker.sha256}.json`;
      if (!receipts.delete(path)) throw new RecoveryError("Missing checkpoint receipt.");
      const receipt = JSON.parse(decoder.decode(await read(path, 65536)));
      if (
        receipt.id !== id ||
        receipt.workspaceId !== proof.workspace ||
        receipt.receiptId !== marker.receiptId ||
        receipt.sequence !== marker.sequence ||
        receipt.sha256 !== marker.sha256 ||
        receipt.failure !== null
      ) {
        throw new RecoveryError("Conflicting checkpoint receipt.");
      }
    }
    head ??= marker;
    id = marker.previousId;
  }
  if (ids.size || receipts.size || !head || head.sha256 !== proof.sha256)
    throw new RecoveryError("The proven head does not match the complete marker history.");
  const bytes = await read(head.key, maxState);
  try {
    const state = JSON.parse(decoder.decode(bytes));
    if (
      sha256Hex(bytes) !== head.sha256 ||
      createHash("md5").update(bytes).digest("hex") !== head.md5 ||
      state.version !== 4 ||
      state.lineage !== head.lineage ||
      state.serial !== head.serial
    )
      throw new RecoveryError("Recovered state does not match its receipt.");
    await save(out, bytes);
  } finally {
    bytes.fill(0);
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "account-id": { type: "string" },
      bucket: { type: "string" },
      "workspace-id": { type: "string" },
      "version-id": { type: "string" },
      sha256: { type: "string" },
      "pq-seed-file": { type: "string" },
      out: { type: "string" },
      "writers-fenced": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const {
    "account-id": account,
    bucket,
    "workspace-id": workspace,
    "version-id": id,
    sha256,
    "pq-seed-file": seedPath,
    out,
  } = values;
  if (
    positionals.length !== 1 ||
    positionals[0] !== "pull-state" ||
    !values["writers-fenced"] ||
    !account ||
    !/^[a-f0-9]{32}$/.test(account) ||
    !bucket ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    !workspace ||
    !/^ws-[a-zA-Z0-9_-]+$/.test(workspace) ||
    !id ||
    !version.test(id) ||
    !sha256 ||
    !digest.test(sha256) ||
    !out ||
    !seedPath
  )
    throw new RecoveryError(usage);
  const {
    R2_ACCESS_KEY_ID: accessKeyId,
    R2_SECRET_ACCESS_KEY: secretAccessKey,
    R2_SESSION_TOKEN: sessionToken,
  } = process.env;
  if (!accessKeyId || !secretAccessKey) throw new RecoveryError("Set read-only R2 S3 credentials.");
  const client = new S3Client({
    region: "auto",
    forcePathStyle: true,
    endpoint: `https://${account}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey, sessionToken },
    maxAttempts: 3,
    requestHandler: {
      connectionTimeout: 10000,
      requestTimeout: 60000,
      throwOnRequestTimeout: true,
    },
  });
  try {
    await recover(client, bucket, { workspace, id, sha256 }, seedPath, out);
    console.log("Wrote verified state to a new private file. Keep writers fenced during repair.");
  } finally {
    client.destroy();
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(
      error instanceof RecoveryError
        ? error.message
        : "Recovery failed. Check arguments, escrow seed, R2 read access, object integrity and unused output path.",
    );
    process.exitCode = 1;
  });
}
