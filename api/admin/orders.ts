import type { ServerResponse } from "node:http";
import { HttpBulkGateClient } from "../../src/bulkgate/client.js";
import { loadConfig } from "../../src/config.js";
import { COURIER_DISPLAY_NAMES } from "../../src/couriers/types.js";
import { getStore } from "../../src/db/index.js";
import {
  ApiRequest,
  getQueryParam,
  readJsonBody,
  requireAdminSession,
  sendJson,
} from "../../src/http/utils.js";
import { log, maskPhone } from "../../src/logger.js";
import { NotificationService } from "../../src/services/notification-service.js";
import { TrackingService } from "../../src/services/tracking-service.js";
import { CourierCode, OrderStatus } from "../../src/types.js";

export default async function handler(req: ApiRequest, res: ServerResponse): Promise<void> {
  const cfg = loadConfig();
  if (!requireAdminSession(req, cfg.adminSessionSecret)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return;
  }

  try {
    const store = getStore(cfg);

    if (req.method === "GET") {
      const statusParam = (getQueryParam(req, "status") || "all").toLowerCase();
      const statusFilter =
        statusParam === "failed" || statusParam === "pending" || statusParam === "delivered"
          ? statusParam
          : "all";
      const search = getQueryParam(req, "search") || "";

      const items = await store.listAdminOrders({ statusFilter, search, limit: 100 });
      const mapped = items.map((item) => ({
        order: {
          id: item.order.id,
          order_number: item.order.order_number,
          status: item.order.status,
          customer_name: item.order.customer_name,
          customer_phone_masked: maskPhone(item.order.customer_phone),
          currency: item.order.currency,
          total_amount: item.order.total_amount,
          confirmed_at: item.order.confirmed_at?.toISOString() ?? null,
          created_at: item.order.created_at.toISOString(),
        },
        shipment: item.shipment
          ? {
              id: item.shipment.id,
              courier: item.shipment.courier,
              courier_display_name: item.shipment.courier_display_name,
              waybill_number: item.shipment.waybill_number,
              current_status: item.shipment.current_status,
              status_description: item.shipment.status_description,
              expected_delivery_date: item.shipment.expected_delivery_date,
              pickup_location: item.shipment.pickup_location,
              handed_over_at: item.shipment.handed_over_at?.toISOString() ?? null,
              ready_for_collection_at: item.shipment.ready_for_collection_at?.toISOString() ?? null,
              collected_at: item.shipment.collected_at?.toISOString() ?? null,
              last_checked_at: item.shipment.last_checked_at?.toISOString() ?? null,
            }
          : null,
        token: item.activeToken
          ? {
              active: item.activeToken.revoked_at === null && item.activeToken.expires_at.getTime() > Date.now(),
              expires_at: item.activeToken.expires_at.toISOString(),
              revoked_at: item.activeToken.revoked_at?.toISOString() ?? null,
              last_accessed_at: item.activeToken.last_accessed_at?.toISOString() ?? null,
            }
          : null,
        notifications: item.notifications.map((n) => ({
          id: n.id,
          notification_type: n.notification_type,
          channel: n.channel,
          delivered_channel: n.delivered_channel,
          status: n.status,
          bulkgate_message_id: n.bulkgate_message_id,
          recipient_phone_masked: n.recipient_phone_masked,
          rendered_message: n.rendered_message,
          is_resend: n.is_resend,
          attempts: n.attempts,
          sent_at: n.sent_at?.toISOString() ?? null,
          delivered_at: n.delivered_at?.toISOString() ?? null,
          error_message: n.error_message,
          created_at: n.created_at.toISOString(),
        })),
      }));

      sendJson(res, 200, { orders: mapped });
      return;
    }

    if (req.method === "POST") {
      const { data } = await readJsonBody<{
        order_number?: string;
        customer_name?: string;
        customer_phone?: string;
        customer_email?: string;
        status?: OrderStatus;
        total_amount?: number;
        courier?: CourierCode;
        waybill_number?: string;
        expected_delivery_date?: string;
        pickup_location?: string;
        send_confirmation?: boolean;
      }>(req);

      if (!data?.order_number || !data.customer_name || !data.customer_phone) {
        sendJson(res, 400, { error: "Попълнете номер на поръчка, име и телефон." });
        return;
      }

      const isConfirmed = data.status === "confirmed" || data.send_confirmation === true;
      const { order } = await store.upsertOrder({
        order_number: data.order_number.trim(),
        status: data.status || (isConfirmed ? "confirmed" : "pending"),
        customer_name: data.customer_name.trim(),
        customer_phone: data.customer_phone.trim(),
        customer_email: data.customer_email?.trim() || null,
        total_amount: typeof data.total_amount === "number" ? data.total_amount : null,
        confirmed_at: isConfirmed ? new Date() : null,
      });

      const tracking = new TrackingService(store, cfg);
      const issued = await tracking.issueTokenForOrder(order.id);

      if (data.courier && data.waybill_number?.trim()) {
        await store.upsertShipment({
          order_id: order.id,
          courier: data.courier,
          courier_display_name: COURIER_DISPLAY_NAMES[data.courier] || data.courier,
          waybill_number: data.waybill_number.trim(),
          expected_delivery_date: data.expected_delivery_date || null,
          pickup_location: data.pickup_location?.trim() || null,
        });
      }

      let notification = null;
      if (data.send_confirmation) {
        const bulkgate = new HttpBulkGateClient(cfg.bulkgate);
        const notifications = new NotificationService(store, bulkgate, tracking, cfg);
        notification = await notifications.sendOrderNotification({
          orderId: order.id,
          type: "order_confirmed",
          trackingUrl: issued.trackingUrl,
        });
      }

      sendJson(res, 201, {
        ok: true,
        order_id: order.id,
        order_number: order.order_number,
        tracking_url: issued.trackingUrl,
        notification,
      });
      return;
    }

    sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    log("error", "api.admin.orders.error", { error: err instanceof Error ? err.message : String(err) });
    sendJson(res, 500, { error: "Internal server error" });
  }
}
