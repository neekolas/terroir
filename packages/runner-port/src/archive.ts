// Read the same uncompressed tar at upload and extraction. Interpret names
// once, including Go's PAX long paths. Never pass untrusted bytes to tar(1).
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const block = 512;
const rounded = (size: number) => Math.ceil(size / block) * block;

function reject(): never {
  throw new Error("Invalid or unsafe configuration archive");
}

function field(bytes: Uint8Array) {
  const end = bytes.indexOf(0);
  return decoder.decode(end < 0 ? bytes : bytes.subarray(0, end));
}

function octal(bytes: Uint8Array) {
  const text = field(bytes).trim();
  if (!/^[0-7]+$/.test(text)) reject();
  return Number.parseInt(text, 8);
}

function pax(bytes: Uint8Array) {
  let path: string | undefined;
  for (let start = 0; start < bytes.length;) {
    const space = bytes.indexOf(32, start);
    if (space < start || space > start + 8) reject();
    const count = Number(decoder.decode(bytes.subarray(start, space)));
    const end = start + count;
    if (!Number.isInteger(count) || end < space + 4 || end > bytes.length || bytes[end - 1] !== 10)
      reject();
    const record = bytes.subarray(space + 1, end - 1);
    const equals = record.indexOf(61);
    if (equals < 1) reject();
    const key = decoder.decode(record.subarray(0, equals));
    if (key === "path") path = decoder.decode(record.subarray(equals + 1));
    if (key === "size" || key === "linkpath" || key.startsWith("GNU.sparse")) reject();
    start = end;
  }
  return path;
}

function safePath(raw: string) {
  if (
    raw.length > 1024 ||
    raw.startsWith("/") ||
    raw.includes("\\") ||
    /^[a-zA-Z]:/.test(raw) ||
    /\p{Cc}/u.test(raw)
  )
    reject();
  const parts = raw.split("/").filter((part) => part && part !== ".");
  if (parts.length > 64 || parts.some((part) => part === ".." || part.length > 255)) reject();
  return parts.join("/");
}

function isCache(name: string) {
  return name.toLowerCase().split("/").includes(".terraform");
}

export function configurationPath(raw: string) {
  const name = safePath(raw);
  if (isCache(name)) reject();
  return name;
}

export function* extractConfiguration(tar: Uint8Array) {
  if (tar.length > 48 * 1024 * 1024 || tar.length % block !== 0) reject();
  const entries = new Set<string>();
  const directories = new Set<string>();
  let nextName: string | undefined;
  let count = 0;
  for (let offset = 0; offset < tar.length;) {
    const header = tar.subarray(offset, offset + block);
    if (header.every((byte) => !byte)) {
      if (nextName !== undefined || tar.subarray(offset).some(Boolean)) reject();
      return;
    }
    if (++count > 10_000) reject();
    const sum = header.reduce((n, b, i) => n + (i >= 148 && i < 156 ? 32 : b), 0);
    if (sum !== octal(header.subarray(148, 156))) reject();
    const type = String.fromCharCode(header[156]);
    const size = octal(header.subarray(124, 136));
    offset += block;
    if (offset + rounded(size) > tar.length) reject();
    const content = tar.subarray(offset, offset + size);
    offset += rounded(size);
    if (type === "x" || type === "L") {
      if (size > 64 * 1024 || nextName !== undefined) reject();
      nextName = type === "x" ? pax(content) : field(content);
      continue;
    }
    const directory = type === "5";
    if (directory ? size !== 0 : type !== "0" && type !== "\0") reject();
    const prefix = header[262] === 0 ? field(header.subarray(345, 500)) : "";
    const name = safePath(
      nextName ?? (prefix ? prefix + "/" : "") + field(header.subarray(0, 100)),
    );
    nextName = undefined;
    if (!name && directory) continue;
    if (!name || entries.has(name) || (!directory && directories.has(name))) reject();
    for (let i = name.indexOf("/"); i !== -1; i = name.indexOf("/", i + 1)) {
      const parent = name.slice(0, i);
      if (entries.has(parent) && !directories.has(parent)) reject();
      directories.add(parent);
    }
    entries.add(name);
    if (directory) directories.add(name);
    // go-slug includes .terraform/modules. Do not reuse a client module
    // cache or trust backend state, credentials or provider executables.
    else if (!isCache(name))
      yield { name, content, executable: Boolean(octal(header.subarray(100, 108)) & 0o111) };
  }
  reject();
}
