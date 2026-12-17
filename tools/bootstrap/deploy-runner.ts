import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Halt, request } from "./probes.ts";
import { ensure } from "./upgrade-api.ts";

const origin = "https://registry.cloudflare.com";
const repository = "neekolas/terroir-runner";
const oci = "application/vnd.oci.image.manifest.v1+json";
const docker = "application/vnd.docker.distribution.manifest.v2+json";
const media = [oci, docker].join(", ");
const maxBlob = 192 * 1024 * 1024;
const maxManifest = 1024 * 1024;

interface Descriptor {
  digest: string;
  size: number;
}

function checkDigest(value: string) {
  ensure(/^sha256:[a-f0-9]{64}$/.test(value), "Expected a SHA-256 runner digest.");
  return value;
}

function verify(bytes: Buffer, expected: string) {
  ensure(
    "sha256:" + createHash("sha256").update(bytes).digest("hex") === expected,
    "Runner image digest mismatch. Check the release or the source build.",
  );
  return bytes;
}

async function read(response: Response, max: number) {
  ensure(response.ok && response.body, "Unable to read the runner image. Check registry access.");
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { value: chunk, done } = await reader.read();
    if (done) break;
    size += chunk.length;
    ensure(size <= max, "Runner image exceeds the supported layer size.");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, size);
}

// GHCR uses an anonymous pull credential. Never forward it to a blob CDN.
async function published(image: string) {
  const [name, digest] = image.split("@");
  ensure(name === "ghcr.io/" + repository, "Unexpected runner image repository.");
  checkDigest(digest);
  const login = await fetch(
    "https://ghcr.io/token?service=ghcr.io&scope=repository:" + repository + ":pull",
    { redirect: "error", signal: AbortSignal.timeout(30000) },
  );
  const { token } = await login.json<{ token: string }>();
  ensure(login.ok && token, "Check that the runner image is public.");
  async function get(path: string, max: number) {
    const url = "https://ghcr.io/v2/" + repository + path;
    const signal = AbortSignal.timeout(180000);
    let response = await fetch(url, {
      headers: { Authorization: "Bearer " + token, Accept: media },
      signal,
      redirect: "manual",
    });
    if (response.status === 307 || response.status === 302) {
      const location = new URL(response.headers.get("location") ?? "", url);
      ensure(
        location.protocol === "https:" && location.hostname.endsWith(".githubusercontent.com"),
        "Unexpected runner registry redirect.",
      );
      response = await fetch(location, { signal, redirect: "error" });
    }
    return read(response, max);
  }
  return {
    digest,
    manifest: await get("/manifests/" + digest, maxManifest),
    blob: (d: Descriptor) => get("/blobs/" + d.digest, d.size),
  };
}

// BuildKit emits an OCI layout without using registry credentials. The
// Cloudflare upload below remains the same as for a published image.
function fromCheckout(root: string, directory: string) {
  const output = join(directory, "image");
  try {
    execFileSync(
      "docker",
      [
        "buildx",
        "build",
        "--platform",
        "linux/amd64",
        "--provenance=false",
        "--sbom=false",
        "--output",
        "type=oci,tar=false,dest=" + output,
        "-f",
        "containers/tf-runner/Dockerfile",
        ".",
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          DOCKER_HOST: process.env.DOCKER_HOST,
        },
        stdio: "ignore",
      },
    );
  } catch {
    throw new Halt("Source install needs Docker Buildx with Linux amd64 and OCI export support.");
  }
  const index = JSON.parse(readFileSync(join(output, "index.json"), "utf8"));
  ensure(index.manifests.length === 1, "Expected one Linux amd64 runner image.");
  const digest = checkDigest(index.manifests[0].digest);
  function blob(hash: string, limit: number) {
    const file = join(output, "blobs", "sha256", checkDigest(hash).slice(7));
    ensure(statSync(file).size <= limit, "Runner blob is too large.");
    return readFileSync(file);
  }
  return {
    digest,
    manifest: blob(digest, maxManifest),
    blob: (d: Descriptor) => blob(d.digest, d.size),
  };
}

