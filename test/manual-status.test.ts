// Setting the shipped/arrived status by hand, through the real /api routes:
// it has to work in both directions, for packages and for orders that never
// got a tracking number, and it has to reach the gift.
import { beforeEach, describe, expect, it } from "vitest";
import { applyExtraction } from "../worker/scan/apply";
import type { Extraction } from "../worker/scan/extract";
import { loadContext } from "../worker/scan/scanner";
import { signInDemo, type DemoApi } from "./api";

let db: D1Database;
let userId: string;
let call: DemoApi["call"];
let dashboard: DemoApi["dashboard"];
let giftId: string;

beforeEach(async () => {
  ({ db, userId, call, dashboard } = await signInDemo());
  giftId = (await dashboard()).items[0]!.id;
});

/** An order with one product, linked to the first gift on the list. */
async function addOrder(status: string, shipment?: "in_transit" | "out_for_delivery" | "delivered") {
  await db
    .prepare(
      `INSERT INTO orders (id, user_id, vendor, vendor_key, order_number, order_key, status, total_cents, created_at, updated_at)
       VALUES ('ord_1', ?, 'Corner Books', 'cornerbooks', 'CB-1000', 'CB1000', ?, 4200, 1, 1)`,
    )
    .bind(userId, status)
    .run();
  if (shipment) {
    await db
      .prepare(
        `INSERT INTO shipments (id, user_id, order_id, tracking_number, status, delivered_at, last_event_at, created_at, updated_at)
         VALUES ('shp_1', ?, 'ord_1', '1Z999AA10123456784', ?, ?, 1, 1, 1)`,
      )
      .bind(userId, shipment, shipment === "delivered" ? "2026-12-01" : null)
      .run();
  }
  await db
    .prepare(
      `INSERT INTO order_lines (id, user_id, order_id, description, shipment_id, item_id, match_state, match_source, created_at)
       VALUES ('lin_1', ?, 'ord_1', 'Bird guide', ?, ?, 'matched', 'user', 1)`,
    )
    .bind(userId, shipment ? "shp_1" : null, giftId)
    .run();
}

const deliveredEmail: Extraction = {
  kind: "delivery_confirmation",
  vendor: "Corner Books",
  order_number: "CB-1000",
  order_date: null,
  currency: "USD",
  order_total: null,
  estimated_delivery: null,
  ship_to_name: null,
  items: [],
  shipments: [],
};

let mailCount = 0;
/** Reads an email sent `days` from now (negative = before now) into the database. */
async function read(x: Extraction, days: number) {
  const { ctx } = await loadContext(db, userId);
  const text = "Your Corner Books order CB-1000 was delivered. Tracking 1Z999AA10123456784";
  const email = { id: `m${++mailCount}`, from: '"Corner Books" <a@cornerbooks.example>', subject: "Delivered", date: Date.now() + days * 86_400_000, text };
  await applyExtraction(db, ctx, email, x);
}

async function seen() {
  const d = await dashboard();
  const order = d.orders.find((o) => o.id === "ord_1")!;
  return { order: order.status, shipment: order.shipments[0]?.status, deliveredAt: order.shipments[0]?.deliveredAt, gift: d.items.find((i) => i.id === giftId)!.status };
}

describe("an order with no tracking number", () => {
  it("can be marked delivered, and put back", async () => {
    await addOrder("shipped");
    expect(await seen()).toMatchObject({ order: "shipped", gift: "shipped" });

    expect((await call("PATCH", "/orders/ord_1", { status: "delivered" })).status).toBe(200);
    expect(await seen()).toMatchObject({ order: "delivered", gift: "delivered" });

    await call("PATCH", "/orders/ord_1", { status: "shipped" });
    expect(await seen()).toMatchObject({ order: "shipped", gift: "shipped" });

    await call("PATCH", "/orders/ord_1", { status: "ordered" });
    expect(await seen()).toMatchObject({ order: "ordered", gift: "ordered" });
  });
});

describe("a package", () => {
  it("can be marked delivered, and put back", async () => {
    await addOrder("shipped", "in_transit");
    await call("PATCH", "/shipments/shp_1", { status: "delivered" });
    const delivered = await seen();
    expect(delivered).toMatchObject({ order: "delivered", shipment: "delivered", gift: "delivered" });
    expect(delivered.deliveredAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    await call("PATCH", "/shipments/shp_1", { status: "in_transit" });
    expect(await seen()).toEqual({ order: "shipped", shipment: "in_transit", deliveredAt: null, gift: "shipped" });
  });

  it("goes back even when the order itself was marked delivered by an email", async () => {
    await addOrder("delivered", "delivered");
    expect(await seen()).toMatchObject({ order: "delivered", gift: "delivered" });

    await call("PATCH", "/shipments/shp_1", { status: "out_for_delivery" });
    expect(await seen()).toMatchObject({ order: "out_for_delivery", shipment: "out_for_delivery", gift: "out_for_delivery" });

    await call("PATCH", "/shipments/shp_1", { status: "in_transit" });
    expect(await seen()).toMatchObject({ order: "shipped", shipment: "in_transit", gift: "shipped" });
  });

  it("leaves the order alone when the package moves forward or only its date changes", async () => {
    await addOrder("out_for_delivery", "in_transit");
    await call("PATCH", "/shipments/shp_1", { estimatedDelivery: "2026-12-20" });
    await call("PATCH", "/shipments/shp_1", { status: "out_for_delivery" });
    const row = await db.prepare("SELECT status FROM orders WHERE id = 'ord_1'").first<{ status: string }>();
    expect(row!.status).toBe("out_for_delivery");
  });

  it("stays where it was put when an older email is read afterwards", async () => {
    await addOrder("delivered", "delivered");
    await call("PATCH", "/shipments/shp_1", { status: "in_transit" });
    await read({ ...deliveredEmail, shipments: [{ tracking_number: "1Z999AA10123456784", carrier: "UPS", status: "delivered", estimated_delivery: null }] }, -1);
    await read(deliveredEmail, -1);
    expect(await seen()).toMatchObject({ order: "shipped", shipment: "in_transit", gift: "shipped" });
  });

  it("moves forward again when a newer email says so", async () => {
    await addOrder("delivered", "delivered");
    await call("PATCH", "/shipments/shp_1", { status: "in_transit" });
    await read(deliveredEmail, 1);
    expect(await seen()).toMatchObject({ order: "delivered", shipment: "delivered", gift: "delivered" });
  });
});

describe("an order with no tracking number and its emails", () => {
  it("stays where it was put when an older email is read afterwards, and moves on with a newer one", async () => {
    await addOrder("delivered");
    await call("PATCH", "/orders/ord_1", { status: "ordered" });
    await read(deliveredEmail, -1);
    expect(await seen()).toMatchObject({ order: "ordered", gift: "ordered" });
    await read(deliveredEmail, 1);
    expect(await seen()).toMatchObject({ order: "delivered", gift: "delivered" });
  });
});
