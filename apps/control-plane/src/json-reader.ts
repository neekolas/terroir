import { getManyValues, none } from "stream-chain/core";
import { jsonParser, type Token } from "stream-json/core/parser.js";

// stream-json normally emits up to 256 UTF-16 units per stringChunk, but
// it also splits at escapes and input boundaries. Count the decoded string
// in consistent pieces. A new serial or packet size must not change whether
// the outputs of a committed state fit during a rollback.
const stringUnits = 256;

export function jsonReader(maxPackedLength: number, accept: (token: Token) => void) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  // The parser's type omits the stream-chain end sentinel.
  const parse = jsonParser({
    streamKeys: false,
    packStrings: false,
    streamNumbers: false,
    maxDepth: 128,
    maxPackedLength,
  }) as (text: string | typeof none) => ReturnType<ReturnType<typeof jsonParser>>;
  let pending = "";

  function feed(text: string | typeof none) {
    const tokens = parse(text);
    if (tokens === none) return;
    for (const token of getManyValues(tokens)) {
      if (token.name === "stringChunk") {
        pending += token.value;
        while (pending.length >= stringUnits) {
          // Keep surrogate pairs together for the UTF-8 encoder.
          const last = pending.charCodeAt(stringUnits - 1);
          const end = last >= 0xd800 && last <= 0xdbff ? stringUnits - 1 : stringUnits;
          accept({ name: "stringChunk", value: pending.slice(0, end) });
          pending = pending.slice(end);
        }
        continue;
      }
      if (pending) {
        accept({ name: "stringChunk", value: pending });
        pending = "";
      }
      accept(token);
    }
  }
  return (bytes?: Uint8Array) => {
    if (!bytes) {
      feed(decoder.decode());
      feed(none);
      return;
    }
    for (let offset = 0; offset < bytes.length; offset += 16_384) {
      feed(decoder.decode(bytes.subarray(offset, offset + 16_384), { stream: true }));
    }
  };
}
