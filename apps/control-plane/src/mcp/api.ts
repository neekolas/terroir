import { delegate } from "../identity";
import { ApiError, type App, type Ctx, type Principal, type Row } from "../platform";

type Ref = { type: string; id: string };
export type Resource<A = Row> = Ref & {
  attributes: A;
  relationships?: Record<string, { data?: Ref | null }>;
};
type Reply<T> = {
  data: T;
  included?: Resource[];
  meta?: { pagination?: { "next-page": number | null; "total-count": number } };
};

// Tools reach Terroir only through its own API and as the agent. Every handler
// checks the rights of the agent, records the change and leaves out secrets.
export function client(app: App, c: Ctx, agent: Principal) {
  return async function call<T>(path: string, body?: Row) {
    const request = new Request(
      c.env.APP_ORIGIN + "/api/v2/" + path,
      body && {
        method: "POST",
        headers: { "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify(body),
      },
    );
    const response = await app.fetch(delegate(request, agent), c.env, c.executionCtx);
    const text = await response.text();
    if (response.ok) return (text ? JSON.parse(text) : {}) as Reply<T>;
    const { errors } = JSON.parse(text) as { errors: { detail: string }[] };
    throw new ApiError(response.status, errors[0].detail);
  };
}
export type Call = ReturnType<typeof client>;

export function related<A>(reply: Reply<unknown>, from: Resource<unknown>, name: string) {
  const ref = from.relationships?.[name]?.data;
  return reply.included?.find((r) => r.id === ref?.id) as Resource<A> | undefined;
}
