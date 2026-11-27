// Drives the real /auth and /api routes with a fake Google, to check what
// happens to Gmail access in each way the consent screen can end.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../worker/index";
import type { Dashboard } from "../shared/types";
import { createD1 } from "./d1";

const ORIGIN = "https://gifts.test";
const GMAIL = "https://www.googleapis.com/auth/gmail.readonly";
const BASIC = "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile";

let env: Env;
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;

/** What fake Google answers, keyed by URL prefix. */
let google: Record<string, (body: URLSearchParams) => Response> = {};

beforeEach(() => {
  env = {
    DB: createD1(),
    GOOGLE_CLIENT_ID: "client-123.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "test-secret",
    TOKEN_ENCRYPTION_KEY: "a-long-random-test-encryption-key",
    ANTHROPIC_API_KEY: "sk-ant-test-key",
    ALLOWED_EMAILS: "",
    EXTRACTION_MODEL: "claude-haiku-5-5",
    SCAN_BATCH_SIZE: "2",
    CRON_USERS_PER_RUN: "1",
    DEV_LOGIN: "",
  } as unknown as Env;
  google = {};
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const handler = Object.entries(google).find(([prefix]) => url.startsWith(prefix))?.[1];
    if (!handler) throw new Error(`Unexpected fetch to ${url}`);
    return handler(new URLSearchParams(typeof init?.body === "string" ? init.body : (init?.body?.toString() ?? "")));
  });
});

afterEach(() => vi.unstubAllGlobals());

function idToken(email = "pat@example.com") {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const claims = {
    iss: "https://accounts.google.com",
    aud: "client-123.apps.googleusercontent.com",
    sub: "google-sub-1",
    exp: Math.floor(Date.now() / 1000) + 3600,
    email,
    email_verified: true,
    name: "Pat",
  };
  return `${part({ alg: "RS256" })}.${part(claims)}.sig`;
}

function cookieValue(res: Response, name: string): string | null {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const [k, v] = pair!.split("=");
    if (k === name && v) return v;
  }
  return null;
}

/** Runs /auth/login then /auth/callback with the token response Google gives. */
async function signIn(tokenResponse: object, loginPath = "/auth/login") {
  google["https://oauth2.googleapis.com/token"] = () => Response.json(tokenResponse);
  const login = await worker.fetch(new Request(`${ORIGIN}${loginPath}`), env, ctx);
  const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
  const oauthCookie = cookieValue(login, "gl_oauth")!;
  const cb = await worker.fetch(
    new Request(`${ORIGIN}/auth/callback?code=abc&state=${state}`, { headers: { cookie: `gl_oauth=${oauthCookie}` } }),
    env,
    ctx,
  );
  return { location: cb.headers.get("location"), session: cookieValue(cb, "gl_session") };
}

async function dashboard(session: string | null): Promise<Dashboard> {
  const res = await worker.fetch(new Request(`${ORIGIN}/api/dashboard`, { headers: { cookie: `gl_session=${session}` } }), env, ctx);
  expect(res.status).toBe(200);
  return (await res.json()) as Dashboard;
}

describe("connecting Gmail", () => {
  it("connects when Google grants Gmail access", async () => {
    const { location, session } = await signIn({
      access_token: "at",
      expires_in: 3600,
      refresh_token: "1//refresh",
      scope: `${BASIC} ${GMAIL}`,
      id_token: idToken(),
    });
    expect(location).toBe("/?scan=1");
    expect((await dashboard(session)).me.gmailConnected).toBe(true);
  });

  it("says so when the Gmail box was left unticked on Google's screen", async () => {
    const { location, session } = await signIn({ access_token: "at", expires_in: 3600, scope: BASIC, id_token: idToken() });
    expect(location).toBe("/?gmail_error=not_granted");
    const d = await dashboard(session);
    expect(d.me.gmailConnected).toBe(false);
    expect(d.me.lastScanError).toMatch(/didn't give Giftlist permission to read Gmail/);
  });

  it("says so when Google grants Gmail but sends no long-lived token", async () => {
    const { location, session } = await signIn(
      { access_token: "at", expires_in: 3600, scope: `${BASIC} ${GMAIL}`, id_token: idToken() },
      "/auth/login?consent=1",
    );
    expect(location).toBe("/?gmail_error=no_refresh_token");
    expect((await dashboard(session)).me.gmailConnected).toBe(false);
  });

  it("explains a server setup problem instead of crashing", async () => {
    env = { ...env, TOKEN_ENCRYPTION_KEY: "" } as Env;
    const { location, session } = await signIn({
      access_token: "at",
      expires_in: 3600,
      refresh_token: "1//refresh",
      scope: `${BASIC} ${GMAIL}`,
      id_token: idToken(),
    });
    expect(location).toBe("/?gmail_error=server_setup");
    expect(session).not.toBeNull();
  });
});

describe("checking the Gmail connection", () => {
  async function connected() {
    const { session } = await signIn({
      access_token: "at",
      expires_in: 3600,
      refresh_token: "1//refresh",
      scope: `${BASIC} ${GMAIL}`,
      id_token: idToken(),
    });
    return session;
  }
  async function check(session: string | null) {
    const res = await worker.fetch(new Request(`${ORIGIN}/api/gmail/check`, { method: "POST", headers: { cookie: `gl_session=${session}` } }), env, ctx);
    return (await res.json()) as { ok: boolean; problem: string | null };
  }

  it("passes when the token refreshes and Gmail answers", async () => {
    const session = await connected();
    google["https://oauth2.googleapis.com/token"] = () => Response.json({ access_token: "fresh", expires_in: 3600 });
    google["https://gmail.googleapis.com/gmail/v1/users/me/profile"] = () => Response.json({ emailAddress: "pat@example.com" });
    expect(await check(session)).toMatchObject({ ok: true, problem: null });
  });

  it("points at the Gmail API switch when it's turned off", async () => {
    const session = await connected();
    google["https://oauth2.googleapis.com/token"] = () => Response.json({ access_token: "fresh", expires_in: 3600 });
    google["https://gmail.googleapis.com/"] = () =>
      Response.json(
        { error: { code: 403, message: "Gmail API has not been used in project 123 before or it is disabled.", status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED" }] } },
        { status: 403 },
      );
    const result = await check(session);
    expect(result.ok).toBe(false);
    expect(result.problem).toMatch(/Gmail API isn't turned on/);
  });

  it("points at the client secret when Google rejects it", async () => {
    const session = await connected();
    google["https://oauth2.googleapis.com/token"] = () => Response.json({ error: "invalid_client" }, { status: 401 });
    expect((await check(session)).problem).toMatch(/GOOGLE_CLIENT_SECRET/);
  });

  it("explains expired access and asks to reconnect", async () => {
    const session = await connected();
    google["https://oauth2.googleapis.com/token"] = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    expect((await check(session)).problem).toMatch(/7 days/);
    expect((await dashboard(session)).me.gmailConnected).toBe(false);
  });
});
