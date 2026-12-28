import { isDeepStrictEqual } from "node:util";
import { accountSubdomain, workersHostname } from "./hostname.ts";
import { Halt } from "./probes.ts";
import { ensure } from "./upgrade-api.ts";
import type { Installation } from "./scaffold.ts";
import type { Cloudflare, Journal } from "./provision-api.ts";

type Cloud = NonNullable<Installation["cloud"]>;
type Zone = { name: string; id: string; account: { id: string } };
type Identified = { id: string; name: string };

export function cloudId(value: string | undefined) {
  ensure(
    value && /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(value),
    "Invalid Cloudflare resource ID.",
  );
  return value;
}
// The only types for which Access can enforce the authentication method "mfa":
// https://developers.cloudflare.com/cloudflare-one/access-controls/policies/mfa-requirements/
const reportsMfa = new Set(["okta", "azureAD", "oidc", "saml"]);
export const mfaRequired = (config: Installation) => config.mfa !== "optional";

async function routing(api: Cloudflare, config: Installation, account?: string) {
  if (config.workersDevAccount) {
    const selected = config.workersDevAccount;
    const subdomain = await accountSubdomain(api, selected);
    ensure(
      config.hostname === workersHostname(config.prefix + "-control-plane", subdomain),
      "The account's workers.dev subdomain changed. Restore it before continuing.",
    );
    return { account: selected, zone: undefined };
  }
  const labels = config.hostname.split(".");
  let zone: Zone | undefined;
  while (labels.length > 1) {
    const name = labels.join(".");
    const zones = (
      await api.list<Zone>(
        "/zones?status=active&name=" +
          encodeURIComponent(name) +
          (account ? "&account.id=" + account : ""),
      )
    ).filter((z) => z.name === name && (!account || account === z.account.id));
    ensure(zones.length <= 1, "Ambiguous Cloudflare account. Choose --account ID.");
    if (zones.length) {
      zone = zones[0];
      break;
    }
    labels.shift();
  }
  ensure(
    zone,
    "No active Cloudflare zone for this hostname. Check Zone Read access and the selected account.",
  );
  return { account: cloudId(zone.account.id), zone: cloudId(zone.id) };
}

type Organization = { auth_domain: string };
type Provider = { id: string; type: string };

export async function inspectLogin(
  api: Cloudflare,
  account: string,
  idp?: string,
  requireMfa = false,
  pinned = false,
) {
  ensure(/^[a-f0-9]{32}$/.test(account), "Supply the Cloudflare account ID with --account.");
  if (idp !== undefined) cloudId(idp);
  const base = "/accounts/" + account + "/access";
  const { result: org } = await api.call<Organization>(base + "/organizations");
  ensure(
    typeof org?.auth_domain === "string" &&
      /^[a-z0-9-]+\.cloudflareaccess\.com$/.test(org.auth_domain),
    "Cloudflare Zero Trust is required. Configure the team and login provider before init.",
  );
  const providers = await api.list<Provider>(base + "/identity_providers");
  const candidates = providers.filter((p) => !idp || idp === p.id);
  ensure(
    candidates.length > 0,
    idp
      ? "This login provider is unavailable in the selected Zero Trust team. Check the Cloudflare provider ID."
      : "Configure a Zero Trust identity provider before init.",
  );
  const suitable = candidates.filter((p) => !requireMfa || reportsMfa.has(p.type));
  ensure(
    suitable.length > 0,
    pinned
      ? "This installation requires MFA. The pinned provider cannot report it. If deployment has never started, prepare a new directory with --mfa required and --idp for a provider that reports it. Preserve your Terraform changes. Otherwise keep the original directory and check status."
      : 'This installation requires MFA, but no selected Access identity provider reports it. Okta, Microsoft Entra ID, generic OIDC and generic SAML can. Cloudflare, emailed codes, GitHub and Google cannot. Add one that can, or set "mfa" to "optional" in terroir.json.',
  );
  // Emailed codes are the weakest sign-in. Use them only if nothing else is
  // configured, or if the operator selects them.
  const others = suitable.filter((p) => p.type !== "onetimepin");
  const choices = others.length ? others : suitable;
  for (const p of choices) {
    cloudId(p.id);
    ensure(
      typeof p.type === "string" && /^[a-zA-Z0-9_-]+$/.test(p.type),
      "Invalid identity provider type.",
    );
  }
  if (choices.length !== 1)
    throw new Halt(
      "Choose --idp ID from " + choices.map((p) => p.id + " (" + p.type + ")").join(", ") + ".",
    );
  const { id, type } = choices[0];
  // Provider responses may contain credentials. Return public identifiers only.
  return { account, team: org.auth_domain, idp: id, type };
}

