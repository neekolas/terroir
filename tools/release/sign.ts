// Keep key handling in this dependency-free process. Never invoke builds with the signing key.
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releaseVersion } from "./version.ts";

const [step, output] = process.argv.slice(2);
const version = releaseVersion();
const commit = process.env.GITHUB_SHA ?? "";
const runnerImage = process.env.TERROIR_RUNNER_IMAGE ?? "";
assert.match(commit, /^[a-f0-9]{40}$/);
assert.match(runnerImage, /^ghcr\.io\/neekolas\/terroir-runner@sha256:[a-f0-9]{64}$/);
const privateKey = createPrivateKey(process.env.TERROIR_SIGNING_KEY ?? "");
assert.equal(privateKey.asymmetricKeyType, "ed25519");
const publicKey = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
assert.equal(
  publicKey.trim(),
  process.env.TERROIR_RELEASE_PUBLIC_KEY?.trim(),
  "Unexpected release signing key",
);
const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const manifest = {
  schema: 1,
  version,
  commit,
  cliSha256: hash("apps/cli/dist/cli.js"),
  runtimeSha256: hash("apps/cli/dist/runtime.tgz"),
  runnerImage,
};

function signed(value: typeof manifest) {
  const signature = sign(null, Buffer.from(JSON.stringify(value)), privateKey).toString("base64");
  return { manifest: value, signature, publicKey };
}

const metadata = "apps/cli/dist/release.json";
const write = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value) + "\n", { flag: "wx" });
if (step === "embed") {
  write(metadata, signed(manifest));
} else if (step === "final" && output) {
  const embedded = JSON.parse(readFileSync(metadata, "utf8"));
  assert.deepEqual(embedded, signed(manifest), "Package inputs changed during assembly");
  const packages = JSON.parse(readFileSync(join(output, "packages.json"), "utf8"));
  const final = {
    ...manifest,
    packages,
  };
  const result = signed(final);
  assert(
    verify(
      null,
      Buffer.from(JSON.stringify(final)),
      publicKey,
      Buffer.from(result.signature, "base64"),
    ),
  );
  write(join(output, "terroir.json"), result);
  writeFileSync(join(output, "terroir.pem"), publicKey, { flag: "wx" });
} else throw new Error("Use sign.ts embed or sign.ts final <directory>.");
