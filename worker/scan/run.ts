import type { ScanResult } from "../../shared/types";
import { DEV_USER_SUB, GmailAuthError, getGmailAccessToken } from "../auth";
import type { UserRow } from "../db";
import { FixtureExtractor, FixtureMail, buildFixtures } from "../dev/fixtures";
import { ClaudeExtractor } from "./extract";
import { GmailApiError, GmailClient } from "./gmail";
import { scanBatch, type ScanDeps } from "./scanner";

const DEFAULT_MODEL = "claude-haiku-5-5";

export function isDevUser(env: Env, user: UserRow): boolean {
  return env.DEV_LOGIN === "true" && user.google_sub === DEV_USER_SUB;
}

function hasRealAnthropicKey(env: Env): boolean {
  return /^sk-ant-[A-Za-z0-9_-]{20,}/.test(env.ANTHROPIC_API_KEY ?? "");
}

/** Emails read per scan call; see SCAN_BATCH_SIZE in wrangler.jsonc. */
function batchSize(env: Env): number {
  const n = Number(env.SCAN_BATCH_SIZE);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 50) : 2;
}

function failed(message: string): ScanResult {
  return { processed: 0, remaining: 0, found: 0, errors: [message], done: true };
}

export interface GmailCheck {
  ok: boolean;
  /** What's wrong and what to do about it, or null when everything works. */
  problem: string | null;
  /** The Gmail address Giftlist reads, when the check gets that far. */
  email: string | null;
}

/**
 * Walks every step a scan depends on and stops at the first that fails:
 * server secrets, the saved token, Google's token refresh, the Gmail API,
 * and the Anthropic key.
 */
export async function checkGmail(env: Env, user: UserRow): Promise<GmailCheck> {
  const fail = (problem: string, email: string | null = null): GmailCheck => ({ ok: false, problem, email });
  if (isDevUser(env, user)) return { ok: true, problem: null, email: "demo inbox" };
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return fail("Google sign-in isn't fully set up: GOOGLE_CLIENT_ID or the GOOGLE_CLIENT_SECRET secret is missing.");
  }
  if (!user.gmail_refresh_token) return fail(user.last_scan_error ?? "Gmail isn't connected yet. Click Connect Gmail.");
  let accessToken: string;
  try {
    accessToken = await getGmailAccessToken(env, user);
  } catch (err) {
    if (err instanceof GmailAuthError) return fail(err.message);
    throw err;
  }
  let email: string;
  try {
    email = (await new GmailClient(accessToken).profile()).emailAddress;
  } catch (err) {
    if (err instanceof GmailApiError) return fail(err.message);
    throw err;
  }
  if (!env.ANTHROPIC_API_KEY) {
    return fail("Gmail works, but the ANTHROPIC_API_KEY secret isn't set, so Giftlist can't read the emails it finds.", email);
  }
  return { ok: true, problem: null, email };
}

export async function runScan(env: Env, user: UserRow): Promise<ScanResult> {
  const model = env.EXTRACTION_MODEL || DEFAULT_MODEL;
  let deps: ScanDeps;

  if (isDevUser(env, user)) {
    // Demo inbox. Uses Claude when a real key is configured, else canned answers.
    const fixtures = buildFixtures(Date.now(), user.deadline);
    deps = {
      mail: new FixtureMail(fixtures),
      extractor: hasRealAnthropicKey(env)
        ? new ClaudeExtractor(env.ANTHROPIC_API_KEY, model)
        : new FixtureExtractor(fixtures),
    };
  } else {
    if (!user.gmail_refresh_token) return failed("Gmail isn't connected yet.");
    if (!env.ANTHROPIC_API_KEY) return failed("The ANTHROPIC_API_KEY secret isn't set, so emails can't be read yet.");
    let accessToken: string;
    try {
      accessToken = await getGmailAccessToken(env, user);
    } catch (err) {
      if (err instanceof GmailAuthError) return failed(err.message);
      throw err;
    }
    deps = { mail: new GmailClient(accessToken), extractor: new ClaudeExtractor(env.ANTHROPIC_API_KEY, model) };
  }

  return scanBatch(env.DB, user, deps, batchSize(env));
}
