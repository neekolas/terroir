import { requireThat } from "./github.ts";

// Only ordinary files. Reject names that would require extensions instead of
// truncating them or depending on the host tar's symlink and metadata defaults.
export function header(name: string, size: number, executable: boolean) {
  const entry = Buffer.alloc(512);
  let split = -1;
  if (Buffer.byteLength(name) > 100) {
    split = name.indexOf("/");
    while (split >= 0 && Buffer.byteLength(name.slice(split + 1)) > 100)
      split = name.indexOf("/", split + 1);
    requireThat(
      split > 0 && Buffer.byteLength(name.slice(0, split)) <= 155,
      "File path exceeds USTAR limits",
    );
    entry.write(name.slice(0, split), 345);
  }
  entry.write(name.slice(split + 1), 0);
  entry.write(executable ? "0000755" : "0000644", 100);
  entry.write("0000000", 108);
  entry.write("0000000", 116);
  entry.write(size.toString(8).padStart(11, "0"), 124);
  entry.write("00000000000", 136);
  entry.fill(32, 148, 156);
  entry.write("0", 156);
  entry.write("ustar", 257);
  entry.write("00", 263);
  const sum = entry.reduce((n: number, b: number) => n + b, 0);
  entry.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return entry;
}