export function describeLogin(login: Awaited<ReturnType<typeof inspectLogin>>) {
  return login.team + " / " + login.type + " " + login.idp;
}

export function selectLogin(config: Installation, options: { account?: string; idp?: string }) {
  const account = config.workersDevAccount ?? config.cloud?.account;
  const idp = config.idp ?? config.cloud?.idp;
  ensure(
    !idp || options.idp === undefined || options.idp === idp,
    "The --idp selection conflicts with this installation. Use its pinned provider.",
  );
  ensure(
    !account || options.account === undefined || options.account === account,
    "The --account selection conflicts with this installation. Use its pinned account.",
  );
  return { account: account ?? options.account, idp: idp ?? options.idp };
}

export async function discover(
  api: Cloudflare,
  config: Installation,
  options: { account?: string; idp?: string },
) {
  const pin = config.cloud;
  const { account, idp } = selectLogin(config, options);
  if (account !== undefined) cloudId(account);
  if (idp !== undefined) cloudId(idp);
  const { account: selected, zone } = await routing(api, config, account);
  // Do not lock out an existing installation whose owner can already sign in.
  const login = await inspectLogin(
    api,
    selected,
    idp,
    mfaRequired(config) && !pin?.deployed,
    !!(config.idp || pin?.idp),
  );
  const stores = await api.list<Identified>("/accounts/" + selected + "/secrets_store/stores");
  ensure(stores.length <= 1, "Unexpected number of Cloudflare Secrets Stores.");
  const cloud = {
    ...pin,
    account: selected,
    zone,
    team: login.team,
    idp: login.idp,
    store: stores.length ? cloudId(stores[0].id) : undefined,
  };
  ensure(
    !pin ||
      (pin.account === selected &&
        pin.zone === zone &&
        pin.idp === cloud.idp &&
        pin.team === cloud.team &&
        (!pin.store || pin.store === cloud.store)),
    "The selected account, zone, Access configuration or Secrets Store differs from the installation.",
  );
  return { cloud, login };
}

// Agents sign in here with an OAuth flow that Cloudflare runs. It issues
// assertions with their own audience, so the console never accepts them.
const agents = "/mcp";
const agentSignIn = {
  app_launcher_visible: false,
  oauth_configuration: {
    enabled: true,
    // Agents on the person's own computer. An operator can add the redirect
    // addresses of hosted agents in Cloudflare. The checks below allow that.
    dynamic_client_registration: {
      enabled: true,
      allow_any_on_localhost: true,
      allow_any_on_loopback: true,
      allowed_uris: [],
    },
    // A person signs in once a year. Access checks its policies again whenever it
    // renews the short token, so that one decides how soon a removal counts.
    grant: { access_token_lifetime: "15m", session_duration: "8760h" },
  },
};
const people: Record<string, { name: string; aud: string }> = {
  "": { name: "console", aud: "aud" },
  [agents]: { name: agents, aud: "mcpAud" },
};
// Keep this allowlist in sync with the machine paths in chapter 09.
const paths = [
  ...Object.keys(people),
  "/.well-known/terraform.json",
  "/oauth/token",
  "/api/v2/*",
  "/api/v1/admin/*",
  "/api/v1/ci/token-exchange",
  "/signed/*",
  "/internal/tf-http-backend/*",
  "/internal/tf-credentials/*",
  "/internal/executor/*",
];

