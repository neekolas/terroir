import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { installedWorkspace, submitOrganization } from "../../../../tools/bootstrap/owner.ts";
import { ownerConnection, openBrowser } from "../../../../tools/bootstrap/owner-login.ts";
import { sha256 } from "../../../../tools/bootstrap/refresh.ts";
import { releaseIdentity } from "../../../../tools/bootstrap/runtime.ts";
import {
  archive,
  readInstallation,
  verifyInstallation,
} from "../../../../tools/bootstrap/scaffold.ts";
import { Halt } from "../../../../tools/bootstrap/probes.ts";
import { demoApis, demoInventory } from "./demo.ts";
import { api, inventory, patchUpgrade, unsupportedVersion } from "./source.ts";
import { assistant, type Setup } from "./assistant.ts";
import { journal } from "./checkpoint.ts";
import { MigrationError } from "./model.ts";
import { serve } from "./server.ts";
import { page, css } from "./page.ts";
import { browser } from "./browser.ts";

export function rehearsal(): Setup {
  const data = demoInventory();
  const demo = demoApis(data);
  return {
    demo: true,
    scope: sha256("demo"),
    source: demo.source,
    destination: "tf.acme.example/acme",
    maxBytes: 95 * 1024 * 1024,
    scan: async () => structuredClone(data),
    async submit(save) {
      save();
      return undefined;
    },
    async connect() {
      return { api: demo.destination, output: async () => demo.targets };
    },
  };
}

function live(
  root: string,
  host: string,
  org: string,
  artifacts: string[],
  upgradePatches: boolean,
): Setup {
  const token = process.env.TERROIR_SOURCE_TOKEN;
  if (!token?.trim()) throw new Halt("Set TERROIR_SOURCE_TOKEN for the source account.");
  if ((process.env.TERROIR_SOURCE_HOST ?? "app.terraform.io") !== host)
    throw new Halt("Set TERROIR_SOURCE_HOST independently to the approved source host.");
  const source = api({ origin: "https://" + host, org, token }, fetch, artifacts);
  const config = readInstallation(root);
  const origin = "https://" + config.hostname;
  if (new URL(source.endpoint.origin).origin === origin)
    throw new Halt("Choose a separate source host.");
  const scope = sha256(
    JSON.stringify([host, org, origin, config.organization, config.id, config.cloud?.fingerprint]),
  );
  async function login() {
    verifyInstallation(root, releaseIdentity());
    const latest = readInstallation(root);
    if (
      !config.cloud?.fingerprint ||
      latest.cloud?.fingerprint !== config.cloud.fingerprint ||
      latest.id !== config.id ||
      latest.hostname !== config.hostname ||
      latest.organization !== config.organization
    )
      throw new MigrationError("Restore the verified installation directory before continuing.");
    // A manual lock and pending upload belong to the specific issuing token.
    // A new browser login on resume could not release an interrupted transfer.
    const credential = process.env.TERROIR_OWNER_TOKEN;
    if (!credential || process.env.TERROIR_OWNER_HOST !== config.hostname)
      throw new MigrationError(
        "Restart with TERROIR_OWNER_TOKEN and TERROIR_OWNER_HOST for this installation. Reuse the same token for --resume.",
      );
    const owner = await ownerConnection(origin);
    const ws = await installedWorkspace(owner, config.id, config.cloud.fingerprint);
    const destination = api({ origin, org: config.organization, token: credential });
    return { owner, ws, destination };
  }
  return {
    demo: false,
    scope,
    source,
    destination: config.hostname + "/" + config.organization,
    // The prototype validates the raw JSON locally and keeps it in memory.
    maxBytes: Math.min(config.maxBodyBytes ?? 95 * 1024 * 1024, 256 * 1024 * 1024),
    async scan() {
      const data = await inventory(source);
      for (const w of data.workspaces) {
        const pin = patchUpgrade(w.version);
        if (!pin) continue;
        if (!upgradePatches) {
          w.blockers = w.blockers.map((b) =>
            b === unsupportedVersion
              ? "Review required_version before using --upgrade-patches for " + pin + "."
              : b,
          );
          continue;
        }
        w.blockers = w.blockers.filter((b) => b !== unsupportedVersion);
        w.warnings.push(
          "Check required_version before upgrading from " + w.version + " to " + pin + ".",
        );
        w.sourceVersion = w.version;
        w.version = pin;
      }
      return data;
    },
    async submit(save) {
      const { owner, ws } = await login();
      const bytes = archive(root);
      save();
      const { data } = await submitOrganization(owner, ws, bytes);
      return origin + "/workspaces/" + ws + "/runs/" + data.id;
    },
    async connect() {
      const { ws, destination } = await login();
      return {
        api: destination,
        async output(name) {
          const rows = await destination.list(
            "/workspaces/" + ws + "/current-state-version-outputs",
          );
          return rows.find(
            (row) => row.attributes.name === name && row.attributes.sensitive === false,
          )?.attributes.value;
        },
      };
    },
  };
}

