import crypto from "node:crypto";
import { BulkGateClient, BulkGateDeliveryReport } from "../bulkgate/client.js";
import { AppConfig } from "../config.js";
import { CourierTrackingResult } from "../couriers/types.js";
import { sha256Hex } from "../crypto.js";
import { OrderNotificationStore } from "../db/types.js";
import { log, maskPhone } from "../logger.js";
import {
  NotificationChannel,
  NotificationType,
  OrderNotificationRecord,
  OrderRecord,
  ShipmentTrackingRecord,
} from "../types.js";
import { TrackingService } from "./tracking-service.js";

export interface SendNotificationOptions {
  orderId: string;
  type: NotificationType;
  trackingUrl?: string;
  isResend?: boolean;
  idempotencyKey?: string;
  now?: Date;
}

export interface SendNotificationOutcome {
  sent: boolean;
  duplicate: boolean;
  skippedReason?: string;
  notification: OrderNotificationRecord | null;
  trackingUrlUsed?: string;
}

export function renderNotificationTemplate(
  templateBody: string,
  vars: Record<string, string>
): string {
  return templateBody.replace(/\{([a-z0-9_]+)\}/gi, (match, key: string) => {
    return key in vars ? vars[key] : match;
  });
}

function formatBgDate(isoDate: string | null | undefined): string {
  if (!isoDate) return "ще бъде уточнена от куриера";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate);
  if (!m) return isoDate;
  return `${m[3]}.${m[2]}.${m[1]}`;
}

export class NotificationService {
  constructor(
    private readonly store: OrderNotificationStore,
    private readonly bulkgate: BulkGateClient,
    private readonly tracking: TrackingService,
    private readonly cfg: AppConfig
  ) {}

  async sendOrderNotification(opts: SendNotificationOptions): Promise<SendNotificationOutcome> {
    const now = opts.now ?? new Date();
    const order = await this.store.getOrderById(opts.orderId);
    if (!order) {
      return { sent: false, duplicate: false, skippedReason: "Order not found", notification: null };
    }

    const template = await this.store.getTemplate(opts.type);
    if (!template || !template.active) {
      return { sent: false, duplicate: false, skippedReason: "Template missing or inactive", notification: null };
    }

    const shipment = await this.store.getShipmentByOrderId(order.id);

    // Ensure a valid tracking URL is available without storing raw tokens in DB
    let trackingUrl = opts.trackingUrl;
    if (!trackingUrl) {
      const issued = await this.tracking.issueTokenForOrder(order.id, now);
      trackingUrl = issued.trackingUrl;
    }

    const renderedRaw = renderNotificationTemplate(template.body, {
      order_number: order.order_number,
      courier_name: shipment?.courier_display_name || "куриер",
      delivery_date: formatBgDate(shipment?.expected_delivery_date),
      tracking_url: trackingUrl,
      pickup_location: shipment?.pickup_location || "офис на куриера",
    });

    const channel: NotificationChannel =
      template.viber_enabled && template.sms_fallback_enabled
        ? "viber_sms_cascade"
        : template.viber_enabled
          ? "viber"
          : "sms";

    const isResend = Boolean(opts.isResend);
    const idempotencyKey =
      opts.idempotencyKey ??
      (isResend
        ? `${order.id}:${opts.type}:resend:${crypto.randomUUID()}`
        : `${order.id}:${opts.type}:auto`);

    // Store message with tracking token redacted so raw tokens never persist in PostgreSQL
    const storedMessage = this.tracking.redactTrackingUrl(renderedRaw);

    const created = await this.store.createNotification({
      order_id: order.id,
      notification_type: opts.type,
      channel,
      status: "pending",
      recipient_phone_masked: maskPhone(order.customer_phone),
      rendered_message: storedMessage,
      idempotency_key: idempotencyKey,
      is_resend: isResend,
    });

    if (created.duplicate) {
      log("info", "notification.duplicate_prevented", {
        orderId: order.id,
        type: opts.type,
        idempotencyKey,
      });
      return {
        sent: false,
        duplicate: true,
        skippedReason: "Duplicate notification prevented",
        notification: created.record,
      };
    }

    const dispatched = await this.dispatchNotification(
      created.record,
      order,
      renderedRaw,
      template.viber_enabled,
      template.sms_fallback_enabled,
      now
    );

    return {
      sent: dispatched.status === "sent" || dispatched.status === "queued" || dispatched.status === "delivered",
      duplicate: false,
      notification: dispatched,
      trackingUrlUsed: trackingUrl,
    };
  }

