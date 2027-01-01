import { recoveryFile } from "./recovery-file.ts";
import { setTimeout as delay } from "node:timers/promises";
import { accountSubdomain, workersHostname } from "./hostname.ts";
import { Halt, probe, Unready, workers, type Bindings } from "./probes.ts";
import {
  accessIds,
  access,
  cloudId,
  describeLogin,
  discover,
  mfaRequired,
  routeChecks,
} from "./provision-access.ts";
import {
  checkWorkerIdentity,
  cloudflare,
  database,
  journal,
  type Cloudflare,
  type Journal,
} from "./provision-api.ts";
import { writeInstallation, type Installation } from "./scaffold.ts";
import { digest, ensure } from "./upgrade-api.ts";
import { checkVault, provisionVault } from "./vault.ts";

type Cloud = NonNullable<Installation["cloud"]>;
type Options = {
  dryRun: boolean;
  recoveryDir?: string;
  account?: string;
  idp?: string;
  releaseDigest: string;
  confirm?: (preview: string[]) => Promise<void>;
  deploy: (bindings: Bindings) => Promise<void>;
};
type Domain = {
  hostname: string;
  id: string;
  service: string;
  zone_id: string;
  enabled?: boolean;
  previews_enabled?: boolean;
};
type Bucket = { name: string; creation_date: string };
const bucketTypes = ["state", "artifacts", "audit"];
const missing = async () => {
  throw new Halt("Missing installation journal.");
};
const empty: Journal = { get: () => undefined, put: missing, forget: missing };

function names(c: Installation, cloud: Cloud): Bindings {
  return {
    TERROIR_INSTALL_ID: c.id,
    CLOUDFLARE_ACCOUNT_ID: cloud.account,
    WORKER_NAME: c.prefix + "-control-plane",
    GATEWAY_NAME: c.prefix + "-oidc-gateway",
    D1_DATABASE_NAME: c.prefix + "-directory",
    STATE_BUCKET_NAME: c.prefix + "-state",
    ARTIFACTS_BUCKET_NAME: c.prefix + "-artifacts",
    AUDIT_BUCKET_NAME: c.prefix + "-audit",
    APP_ORIGIN: "https://" + c.hostname,
    ORG_NAME: c.organization,
    ACCESS_TEAM_DOMAIN: cloud.team,
    OWNER_EMAIL: c.owner,
    ...(c.maxBodyBytes === undefined ? {} : { MAX_BODY_BYTES: String(c.maxBodyBytes) }),
  };
}
function bindings(c: Installation, cloud: Cloud, log: Journal) {
  function required(key: string) {
    const value = log.get(key);
    ensure(value, "Missing " + key + " in installation journal.");
    return value;
  }
  const fingerprint = required("vaultFingerprint");
  ensure(
    fingerprint === cloud.fingerprint &&
      cloud.db &&
      cloud.store &&
      cloud.store === required("store"),
    "The installation fingerprint or storage ID changed.",
  );
  return {
    ...names(c, cloud),
    ACCESS_AUD: required("aud"),
    ...(log.get("mcpAud") ? { MCP_ACCESS_AUD: required("mcpAud") } : {}),
    D1_DATABASE_ID: cloud.db,
    TERROIR_KEY_FINGERPRINT: fingerprint,
    SECRETS_STORE_ID: cloud.store,
    PQ_KEK_SECRET_NAME: required("pqName"),
    HMAC_SECRET_NAME: required("hmacName"),
  };
}

function identity(c: Installation, cloud: Cloud) {
  return digest(
    JSON.stringify([
      c.id,
      c.prefix,
      c.hostname,
      c.organization,
      c.owner,
      c.recovery,
      c.vault?.project,
      c.vault?.environment,
      c.vault?.path,
      cloud.account,
      cloud.zone,
      cloud.team,
      cloud.idp,
    ]),
  );
}

