import type { ServerResponse } from "node:http";
import { HttpBulkGateClient } from "../../src/bulkgate/client.js";
import { loadConfig } from "../../src/config.js";
import { createDefaultCourierRegistry } from "../../src/couriers/registry.js";
import { hmacSha256Hex, sha256Hex, timingSafeEqualString } from "../../src/crypto.js";
import { getStore } from "../../src/db/index.js";
import { ApiRequest, getQueryParam, readJsonBody, sendJson } from "../../src/http/utils.js";
import { log } from "../../src/logger.js";
import { NotificationService } from "../../src/services/notification-service.js";
import { TrackingService } from "../../src/services/tracking-service.js";
import { CourierCode } from "../../src/types.js";

export default async function handler(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  const cfg = loadConfig();
  const courierParam = (getQueryParam(req, "courier") || "boxnow").toLowerCase() as CourierCode;
  if (!["boxnow", "speedy", "econt"].includes(courierParam)) {
    sendJson(res, 400, { error: "Unsupported courier webhook target" });
    return;
  }

  const { raw, data } = await readJsonBody<Record<string, unknown>>(req);
  const expectedSecret =
    courierParam === "boxnow"
      ? cfg.couriers.boxnow.webhookSecret || cfg.couriers.webhookSecret
      : cfg.couriers.webhookSecret;

  if (!expectedSecret) {
    sendJson(res, 503, { error: "Courier webhook secret not configured" });
    return;
  }

  // Accept either shared secret header/query OR HMAC-SHA256 body signature header
  const querySecret = getQueryParam(req, "secret") || "";
  const headerSecret = (req.headers["x-webhook-secret"] as string | undefined) || "";
  const sigHeader = ((req.headers["x-webhook-signature"] || req.headers["x-boxnow-signature"]) as string | undefined) || "";

  const secretMatches =
    (querySecret && timingSafeEqualString(querySecret, expectedSecret)) ||
    (headerSecret && timingSafeEqualString(headerSecret, expectedSecret)) ||
    (sigHeader && timingSafeEqualString(sigHeader.replace(/^sha256=/i, "").trim().toLowerCase(), hmacSha256Hex(expectedSecret, raw)));

  if (!secretMatches) {
    sendJson(res, 401, { error: "Unauthorized courier webhook" });
    return;
  }

  if (!data) {
    sendJson(res, 400, { error: "Invalid JSON payload" });
    return;
  }

  try {
    const store = getStore(cfg);
    const registry = createDefaultCourierRegistry(cfg);
    const adapter = registry.get(courierParam);
    if (!adapter || !adapter.parseWebhookPayload) {
      sendJson(res, 400, { error: `Courier ${courierParam} does not support webhook parsing` });
      return;
    }

    const parsed = adapter.parseWebhookPayload(data);
    if (!parsed) {
      sendJson(res, 400, { error: "Could not parse courier webhook payload" });
      return;
    }

    const eventKey = `${parsed.waybillNumber}:${parsed.rawStatus ?? parsed.currentStatus}:${parsed.events[0]?.occurredAt.toISOString() ?? ""}`;
    const isNew = await store.recordWebhookEventIfNew(
      courierParam as "boxnow" | "speedy" | "econt",
      eventKey,
      sha256Hex(raw)
    );
    if (!isNew) {
      sendJson(res, 200, { ok: true, replay: true });
      return;
    }

    const existing = await store.getShipmentByCourierWaybill(courierParam, parsed.waybillNumber);
    if (!existing) {
      log("warn", "api.webhooks.courier.unknown_waybill", {
        courier: courierParam,
        waybillNumber: parsed.waybillNumber,
      });
      sendJson(res, 200, { ok: true, matched: false });
      return;
    }

    const tracking = new TrackingService(store, cfg);
    const bulkgate = new HttpBulkGateClient(cfg.bulkgate);
    const notifications = new NotificationService(store, bulkgate, tracking, cfg);

    const applied = await notifications.applyCourierTrackingUpdate(existing, parsed);
    sendJson(res, 200, {
      ok: true,
      matched: true,
      status: applied.shipment.current_status,
      dispatchedNotificationTriggered: applied.dispatchedNotificationTriggered,
      cancelledReminders: applied.cancelledReminders,
    });
  } catch (err) {
    log("error", "api.webhooks.courier.error", { error: err instanceof Error ? err.message : String(err) });
    sendJson(res, 500, { error: "Internal server error" });
  }
}
