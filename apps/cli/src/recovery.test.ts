import { S3Client } from "@aws-sdk/client-s3";
import { describe, wrapObjectKey } from "../../../packages/crypto/src/index.ts";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, test } from "vitest";
import { recover } from "./recovery.ts";
import stateEnvelope from "./xwing-draft09.json" with { type: "json" };

// Recovery owns this boundary. Local R2 ignores SSE-C, so exercise the S3
// serializer and check the actual key headers against the original key bytes.
test("pull-state verifies interrupted uploads and the checkpoint chain to the proven head", async () => {
  const dir = await mkdtemp(join(tmpdir(), "recovery-"));
  const seedPath = join(dir, "seed");
  const out = join(dir, "state");
  // First seed, encapsulation and shared secret from draft-connolly-cfrg-xwing-kem-09,
  // Appendix C. The fixture wraps 00..1f with that shared secret using Node OpenSSL
  // (AES-256-GCM, IV 0c..17, v1 AAD and HKDF/HMAC) independently of @terroir-infra/crypto.
  const seed = "f5wrpOiPgn1hYEVQdgWFPtc7gJP277yI6xpurPpm7yY=";
  const bucket = "terroir-state";
  const workspace = "ws-demo";
  const prefix = "state/ws-demo/sv-example/";
  const key = prefix + "terraform.tfstate";
  // A provider key can cross the 8 KiB boundary. Recovery must accept
  // the same state whether the key arrives in one read or two.
  const bytes = Buffer.from(
    '{"version":4,"serial":0,"lineage":"sample","resources":[{"type":"example_object","name":"demo","instances":[{"attributes":{"input":{"' +
      "k".repeat(9_000) +
      '":9007199254740993}}}]}]}\n',
  );
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const proof = { workspace, id: "sv-example", sha256 };
  const objects = new Map<string, Buffer>();
  const keys = new Map<string, Buffer>();
  async function add(name: string, body: Buffer) {
    const raw = randomBytes(32);
    const sidecar = await wrapObjectKey(
      seed,
      { bucket, key: name, mode: "sse-c" },
      describe(body),
      raw,
    );
    objects.set(name, body);
    objects.set(name + ".pqkey.json", Buffer.from(sidecar));
    keys.set(name, raw);
  }
  const client = new S3Client({
    region: "auto",
    endpoint: "https://example.invalid",
    forcePathStyle: true,
    credentials: { accessKeyId: "example", secretAccessKey: "example" },
    maxAttempts: 1,
    requestHandler: {
      async handle(request: {
        method: string;
        path: string;
        headers: Record<string, string>;
        query: Record<string, string>;
      }) {
        expect(request.method).toBe("GET");
        const name = request.path.slice(bucket.length + 2);
        const raw = keys.get(name);
        const header = "x-amz-server-side-encryption-customer-";
        expect(request.headers[header + "key"]).toBe(raw?.toString("base64"));
        if (raw)
          expect(request.headers[header + "key-md5"]).toBe(
            createHash("md5").update(raw).digest("base64"),
          );
        const data =
          request.query["list-type"] === "2"
            ? Buffer.from(
                "<ListBucketResult>" +
                  [...objects.keys()].map((k) => `<Contents><Key>${k}</Key></Contents>`).join("") +
                  "</ListBucketResult>",
              )
            : objects.get(name);
        if (!data) throw new Error("No such object");
        return {
          response: {
            statusCode: 200,
            headers: { "content-length": String(data.length) },
            body: Readable.from(
              name === key ? [data.subarray(0, 8_500), data.subarray(8_500)] : [data],
            ),
          },
        };
      },
    },
  });
  try {
    await writeFile(seedPath, seed, { mode: 0o600 });
    objects.set(key, bytes);
    objects.set(key + ".pqkey.json", Buffer.from(JSON.stringify(stateEnvelope)));
    keys.set(key, Buffer.from(Array.from({ length: 32 }, (_, i) => i)));
    await add(
      prefix + "commit.json",
      Buffer.from(
        JSON.stringify({
          schema: 1,
          workspaceId: workspace,
          id: proof.id,
          sha256,
          md5: createHash("md5").update(bytes).digest("hex"),
          key,
          serial: 0,
          lineage: "sample",
          sequence: 1,
          previousId: null,
          receiptId: null,
        }),
      ),
    );
    const pull = (head = proof) => recover(client, bucket, head, seedPath, out);
    const pending = "state/ws-demo/sv-pending/";
    const attempt = {
      schema: 1,
      workspaceId: workspace,
      id: "sv-pending",
      key: pending + "terraform.tfstate",
      sha256,
    };
    await add(attempt.key, bytes);
    await add(
      pending + "metadata.json",
      Buffer.from(JSON.stringify({ ...attempt, failure: null })),
    );
    await expect(pull()).rejects.toThrow("Unresolved state candidate");

    // Crash after reserving the key, before publishing either the body or metadata.
    objects.delete(attempt.key);
    objects.delete(pending + "metadata.json");
    objects.delete(pending + "metadata.json.pqkey.json");
    await expect(pull()).rejects.toThrow("Missing upload outcome");
    const abort = pending + "abort.json";
    await add(abort, Buffer.from(JSON.stringify({ ...attempt, sha256: "0".repeat(64) })));
    await expect(pull()).rejects.toThrow("Abort record does not match");
    await add(abort, Buffer.from(JSON.stringify(attempt)));
    // Valid JSON, same length and identity. Only the final byte changes.
    objects.set(key, Buffer.from(bytes.toString().trimEnd() + " "));
    await expect(pull()).rejects.toThrow("does not match its receipt");
    let delivered: Buffer | undefined;
    const remote = () =>
      recover(
        client,
        bucket,
        proof,
        async () => seed,
        (payload) => {
          delivered = Buffer.from(payload);
        },
      );
    await expect(remote()).rejects.toThrow("does not match its receipt");
    expect(delivered).toBeUndefined();
    objects.set(key, bytes);
    await remote();
    expect(delivered).toEqual(bytes);
    expect(await readdir(dir)).toEqual(["seed"]);
    await pull();
    expect(await readFile(out)).toEqual(bytes);
    expect((await stat(out)).mode & 0o077).toBe(0);
    await expect(pull()).rejects.toMatchObject({ code: "EEXIST" });

    // A later executor checkpoint needs an authenticated receipt agreeing
    // with its predecessor. The earlier proof must no longer restore.
    await rm(out);
    const next = Buffer.from('{"version":4,"serial":1,"lineage":"sample"}\n');
    const head = {
      workspace,
      id: "sv-next",
      sha256: createHash("sha256").update(next).digest("hex"),
    };
    const checkpoint = {
      workspaceId: workspace,
      id: head.id,
      sha256: head.sha256,
      md5: createHash("md5").update(next).digest("hex"),
      key: "state/ws-demo/sv-next/terraform.tfstate",
      serial: 1,
      lineage: "sample",
      sequence: 2,
      previousId: proof.id,
      receiptId: "apply-1",
    };
    const receipt = "state/ws-demo/receipts/apply-1/" + head.sha256 + ".json";
    const writeReceipt = (previousId: string | null) =>
      add(receipt, Buffer.from(JSON.stringify({ ...checkpoint, failure: null, previousId })));
    await add(checkpoint.key, next);
    await add(
      "state/ws-demo/sv-next/commit.json",
      Buffer.from(JSON.stringify({ schema: 1, ...checkpoint })),
    );
    await expect(pull(head)).rejects.toThrow("Missing checkpoint receipt");
    await writeReceipt(null);
    await expect(pull(head)).rejects.toThrow("Conflicting checkpoint receipt");
    await writeReceipt(proof.id);
    await expect(pull()).rejects.toThrow("Invalid or conflicting commit history");
    await pull(head);
    expect(await readFile(out)).toEqual(next);
  } finally {
    client.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});
