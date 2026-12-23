// Names that public DNS never resolves. A host with one of them is internal.
const internal = new Set([
  "alt",
  "arpa",
  "corp",
  "example",
  "home",
  "internal",
  "intranet",
  "invalid",
  "lan",
  "local",
  "localdomain",
  "localhost",
  "mail",
  "onion",
  "private",
  "test",
]);

// A host name in its one normal form, or null if it cannot be public. In every
// spelling, an IP address ends in a number or a bracket.
export function publicHost(text: string) {
  if (!URL.canParse("https://" + text)) return null;
  const { href, hostname } = new URL("https://" + text);
  if (href !== `https://${hostname}/` || hostname.length > 253) return null;
  const labels = hostname.split(".");
  const last = labels.at(-1)!;
  const valid =
    labels.length > 1 &&
    labels.every((label) => /^[a-z0-9_-]{1,63}$/.test(label)) &&
    /^([a-z]{2,}|xn--[a-z0-9-]+)$/.test(last) &&
    !internal.has(last);
  return valid ? hostname : null;
}

// The host of an address that Terroir may call if an admin listed the host.
// Only https on its standard port, and no user name or password.
export function webhookHost(url: string) {
  if (!URL.canParse(url)) return null;
  const { protocol, username, password, host } = new URL(url);
  return protocol === "https:" && !username && !password ? publicHost(host) : null;
}
