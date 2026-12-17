import { execFileSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileDigest, moduleDigest, runtimeInput } from "../release/inputs.ts";
import { runtimeArchive, runtimeRoot } from "../release/package-runtime.ts";
import { installedRelease, sha256 } from "./refresh.ts";
import { Halt } from "./probes.ts";

const read = (file: string) => readFileSync(file, "utf8").trim();
export type Release = {
  version: string;
  publicKey: string | null;
  digest: string;
  runnerImage?: string;
  source?: "published" | "checkout";
  commit?: string;
  cliSha256?: string;
  runtimeSha256?: string;
  modulesSha256?: string;
};

function checkout(): Release {
  const root = runtimeRoot();
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH } });
  const version = read(join(root, "VERSION"));
  const commit = git("rev-parse", "HEAD").trim();
  const files = new Map<string, Buffer>();
  for (const file of git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split(
    "\0",
  )) {
    if (
      !runtimeInput(file) &&
      !/^(?:apps\/cli|tools|actions\/shared)\/(?:[\w/-]+\.ts|package\.json)$/.test(file)
    )
      continue;
    const path = join(root, file);
    if (!lstatSync(path).isFile()) throw new Error("Expected regular source file");
    files.set(file, readFileSync(path));
  }
  const runtimeSha256 = fileDigest(files);
  return {
    version,
    source: "checkout",
    commit,
    runtimeSha256,
    modulesSha256: moduleDigest(files),
    publicKey: null,
    digest: sha256(JSON.stringify({ source: "checkout", version, commit, runtimeSha256 })),
  };
}

export function releaseIdentity(): Release {
  const archive = runtimeArchive();
  const pin = process.env.TERROIR_RELEASE_KEY_FILE;
  if (!archive) {
    if (pin) throw new Halt("This legacy key pin requires the original signed CLI.");
    try {
      return checkout();
    } catch {
      throw new Halt(
        "Could not identify the source checkout. Check Git and the deployment inputs.",
      );
    }
  }
  const dir = dirname(archive);
  try {
    // A damaged package can never fall back to checkout mode. Check both
    // digests before extracting any deployment inputs.
    const data = JSON.parse(read(join(dir, "release.json")));
    const legacy = data.manifest?.schema === 1;
    const manifest = legacy ? data.manifest : data;
    const payload = Buffer.from(JSON.stringify(manifest));
    if (legacy) {
      const key = createPublicKey(data.publicKey);
      if (
        key.asymmetricKeyType !== "ed25519" ||
        (pin && read(pin) !== data.publicKey.trim()) ||
        !verify(null, payload, key, Buffer.from(data.signature, "base64"))
      )
        throw new Error();
    } else {
      if (pin) throw new Halt("This legacy key pin requires the original signed CLI.");
      if (
        manifest.schema !== 2 ||
        !["published", "checkout"].includes(manifest.source) ||
        !/^[a-f0-9]{64}$/.test(manifest.modulesSha256)
      )
        throw new Error();
    }
    if (
      !/^0\.0\.[1-9]\d*$/.test(manifest.version) ||
      !/^[a-f0-9]{40}$/.test(manifest.commit) ||
      (legacy || manifest.source === "published"
        ? !/^ghcr\.io\/neekolas\/terroir-runner@sha256:[0-9a-f]{64}$/.test(manifest.runnerImage)
        : manifest.runnerImage !== undefined) ||
      manifest.cliSha256 !== sha256(readFileSync(join(dir, "cli.js"))) ||
      manifest.runtimeSha256 !== sha256(readFileSync(archive)) ||
      manifest.version !== JSON.parse(read(join(dir, "../package.json"))).version ||
      manifest.version !== read(join(runtimeRoot(manifest.modulesSha256), "VERSION"))
    )
      throw new Error();
    return {
      version: manifest.version,
      publicKey: legacy ? data.publicKey : null,
      digest: sha256(payload),
      runnerImage: manifest.runnerImage,
      source: legacy ? "published" : manifest.source,
      commit: manifest.commit,
      cliSha256: manifest.cliSha256,
      runtimeSha256: manifest.runtimeSha256,
      modulesSha256: manifest.modulesSha256,
    };
  } catch (error) {
    if (error instanceof Halt) throw error;
    throw new Halt("Could not verify the CLI and runtime. Reinstall the exact release.");
  }
}

// This authorization path is exclusively for legacy roots with a private
// receipt. Published digest releases cannot replace a pinned signing key.
export function authorizeRelease(root: string, step: string, release: Release) {
  if (step === "init") return;
  const old = installedRelease(root);
  if (release.publicKey !== old.publicKey)
    throw new Halt(
      "This installation uses a different release format or key. Use its original CLI.",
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
