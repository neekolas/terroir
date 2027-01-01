const operator = "Set CLOUDFLARE_API_TOKEN in the environment for the installation account.";
const owner = 'Sign in as the owner with HOME="./platform.private" terraform login <hostname>.';
const inspect = "Inspect the last operation and run terroir status <directory> before retrying.";
const drain =
  "Drain the installation under maintenance. Leave maintenance on if verification fails.";

interface Help {
  title: string;
  args?: string;
  prepare: string;
  effect: string;
  recover: string;
  example?: string;
}

const catalog = {
  migrate: {
    title: "Bring projects, teams and current state into Terroir",
    args: "(--demo | <directory> --from HOST --organization NAME [--artifact-hosts HOST,...] [--upgrade-patches]) [--dry-run | --generate | --resume [--transfer --writers-stopped]] [--no-browser]",
    example:
      "migrate --demo\n  terroir migrate ./plans/terroir --from app.terraform.io --organization acme",
    prepare:
      "Use --demo for an offline rehearsal. For a real scan set TERROIR_SOURCE_TOKEN. For Enterprise or Europe also set TERROIR_SOURCE_HOST to the approved source host. Supply TERROIR_OWNER_HOST and the same TERROIR_OWNER_TOKEN for the transfer and any retries.",
    effect:
      "Use --dry-run for inventory only. Use --upgrade-patches to propose a newer tested patch in the same minor version. The local assistant writes reviewed Terraform, queues a plan for owner approval and copies current state after you stop writers.",
    recover:
      "Keep the local link private. Restart with --resume and the same directory, hosts and organization. Migrated sources stay locked.",
  },
  local: {
    title: "Start a disposable local Terroir service",
    args: "",
    example: "local",
    prepare: "Install the pnpm and Terraform versions in the local guide and trust your mkcert CA.",
    effect: "Runs Terraform on this machine. Use only synthetic data. Keep the owner link private.",
    recover: "Press Ctrl+C to discard local state.",
  },
  "check-login": {
    title: "Check Cloudflare Zero Trust before initialization",
    args: "--account ID [--idp ID]",
    example: "check-login --account ACCOUNT_ID --json",
    prepare:
      "Use a temporary API token with Access organization and identity provider read access.\nFor --json, inject CLOUDFLARE_API_TOKEN through the host.",
    effect:
      "Reads the team and provider settings. Does not change Cloudflare or test a user login.",
    recover:
      "Confirm the account and configure login before init. Pass the selected Cloudflare provider ID to init --idp.",
  },
  init: {
    title: "Create a shareable organization directory",
    args: "<directory> [--account ID | --hostname HOST] [--org NAME] [--owner EMAIL] [--idp ID] [--recovery cloudflare-only|infisical|external|file] [--vault-project ID --vault-env ENV --vault-path PATH] [--mfa required|optional]",
    prepare:
      "Run check-login first. Use --idp with the returned Cloudflare provider ID.\nSet up your account's workers.dev subdomain. Supply the account ID at the prompt, with --account or in CLOUDFLARE_ACCOUNT_ID.\nEnter a temporary token at the hidden prompt or set CLOUDFLARE_API_TOKEN.\nFor a custom domain, use --hostname tf.example.org instead. This works offline.\nRecovery defaults to cloudflare-only. Losing the only key makes encrypted state unrecoverable.\nFor file recovery, specify --recovery-dir DIR during install.\nSign-in does not require MFA. Use --mfa required if your Access identity provider reports it.",
    effect:
      "Reads the workers.dev subdomain by default. Writes Terraform files, release pins and agent instructions locally. No cloud writes or saved credentials.",
    recover: "Edit workspaces.tf and run terroir install with the same directory.",
    example:
      "init ./plans/terroir --account ACCOUNT_ID --org acme --owner owner@example.org --idp ID --recovery file",
  },
  install: {
    title: "Deploy to Cloudflare and open the first remote plan",
    args: "<directory> [--account ID] [--idp ID] [--recovery-dir DIR] [--dry-run | --confirm SHA256] [--deploy-only] [--retry RUN --reason TEXT]",
    prepare:
      "The provider selected at init is reused. Use --idp only for an unpinned directory.\nUse a temporary Cloudflare API token. For workers.dev the account must match init. For file recovery, choose an existing private folder outside the project. Use --dry-run --json to review a headless deployment.",
    effect:
      "Confirms deployment before writes. --deploy-only stops before owner sign-in. The owner approves Terraform in the browser.",
    recover:
      "Rerun install from the same directory. Only retry a failed run after checking the outcome.",
  },
  apply: {
    title: "Queue an organization change for owner review",
    prepare: "Review the Terraform changes and sign in as the owner.",
    effect: "Uploads the configuration and queues a remote run. Never approves a plan.",
    recover: "Inspect the existing run before making more changes.",
  },
  "teardown-plan": {
    title: "Inspect the Cloudflare inventory and plan manual retirement",
    prepare: "Use a temporary Cloudflare token and the installed directory.",
    effect: "Shows ordered removal steps without deleting resources, archives or keys.",
    recover: "Preserve recovery evidence and verify the inventory before manual removal.",
  },
  instructions: {
    title: "Print operating instructions for a local or cloud agent",
    args: "",
    example: "instructions --json",
    prepare: "Use the npm version recorded in the release lock.",
    effect: "Works offline without an installation.",
    recover: "No files are written.",
  },
  status: {
    title: "Check installation progress and find the next step",
    prepare: "Use the generated directory. A legacy installation also needs its private sibling.",
    effect:
      "Reports known versions, the current phase and any blockers. An unknown version is null in JSON.",
    recover:
      "Keep the installation and its receipts together. Reconcile conflicting evidence before continuing.",
  },
  infra: {
    title: "Plan and apply Cloudflare infrastructure",
    prepare: "Review installation.auto.tfvars. Use Terraform 1.17.3. " + operator,
    effect: "Runs interactive Terraform against local state. Review the plan before accepting.",
    recover:
      "After an interruption, reconcile the account with local state before running infra again.",
  },
  seed: {
    title: "Store the escrowed encryption seed in Cloudflare",
    args: "<directory> <public-sha256>",
    prepare:
      "Use the 64 lowercase hex digits from init. Check the escrow copy with terroir fingerprint. " +
      operator,
    effect:
      "Requires a clean plan. Creates one secret. Never enter the seed itself as an argument.",
    recover:
      "If the upload outcome is unknown, check the account audit history and secret metadata. Do not replace the key.",
    example: 'seed ./platform "$PUBLIC_SHA256"',
  },
  deploy: {
    title: "Deploy the private Workers and runner for the first time",
    prepare: "Complete seed first. " + operator,
    effect:
      "Applies database migrations and installs the gateway, service, runner and temporary setup credential.",
    recover:
      "If interrupted, inspect migration history, Worker versions and private deployment receipts before attaching a domain.",
  },
  domain: {
    title: "Attach the custom domain and test routing",
    prepare: "Confirm both private Workers are deployed and the hostname is unused. " + operator,
    effect:
      "Runs an interactive Terraform apply to attach the domain, then probes the installation.",
    recover:
      "For propagation delays, rerun probe. Inspect Terraform state before repeating the domain apply.",
  },
  probe: {
    title: "Test public discovery, authentication and Access redirects",
    prepare: "Run from outside the zone after attaching the domain.",
    effect: "Makes read-only HTTP requests. Test an interactive owner sign-in separately.",
    recover: "Check DNS, Access paths and Worker routes before proceeding to org.",
  },
  org: {
    title: "Import the organization and create the bootstrap workspace",
    prepare: "Review the staged org.tf and confirm owner sign-in works. " + operator,
    effect:
      "Runs an interactive Terraform apply, records the state digest and revokes the setup credential.",
    recover:
      "If the credential expired or the apply was interrupted, inspect state and use org-owner.",
  },
  "org-owner": {
    title: "Recover an interrupted organization setup as the owner",
    prepare: "Reconcile any partial apply before migration. " + owner + " " + operator,
    effect: "Revokes setup access before applying the reviewed organization configuration.",
    recover: inspect,
  },
  revoke: {
    title: "End temporary setup access",
    prepare: owner,
    effect:
      "Revokes the initial setup bearer. This leaves owner and Cloudflare credentials intact.",
    recover: "Use org-owner to continue an incomplete organization setup after revocation.",
  },
  cutover: {
    title: "Migrate bootstrap state into Terroir once",
    prepare: "Stop other writers. Confirm the target workspace is empty. " + owner,
    effect:
      "Backs up local state, writes the cloud backend, prompts for migration and verifies the initial copy.",
    recover:
      "If interrupted, keep writers stopped and compare both heads. Never force-copy over an existing head.",
  },
  verify: {
    title: "Verify the initial state migration before any later writes",
    prepare: "Keep the original private backup and prevent writes. " + owner,
    effect:
      "Compares the first finalized cloud version to the protected local backup and records both identities.",
    recover:
      "On mismatch, preserve both copies. Investigate the migration before admitting any writes.",
  },
  upgrade: {
    title: "Upgrade the core and run one owner-approved bootstrap apply",
    args: "<directory> [--dry-run | --resume [--approve <run-id> | --retry <upgrade-id>]]",
    prepare:
      "Run the target CLI version against the existing platform directory. Review proposed file changes with --dry-run.",
    effect:
      "Pauses the UI and normal runs, drains writers, upgrades the service and plans the updated root. Review the exact plan before approving. The CLI verifies the deployment before reopening.",
    recover:
      "Keep maintenance enabled after interruption. Use --resume to inspect progress before taking any further action.",
    example:
      "upgrade ./plans/terroir\n  terroir upgrade ./plans/terroir --dry-run\n  terroir upgrade ./plans/terroir --resume --approve <run-id>",
  },
  gateway: {
    title: "Deploy the applied cloud grant manifest under maintenance",
    prepare: "Review gateway_manifest and revoke active grants. " + owner + " " + operator,
    effect:
      "Updates the private gateway and verifies the deployed digest. Verify each cloud exchange before enabling access.",
    recover: drain,
  },
  release: {
    title: "Redeploy the core under operator-managed maintenance",
    prepare: "For version changes use upgrade. " + owner + " " + operator,
    effect:
      "Applies database migrations and deploys the control plane and runner using current Terraform outputs.",
    recover: drain,
  },
  "gateway-digest": {
    title: "Compute the SHA-256 of the normalized cloud grant manifest",
    args: "<file>",
    prepare:
      "Use the gateway.json saved by the operator or the output of terraform output -json gateway_manifest.",
    effect: "Validates the manifest locally and prints its digest without displaying any grants.",
    recover:
      "If the deployed digest differs, stop. Compare the applied manifest with the private Worker deployment.",
    example: "gateway-digest ./platform.private/gateway.json",
  },
  fingerprint: {
    title: "Verify an escrow copy against the public fingerprint from init",
    args: "--pq-seed-file <file>",
    prepare: "Use the original seed file on a trusted host with mode 0400 or 0600.",
    effect:
      "Prints the public key SHA-256 offline. Compare it to the fingerprint recorded independently at setup.",
    recover: "If the values differ, stop and locate the correct seed before proceeding.",
    example: "fingerprint --pq-seed-file ./platform.private/pq-seed",
  },
  "pull-state": {
    title: "Recover a verified state copy from R2 without the service",
    args: "--workspace-id ID --version-id ID --sha256 HEX --writers-fenced [--max-body-bytes BYTES]\n  (--installation DIR --destination-helper PATH [--recovery-dir DIR] | --account-id ID --bucket NAME --pq-seed-file FILE --out FILE)",
    prepare:
      "Stop all writers independently. Prove the latest version ID and SHA-256 from receipts. Verify the seed fingerprint. Set read-only R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and optional R2_SESSION_TOKEN in the environment.",
    effect:
      "Verifies the committed state before sending it to a trusted remote storage helper. The legacy --out path explicitly writes a private file. --writers-fenced confirms you stopped writers. The command cannot stop them. The default limit is 95 MiB.",
    recover:
      "Keep writers stopped if evidence conflicts. Check commit receipts and pending checkpoints before repair.",
    example:
      'pull-state --installation ./plans/terroir --workspace-id "$WORKSPACE_ID" --version-id "$VERSION_ID" --sha256 "$SHA256" --destination-helper /trusted/backup --writers-fenced',
  },
} satisfies Record<string, Help>;

