import type { ServerResponse } from "node:http";
import { HttpBulkGateClient } from "../../src/bulkgate/client.js";
import { loadConfig } from "../../src/config.js";
import { createDefaultCourierRegistry } from "../../src/couriers/registry.js";
import { getStore } from "../../src/db/index.js";
import { ApiRequest, readJsonBody, requireAdminSession, sendJson } from "../../src/http/utils.js";
import { log } from "../../src/logger.js";
import { NotificationService } from "../../src/services/notification-service.js";
import { TrackingService } from "../../src/services/tracking-service.js";
import { NotificationType } from "../../src/types.js";

interface AdminActionBody {
  action:
    | "resend_notification"
    | "trigger_notification"
    | "regenerate_token"
    | "revoke_token"
    | "poll_shipment";
  order_id?: string;
  notification_id?: string;
  notification_type?: NotificationType;
}

export default async function handler(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  const cfg = loadConfig();
  if (!requireAdminSession(req, cfg.adminSessionSecret)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return;
  }

  const { data } = await readJsonBody<AdminActionBody>(req);
  if (!data?.action) {
    sendJson(res, 400, { error: "Missing action" });
    return;
  }

  try {
    const store = getStore(cfg);
    const tracking = new TrackingService(store, cfg);
    const bulkgate = new HttpBulkGateClient(cfg.bulkgate);
    const notifications = new NotificationService(store, bulkgate, tracking, cfg);

    if (data.action === "regenerate_token") {
      if (!data.order_id) {
        sendJson(res, 400, { error: "order_id is required" });
        return;
      }
      const issued = await tracking.regenerateTokenForOrder(data.order_id);
      sendJson(res, 200, {
        ok: true,
        tracking_url: issued.trackingUrl,
        expires_at: issued.token.expires_at.toISOString(),
      });
      return;
    }

    if (data.action === "revoke_token") {
      if (!data.order_id) {
        sendJson(res, 400, { error: "order_id is required" });
        return;
      }
      const revoked = await tracking.revokeTokensForOrder(data.order_id);
      sendJson(res, 200, { ok: true, revoked });
      return;
    }

    if (data.action === "trigger_notification") {
      if (!data.order_id || !data.notification_type) {
        sendJson(res, 400, { error: "order_id and notification_type are required" });
        return;
      }
      const outcome = await notifications.sendOrderNotification({
        orderId: data.order_id,
        type: data.notification_type,
      });
      sendJson(res, 200, {
        ok: outcome.sent,
        duplicate: outcome.duplicate,
        skippedReason: outcome.skippedReason ?? null,
        notification: outcome.notification,
        tracking_url: outcome.trackingUrlUsed ?? null,
      });
      return;
    }

    if (data.action === "resend_notification") {
      if (!data.order_id || !data.notification_type) {
        sendJson(res, 400, { error: "order_id and notification_type are required" });
        return;
      }
      const outcome = await notifications.sendOrderNotification({
        orderId: data.order_id,
        type: data.notification_type,
        isResend: true,
      });
      sendJson(res, 200, {
        ok: outcome.sent,
        notification: outcome.notification,
        tracking_url: outcome.trackingUrlUsed ?? null,
      });
      return;
    }

    if (data.action === "poll_shipment") {
      if (!data.order_id) {
        sendJson(res, 400, { error: "order_id is required" });
        return;
      }
      const shipment = await store.getShipmentByOrderId(data.order_id);
      if (!shipment) {
        sendJson(res, 404, { error: "Няма прикачена товарителница за тази поръчка." });
        return;
      }
      const registry = createDefaultCourierRegistry(cfg);
      const adapter = registry.get(shipment.courier);
      if (!adapter || !adapter.isConfigured()) {
        sendJson(res, 400, { error: `Куриерският адаптер за ${shipment.courier} не е конфигуриран (липсват env credentials).` });
        return;
      }
      const result = await adapter.trackShipment(shipment.waybill_number);
      if (!result) {
        sendJson(res, 502, { error: "Куриерският API не върна статус за тази товарителница." });
        return;
      }
      const applied = await notifications.applyCourierTrackingUpdate(shipment, result);
      sendJson(res, 200, { ok: true, shipment: applied.shipment });
      return;
    }

    sendJson(res, 400, { error: "Unsupported action" });
  } catch (err) {
    log("error", "api.admin.actions.error", { error: err instanceof Error ? err.message : String(err) });
    sendJson(res, 500, { error: "Internal server error" });
  }
}