async function prepare(
  api: Cloudflare,
  c: Installation,
  options: { account?: string; idp?: string },
  token: string,
) {
  const { cloud, login } = await discover(api, c, options);
  const env = names(c, cloud);
  const base = "/accounts/" + cloud.account;
  const dbPath = base + "/d1/database";
  const matches = (
    await api.list<{ name: string; uuid: string }>(dbPath + "?name=" + env.D1_DATABASE_NAME)
  ).filter((d) => d.name === env.D1_DATABASE_NAME);
  ensure(
    matches.length <= 1 && (!cloud.db || cloud.db === matches[0]?.uuid),
    "Installed database is missing or ambiguous. Check the account.",
  );
  // On a fresh checkout the local metadata can lag the account. Require
  // the original installation identity in D1 before resuming any operation.
  const key = identity(c, cloud);
  if (matches.length) cloud.db = cloudId(matches[0].uuid);
  const current = cloud.db ? await journal(database(api, cloud.account, cloud.db), key) : undefined;
  const log = current ?? empty;
  ensure(
    (!cloud.deployed || log.get("domain")) &&
      (!log.get("store") || cloud.store === log.get("store")) &&
      (!cloud.fingerprint || cloud.fingerprint === log.get("vaultFingerprint")),
    "Storage, deployment or recovery records differ. Check the selected installation.",
  );
  if (cloud.zone) {
    const attached = await findDomain(api, base, c.hostname);
    if (attached) {
      ensure(
        log.get("workers") &&
          log.get("attaching") === c.hostname &&
          (!log.get("domain") || log.get("domain") === attached.id),
        "The hostname is in use. No matching installation record.",
      );
      validateDomain(attached, c, cloud, env);
    } else
      ensure(!log.get("domain"), "The installed custom domain is missing. Inspect the deployment.");
    await routeChecks(api, cloud.zone, c.hostname, !!attached);
  } else if (log.get("domain")) {
    ensure(
      log.get("workers") && log.get("attaching") === c.hostname && log.get("domain") === c.hostname,
      "The installed workers.dev hostname does not match the installation record.",
    );
    await workers(env, token, "attached");
  }
  // Preflight is read-only, including after a lost reply from route attachment.
  const agents = await access(api, c, cloud, log).catch((error) => {
    if (!cloud.zone && log.get("attaching") && !log.get("domain"))
      throw new Halt(
        "Cannot verify Access after interrupted setup. Immediately check and disable the control plane's workers.dev route before retrying. " +
          (error instanceof Halt ? error.message : ""),
      );
    throw error;
  });
  const missing = await buckets(api, base, c, log);
  if (!log.get("deploying")) {
    const [containers, workflows] = await Promise.all([
      api.list<{ name: string }>(
        base + "/containers/applications?name=" + env.WORKER_NAME + "-runner",
      ),
      api.list<{ name: string }>(base + "/workflows?search=" + env.WORKER_NAME + "-run"),
      workers(env, token, "absent"),
    ]);
    ensure(
      !containers.some((k) => k.name === env.WORKER_NAME + "-runner") &&
        !workflows.some((k) => k.name === env.WORKER_NAME + "-run"),
      "A container or workflow name is already in use.",
    );
  }
  return { cloud, login, base, env, current, log, key, dbPath, missing, agents };
}

async function buckets(api: Cloudflare, base: string, c: Installation, log: Journal) {
  const inventory: Bucket[] = [];
  let cursor = "";
  do {
    const page = await api.call<{ buckets: Bucket[] }>(
      base +
        "/r2/buckets?name_contains=" +
        c.prefix +
        (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""),
    );
    ensure(Array.isArray(page.result?.buckets), "Could not inspect R2 buckets.");
    inventory.push(...page.result.buckets);
    cursor = page.result_info?.cursor ?? "";
    ensure(
      !cursor || (page.result.buckets.length > 0 && inventory.length < 10000),
      "Incomplete R2 bucket listing.",
    );
  } while (cursor);
  const missing: string[] = [];
  for (const suffix of bucketTypes) {
    const name = c.prefix + "-" + suffix;
    const bucket = inventory.find((b) => b.name === name);
    const created = log.get(name);
    if (created)
      ensure(
        bucket && Date.parse(bucket.creation_date) === Date.parse(created),
        "A recorded bucket is missing or has changed. Inspect " + name + ".",
      );
    else {
      ensure(
        !bucket,
        "The bucket " +
          name +
          " exists without a matching receipt. Inspect the earlier creation before resuming.",
      );
      missing.push(name);
    }
  }
  return missing;
}

