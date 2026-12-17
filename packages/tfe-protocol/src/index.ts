// Transport-neutral JSON:API conventions shared by the Terraform adapters.
// Authorization and resource-specific rendering stay with the resource owner.
export const mediaType = "application/vnd.api+json";

export function json(data: unknown, status = 200, extra: Record<string, unknown> = {}) {
  return Response.json({ data, ...extra }, { status, headers: { "content-type": mediaType } });
}

export function errorResponse(status: number, detail: string, title = detail) {
  return Response.json(
    { errors: [{ status: String(status), detail, title }] },
    { status, headers: { "content-type": mediaType, "cache-control": "no-store" } },
  );
}

// Clients use next-page as their stop condition. Keep the filtered count
// independent of the number of records returned on this page.
export function pageMeta(page: number, size: number, count: number, minimumPages = 0) {
  const pages = Math.max(minimumPages, Math.ceil(count / size));
  return {
    pagination: {
      "current-page": page,
      "prev-page": page > 1 ? page - 1 : null,
      "next-page": page < pages ? page + 1 : null,
      "total-pages": pages,
      "total-count": count,
    },
  };
}
