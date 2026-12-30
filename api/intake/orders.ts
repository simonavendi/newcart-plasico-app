import type { ServerResponse } from "node:http";
import { HttpBulkGateClient } from "../../src/bulkgate/client.js";
import { loadConfig } from "../../src/config.js";
import { COURIER_DISPLAY_NAMES } from "../../src/couriers/types.js";
import { sha256Hex, verifySignedRequest } from "../../src/crypto.js";
import { getStore } from "../../src/db/index.js";
import { ApiRequest, readJsonBody, sendJson } from "../../src/http/utils.js";
import { log } from "../../src/logger.js";
import { NotificationService } from "../../src/services/notification-service.js";
import { TrackingService } from "../../src/services/tracking-service.js";
import { CourierCode, OrderStatus } from "../../src/types.js";

interface IntakeOrderPayload {
  event_id?: string;
  external_order_id?: string;
  order_number: string;
  status?: OrderStatus;
  confirmed?: boolean;
  customer_name: string;
  customer_phone: string;
  customer_email?: string;
  shipping_address?: string;
  currency?: string;
  total_amount?: number;
  shipment?: {
    courier: CourierCode;
    courier_display_name?: string;
    waybill_number: string;
    expected_delivery_date?: string;
    pickup_location?: string;
    pickup_instructions?: string;
    handed_over?: boolean;
  };
}

export default async function handler(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  const cfg = loadConfig();
  const { raw, data } = await readJsonBody<IntakeOrderPayload>(req);

  const verification = verifySignedRequest({
    secret: cfg.intakeHmacSecret,
    timestampHeader: req.headers["x-plasico-timestamp"] as string | undefined,
    signatureHeader: req.headers["x-plasico-signature"] as string | undefined,
    rawBody: raw,
  });

  if (!verification.ok) {
    sendJson(res, 401, { error: verification.reason || "Unauthorized" });
    return;
  }

  if (!data || !data.order_number || !data.customer_name || !data.customer_phone) {
    sendJson(res, 400, {
      error: "Missing required fields: order_number, customer_name, customer_phone",
    });
    return;
  }

  try {
    const store = getStore(cfg);

    // Optional replay protection when caller provides event_id
    if (data.event_id) {
      const isNew = await store.recordWebhookEventIfNew("intake", data.event_id, sha256Hex(raw));
      if (!isNew) {
        sendJson(res, 200, { ok: true, replay: true });
        return;
      }
    }

    const isConfirmed = data.confirmed === true || data.status === "confirmed";
    const { order } = await store.upsertOrder({
      external_order_id: data.external_order_id ?? null,
      order_number: data.order_number.trim(),
      status: data.status ?? (isConfirmed ? "confirmed" : "pending"),
      customer_name: data.customer_name.trim(),
      customer_phone: data.customer_phone.trim(),
      customer_email: data.customer_email?.trim() || null,
      shipping_address: data.shipping_address?.trim() || null,
      currency: data.currency || "EUR",
      total_amount: typeof data.total_amount === "number" ? data.total_amount : null,
      confirmed_at: isConfirmed ? new Date() : null,
    });

    const tracking = new TrackingService(store, cfg);
    const bulkgate = new HttpBulkGateClient(cfg.bulkgate);
    const notifications = new NotificationService(store, bulkgate, tracking, cfg);

    let trackingUrl: string | undefined;
    const existingToken = await store.getActiveTrackingTokenForOrder(order.id);
    if (!existingToken) {
      const issued = await tracking.issueTokenForOrder(order.id);
      trackingUrl = issued.trackingUrl;
    }

    let confirmationOutcome = null;
    if (isConfirmed) {
      confirmationOutcome = await notifications.sendOrderNotification({
        orderId: order.id,
        type: "order_confirmed",
        trackingUrl,
      });
    }

    let shipmentRecord = null;
    let dispatchOutcome = null;
    if (data.shipment && data.shipment.courier && data.shipment.waybill_number) {
      const courierCode = data.shipment.courier;
      const previouslyExisting = await store.getShipmentByOrderId(order.id);
      shipmentRecord = await store.upsertShipment({
        order_id: order.id,
        courier: courierCode,
        courier_display_name:
          data.shipment.courier_display_name || COURIER_DISPLAY_NAMES[courierCode] || courierCode,
        waybill_number: data.shipment.waybill_number.trim(),
        current_status: data.shipment.handed_over ? "handed_over" : "created",
        expected_delivery_date: data.shipment.expected_delivery_date ?? null,
        pickup_location: data.shipment.pickup_location ?? null,
        pickup_instructions: data.shipment.pickup_instructions ?? null,
        handed_over_at: data.shipment.handed_over ? new Date() : null,
      });

      if (data.shipment.handed_over && !previouslyExisting?.handed_over_at) {
        dispatchOutcome = await notifications.sendOrderNotification({
          orderId: order.id,
          type: "shipment_dispatched",
          trackingUrl,
        });
      }
    }

    sendJson(res, 200, {
      ok: true,
      order_id: order.id,
      order_number: order.order_number,
      tracking_url: trackingUrl ?? null,
      shipment_id: shipmentRecord?.id ?? null,
      order_confirmed_notification: confirmationOutcome
        ? { sent: confirmationOutcome.sent, duplicate: confirmationOutcome.duplicate }
        : null,
      shipment_dispatched_notification: dispatchOutcome
        ? { sent: dispatchOutcome.sent, duplicate: dispatchOutcome.duplicate }
        : null,
    });
  } catch (err) {
    log("error", "api.intake.orders.error", { error: err instanceof Error ? err.message : String(err) });
    sendJson(res, 500, { error: "Internal server error" });
  }
}
