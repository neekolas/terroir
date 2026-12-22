import { exchange, requireLatest, settings, type Permission } from "../../shared/src/client.ts";
import { execute, flag, input, output, requireThat } from "../../shared/src/github.ts";

execute(async () => {
  const permission = input("permission", "plan");
  requireThat(["read", "plan", "queue", "apply"].includes(permission), "Unknown permission");
  const config = settings(permission as Permission);
  const exportToken = flag("export-tf-token", true);
  requireThat(
    !exportToken || !config.hostname.includes(":"),
    "Terraform token export requires a DNS hostname without a port",
  );
  await requireLatest(config, {
    deadline: Date.now() + 30_000,
    signal: AbortSignal.timeout(30_000),
  });
  const grant = await exchange(config);
  output("token", grant.token);
  output("token-id", grant.token_id);
  output("expires-at", grant.expires_at);
  output("d1-bookmark", grant.bookmark);
  if (exportToken) {
    const name = "TF_TOKEN_" + config.hostname.replaceAll("-", "__").replaceAll(".", "_");
    output(name, grant.token, "GITHUB_ENV");
    output("tf-token-env-var", name);
  }
});
