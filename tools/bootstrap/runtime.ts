import { createPublicKey, verify } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runtimeArchive, runtimeRoot } from "../release/package-runtime.ts";
import { installedRelease, sha256 } from "./refresh.ts";
import { Halt } from "./probes.ts";

const read = (file: string) => readFileSync(file, "utf8").trim();
export type Release = {
  version: string;
  publicKey: string | null;
  digest: string;
  runnerImage?: string;
};

export function releaseIdentity(): Release {
  const archive = runtimeArchive();
  const dir = archive && dirname(archive);
  const metadata = dir && join(dir, "release.json");
  const pin = process.env.TERROIR_RELEASE_KEY_FILE;
  if (!dir || !archive || !metadata || !existsSync(metadata)) {
    if (pin) throw new Halt("Expected a signed release. Use the published CLI.");
    const version = read(join(runtimeRoot(), "VERSION"));
    return { version, publicKey: null, digest: sha256("checkout:" + version) };
  }
  try {
    const { manifest, signature, publicKey } = JSON.parse(read(metadata));
    const payload = Buffer.from(JSON.stringify(manifest));
    const key = createPublicKey(publicKey);
    if (
      key.asymmetricKeyType !== "ed25519" ||
      (pin && read(pin) !== publicKey.trim()) ||
      !verify(null, payload, key, Buffer.from(signature, "base64")) ||
      manifest.schema !== 1 ||
      !/^0\.0\.[1-9]\d*$/.test(manifest.version) ||
      !/^[a-f0-9]{40}$/.test(manifest.commit) ||
      !/^ghcr\.io\/neekolas\/terroir-runner@sha256:[0-9a-f]{64}$/.test(manifest.runnerImage) ||
      manifest.cliSha256 !== sha256(readFileSync(join(dir, "cli.js"))) ||
      manifest.runtimeSha256 !== sha256(readFileSync(archive)) ||
      manifest.version !== JSON.parse(read(join(dir, "../package.json"))).version ||
      manifest.version !== read(join(runtimeRoot(), "VERSION"))
    )
      throw new Error();
    return {
      version: manifest.version,
      publicKey,
      digest: sha256(payload),
      runnerImage: manifest.runnerImage,
    };
  } catch {
    throw new Halt(
      "Could not verify the signed CLI and runtime. Check the publisher key and reinstall.",
    );
  }
}

export function authorizeRelease(root: string, step: string, release: Release) {
  if (runtimeArchive() && !release.publicKey && !["status", "init"].includes(step))
    throw new Halt("This local package is unsigned. Use a signed release for deployment.");
  if (step === "init") return;
  const old = installedRelease(root);
  if (release.publicKey !== old.publicKey)
    throw new Halt(
      "The signing key differs from the original installation. Check the release source.",
    );
  if (step === "status") return;
  if (old.version === release.version && old.digest === release.digest) return;
  if (
    step === "upgrade" &&
    release.publicKey &&
    /^0\.0\.[1-9]\d*$/.test(old.version) &&
    BigInt(old.version.slice(4)) < BigInt(release.version.slice(4))
  )
    return;
  throw new Halt(
    "Use the installed CLI version for this command or a newer signed version for upgrade.",
  );
}