  async retryFailedNotification(notificationId: string, now = new Date()): Promise<OrderNotificationRecord | null> {
    const existing = await this.store.getNotificationById(notificationId);
    if (!existing) return null;

    const order = await this.store.getOrderById(existing.order_id);
    if (!order) return null;

    const template = await this.store.getTemplate(existing.notification_type);
    if (!template || !template.active) return null;

    const shipment = await this.store.getShipmentByOrderId(order.id);
    const issued = await this.tracking.issueTokenForOrder(order.id, now);
    const renderedRaw = renderNotificationTemplate(template.body, {
      order_number: order.order_number,
      courier_name: shipment?.courier_display_name || "куриер",
      delivery_date: formatBgDate(shipment?.expected_delivery_date),
      tracking_url: issued.trackingUrl,
      pickup_location: shipment?.pickup_location || "офис на куриера",
    });

    return this.dispatchNotification(
      existing,
      order,
      renderedRaw,
      template.viber_enabled,
      template.sms_fallback_enabled,
      now
    );
  }

  private async dispatchNotification(
    record: OrderNotificationRecord,
    order: OrderRecord,
    renderedRaw: string,
    viberEnabled: boolean,
    smsFallbackEnabled: boolean,
    now: Date
  ): Promise<OrderNotificationRecord> {
    const res = await this.bulkgate.sendTransactional({
      phoneNumber: order.customer_phone,
      text: renderedRaw,
      tag: `${order.order_number}:${record.notification_type}`,
      viberEnabled,
      smsFallbackEnabled,
      country: this.cfg.bulkgate.defaultCountry,
    });

    const totalAttempts = record.attempts + Math.max(1, res.attempts);

    if (res.ok) {
      const updated = await this.store.updateNotificationAfterSend(record.id, {
        status: res.initialStatus,
        channel: res.channel,
        bulkgate_message_id: res.messageId,
        attempts: totalAttempts,
        sent_at: now,
        next_retry_at: null,
        error_message: null,
      });
      return updated ?? record;
    }

    const canRetryLater = res.retryable && totalAttempts < record.max_attempts;
    const nextRetryAt = canRetryLater
      ? new Date(now.getTime() + Math.pow(2, totalAttempts) * 5 * 60 * 1000)
      : null;

    const updated = await this.store.updateNotificationAfterSend(record.id, {
      status: "failed",
      channel: res.channel,
      bulkgate_message_id: res.messageId,
      attempts: totalAttempts,
      next_retry_at: nextRetryAt,
      error_message: res.errorMessage,
    });
    return updated ?? record;
  }

  /**
   * Processes a BulkGate Delivery Report webhook with replay protection.
   */
  async handleBulkGateDeliveryReport(
    report: BulkGateDeliveryReport,
    rawPayloadForHash: string
  ): Promise<{ processed: boolean; replay: boolean; updated: OrderNotificationRecord | null }> {
    const eventKey = `${report.messageId}:${report.statusCode}:${report.channel ?? "unknown"}`;
    const isNew = await this.store.recordWebhookEventIfNew(
      "bulkgate",
      eventKey,
      sha256Hex(rawPayloadForHash)
    );
    if (!isNew) {
      log("info", "bulkgate.webhook_replay_ignored", { messageId: report.messageId, eventKey });
      return { processed: false, replay: true, updated: null };
    }

    const existing = await this.store.getNotificationByBulkGateId(report.messageId);
    if (!existing) {
      log("warn", "bulkgate.webhook_unknown_message_id", { messageId: report.messageId });
      return { processed: false, replay: false, updated: null };
    }

    // Do not downgrade an already-delivered notification (e.g. Viber expired -> SMS delivered)
    if (existing.status === "delivered" && report.status !== "delivered") {
      return { processed: true, replay: false, updated: existing };
    }

    const updated = await this.store.updateNotificationDeliveryReport(existing.id, {
      status: report.status,
      delivered_channel: report.channel,
      delivered_at: report.status === "delivered" ? report.deliveredAt ?? new Date() : null,
      error_message:
        report.status === "failed" || report.status === "expired"
          ? `BulkGate DLR status=${report.rawStatus} channel=${report.channel ?? "unknown"}`
          : null,
    });

    log("info", "bulkgate.webhook_processed", {
      notificationId: existing.id,
      status: report.status,
      channel: report.channel,
    });

    return { processed: true, replay: false, updated };
  }