async function findDomain(api: Cloudflare, base: string, hostname: string) {
  const results = (
    await api.list<Domain>(base + "/workers/domains?hostname=" + encodeURIComponent(hostname))
  ).filter((d) => d.hostname === hostname);
  ensure(results.length <= 1, "Unexpected duplicate custom domains.");
  return results[0] as Domain | undefined;
}

// Custom domains have a longer ID than other resources.
function domainId(value: string | undefined) {
  ensure(value && /^[a-f0-9]{32,64}$/.test(value), "Invalid custom domain ID.");
  return value;
}

function validateDomain(d: Domain, c: Installation, cloud: Cloud, env: Bindings) {
  domainId(d.id);
  ensure(
    d.hostname === c.hostname &&
      d.zone_id === cloud.zone &&
      d.service === env.WORKER_NAME &&
      d.enabled !== false &&
      !d.previews_enabled,
    "The custom domain does not match the installation. Inspect the hostname and service.",
  );
}

async function verifyRoute(env: Bindings, token: string) {
  await workers(env, token, "attached");
  // DNS and certificates may take a little time to propagate. A definite
  // authentication mismatch must close the route without waiting.
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      await probe(env);
      break;
    } catch (e) {
      const definite = e instanceof Halt && !(e instanceof Unready);
      if (definite || Date.now() >= deadline) throw e;
      await delay(2500);
    }
  }
}

// Publish only the control plane. The account-wide subdomain is read-only.
// A crash after the POST can leave the route active with just the intent recorded.
async function exposeWorkersDev(api: Cloudflare, token: string, env: Bindings, log: Journal) {
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const worker = env.WORKER_NAME;
  const host = workersHostname(worker, await accountSubdomain(api, account));
  ensure(
    "https://" + host === env.APP_ORIGIN,
    "The workers.dev hostname changed during deployment.",
  );
  const script = "/accounts/" + account + "/workers/scripts/" + worker;
  await checkWorkerIdentity(api, script, env.TERROIR_INSTALL_ID);
  const route = script + "/subdomain";
  const { result } = await api.call<{ enabled: boolean; previews_enabled: boolean }>(route);
  ensure(
    typeof result.enabled === "boolean" && result.previews_enabled === false,
    "Check the control plane's workers.dev route and disable preview URLs.",
  );
  if (result.enabled) {
    ensure(
      log.get("attaching") === host,
      "Unexpected public workers.dev route. Inspect the deployment.",
    );
  } else {
    await workers(env, token, "unrouted");
    await log.put("attaching", host);
  }
  const setRoute = (enabled: boolean) =>
    api.call(route, "POST", { enabled, previews_enabled: false });
  try {
    if (!result.enabled) await setRoute(true);
    await verifyRoute(env, token);
  } catch {
    try {
      await setRoute(false);
      await workers(env, token, "unrouted");
    } catch {
      throw new Halt(
        "Could not confirm route closure. Immediately disable the control plane's workers.dev route in Cloudflare.",
      );
    }
    throw new Halt(
      "Closed the new route after verification failed. Check Access and Worker health before resuming.",
    );
  }
  await log.put("domain", host);
}

