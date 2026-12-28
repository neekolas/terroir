import * as fc from "fast-check";
import { expect, it } from "vitest";
import { mask, parseValues, sensitiveValues } from "./src/mask.ts";
import { ProtectedLog } from "./src/protected-log.ts";

const secret = (value: string, hcl = false) => ({ value, hcl });

// The oracle decodes what a reader would decode. It shares no code with the mask.
it("hides a secret that an error quotes in another encoding", () => {
  const alphabet = fc.constantFrom(...'abcXYZ0189/+=&@:%"\\<> é\n$');
  const writers: [(s: string) => string, (s: string) => string][] = [
    [(s) => s, (s) => s],
    [(s) => JSON.stringify(s), (s) => s.replace(/\\(.)/g, (_, c) => (c === "n" ? "\n" : c))],
    [
      encodeURIComponent,
      (s) =>
        s.replace(/(%[0-9A-F]{2})+/g, (c) => {
          try {
            return decodeURIComponent(c);
          } catch {
            return c;
          }
        }),
    ],
    [
      (s) => Buffer.from("user:" + s).toString("base64"),
      (s) =>
        s
          .split("[sensitive]")
          .map((part, i) =>
            // The first part keeps its alignment. A tail has at most one group left.
            i ? "" : Buffer.from(part, "base64").toString(),
          )
          .join(""),
    ],
  ];
  return fc.assert(
    fc.asyncProperty(
      fc.array(alphabet, { minLength: 12, maxLength: 60 }).map((c) => c.join("")),
      fc.constantFrom(...writers),
      async (value, [write, read]) => {
        const [text] = await mask([`refused (${write(value)}) by host`], [secret(value)]);
        expect(text).toMatch(/^refused \(/);
        expect(text).toMatch(/\) by host$/);
        const decoded = read(text.slice(9, -9));
        for (let at = 0; at + 6 <= value.length; at++)
          expect(decoded).not.toContain(value.slice(at, at + 6));
      },
    ),
  );
});

it("keeps ordinary words when a short value or an object is secret", async () => {
  const [text] = await mask(
    ['pin 4821 refused on port 48211 with enabled = true and region "us" for password hunter22'],
    [secret("4821"), secret("true"), secret('{ region = "us", password = "hunter22" }', true)],
  );
  expect(text).toBe(
    'pin [sensitive] refused on port 48211 with enabled = [sensitive] and region "[sensitive]" for password [sensitive]',
  );
});

it("finds secrets that only the saved plan records", () => {
  const found = sensitiveValues({
    variables: { token: { value: "from-a-file" }, region: { value: "public" } },
    configuration: { root_module: { variables: { token: { sensitive: true }, region: {} } } },
    prior_state: {
      values: {
        root_module: {
          child_modules: [
            {
              resources: [
                {
                  values: { id: "public", keys: ["read-now"] },
                  sensitive_values: { keys: [true] },
                },
              ],
            },
          ],
        },
      },
    },
    resource_changes: [
      { change: { before: { a: "replaced" }, before_sensitive: { a: true }, after_sensitive: {} } },
    ],
  }).map(({ value }) => value);
  expect(found.sort()).toEqual(["from-a-file", "read-now", "replaced"]);
});

const event = (fields: object) => JSON.stringify({ "@module": "terraform.ui", ...fields }) + "\n";
const failed = (...events: object[]) => {
  const log = new ProtectedLog("apply");
  const shown = log.write(
    [
      event({ type: "version", terraform: "1.17.3", ui: "1.3" }),
      ...events.map(event),
      event({
        type: "diagnostic",
        "@level": "error",
        diagnostic: {
          summary: "Login failed",
          detail: "Password hunter22 was refused",
          range: { filename: "main.tf", start: { line: 4 } },
        },
      }),
    ].join(""),
  );
  expect(shown).toBe("");
  return log;
};

it("explains an error, but not when a secret in it can't be known", async () => {
  const explained = await failed().details([secret("hunter22")]);
  expect(explained).toContain("Password [sensitive] was refused");
  expect(explained).toContain("main.tf line 4");
  const ephemeral = failed({ type: "ephemeral_op_start" }).details([secret("other-secret")]);
  for (const text of [await ephemeral, await failed().details(null)]) {
    expect(text).toContain("main.tf line 4");
    expect(text).not.toMatch(/hunter22|Login/);
  }
});

it("hides embedded credentials and indented multiline values in ordinary output", async () => {
  const [text] = await mask(
    [
      'Creating module.app[0].terraform_data.item\n  prefixA1_b2suffix\n  pin: 245\n  first\n  second\n  mode: "ok"',
    ],
    [
      { value: '{ token = "A1_b2", pin = 245 }', hcl: true },
      { value: "first\nsecond", hcl: false },
      { value: "ok", hcl: false },
    ],
  );
  expect(text).toBe(
    'Creating module.app[0].terraform_data.item\n  prefix[sensitive]suffix\n  pin: [sensitive]\n  [sensitive]\n  [sensitive]\n  mode: "[sensitive]"',
  );
});

it("masks values that Terraform expands or escapes in a human plan", async () => {
  const [shown] = await mask(
    [
      '+ input = jsonencode({ pin = "pin-7", number = 2345 })\n+ mode = "false"\n+ control = "aa\\x02bb"',
    ],
    [secret('{"pin":"pin-7","number":2345}'), secret("false"), secret("aa\x02bb")],
  );
  expect(shown).toContain("jsonencode");
  expect(shown).not.toMatch(/pin-7|2345|false|aa|bb/);
});

it("masks keys from a sensitive map even when they appear alone in another field", async () => {
  const secrets = sensitiveValues({
    values: { outputs: { access: { sensitive: true, value: { "private-group": true } } } },
  });
  expect(await mask(["group = private-group"], secrets)).toEqual(["group = [sensitive]"]);
});

it("matches long Terraform numbers before conversion to JS numbers can round them", async () => {
  const secrets = sensitiveValues(
    parseValues('{"values":{"outputs":{"key":{"sensitive":true,"value":9999999999999999999}}}}'),
  );
  expect(await mask(["account = 9999999999999999999"], secrets)).toEqual(["account = [sensitive]"]);
});
