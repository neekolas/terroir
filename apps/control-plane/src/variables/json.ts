import { fail, type Ctx, type Row } from "../platform";

export function object(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(422, "Expected a JSON object");
  return value as Row;
}

export async function data(c: Ctx) {
  const body = await c.req.json<unknown>().catch(() => fail(400, "Invalid JSON"));
  return object(body).data;
}

export async function resource(c: Ctx, type: string, id?: string) {
  const row = object(await data(c));
  if (row.type !== type || (row.id !== undefined && row.id !== id))
    fail(422, "Resource does not match route");
  return {
    attributes: object(row.attributes === undefined ? {} : row.attributes),
    relationships: object(row.relationships === undefined ? {} : row.relationships),
  };
}

export function stringAttr(attrs: Row, key: string, fallback: string, max: number) {
  const v = attrs[key] === undefined ? fallback : attrs[key];
  if (typeof v !== "string" || v.includes("\0") || v.length > max) fail(422, `Invalid ${key}`);
  return v;
}

export function boolAttr(attrs: Row, key: string, fallback: boolean) {
  if (attrs[key] === undefined) return fallback;
  if (typeof attrs[key] !== "boolean") fail(422, `Invalid ${key}`);
  return attrs[key];
}

export function page<T>(c: Ctx, items: T[]) {
  const current = Number(c.req.query("page[number]") ?? 1);
  const size = Math.min(100, Number(c.req.query("page[size]") ?? 100));
  if (![current, size].every((n) => Number.isSafeInteger(n) && n > 0))
    fail(422, "Invalid pagination");
  const total = Math.ceil(items.length / size);
  return {
    items: items.slice((current - 1) * size, current * size),
    meta: {
      pagination: {
        "current-page": current,
        "total-pages": total,
        "total-count": items.length,
        "prev-page": current > 1 ? current - 1 : null,
        "next-page": current < total ? current + 1 : null,
      },
    },
  };
}