export async function migrate(
  args: string[],
  json: boolean,
  Usage: new (message: string) => Error,
) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      tokens: true,
      options: {
        demo: { type: "boolean" },
        generate: { type: "boolean" },
        transfer: { type: "boolean" },
        "writers-stopped": { type: "boolean" },
        "upgrade-patches": { type: "boolean" },
        from: { type: "string" },
        organization: { type: "string" },
        "artifact-hosts": { type: "string" },
        "dry-run": { type: "boolean" },
        resume: { type: "boolean" },
        "no-browser": { type: "boolean" },
      },
    });
  } catch {
    throw new Usage(
      "Check the migration options. Supply credentials only through the environment.",
    );
  }
  const { positionals, tokens, values } = parsed;
  const {
    demo,
    generate,
    transfer,
    "writers-stopped": stopped,
    from,
    organization,
    resume,
    "dry-run": dry,
    "no-browser": manual,
    "artifact-hosts": hosts,
  } = values;
  const flags = tokens.filter((t) => t.kind === "option").map((t) => t.name);
  if (
    new Set(flags).size !== flags.length ||
    (json && !dry && !generate && !transfer) ||
    (dry && (manual || resume || generate || transfer)) ||
    (generate && (manual || resume || transfer)) ||
    (transfer && (manual || !resume)) ||
    !!transfer !== !!stopped
  )
    throw new Usage(
      "Choose --dry-run, --generate or --resume --transfer --writers-stopped for terminal use. Supply each option once.",
    );
  if (
    demo
      ? positionals.length ||
        from !== undefined ||
        organization !== undefined ||
        resume ||
        hosts !== undefined ||
        values["upgrade-patches"]
      : positionals.length !== 1 ||
        !from ||
        !/^[a-z0-9.-]+(:\d+)?$/.test(from) ||
        !organization ||
        !/^[\w-]{1,128}$/.test(organization)
  )
    throw new Usage("Use --demo or a directory with --from HOST and --organization NAME.");
  const root = resolve(positionals[0] ?? ".");
  try {
    const setup = demo
      ? rehearsal()
      : live(root, from!, organization!, hosts?.split(",") ?? [], !!values["upgrade-patches"]);
    if (!dry && !demo) {
      verifyInstallation(root, releaseIdentity());
      setup.journal = journal(root, setup.scope, !!resume);
    }
    try {
      const handle = assistant(setup);
      if (transfer) {
        const { digest, review } = await handle("status", {});
        await handle("check", { digest, review });
        const result = await handle("transfer", { digest, review, stopped });
        return {
          phase: "verified",
          receipts: result.receipts,
          digest,
          message:
            "Verified " +
            result.receipts.length +
            " workspaces. Keep sources locked until cutover. Review destination plans before enabling writers.",
        };
      }
      if (dry || generate) {
        const { all } = await handle("scan", {});
        const blocked = all!.workspaces.flatMap((w) => w.blockers.map((b) => w.name + " — " + b));
        if (generate && (demo || !blocked.length)) {
          const selected = all!.workspaces.filter((w) => !w.blockers.length);
          const { file, hcl, digest, review } = await handle("preview", {
            projects: all!.projects.map((p) => p.id),
            teams: all!.teams.map((t) => t.id),
            workspaces: selected.map((w) => w.id),
          });
          const warnings = [
            ...all!.warnings,
            ...selected.flatMap((w) => w.warnings.map((note) => w.name + " — " + note)),
          ];
          if (demo) return { phase: "preview", message: hcl, warnings: [...warnings, ...blocked] };
          await handle("write", { digest, review });
          return {
            phase: "generated",
            files: [file],
            digest,
            warnings,
            message:
              "Review the generated file. Run terroir apply on this directory and approve the organization plan before using --resume.",
          };
        }
        return {
          phase: "inventory",
          inventory: all,
          message:
            all!.projects.length +
            " projects, " +
            all!.teams.length +
            " teams, " +
            all!.workspaces.length +
            " workspaces. No changes made.",
          warnings: all!.warnings,
          blockers: blocked,
          changes: all!.workspaces.map(
            (w) =>
              w.name +
              " · " +
              w.version +
              " · " +
              (w.serial === undefined
                ? w.blockers.length
                  ? "unverified"
                  : "empty"
                : "serial " + w.serial),
          ),
        };
      }
      const server = await serve({
        page,
        script: "(" + browser.toString() + ")()",
        css,
        demo: !!demo,
        handle,
      });
      const stop = () => {
        void handle("pause", {}).catch(() => {});
        server.close();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      try {
        console.error(
          demo
            ? "Offline rehearsal. No account or file changes."
            : "Keep this link private. Use --resume after a restart.",
        );
        if (manual) console.error(server.url);
        else openBrowser(server.url);
        await server.done;
      } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
      }
      return { phase: "stopped", message: "Migration assistant closed." };
    } finally {
      setup.journal?.close();
    }
  } catch (error) {
    if (error instanceof MigrationError) throw new Halt(error.message);
    throw error;
  }
}
