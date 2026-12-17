import * as fc from "fast-check";
import { expect, it } from "vitest";
import { LogStream } from "../apps/web/src/log-stream";

// Arbitrary byte boundaries include torn UTF-8, empty polls and separate
// STX/ETX frames. A reader resuming from each committed cursor must agree
// with a single read of the original Terraform output.
it("replays a framed log from the last acknowledged byte without loss or duplication", () => {
  const output = fc
    .array(fc.constantFrom("\uFEFF", "a", "\n", "🌎", "é", "中", "\u001b[31m"), {
      minLength: 0,
      maxLength: 120,
    })
    .map((parts) => parts.join(""));
  return fc.assert(
    fc.property(
      output,
      fc.array(fc.integer({ min: 1, max: 32 }), { minLength: 1 }),
      (text, sizes) => {
        const wire = new TextEncoder().encode("\x02" + text + "\x03");
        const stream = new LogStream();
        let transcript = "";
        for (let i = 0; i < wire.length && !stream.done; i++) {
          const cursor = stream.offset;
          expect(stream.receive(new Uint8Array())).toBe("");
          const frame = wire.slice(cursor, cursor + sizes[i % sizes.length]);
          transcript += stream.receive(frame);
          expect(stream.offset).toBe(cursor + frame.length);
          expect(stream.done).toBe(stream.offset === wire.length);
        }
        expect(stream.done).toBe(true);
        expect(transcript).toBe(text);
        expect(() => stream.receive(wire)).toThrow();
      },
    ),
  );
});
