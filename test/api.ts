// Drives the real /api routes as the demo user (the local-only dev login),
// against the in-memory D1.
import worker from "../worker/index";
import type { Dashboard } from "../shared/types";
import { createD1 } from "./d1";

const ORIGIN = "https://gifts.test";
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;

export async function signInDemo() {
  const env = { DB: createD1(), DEV_LOGIN: "true" } as unknown as Env;
  const login = await worker.fetch(new Request(`${ORIGIN}/auth/dev-login`), env, ctx);
  const cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const userId = (await env.DB.prepare("SELECT id FROM users").first<{ id: string }>())!.id;

  async function call(method: string, path: string, body?: unknown) {
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api${path}`, {
        method,
        headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
      ctx,
    );
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }
  const dashboard = async () => (await call("GET", "/dashboard")).json as unknown as Dashboard;
  return { db: env.DB, userId, call, dashboard };
}

export type DemoApi = Awaited<ReturnType<typeof signInDemo>>;