  /**
   * Applies a courier tracking result (from polling or webhook) to shipment_tracking + shipment_events
   * and triggers Notification #2 on handover or cancels pending reminders when collected.
   */
  async applyCourierTrackingUpdate(
    existingShipment: ShipmentTrackingRecord,
    result: CourierTrackingResult,
    now = new Date()
  ): Promise<{
    shipment: ShipmentTrackingRecord;
    dispatchedNotificationTriggered: boolean;
    cancelledReminders: number;
  }> {
    const previouslyHandedOver = Boolean(existingShipment.handed_over_at);
    const isNowHandedOver =
      Boolean(result.handedOverAt) ||
      result.currentStatus === "handed_over" ||
      result.currentStatus === "in_transit" ||
      result.currentStatus === "out_for_delivery" ||
      result.currentStatus === "ready_for_collection";

    const isNowCollected =
      Boolean(result.collectedAt) ||
      result.currentStatus === "collected" ||
      result.currentStatus === "delivered";

    const updatedShipment = await this.store.upsertShipment({
      order_id: existingShipment.order_id,
      courier: existingShipment.courier,
      courier_display_name: result.courierDisplayName || existingShipment.courier_display_name,
      waybill_number: existingShipment.waybill_number,
      current_status: result.currentStatus,
      raw_status: result.rawStatus,
      status_description: result.statusDescription,
      pickup_location: result.pickupLocation ?? existingShipment.pickup_location,
      pickup_instructions: result.pickupInstructions ?? existingShipment.pickup_instructions,
      expected_delivery_date: result.expectedDeliveryDate ?? existingShipment.expected_delivery_date,
      handed_over_at:
        existingShipment.handed_over_at ??
        result.handedOverAt ??
        (isNowHandedOver ? now : null),
      ready_for_collection_at:
        existingShipment.ready_for_collection_at ??
        result.readyForCollectionAt ??
        (result.currentStatus === "ready_for_collection" ? now : null),
      collected_at:
        existingShipment.collected_at ??
        result.collectedAt ??
        (isNowCollected ? now : null),
      last_checked_at: now,
    });

    if (result.events.length > 0) {
      await this.store.addShipmentEvents(
        updatedShipment.id,
        result.events.map((ev) => ({
          event_code: ev.eventCode,
          normalized_status: ev.status,
          description: ev.description,
          location: ev.location,
          occurred_at: ev.occurredAt,
          raw_payload: ev.rawPayload,
        }))
      );
    }

    // Keep order status in sync
    if (isNowCollected) {
      await this.store.updateOrderStatus(existingShipment.order_id, "delivered");
    } else if (result.currentStatus === "ready_for_collection") {
      await this.store.updateOrderStatus(existingShipment.order_id, "ready_for_collection");
    } else if (isNowHandedOver) {
      await this.store.updateOrderStatus(existingShipment.order_id, "shipped");
    } else if (result.currentStatus === "returned") {
      await this.store.updateOrderStatus(existingShipment.order_id, "returned");
    }

    let cancelledReminders = 0;
    if (isNowCollected || result.currentStatus === "returned" || result.currentStatus === "cancelled") {
      cancelledReminders = await this.store.cancelPendingNotifications(
        existingShipment.order_id,
        "pickup_reminder",
        `Cancelled automatically: shipment status is ${result.currentStatus}`
      );
    }

    // Trigger Notification #2 when parcel handover is confirmed for the first time
    let dispatchedNotificationTriggered = false;
    if (!previouslyHandedOver && isNowHandedOver && !isNowCollected) {
      const outcome = await this.sendOrderNotification({
        orderId: existingShipment.order_id,
        type: "shipment_dispatched",
        now,
      });
      dispatchedNotificationTriggered = outcome.sent;
    }

    // Auto-extend tracking token expiry if shipment is still active
    await this.tracking.extendExpiryForActiveShipment(existingShipment.order_id, now);

    return {
      shipment: updatedShipment,
      dispatchedNotificationTriggered,
      cancelledReminders,
    };
  }
}
