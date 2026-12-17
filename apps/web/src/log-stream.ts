// Both transports use the same byte range, including STX and ETX. Only
// commit a fully received frame. A reconnect resumes at offset with the
// decoder's partial UTF-8 sequence still intact.
export class LogStream {
  private readonly decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  private state: "start" | "streaming" | "complete" = "start";
  private cursor = 0;

  get offset() {
    return this.cursor;
  }

  get done() {
    return this.state === "complete";
  }

  receive(bytes: Uint8Array) {
    if (this.done) throw new Error("Unexpected bytes after log completion");
    if (!bytes.length) return "";
    const first = this.state === "start";
    const last = bytes.at(-1) === 3;
    const body = bytes.subarray(first ? 1 : 0, last ? -1 : undefined);
    if ((first && bytes[0] !== 2) || body.includes(2) || body.includes(3))
      throw new Error("Invalid log framing");
    const text = this.decoder.decode(body, { stream: !last });
    this.cursor += bytes.length;
    this.state = last ? "complete" : "streaming";
    return text;
  }
}
