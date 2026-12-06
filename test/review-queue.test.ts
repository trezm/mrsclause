// The review queue's "New gift" path, driven through the real /api routes:
// every purchase found in email can become a gift without picking an
// existing one, including orders whose email listed no products.
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../worker/index";
import type { Dashboard } from "../shared/types";
import { createD1 } from "./d1";

const ORIGIN = "https://gifts.test";
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;

let env: Env;
let cookie: string;
let userId: string;

beforeEach(async () => {
  env = { DB: createD1(), DEV_LOGIN: "true" } as unknown as Env;
  const login = await worker.fetch(new Request(`${ORIGIN}/auth/dev-login`), env, ctx);
  cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  userId = (await env.DB.prepare("SELECT id FROM users").first<{ id: string }>())!.id;
});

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

/** An order as a confirmation email with no product list leaves it. */
async function addOrder(id: string, total: number | null = 4200, orderNumber: string | null = "112-555") {
  await env.DB.prepare(
    `INSERT INTO orders (id, user_id, vendor, vendor_key, order_number, order_key, total_cents, created_at, updated_at)
     VALUES (?, ?, 'Corner Books', 'cornerbooks', ?, ?, ?, 1, 1)`,
  )
    .bind(id, userId, orderNumber, orderNumber, total)
    .run();
}

describe("new gift from an order with no product details", () => {
  it("adds the gift, ties the whole order to it and clears it from review", async () => {
    await addOrder("ord_1");
    const before = await dashboard();
    const person = before.recipients[0]!;
    const res = await call("POST", "/orders/ord_1/new-item", { name: "Bird guide", recipientId: person.id });
    expect(res.status).toBe(200);

    const after = await dashboard();
    const gift = after.items.find((i) => i.id === res.json.id)!;
    expect(gift).toMatchObject({ name: "Bird guide", recipientId: person.id, status: "ordered", spentCents: 4200 });
    expect(gift.purchases).toHaveLength(1);
    expect(gift.purchases[0]).toMatchObject({ orderId: "ord_1", vendor: "Corner Books", amountCents: 4200 });

    const order = after.orders.find((o) => o.id === "ord_1")!;
    expect(order.lines).toHaveLength(1);
    expect(order.lines[0]).toMatchObject({ itemId: gift.id, matchState: "matched", matchSource: "user" });
    expect(after.stats.needsReviewCount).toBe(before.stats.needsReviewCount - 1);
    expect(after.stats.unsortedCents).toBe(before.stats.unsortedCents - 4200);
  });

  it("names the gift after the order when no name is given", async () => {
    await addOrder("ord_1");
    await addOrder("ord_2", null, null);
    const first = await call("POST", "/orders/ord_1/new-item", {});
    const second = await call("POST", "/orders/ord_2/new-item", {});
    const { items } = await dashboard();
    expect(items.find((i) => i.id === first.json.id)).toMatchObject({ name: "Corner Books order 112-555", recipientId: null });
    expect(items.find((i) => i.id === second.json.id)!.name).toBe("Corner Books order");
    // A blank name is a mistake, not a request for the default.
    await addOrder("ord_3");
    expect((await call("POST", "/orders/ord_3/new-item", { name: "   " })).status).toBe(400);
  });

  it("refuses an order that already lists products, and adds nothing", async () => {
    await addOrder("ord_1");
    await env.DB.prepare(
      "INSERT INTO order_lines (id, user_id, order_id, description, created_at) VALUES ('lin_1', ?, 'ord_1', 'Field notebook', 1)",
    )
      .bind(userId)
      .run();
    const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM items").first<{ n: number }>())!.n;
    const items = await count();
    expect((await call("POST", "/orders/ord_1/new-item", { name: "Notebook" })).status).toBe(409);
    // Adding a second time must not create a duplicate gift either.
    await env.DB.prepare("DELETE FROM order_lines WHERE id = 'lin_1'").run();
    expect((await call("POST", "/orders/ord_1/new-item", { name: "Notebook" })).status).toBe(200);
    expect((await call("POST", "/orders/ord_1/new-item", { name: "Notebook" })).status).toBe(409);
    expect(await count()).toBe(items + 1);
  });

  it("rejects someone else's order or person", async () => {
    await addOrder("ord_1");
    await env.DB.prepare(
      "INSERT INTO users (id, google_sub, email, scan_since, deadline, created_at) VALUES ('usr_other', 'other', 'o@example.com', '2026-09-01', '2026-12-25', 1)",
    ).run();
    await env.DB.prepare("INSERT INTO recipients (id, user_id, name, created_at) VALUES ('rcp_other', 'usr_other', 'Sam', 1)").run();
    await env.DB.prepare(
      `INSERT INTO orders (id, user_id, vendor, vendor_key, created_at, updated_at) VALUES ('ord_other', 'usr_other', 'Shop', 'shop', 1, 1)`,
    ).run();
    expect((await call("POST", "/orders/ord_other/new-item", { name: "X" })).status).toBe(404);
    expect((await call("POST", "/orders/ord_1/new-item", { name: "X", recipientId: "rcp_other" })).status).toBe(404);
    expect((await dashboard()).orders.find((o) => o.id === "ord_1")!.lines).toHaveLength(0);
  });
});

describe("new gift from a suggested match", () => {
  it("replaces the suggestion with the new gift", async () => {
    await addOrder("ord_1");
    const { items } = await dashboard();
    const guess = items[0]!;
    await env.DB.prepare(
      `INSERT INTO order_lines (id, user_id, order_id, description, unit_price_cents, item_id, match_state, match_source, created_at)
       VALUES ('lin_1', ?, 'ord_1', 'Pocket bird guide, 2nd edition', 1900, ?, 'suggested', 'ai', 1)`,
    )
      .bind(userId, guess.id)
      .run();
    const res = await call("POST", "/lines/lin_1/new-item", { name: "Pocket bird guide" });
    expect(res.status).toBe(200);
    const after = await dashboard();
    expect(after.orders.find((o) => o.id === "ord_1")!.lines[0]).toMatchObject({ itemId: res.json.id, matchState: "matched", matchSource: "user" });
    expect(after.items.find((i) => i.id === guess.id)!.purchases.some((p) => p.lineId === "lin_1")).toBe(false);
  });
});
