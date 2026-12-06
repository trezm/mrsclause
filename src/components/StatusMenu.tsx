import type { Order, OrderStatus, Shipment, ShipmentStatus } from "../../shared/types";
import { api } from "../api";
import { ORDER_STATUS_LABEL, SHIPMENT_STATUS_LABEL } from "../format";
import { useApp } from "../state";

// Status menus: the shipped/arrived status of a package or order, shown as a
// menu so one the emails got wrong (or never updated) can be set by hand, in
// either direction.

const SHIPMENT_CHOICES: ShipmentStatus[] = ["in_transit", "out_for_delivery", "delivered"];
const ORDER_CHOICES: OrderStatus[] = ["ordered", "shipped", "out_for_delivery", "delivered"];

/** Same colours as the package statuses, so both menus read alike. */
const ORDER_TONE: Record<OrderStatus, string> = {
  ordered: "ship-pending",
  shipped: "ship-in_transit",
  out_for_delivery: "ship-out_for_delivery",
  delivered: "ship-delivered",
  cancelled: "",
  returned: "",
};

export function ShipmentStatusMenu({ shipment }: { shipment: Shipment }) {
  const { act } = useApp();
  // "Delayed" only ever comes from the carrier; it stays listed while it applies.
  const choices = shipment.status === "exception" ? (["exception", ...SHIPMENT_CHOICES] as ShipmentStatus[]) : SHIPMENT_CHOICES;
  return (
    <select
      className={`status-menu ship-status ship-${shipment.status}`}
      value={shipment.status}
      aria-label={`Status of package ${shipment.trackingNumber}`}
      title="Change status"
      onChange={(e) => {
        const status = e.target.value as ShipmentStatus;
        void act(() => api.patch(`/shipments/${shipment.id}`, { status }), `Marked ${SHIPMENT_STATUS_LABEL[status].toLowerCase()}`);
      }}
    >
      {choices.map((s) => (
        <option key={s} value={s}>{SHIPMENT_STATUS_LABEL[s]}</option>
      ))}
    </select>
  );
}

/**
 * An order's status can be set by hand when it has no tracked packages (each
 * of those has its own menu) and it hasn't been cancelled or returned.
 */
export function canSetOrderStatus(order: Order): boolean {
  return order.shipments.length === 0 && order.status !== "cancelled" && order.status !== "returned";
}

/** Only for orders where `canSetOrderStatus` holds. */
export function OrderStatusMenu({ order, orderedLabel = ORDER_STATUS_LABEL.ordered }: { order: Order; orderedLabel?: string }) {
  const { act } = useApp();
  const label = (s: OrderStatus) => (s === "ordered" ? orderedLabel : ORDER_STATUS_LABEL[s]);
  return (
    <select
      className={`status-menu ship-status ${ORDER_TONE[order.status]}`}
      value={order.status}
      aria-label={`Status of ${order.vendor} order${order.orderNumber ? ` ${order.orderNumber}` : ""}`}
      title="Change status"
      onChange={(e) => {
        const status = e.target.value as OrderStatus;
        void act(() => api.patch(`/orders/${order.id}`, { status }), `Marked ${label(status).toLowerCase()}`);
      }}
    >
      {ORDER_CHOICES.map((s) => (
        <option key={s} value={s}>{label(s)}</option>
      ))}
    </select>
  );
}
