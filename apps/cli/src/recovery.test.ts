import { S3Client } from "@aws-sdk/client-s3";
import { describe, wrapObjectKey } from "@terroir/crypto";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, test } from "vitest";
import { recover } from "./recovery.ts";

// Recovery owns this boundary. Local R2 ignores SSE-C, so exercise the S3
// serializer and check the actual key headers against the original key bytes.
test("pull-state requires a proven head even when a newer upload lacks a marker", async () => {
  const dir = await mkdtemp(join(tmpdir(), "recovery-"));
  const seedPath = join(dir, "seed");
  const out = join(dir, "state");
  const seed = randomBytes(32).toString("base64");
  const bucket = "terroir-state";
  const workspace = "ws-demo";
  const prefix = "state/ws-demo/sv-example/";
  const key = prefix + "terraform.tfstate";
  const bytes = Buffer.from('{"version":4,"serial":0,"lineage":"sample"}\n');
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
            body: Readable.from([data]),
          },
        };
      },
    },
  });
  try {
    await writeFile(seedPath, seed, { mode: 0o600 });
    await add(key, bytes);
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
    const pending = "state/ws-demo/sv-pending/terraform.tfstate";
    objects.set(pending, bytes);
    const pull = () => recover(client, bucket, proof, seedPath, out);
    await expect(pull()).rejects.toThrow();
    objects.delete(pending);
    await pull();
    expect(await readFile(out)).toEqual(bytes);
    expect((await stat(out)).mode & 0o077).toBe(0);
    await expect(pull()).rejects.toMatchObject({ code: "EEXIST" });
  } finally {
    client.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});
