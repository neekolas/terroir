// Read only state metadata, the output projection and (on demand) redacted
// resource fingerprints. No provider's attributes are assembled in memory.
import { getManyValues, none } from "stream-chain/core";
import { jsonParser, type Token } from "stream-json/core/parser.js";
import { stringer } from "stream-json/core/stringer.js";
import { streamingHash } from "@terroir/crypto";
import { ApiError, fail, type Row } from "../platform";
import { encoder, outputs, outputDigest, asRow } from "./snapshot";

const stateFields = new Set([
  "version",
  "serial",
  "lineage",
  "terraform_version",
  "resources",
  "outputs",
]);
const resourceFields = new Set(["name", "type", "module", "mode", "instances"]);
const serialize = () => stringer({ useKeyValues: true, useNumberValues: true });
const invalid = (): never => fail(422, "Invalid Terraform v4 state");

// A compact projection bound protects the stock client's single-page output
// response even when a large state consists almost entirely of outputs.
export const MAX_OUTPUTS = 2 * 1024 * 1024;
const MAX_OUTPUT_TOKENS = 150_000;

class Resource {
  fields: Row = Object.create(null);
  name = "";
  instances = 0;
  private readonly stringify;
  private readonly fingerprint;
  private pending = "";
  constructor(diff: boolean) {
    if (diff) {
      this.stringify = serialize();
      this.fingerprint = streamingHash();
    }
  }
  feed(token: Token, depth: number) {
    if (this.stringify && this.fingerprint) {
      const chunk = this.stringify(token);
      if (chunk !== none) this.pending += chunk;
      if (this.pending.length >= 16384) {
        this.fingerprint.update(encoder.encode(this.pending));
        this.pending = "";
      }
    }
    if (depth === 3 && token.name === "keyValue") {
      this.name = token.value;
      if (Object.hasOwn(this.fields, this.name)) invalid();
    } else if (depth === 3 && token.name !== "endObject" && resourceFields.has(this.name)) {
      if (this.name === "instances") {
        if (token.name !== "startArray") invalid();
        this.fields.instances = true;
      } else collectString(this.fields, this.name, token);
    } else if (depth === 4 && this.name === "instances" && token.name !== "endArray") {
      if (token.name !== "startObject") invalid();
      this.instances++;
    }
  }
  finish(index: Map<string, string>) {
    const { name, type, mode, module, instances } = this.fields;
    if (!instances || !name || !type) invalid();
    if (this.fingerprint) {
      const address = [module, mode === "data" ? "data" : null, type, name]
        .filter(Boolean)
        .join(".");
      this.fingerprint.update(encoder.encode(this.pending));
      index.set(address, this.fingerprint.hex());
      return address.length;
    }
    return 0;
  }
}

function collectString(target: Row, key: string, token: Token) {
  if (token.name === "startString") target[key] = "";
  else if (token.name === "stringChunk") {
    const value = String(target[key]) + token.value;
    if (value.length > 4096) invalid();
    target[key] = value;
  } else if (token.name !== "endString") invalid();
}

