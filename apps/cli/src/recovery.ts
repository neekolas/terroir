import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { openObjectKey, publicKeyForSeed, sha256Hex } from "../../../packages/crypto/src/index.ts";
import { createHash, randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { link, open, unlink } from "node:fs/promises";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { getManyValues, none } from "stream-chain/core";
import { jsonParser, type TokenSource } from "stream-json/core/parser.js";

const usage =
  "pull-state --workspace-id ID --version-id ID --sha256 HEX --writers-fenced [--max-body-bytes BYTES] (--installation DIR --destination-helper PATH [--recovery-file PATH] | --account-id ID --bucket NAME --pq-seed-file FILE --out FILE)";
const version = /^sv-[a-zA-Z0-9_-]+$/;
const digest = /^[0-9a-f]{64}$/;
const decoder = new TextDecoder("utf-8", { fatal: true });
const maxMetadata = 8192;
// Match StateScan for decoded keys and numbers in UTF-16 code units.
const maxPackedLength = 24_576;
const stateFields = new Set([
  "version",
  "serial",
  "lineage",
  "terraform_version",
  "resources",
  "outputs",
]);
const defaultMaxBody = 95 * 1024 * 1024;
// A rollback can replace a one-digit serial with a safe integer of up to 16 digits.
const serialGrowth = 16;

export class RecoveryError extends Error {}
export class RecoveryUsageError extends RecoveryError {}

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

// Parse every token, retaining only known top-level fields. A single provider
// string can be larger than the local heap. Match the writer's grammar limits.
async function* verifiedState(body: AsyncIterable<Uint8Array>, head: Marker) {
  const sha = createHash("sha256");
  const md5 = createHash("md5");
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  // The parser accepts the end sentinel even though TokenSource only names strings.
  const parse = jsonParser({
    streamKeys: false,
    packStrings: false,
    streamNumbers: false,
    maxDepth: 128,
    maxPackedLength,
  }) as (text: string | typeof none) => ReturnType<TokenSource>;
  const seen = new Set<string>();
  let field = "";
  let depth = 0;
  let matched = 0;
  function mismatch(): never {
    throw new RecoveryError("Recovered state does not match its receipt.");
  }
  function feed(text: string | typeof none) {
    const tokens = parse(text);
    if (tokens === none) return;
    for (const t of getManyValues(tokens)) {
      if ((t.name === "keyValue" || t.name === "numberValue") && t.value.length > maxPackedLength)
        mismatch();
      const level = depth;
      if (t.name === "startObject" || t.name === "startArray") depth++;
      if (t.name === "endObject" || t.name === "endArray") depth--;
      if (level === 0 && t.name !== "startObject") mismatch();
      if (level !== 1 || t.name === "endObject") continue;
      if (t.name === "keyValue") {
        field = t.value;
        if (seen.has(field)) mismatch();
        if (stateFields.has(field)) seen.add(field);
        continue;
      }
      if (field === "lineage") {
        if (t.name === "startString") continue;
        if (t.name === "stringChunk") {
          if (!head.lineage.startsWith(t.value, matched)) mismatch();
          matched += t.value.length;
          continue;
        }
        if (t.name !== "endString" || matched !== head.lineage.length) mismatch();
      } else if (field === "version" || field === "serial") {
        if (t.name !== "numberValue" || t.value !== String(field === "version" ? 4 : head.serial))
          mismatch();
      }
    }
  }
  for await (const bytes of body) {
    sha.update(bytes);
    md5.update(bytes);
    for (let i = 0; i < bytes.length; i += 16384)
      feed(utf8.decode(bytes.subarray(i, i + 16384), { stream: true }));
    yield bytes;
  }
  feed(utf8.decode());
  feed(none);
  if (
    depth !== 0 ||
    !seen.has("version") ||
    !seen.has("serial") ||
    !seen.has("lineage") ||
    sha.digest("hex") !== head.sha256 ||
    md5.digest("hex") !== head.md5
  )
    mismatch();
}

// The iterator must reach verified EOF before publishing. link() fails if any
// file (including a symlink) already occupies the destination.
async function save(path: string, bytes: AsyncIterable<Uint8Array>) {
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
  seedPath: string | (() => Promise<string>),
  out: string | ((bytes: Buffer) => void),
  maxBodyBytes = defaultMaxBody,
) {
  if (
    !Number.isSafeInteger(maxBodyBytes) ||
    maxBodyBytes < 1 ||
    maxBodyBytes > Number.MAX_SAFE_INTEGER - serialGrowth
  )
    throw new RecoveryError("Supply a positive integer for --max-body-bytes.");
  const seed = typeof seedPath === "string" ? await readSeed(seedPath) : await seedPath();
  async function* get(key: string, max: number, ssecKey?: Uint8Array) {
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
    const { Body: body, ContentLength: length } = response;
    if (!(body instanceof Readable)) throw new RecoveryError("Missing object body.");
    try {
      // A wrapped key authenticates an exact byte count. Sidecars have only
      // a fixed ceiling. Enforce both on the wire as well as in the headers.
      if (
        length === undefined ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > max ||
        (ssecKey && length !== max)
      )
        throw new RecoveryError("Invalid object length.");
      let count = 0;
      for await (const chunk of body) {
        if (!(chunk instanceof Uint8Array) || chunk.length > length - count)
          throw new RecoveryError("Invalid object body.");
        count += chunk.length;
        yield chunk;
      }
      if (count !== length) throw new RecoveryError("Incomplete object.");
    } finally {
      body.destroy();
    }
  }

  async function unwrap(key: string) {
    const sidecar = decoder.decode(await buffer(get(key + ".pqkey.json", maxMetadata)));
    return openObjectKey(seed, { bucket, key, mode: "sse-c" }, sidecar);
  }

  async function read(key: string, max: number) {
    const { ssecKey, sha256, size } = await unwrap(key);
    try {
      if (size > max) throw new RecoveryError("Object exceeds the recovery limit.");
      const bytes = await buffer(get(key, size, ssecKey));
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
      !marker.lineage ||
      marker.lineage.length > 256 ||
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
        receipt.previousId !== marker.previousId ||
        receipt.sequence !== marker.sequence ||
        receipt.sha256 !== marker.sha256 ||
        receipt.md5 !== marker.md5 ||
        receipt.serial !== marker.serial ||
        receipt.lineage !== marker.lineage ||
        receipt.key !== marker.key ||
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
  const { ssecKey, sha256, size } = await unwrap(head.key);
  try {
    if (size > maxBodyBytes + serialGrowth)
      throw new RecoveryError(
        "State exceeds the recovery limit. Check the original max_body_bytes setting.",
      );
    if (sha256 !== head.sha256)
      throw new RecoveryError("State envelope conflicts with the proven head.");
    const stream = verifiedState(get(head.key, size, ssecKey), head);
    if (typeof out === "string") await save(out, stream);
    else {
      // Never release bytes until the final marker and payload checks pass.
      const payload = await buffer(Readable.from(stream));
      try {
        out(payload);
      } finally {
        payload.fill(0);
      }
    }
  } finally {
    ssecKey.fill(0);
  }
}

export async function fingerprint(path: string) {
  return sha256Hex(publicKeyForSeed(await readSeed(path)));
}

export const recoveryComplete =
  "Wrote verified state to a new private file. Keep writers fenced during repair.";

function parseRecovery(args: string[]) {
  return parseArgs({
    args,
    tokens: true,
    allowPositionals: true,
    options: {
      installation: { type: "string" },
      "recovery-file": { type: "string" },
      "destination-helper": { type: "string" },
      "account-id": { type: "string" },
      bucket: { type: "string" },
      "workspace-id": { type: "string" },
      "version-id": { type: "string" },
      sha256: { type: "string" },
      "pq-seed-file": { type: "string" },
      "max-body-bytes": { type: "string" },
      out: { type: "string" },
      "writers-fenced": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
}

export async function pullState(args: string[]) {
  let parsed;
  try {
    parsed = parseRecovery(args);
  } catch {
    throw new RecoveryUsageError(usage);
  }
  const { values, positionals, tokens } = parsed;
  const flags = tokens.filter((t) => t.kind === "option").map((t) => t.name);
  if (new Set(flags).size !== flags.length) throw new RecoveryUsageError(usage);
  if (values.help) return usage;
  const {
    installation,
    "destination-helper": helper,
    "workspace-id": workspace,
    "version-id": id,
    sha256,

    "max-body-bytes": limit,
  } = values;
  let account = values["account-id"];
  let bucket = values.bucket;
  let seedPath: string | undefined | (() => Promise<string>) = values["pq-seed-file"];
  let out: string | undefined | ((bytes: Buffer) => void) = values.out;
  const recoveryFile = values["recovery-file"];
  if (installation !== undefined || helper !== undefined || recoveryFile !== undefined) {
    if (
      !installation ||
      !helper ||
      !isAbsolute(helper) ||
      account !== undefined ||
      bucket !== undefined ||
      out !== undefined ||
      seedPath !== undefined
    )
      throw new RecoveryUsageError(usage);
    const { readInstallation } = await import("../../../tools/bootstrap/scaffold.ts");
    const { recoverSeed } = await import("../../../tools/bootstrap/vault.ts");
    const root = realpathSync(resolve(installation));
    const binary = realpathSync(helper);
    if (!relative(root, binary).startsWith(".." + (process.platform === "win32" ? "\\" : "/")))
      throw new RecoveryError(
        "Choose a trusted destination helper outside the installation directory.",
      );
    const config = readInstallation(root);
    const fingerprint = config.cloud?.fingerprint;
    if (!config.cloud?.account || !fingerprint || config.recovery === "cloudflare-only")
      throw new RecoveryError("This directory has no independent recovery key reference.");
    account = config.cloud.account;
    bucket = config.prefix + "-state";
    if (config.recovery === "file" && !recoveryFile)
      throw new RecoveryError("Supply the original key with --recovery-file PATH.");
    if (config.recovery !== "file" && recoveryFile !== undefined)
      throw new RecoveryUsageError(usage);
    seedPath = () => recoverSeed(config, fingerprint, root, recoveryFile);
    out = (payload) => {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(
          ([k]) => k === "PATH" || k === "HOME" || k.startsWith("TERROIR_DESTINATION_"),
        ),
      );
      const child = spawnSync(binary, [], {
        env,
        cwd: dirname(binary),
        input: payload,
        stdio: ["pipe", "ignore", "ignore"],
        timeout: 120000,
      });
      if (child.error || child.status !== 0)
        throw new RecoveryError(
          "The destination helper did not confirm storage. Inspect the remote destination before retrying.",
        );
    };
  }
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
    (limit !== undefined && !/^[1-9]\d*$/.test(limit)) ||
    !out ||
    !seedPath
  )
    throw new RecoveryUsageError(usage);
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
      // The request timer stops on headers. Bound inactivity during the body too.
      socketTimeout: 60000,
      throwOnRequestTimeout: true,
    },
  });
  try {
    await recover(
      client,
      bucket,
      { workspace, id, sha256 },
      seedPath,
      out,
      limit ? Number(limit) : defaultMaxBody,
    );
    return helper
      ? "Delivered verified state to the destination helper. Keep writers fenced during repair."
      : recoveryComplete;
  } finally {
    client.destroy();
  }
}

if (import.meta.main) {
  pullState(process.argv.slice(2))
    .then(console.log)
    .catch((error: unknown) => {
      console.error(
        error instanceof RecoveryError
          ? error.message
          : "Recovery failed. Check arguments, escrow seed, R2 read access, object integrity and unused output path.",
      );
      process.exitCode = 1;
    });
}
