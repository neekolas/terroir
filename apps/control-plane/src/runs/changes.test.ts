import { plannedChanges } from "@terroir-infra/domain";
import { expect, test } from "vitest";
import { planDisplay } from "./display";

// Owner: runs. Agents and the web page read a plan this way.
test("planned changes name what changes and what forces a replacement, without any value", async () => {
  const secret = "s3cret";
  const instance = {
    address: `module.net["${secret}"].aws_instance.web[0]`,
    mode: "managed",
    type: "aws_instance",
    name: "web",
    index: 0,
    provider_name: "registry.terraform.io/hashicorp/aws",
    change: {
      actions: ["delete", "create"],
      before: { ami: secret, tags: { [secret]: "a" }, size: "same", id: secret },
      after: { ami: secret + 2, tags: { [secret]: "b" }, size: "same" },
      after_unknown: { id: true },
      replace_paths: [["ami"], ["tags", secret]],
    },
  };
  const plan = {
    format_version: "1.2",
    errored: false,
    variables: { password: { value: secret } },
    prior_state: { values: secret },
    resource_changes: [
      instance,
      {
        ...instance,
        address: "aws_instance.new",
        previous_address: `aws_instance.old["${secret}"]`,
        index: undefined,
        change: { actions: ["no-op"], before: { ami: secret }, after: { ami: secret } },
      },
    ],
    output_changes: { url: { actions: ["update"], before: secret, after: secret + 2 } },
  };
  const body = new Response(JSON.stringify(plan)).body!;
  const changes = plannedChanges(JSON.parse(await planDisplay(body as never, true)));
  expect(JSON.stringify(changes)).not.toContain(secret);
  expect(changes).toEqual([
    {
      address: "module.net[…].aws_instance.web[0]",
      action: "Replace · destroy first",
      destructive: true,
      attributes: ["ami", "tags", "id?"],
      forcesReplacement: ["ami", "tags"],
    },
    {
      address: "aws_instance.new",
      movedFrom: "aws_instance.old[…]",
      action: "Move",
      destructive: false,
      attributes: [],
      forcesReplacement: [],
    },
    {
      address: "output.url",
      action: "Update",
      destructive: false,
      attributes: [],
      forcesReplacement: [],
    },
  ]);
});