interface App extends Identified {
  aud: string;
  type: string;
  domain?: string;
  destinations?: { uri?: string }[];
  self_hosted_domains?: string[];
  allowed_idps?: string[];
  policies?: { id: string }[];
  http_only_cookie_attribute?: boolean;
}
interface Policy extends Identified {
  decision: string;
  include: unknown[];
  require?: unknown[];
  exclude?: unknown[];
}

// After setup, owners can admit colleagues through Access. Keep the owner and
// chosen IdP mandatory, and MFA if the installation requires it. Never
// widen the machine bypass.
function roster(entries: unknown[], owner: string) {
  const email = { email: { email: owner } };
  return (
    entries.some((e) => isDeepStrictEqual(e, email)) &&
    entries.every((e) => {
      const rule = e as { email?: { email: string }; email_domain?: { domain: string } };
      if (typeof rule?.email?.email === "string")
        return (
          /^[^@* ]+@[^@* ]+$/.test(rule.email.email) &&
          isDeepStrictEqual(e, { email: { email: rule.email.email } })
        );
      const domain = rule?.email_domain?.domain;
      return (
        typeof domain === "string" &&
        /^[a-z0-9.-]+$/i.test(domain) &&
        isDeepStrictEqual(e, { email_domain: { domain } })
      );
    })
  );
}

function covers(pattern: string, host: string) {
  const domain = pattern
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .split("/")[0];
  // Access and Workers route wildcards can encompass the installation even
  // when there is no exact hostname in the inventory.
  const parts = domain.split("*").map((s) => s.replace(/[^a-z0-9_-]/g, (c) => "\\" + c));
  return new RegExp("^" + parts.join(".*") + "$").test(host);
}

export async function routeChecks(api: Cloudflare, zone: string, host: string, attached: boolean) {
  const base = "/zones/" + zone;
  const [routes, records] = await Promise.all([
    api.list<{ pattern: string }>(base + "/workers/routes"),
    attached
      ? []
      : api.list<{ id: string }>(base + "/dns_records?name=" + encodeURIComponent(host)),
  ]);
  ensure(
    !records.length && !routes.some((r) => covers(r.pattern, host)),
    "A DNS record or Worker route already covers the hostname. Choose an unused hostname.",
  );
}

