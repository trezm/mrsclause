// Minimal Gmail API client: search for purchase emails and fetch them.

import { getHeader, messageText, type GmailPart } from "./email-text";

export interface MailMessage {
  id: string;
  from: string;
  subject: string;
  /** Sent time, epoch ms. */
  date: number;
  text: string;
}

/** Where the scanner gets email from. Gmail in production; fixtures in tests. */
export interface MailSource {
  listMessageIds(query: string, limit: number): Promise<string[]>;
  getMessage(id: string): Promise<MailMessage>;
}

const API = "https://gmail.googleapis.com/gmail/v1/users/me";

const SUBJECT_WORDS = [
  "order",
  "ordered",
  "shipped",
  "shipping",
  "shipment",
  "delivered",
  "delivery",
  "tracking",
  "arriving",
  "package",
  '"on its way"',
  '"on the way"',
  "receipt",
  "purchase",
  "dispatched",
];

/**
 * Gmail search for transactional shopping email since a date. Promotions and
 * social are skipped so newsletters with "order now" in the subject don't
 * cost a model call.
 */
export function buildSearchQuery(since: string): string {
  const subjects = SUBJECT_WORDS.map((w) => `subject:${w}`).join(" ");
  return `after:${since.replace(/-/g, "/")} {${subjects} category:purchases} -category:promotions -category:social -in:chats -in:drafts -in:sent`;
}

/** A failed Gmail request. status 0 means the network request itself failed. */
export class GmailApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }

  /** Gmail is down, rate-limiting, or refusing our token: not this email's fault. */
  get isServiceProblem(): boolean {
    return this.status === 0 || this.status === 401 || this.status === 403 || this.status === 429 || this.status >= 500;
  }
}

/** Turns a Gmail API error response into something a person can act on. */
export function explainGmailError(status: number, body: string): string {
  if (status === 403 && /SERVICE_DISABLED|has not been used|is disabled|accessNotConfigured/i.test(body)) {
    return "The Gmail API isn't turned on in your Google Cloud project. Turn it on under APIs & Services > Library > Gmail API, wait a few minutes, then scan again.";
  }
  if (status === 403 && /insufficient|scope/i.test(body)) {
    return "Giftlist doesn't have permission to read Gmail. Reconnect Gmail and tick the box that lets it view your email.";
  }
  if (status === 401) return "Google no longer accepts Giftlist's Gmail access. Reconnect Gmail.";
  if (status === 429) return "Gmail is rate-limiting requests right now. Try again in a few minutes.";
  return `Gmail API error ${status}: ${body.slice(0, 200)}`;
}

export class GmailClient implements MailSource {
  constructor(
    private accessToken: string,
    // Wrapped, not `= fetch`: calling the global through `this.fetchFn(...)`
    // hands it this object as `this`, which Workers rejects as an illegal
    // invocation (Node doesn't, so tests on Node alone won't notice).
    private fetchFn: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  private async get<T>(path: string): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchFn(`${API}${path}`, { headers: { authorization: `Bearer ${this.accessToken}` } });
    } catch (err) {
      throw new GmailApiError(`Couldn't reach Gmail: ${err instanceof Error ? err.message : String(err)}`, 0);
    }
    if (!res.ok) throw new GmailApiError(explainGmailError(res.status, await res.text()), res.status);
    return (await res.json()) as T;
  }

  /** A cheap call that proves the token works and the Gmail API is on. */
  async profile(): Promise<{ emailAddress: string }> {
    return this.get("/profile");
  }

  /** Newest first, as Gmail returns them. */
  async listMessageIds(query: string, limit: number): Promise<string[]> {
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ q: query, maxResults: String(Math.min(500, limit - ids.length)) });
      if (pageToken) params.set("pageToken", pageToken);
      const page = await this.get<{ messages?: { id: string }[]; nextPageToken?: string }>(`/messages?${params}`);
      for (const m of page.messages ?? []) ids.push(m.id);
      pageToken = page.nextPageToken;
    } while (pageToken && ids.length < limit);
    return ids;
  }

  async getMessage(id: string): Promise<MailMessage> {
    const msg = await this.get<{ id: string; internalDate?: string; payload: GmailPart }>(
      `/messages/${encodeURIComponent(id)}?format=full`,
    );
    const dateHeader = getHeader(msg.payload, "date");
    const date = Number(msg.internalDate) || (dateHeader ? Date.parse(dateHeader) : NaN) || Date.now();
    return {
      id: msg.id,
      from: getHeader(msg.payload, "from") ?? "",
      subject: getHeader(msg.payload, "subject") ?? "",
      date,
      text: messageText(msg.payload),
    };
  }
}