export type Command = keyof typeof catalog;

export function known(name: string): name is Command {
  return Object.hasOwn(catalog, name);
}

export function help(step?: Command) {
  const options = [
    "  --json       Write a redacted status object to stdout. Interactive steps still require review.",
    "  -h, --help   Show help without running anything.",
    "",
    "Exit codes   0 success   1 failed   2 invalid arguments   3 blocked",
  ];
  if (!step) {
    return [
      "Terroir   Install, upgrade and recover a self-hosted Terraform service",
      "",
      "Usage   terroir <command> [arguments] [--json]",
      "        terroir <command> --help",
      "        terroir --version",
      "",
      "Start   terroir check-login --account ACCOUNT_ID",
      "        terroir init ./plans/terroir --idp PROVIDER_ID",
      "        terroir install ./plans/terroir",
      "",
      ...Object.entries(catalog)
        .filter(([name]) =>
          [
            "local",
            "migrate",
            "check-login",
            "init",
            "install",
            "apply",
            "instructions",
            "status",
            "upgrade",
            "pull-state",
            "gateway-digest",
            "teardown-plan",
          ].includes(name),
        )
        .map(([name, entry]) => "  " + name.padEnd(17) + entry.title),
      "",
      ...options,
      "",
      "Use a pinned CLI version. Inject credentials through the host or hidden prompts.",
    ].join("\n");
  }
  const entry: Help = catalog[step];
  return [
    entry.title,
    "",
    "Usage   terroir " +
      step +
      (entry.args === "" ? "" : " " + (entry.args ?? "<directory>")) +
      (step === "local" ? "" : " [--json]"),
    "",
    entry.prepare,
    entry.effect,
    entry.recover,
    "",
    "Examples",
    "  terroir " +
      (entry.example ??
        step +
          (["install", "apply", "status", "teardown-plan"].includes(step)
            ? " ./plans/terroir"
            : " ./platform")),
    "",
    ...(step === "upgrade"
      ? [
          "  --dry-run    Preview changes to managed files offline.",
          "  --resume     Continue the current upgrade using its original target version.",
          "  --approve    Approve only the reviewed run ID. Use with --resume.",
          "  --retry      Request a new plan for this upgrade ID after reconciling the prior attempt.",
          "               Use with --resume. Never retry a running apply.",
        ]
      : []),
    ...(step === "local" ? options.slice(1) : options),
  ].join("\n");
}