export async function access(
  api: Cloudflare,
  config: Installation,
  cloud: Cloud,
  log: Journal,
  create = false,
) {
  const base = "/accounts/" + cloud.account + "/access";
  const [apps, policies] = await Promise.all([
    api.list<App>(base + "/apps"),
    api.list<Policy>(base + "/policies"),
  ]);
  const host = config.hostname;
  for (const app of apps) {
    const names = [
      app.domain,
      ...(app.self_hosted_domains ?? []),
      ...(app.destinations ?? []).map((d) => d.uri),
    ].filter((s): s is string => !!s);
    if (!names.some((name) => covers(name, host))) continue;
    const path = paths.find((p) => log.get("app" + p) === app.id);
    ensure(
      path !== undefined && names.every((name) => name === host + path),
      "An unexpected Access application covers the hostname. Review matching domains and paths.",
    );
  }
  const ids = new Map<string, string>();
  for (const kind of ["members", "machine"]) {
    const human = kind === "members";
    const key = "policy-" + kind;
    const definition = {
      name: config.prefix + " " + kind,
      decision: human ? "allow" : "bypass",
      include: human ? [{ email: { email: config.owner } }] : [{ everyone: {} }],
      require: human && mfaRequired(config) ? [{ auth_method: { auth_method: "mfa" } }] : [],
    };
    const id = log.get(key);
    if (id) {
      const p = policies.find((v) => v.id === id);
      ensure(
        p &&
          p.name === definition.name &&
          p.decision === definition.decision &&
          (human && log.get("domain")
            ? roster(p.include, config.owner)
            : isDeepStrictEqual(p.include, definition.include)) &&
          !p.exclude?.length,
        "Installed Access policy changed or missing. Review owner and machine rules.",
      );
      ensure(
        isDeepStrictEqual(p.require ?? [], definition.require),
        human
          ? 'The members policy in Access does not match "mfa" in terroir.json. With "required" the policy must require only the MFA authentication method, with "optional" nothing. Correct the one that is wrong.'
          : "Installed Access policy changed. Remove the requirement from the machine rule.",
      );
      ids.set(kind, id);
    } else {
      ensure(!log.get("domain"), "Missing policy receipt for the deployed installation.");
      ensure(
        !policies.some((p) => p.name === definition.name),
        "Access policy name in use. Inspect the original creation before retrying.",
      );
      if (create) {
        const { result } = await api.call<Identified>(base + "/policies", "POST", definition);
        await log.put(key, cloudId(result.id));
        ids.set(kind, result.id);
      }
    }
  }
  for (const path of paths) {
    const key = "app" + path;
    const id = log.get(key);
    const human = people[path];
    const policyId = ids.get(human ? "members" : "machine");
    const name = config.prefix + " " + (human?.name ?? path);
    const domain = host + path;
    const a = apps.find((v) => v.id === id);
    // People can do without agents, so this one may be missing. An upgrade adds
    // it to an older installation, and again if someone deleted it.
    const optional = path === agents && !!log.get("domain");
    if (id && !(optional && !a)) {
      ensure(a, "Missing Access application for " + domain + ".");
      const endpoint = base + "/apps/" + cloudId(id);
      const attached = a.policies ?? (await api.list<{ id: string }>(endpoint + "/policies"));
      const detail =
        human && a.http_only_cookie_attribute === undefined
          ? (await api.call<App>(endpoint)).result
          : a;
      ensure(
        a.name === name &&
          a.type === "self_hosted" &&
          a.domain === domain &&
          attached.length === 1 &&
          policyId &&
          attached[0].id === policyId &&
          (!human ||
            (/^[a-f0-9]{64}$/.test(a.aud) &&
              (!log.get(human.aud) || a.aud === log.get(human.aud)) &&
              detail.http_only_cookie_attribute === true &&
              isDeepStrictEqual(detail.allowed_idps, [cloud.idp]))),
        "Installed Access application changed or missing. Check " + domain + " before resuming.",
      );
      if (create && human) await log.put(human.aud, a.aud);
    } else {
      ensure(
        !log.get("domain") || optional,
        "Missing application receipt for the deployed installation.",
      );
      ensure(
        !apps.some((a) => a.name === name),
        "An existing Access application has the same name. Inspect the account before resuming.",
      );
      if (!create) continue;
      ensure(policyId, "Expected Access policy not found.");
      if (id && human) await log.forget(key, human.aud);
      const { result } = await api.call<App>(base + "/apps", "POST", {
        name,
        type: "self_hosted",
        domain,
        policies: [{ id: policyId, precedence: 1 }],
        ...(human
          ? {
              allowed_idps: [cloud.idp],
              session_duration: "8h",
              http_only_cookie_attribute: true,
              ...(path === agents ? agentSignIn : {}),
            }
          : { app_launcher_visible: false }),
      });
      await log.put(key, cloudId(result.id));
      if (human) {
        ensure(/^[a-f0-9]{64}$/.test(result.aud), "Missing Access audience for " + domain + ".");
        await log.put(human.aud, result.aud);
      }
    }
  }
  // Whether agents already had their sign-in.
  return apps.some((a) => a.id === log.get("app" + agents)) && !!log.get(people[agents]!.aud);
}

export function accessIds(log: Journal) {
  return [...paths.map((p) => "app" + p), "policy-members", "policy-machine"]
    .filter((k) => k !== "app" + agents || log.get(k))
    .map((k) => k + " " + cloudId(log.get(k)));
}
