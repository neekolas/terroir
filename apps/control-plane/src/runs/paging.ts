import { fail, type Ctx } from "../platform";
export function page(c: Ctx) {
  const number = Number(c.req.query("page[number]") ?? 1),
    limit = Number(c.req.query("page[size]") ?? 20);
  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    fail(422, "Invalid page");
  return { offset: (number - 1) * limit, limit };
}
export function pagination(offset: number, limit: number, total: number) {
  const number = offset / limit + 1,
    pages = Math.max(1, Math.ceil(total / limit));
  return {
    meta: {
      pagination: {
        "current-page": number,
        "prev-page": number > 1 ? number - 1 : null,
        "next-page": number < pages ? number + 1 : null,
        "total-pages": pages,
        "total-count": total,
      },
    },
  };
}