async function expose(
  api: Cloudflare,
  token: string,
  c: Installation,
  cloud: Cloud,
  env: Bindings,
  log: Journal,
) {
  const base = "/accounts/" + cloud.account;
  if (!cloud.zone) return exposeWorkersDev(api, token, env, log);
  const existing = await findDomain(api, base, c.hostname);
  if (existing) {
    ensure(log.get("attaching") === c.hostname, "Hostname already in use.");
    validateDomain(existing, c, cloud, env);
  } else {
    await workers(env, token, "unrouted");
    await routeChecks(api, cloud.zone, c.hostname, false);
    await log.put("attaching", c.hostname);
  }
  let domain = existing;
  try {
    domain ??= (
      await api.call<Domain>(base + "/workers/domains", "PUT", {
        hostname: c.hostname,
        zone_id: cloud.zone,
        service: env.WORKER_NAME,
        environment: "production",
        enabled: true,
        previews_enabled: false,
      })
    ).result;
    validateDomain(domain, c, cloud, env);
    await verifyRoute(env, token);
  } catch {
    try {
      const actual = await findDomain(api, base, c.hostname);
      if (!actual) throw new Halt("Attachment is uncertain.");
      validateDomain(actual, c, cloud, env);
      ensure(!domain || actual.id === domain.id, "Domain changed.");
      await api.call(base + "/workers/domains/" + actual.id, "DELETE");
      await workers(env, token, "unrouted");
    } catch {
      throw new Halt(
        "Could not verify protection or confirm route closure. Immediately inspect the custom domain and close the new route in Cloudflare.",
      );
    }
    throw new Halt(
      "Closed the new route after verification failed. Check DNS, TLS, Access and Worker health before resuming.",
    );
  }
  await log.put("domain", domain.id);
}

export async function provision(
  root: string,
  config: Installation,
  token: string,
  options: Options,
): Promise<string[]> {
  const api = cloudflare(token);
  const { cloud, login, env, base, dbPath, key, current, missing } = await prepare(
    api,
    config,
    options,
    token,
  );
  ensure(
    !current?.get("release") ||
      current.get("domain") ||
      current.get("release") === options.releaseDigest,
    "Resume the interrupted installation with its original release.",
  );
  // An interrupted deployment may already have published the Worker. The
  // installer skips an acknowledged deployment when resuming route setup.
  if (!current?.get("domain") && (current?.get("deploying") || current?.get("maxBodyBytes")))
    ensure(
      current.get("maxBodyBytes") === env.MAX_BODY_BYTES,
      "Restore the original request limit to resume installation. Change it with upgrade after setup.",
    );
  await checkVault(
    config,
    token,
    cloud.account,
    cloud.store,
    current ?? empty,
    root,
    options.recoveryDir,
  );
  const preview = [
    ...(options.recoveryDir
      ? ["Plaintext recovery key file " + recoveryFile(root, config.id, options.recoveryDir).path]
      : []),
    "Installation " + config.id + " / " + config.prefix,
    "Account " + cloud.account + (cloud.zone ? " / zone " + cloud.zone : " / workers.dev"),
    ...(env.MAX_BODY_BYTES && !current?.get("domain")
      ? [
          `Maximum request body ${env.MAX_BODY_BYTES} bytes (operator verified ${config.verifiedBodyLimitBytes} bytes)`,
        ]
      : []),
    "Access " +
      describeLogin(login) +
      (current?.get("domain") ? " / existing roster" : " / owner only") +
      (mfaRequired(config) ? ", MFA required" : ", MFA not required"),
    "Secrets Store " + (cloud.store ?? "create shared account store"),
    current ? "Resume database " + cloud.db : "Create database " + env.D1_DATABASE_NAME,
    missing.length ? "Create buckets " + missing.join(", ") : "Reuse the three recorded buckets",
    current?.get("domain")
      ? "Verify existing deployment"
      : "Install Access policies, two Workers, runner, workflow and " +
        (cloud.zone ? "custom domain" : "workers.dev route"),
    ...(current ? ["Installation record " + current.snapshot] : []),
  ];
  ensure(
    options.dryRun || options.confirm,
    "Confirm the Cloudflare resource preview before installing.",
  );
  await options.confirm?.(preview);
  if (options.dryRun) return preview;
  config.cloud = cloud;
  writeInstallation(root, config);
  if (!current) {
    const { result } = await api.call<{ name: string; uuid: string }>(dbPath, "POST", {
      name: env.D1_DATABASE_NAME,
      read_replication: { mode: "auto" },
    });
    ensure(result.name === env.D1_DATABASE_NAME, "Unexpected database creation response.");
    cloud.db = cloudId(result.uuid);
    writeInstallation(root, config);
  }
  const log = current ?? (await journal(database(api, cloud.account, cloud.db!), key, true));
  await log.lease();
  try {
    if (!log.get("domain")) await log.put("release", options.releaseDigest);
    if (!cloud.store) {
      const { result } = await api.call<{ id: string }>(base + "/secrets_store/stores", "POST", {
        name: config.prefix + "-keys",
      });
      cloud.store = cloudId(result.id);
    }
    await log.put("store", cloud.store);
    writeInstallation(root, config);
    for (const name of missing) {
      const { result } = await api.call<Bucket>(base + "/r2/buckets", "POST", { name });
      ensure(
        result.name === name && Number.isFinite(Date.parse(result.creation_date)),
        "Missing R2 bucket receipt.",
      );
      await log.put(name, result.creation_date);
    }
    await access(api, config, cloud, log, !log.get("domain"));
    const keys = await provisionVault(
      config,
      token,
      cloud.account,
      cloud.store,
      log,
      root,
      options.recoveryDir,
    );
    cloud.fingerprint = keys.fingerprint;
    await log.put("pqName", keys.pqName);
    await log.put("hmacName", keys.hmacName);
    writeInstallation(root, config);
    const resolved = bindings(config, cloud, log);
    if (!log.get("workers")) {
      await log.lease();
      if (env.MAX_BODY_BYTES) await log.put("maxBodyBytes", env.MAX_BODY_BYTES);
      await log.put("deploying", config.id);
      await options.deploy(resolved);
      await log.put("workers", config.id);
    }
    await log.lease();
    if (!log.get("domain")) {
      await access(api, config, cloud, log);
      await expose(api, token, config, cloud, resolved, log);
    } else {
      await workers(resolved, token, "attached");
      await probe(resolved);
    }
    cloud.deployed = true;
    writeInstallation(root, config);
    return preview;
  } finally {
    await log.release();
  }
}