async function registry(account: string, token: string) {
  const response = await request(
    "https://api.cloudflare.com/client/v4/accounts/" +
      account +
      "/containers/registries/registry.cloudflare.com/credentials",
    token,
    { expiration_minutes: 15, permissions: ["pull", "push"] },
  );
  const { success, result } = await response.json<{
    success: boolean;
    result: { username: string; password: string; account_id: string; registry_host: string };
  }>();
  ensure(
    response.ok &&
      success &&
      result?.username &&
      result.password &&
      result.account_id === account &&
      result.registry_host === "registry.cloudflare.com",
    "Cannot obtain a temporary registry credential. Check Containers permissions.",
  );
  return "Basic " + Buffer.from(result.username + ":" + result.password).toString("base64");
}

// Keep the managed-registry login in memory. cf's Dockerfile upload would
// run docker login, which can persist a password in the user's credential store.
export async function copyRunner(
  root: string,
  directory: string,
  account: string,
  worker: string,
  token: string,
  image?: string,
) {
  const source = image ? await published(image) : fromCheckout(root, directory);
  const manifest = JSON.parse(verify(source.manifest, source.digest).toString()) as {
    schemaVersion: number;
    mediaType: string;
    config: Descriptor;
    layers: Descriptor[];
  };
  ensure(
    manifest.schemaVersion === 2 &&
      [oci, docker].includes(manifest.mediaType) &&
      Array.isArray(manifest.layers),
    "Expected a single Linux amd64 runner image.",
  );
  const auth = await registry(account, token);
  const target = account + "/" + worker + "-runner";
  const base = origin + "/v2/" + target;
  async function call(
    path: string | URL,
    method: string,
    body?: Buffer,
    type = "application/octet-stream",
  ) {
    const url = typeof path === "string" ? new URL(base + path) : path;
    ensure(
      url.origin === origin && url.pathname.startsWith("/v2/" + target + "/"),
      "Unexpected registry upload destination.",
    );
    return fetch(url, {
      method,
      headers: { Authorization: auth, Accept: media, ...(body ? { "Content-Type": type } : {}) },
      body: body && new Uint8Array(body),
      redirect: "error",
      signal: AbortSignal.timeout(180000),
    });
  }
  const destination = "registry.cloudflare.com/" + target + "@" + source.digest;
  const manifestPath = "/manifests/" + source.digest;
  async function exists(path: string, digest: string) {
    const check = await call(path, "HEAD");
    if (check.status === 404) return false;
    ensure(
      check.status === 200 && check.headers.get("docker-content-digest") === digest,
      "Cannot verify the managed registry digest. Check Containers access.",
    );
    return true;
  }
  if (await exists(manifestPath, source.digest)) return destination;
  for (const layer of [manifest.config, ...manifest.layers]) {
    const digest = checkDigest(layer.digest);
    ensure(
      Number.isSafeInteger(layer.size) && layer.size > 0 && layer.size <= maxBlob,
      "Unexpected runner blob size.",
    );
    if (await exists("/blobs/" + digest, digest)) continue;
    const data = verify(await source.blob(layer), digest);
    const start = await call("/blobs/uploads/", "POST");
    const path = start.headers.get("location");
    ensure(start.status === 202 && path, "Cannot start managed registry upload.");
    const upload = new URL(path, start.url || base + "/blobs/uploads/");
    upload.searchParams.set("digest", digest);
    const end = await call(upload, "PUT", data);
    ensure(
      end.status === 201 && end.headers.get("docker-content-digest") === digest,
      "Managed registry rejected a runner layer.",
    );
  }
  const push = await call(
    "/manifests/" + source.digest.slice(7),
    "PUT",
    source.manifest,
    manifest.mediaType,
  );
  ensure(
    push.status === 201 && (await exists(manifestPath, source.digest)),
    "Could not verify the uploaded runner image.",
  );
  return destination;
}
