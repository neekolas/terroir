import { pageMeta } from "@terroir-infra/tfe-protocol";
import { fail, type Ctx } from "../platform";
export function page(c: Ctx) {
  const number = Number(c.req.query("page[number]") ?? 1),
    limit = Number(c.req.query("page[size]") ?? 20);
  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(number * limit)
  )
    fail(422, "Invalid page");
  return { offset: (number - 1) * limit, limit };
}
export function pagination(offset: number, limit: number, total: number) {
  return { meta: pageMeta(offset / limit + 1, limit, total, 1) };
}