export async function deploymentBindings(config: Installation, token: string): Promise<Bindings> {
  const api = cloudflare(token);
  const { cloud, current: log } = await prepare(api, config, {}, token);
  ensure(log && cloud.deployed && log.get("domain"), "Finish installation before upgrading.");
  await checkVault(config, token, cloud.account, cloud.store, log, "");
  const env = bindings(config, cloud, log);
  await workers(env, token, "attached");
  return env;
}

// An older release rejects an Access application that it does not know. Call
// this only when no upgrade to one is in progress. It adds a sign-in in front of
// one path, which is safe while the installed release still runs.
export async function addAgentSignIn(
  config: Installation,
  token: string,
  report: (message: string) => void,
): Promise<Bindings> {
  const api = cloudflare(token);
  const { cloud, current: log, agents } = await prepare(api, config, {}, token);
  ensure(log, "Finish installation before upgrading.");
  if (!agents) {
    await log.lease();
    try {
      await access(api, config, cloud, log, true);
    } finally {
      await log.release();
    }
    report("Added the Access application for agents at " + config.hostname + "/mcp.");
  }
  return bindings(config, cloud, log);
}

export async function teardownPlan(config: Installation, token: string): Promise<string[]> {
  const { cloud, log, env } = await prepare(cloudflare(token), config, {}, token);
  ensure(
    cloud.db && log.get("domain"),
    "The installation is incomplete. Review the installation record before removing any resources.",
  );
  await workers(env, token, "attached");
  return [
    "Read-only teardown plan for " +
      config.id +
      " in account " +
      cloud.account +
      ". Confirm recoverable backups before removing anything.",
    "Enable maintenance and drain all work. Confirm the reviewed account and resource IDs in Cloudflare.",
    cloud.zone
      ? "Detach " +
        config.hostname +
        " (" +
        domainId(log.get("domain")) +
        ") and verify DNS removal."
      : "Disable " +
        config.hostname +
        " on the control plane and verify route closure. Keep the shared account subdomain.",
    "Remove " +
      env.WORKER_NAME +
      " and " +
      env.GATEWAY_NAME +
      " with their runner and workflow after checking bindings.",
    "Remove only the Access apps and policies listed below after confirming they have no other users.",
    ...accessIds(log),
    "Retain database " +
      cloud.db +
      ", buckets " +
      bucketTypes.map((s) => config.prefix + "-" + s).join(", ") +
      ", the recovery vault and runtime secrets. Never delete the shared Secrets Store.",
  ];
}