export class StateScan {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  // stream-json's flushable type omits the stream-chain end sentinel.
  private readonly parse = jsonParser({
    streamKeys: false,
    packStrings: false,
    streamNumbers: false,
    maxDepth: 128,
    maxPackedLength: 8192,
  }) as (text: string | typeof none) => ReturnType<ReturnType<typeof jsonParser>>;
  private depth = 0;
  private field = "";
  private readonly metadata: Row = Object.create(null);
  private resource?: Resource;
  private readonly stringify = serialize();
  private projection = "";
  private projectionTokens = 0;
  private recoveryBytes = 0;
  private recoveryCount = 0;
  private readonly outputNames = new Set<string>();
  private readonly outputFields = new Set<string>();
  private addressBytes = 0;
  private resourceCount = 0;
  readonly index = new Map<string, string>();
  constructor(private readonly purpose: "state" | "show" | "diff" | "recovery" = "state") {}
  private token(t: Token) {
    const depth = this.depth;
    if (t.name === "startArray" || t.name === "startObject") this.depth++;
    if (t.name === "endArray" || t.name === "endObject") this.depth--;
    if (depth === 0) {
      if (t.name !== "startObject") fail(422, "Expected a JSON object");
      return;
    }
    if (this.purpose === "show") return;
    if (depth === 1 && t.name === "keyValue") {
      this.field = t.value;
      if (Object.hasOwn(this.metadata, this.field)) invalid();
      return;
    }
    if (depth === 1 && t.name === "endObject") return;
    if (!stateFields.has(this.field)) return;
    switch (this.field) {
      case "outputs": {
        if (depth === 1) {
          if (t.name !== "startObject" && t.name !== "nullValue") invalid();
          this.metadata.outputs = true;
        }
        // Preserve the emergency file even when it cannot serve an output
        // listing. Adoption reparses it through the normal validator.
        if (this.purpose === "recovery") {
          if (depth === 2 && t.name === "keyValue") this.recoveryCount++;
          this.projectionTokens++;
          if (this.recoveryBytes <= MAX_OUTPUTS) {
            const piece = this.stringify(t);
            if (piece !== none) this.recoveryBytes += encoder.encode(piece).length;
          }
          return;
        }
        if (t.name === "keyValue" && (depth === 2 || depth === 3)) {
          if (depth === 2) this.outputFields.clear();
          const seen = depth === 2 ? this.outputNames : this.outputFields;
          if (seen.has(t.value)) invalid();
          seen.add(t.value);
        }
        const piece = this.stringify(t);
        if (piece !== none) this.projection += piece;
        if (this.projection.length > MAX_OUTPUTS || ++this.projectionTokens > MAX_OUTPUT_TOKENS)
          fail(413, "Output projection too large");
        break;
      }
      case "resources":
        if (depth === 1) {
          if (t.name !== "startArray") invalid();
          this.metadata.resources = true;
        } else if (depth === 2) {
          if (t.name === "endArray") return;
          if (t.name !== "startObject") invalid();
          this.resource = new Resource(this.purpose === "diff");
        }
        this.resource?.feed(t, depth);
        if (depth === 3 && t.name === "endObject" && this.resource) {
          if (this.resource.fields.mode !== "data") this.resourceCount += this.resource.instances;
          this.addressBytes += this.resource.finish(this.index);
          if (this.index.size > 50000 || this.addressBytes > 2 * 1024 * 1024)
            fail(413, "Resource index too large");
          this.resource = undefined;
        }
        break;
      case "lineage":
      case "terraform_version":
        collectString(this.metadata, this.field, t);
        break;
      case "version":
      case "serial":
        if (t.name !== "numberValue" || !/^\d+$/.test(t.value)) return invalid();
        this.metadata[this.field] = Number(t.value);
        break;
    }
  }
  private feed(text: string | typeof none) {
    const tokens = this.parse(text);
    if (tokens !== none) for (const token of getManyValues(tokens)) this.token(token);
  }
  write(bytes?: Uint8Array) {
    try {
      if (bytes) {
        for (let i = 0; i < bytes.length; i += 16_384) {
          this.feed(this.decoder.decode(bytes.subarray(i, i + 16_384), { stream: true }));
        }
      } else {
        this.feed(this.decoder.decode());
        this.feed(none);
        if (this.depth !== 0) invalid();
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      fail(422, "Invalid JSON document");
    }
  }
  outputState() {
    return { outputs: this.projection ? asRow(JSON.parse(this.projection) ?? {}) : {} };
  }
  async metadataFields() {
    const { version, serial, lineage, terraform_version: terraformVersion = "" } = this.metadata;
    if (
      version !== 4 ||
      typeof serial !== "number" ||
      !Number.isSafeInteger(serial) ||
      serial < 0 ||
      typeof lineage !== "string" ||
      (!lineage && this.purpose !== "recovery") ||
      lineage.length > 256 ||
      typeof terraformVersion !== "string" ||
      terraformVersion.length > 128
    )
      return invalid();
    const common = { serial, lineage, terraformVersion, resourceCount: this.resourceCount };
    if (this.purpose === "recovery")
      return {
        ...common,
        outputsCount: this.recoveryCount,
        projectionTooLarge:
          this.recoveryBytes > MAX_OUTPUTS || this.projectionTokens > MAX_OUTPUT_TOKENS,
      };
    if (encoder.encode(this.projection).length > MAX_OUTPUTS)
      fail(413, "Output projection too large");
    const raw = this.outputState();
    return {
      ...common,
      outputsCount: outputs(raw).length,
      outputsHash: await outputDigest(raw),
    };
  }
}
