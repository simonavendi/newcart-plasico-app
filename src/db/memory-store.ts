import crypto from "node:crypto";
import {
  CourierCode,
  DeliveredChannel,
  JobRunRecord,
  NormalizedShipmentStatus,
  NotificationChannel,
  NotificationStatus,
  NotificationTemplateRecord,
  NotificationType,
  OrderNotificationRecord,
  OrderRecord,
  OrderStatus,
  SettingRecord,
  ShipmentEventRecord,
  ShipmentTrackingRecord,
  TrackingTokenRecord,
} from "../types.js";
import {
  AdminOrderListItem,
  CreateNotificationInput,
  OrderNotificationStore,
  UpsertOrderInput,
  UpsertShipmentInput,
} from "./types.js";

const DEFAULT_TEMPLATES: NotificationTemplateRecord[] = [
  {
    notification_type: "order_confirmed",
    name: "Потвърждение на поръчка",
    body: "Здравейте! Вашата поръчка №{order_number} е потвърдена. Можете да следите статуса ѝ тук: {tracking_url}",
    viber_enabled: true,
    sms_fallback_enabled: true,
    active: true,
    updated_at: new Date(),
  },
  {
    notification_type: "shipment_dispatched",
    name: "Изпратена пратка",
    body: "Вашата поръчка №{order_number} е изпратена с {courier_name}. Очаквана доставка: {delivery_date}. Проследете пратката тук: {tracking_url}",
    viber_enabled: true,
    sms_fallback_enabled: true,
    active: true,
    updated_at: new Date(),
  },
  {
    notification_type: "pickup_reminder",
    name: "Напомняне за невзета пратка (5 работни дни)",
    body: "Напомняме Ви, че пратка №{order_number} все още Ви очаква в офис на {courier_name}. Моля, вземете я възможно най-скоро. Информация: {tracking_url}",
    viber_enabled: true,
    sms_fallback_enabled: true,
    active: true,
    updated_at: new Date(),
  },
];

const DEFAULT_SETTINGS: SettingRecord[] = [
  {
    key: "token_expiry_days",
    value: "60",
    description: "Брой дни валидност на линка за проследяване по подразбиране",
    updated_at: new Date(),
  },
  {
    key: "token_auto_extend_days",
    value: "30",
    description: "Автоматично удължаване (в дни) при активна пратка",
    updated_at: new Date(),
  },
  {
    key: "pickup_reminder_business_days",
    value: "5",
    description: "Брой български работни дни преди напомняне за невзета пратка",
    updated_at: new Date(),
  },
];

export class MemoryOrderNotificationStore implements OrderNotificationStore {
  private orders = new Map<string, OrderRecord>();
  private tokens = new Map<string, TrackingTokenRecord>();
  private shipments = new Map<string, ShipmentTrackingRecord>();
  private events: ShipmentEventRecord[] = [];
  private templates = new Map<NotificationType, NotificationTemplateRecord>();
  private notifications = new Map<string, OrderNotificationRecord>();
  private settings = new Map<string, SettingRecord>();
  private jobRuns: JobRunRecord[] = [];
  private webhookEvents = new Set<string>();
  private rateLimits = new Map<string, { windowStart: Date; count: number; expiresAt: Date }>();

  constructor() {
    for (const t of DEFAULT_TEMPLATES) {
      this.templates.set(t.notification_type, { ...t });
    }
    for (const s of DEFAULT_SETTINGS) {
      this.settings.set(s.key, { ...s });
    }
  }

  async upsertOrder(input: UpsertOrderInput): Promise<{ order: OrderRecord; created: boolean }> {
    const now = new Date();
    let existing: OrderRecord | undefined;
    for (const o of this.orders.values()) {
      if (
        o.order_number === input.order_number ||
        (input.external_order_id && o.external_order_id === input.external_order_id)
      ) {
        existing = o;
        break;
      }
    }

    if (existing) {
      const updated: OrderRecord = {
        ...existing,
        external_order_id: input.external_order_id ?? existing.external_order_id,
        status: input.status ?? existing.status,
        customer_name: input.customer_name,
        customer_phone: input.customer_phone,
        customer_email: input.customer_email ?? existing.customer_email,
        shipping_address: input.shipping_address ?? existing.shipping_address,
        currency: input.currency ?? existing.currency,
        total_amount: input.total_amount ?? existing.total_amount,
        confirmed_at: input.confirmed_at ?? existing.confirmed_at,
        updated_at: now,
      };
      this.orders.set(updated.id, updated);
      return { order: { ...updated }, created: false };
    }

    const order: OrderRecord = {
      id: crypto.randomUUID(),
      external_order_id: input.external_order_id ?? null,
      order_number: input.order_number,
      status: input.status ?? "pending",
      customer_name: input.customer_name,
      customer_phone: input.customer_phone,
      customer_email: input.customer_email ?? null,
      shipping_address: input.shipping_address ?? null,
      currency: input.currency ?? "EUR",
      total_amount: input.total_amount ?? null,
      confirmed_at: input.confirmed_at ?? null,
      created_at: now,
      updated_at: now,
    };
    this.orders.set(order.id, order);
    return { order: { ...order }, created: true };
  }

  async getOrderById(id: string): Promise<OrderRecord | null> {
    const o = this.orders.get(id);
    return o ? { ...o } : null;
  }

  async getOrderByNumber(orderNumber: string): Promise<OrderRecord | null> {
    for (const o of this.orders.values()) {
      if (o.order_number === orderNumber) return { ...o };
    }
    return null;
  }

  async updateOrderStatus(orderId: string, status: OrderStatus, confirmedAt?: Date | null): Promise<OrderRecord | null> {
    const existing = this.orders.get(orderId);
    if (!existing) return null;
    const updated: OrderRecord = {
      ...existing,
      status,
      confirmed_at: confirmedAt !== undefined ? confirmedAt : existing.confirmed_at,
      updated_at: new Date(),
    };
    this.orders.set(orderId, updated);
    return { ...updated };
  }

  async createTrackingToken(input: {
    order_id: string;
    token_hash: string;
    expires_at: Date;
  }): Promise<TrackingTokenRecord> {
    for (const t of this.tokens.values()) {
      if (t.token_hash === input.token_hash) {
        throw new Error("Duplicate token_hash");
      }

    }
    const record: TrackingTokenRecord = {
      id: crypto.randomUUID(),
      order_id: input.order_id,
      token_hash: input.token_hash,
      expires_at: input.expires_at,
      revoked_at: null,
      last_accessed_at: null,
      created_at: new Date(),
    };
    this.tokens.set(record.id, record);
    return { ...record };
  }

  async replaceTrackingToken(input: {
    order_id: string;
    token_hash: string;
    expires_at: Date;
    now?: Date;
  }): Promise<TrackingTokenRecord> {
    const now = input.now ?? new Date();
    for (const t of this.tokens.values()) {
      if (t.order_id === input.order_id && t.revoked_at === null) {
        t.revoked_at = now;
      }
    }
    return this.createTrackingToken({
      order_id: input.order_id,
      token_hash: input.token_hash,
      expires_at: input.expires_at,
    });
  }

  async revokeActiveTrackingToken(orderId: string, now = new Date()): Promise<boolean> {
    let revoked = false;
    for (const t of this.tokens.values()) {
      if (t.order_id === orderId && t.revoked_at === null) {
        t.revoked_at = now;
        revoked = true;
      }
    }
    return revoked;
  }

  async getActiveTrackingTokenForOrder(orderId: string): Promise<TrackingTokenRecord | null> {
    for (const t of this.tokens.values()) {
      if (t.order_id === orderId && t.revoked_at === null) return { ...t };
    }
    return null;
  }

  async findTrackingTokenByHash(tokenHash: string): Promise<TrackingTokenRecord | null> {
    for (const t of this.tokens.values()) {
      if (t.token_hash === tokenHash) return { ...t };
    }
    return null;
  }

  async extendTrackingTokenExpiry(tokenId: string, newExpiresAt: Date): Promise<TrackingTokenRecord | null> {
    const t = this.tokens.get(tokenId);
    if (!t) return null;
    t.expires_at = newExpiresAt;
    return { ...t };
  }

  async touchTrackingTokenAccess(tokenId: string, accessedAt: Date): Promise<void> {
    const t = this.tokens.get(tokenId);
    if (t) t.last_accessed_at = accessedAt;
  }

  async upsertShipment(input: UpsertShipmentInput): Promise<ShipmentTrackingRecord> {
    const now = new Date();
    let existing: ShipmentTrackingRecord | undefined;
    for (const s of this.shipments.values()) {
      if (s.order_id === input.order_id) {
        existing = s;
        break;
      }
    }

    if (existing) {
      const updated: ShipmentTrackingRecord = {
        ...existing,
        courier: input.courier,
        courier_display_name: input.courier_display_name,
        waybill_number: input.waybill_number,
        current_status: input.current_status ?? existing.current_status,
        raw_status: input.raw_status !== undefined ? input.raw_status : existing.raw_status,
        status_description:
          input.status_description !== undefined ? input.status_description : existing.status_description,
        pickup_location: input.pickup_location !== undefined ? input.pickup_location : existing.pickup_location,
        pickup_instructions:
          input.pickup_instructions !== undefined ? input.pickup_instructions : existing.pickup_instructions,
        expected_delivery_date:
          input.expected_delivery_date !== undefined
            ? input.expected_delivery_date
            : existing.expected_delivery_date,
        handed_over_at: input.handed_over_at ?? existing.handed_over_at,
        ready_for_collection_at: input.ready_for_collection_at ?? existing.ready_for_collection_at,
        collected_at: input.collected_at ?? existing.collected_at,
        last_checked_at: input.last_checked_at ?? existing.last_checked_at,
        updated_at: now,
      };
      this.shipments.set(updated.id, updated);
      return { ...updated };
    }

    const record: ShipmentTrackingRecord = {
      id: crypto.randomUUID(),
      order_id: input.order_id,
      courier: input.courier,
      courier_display_name: input.courier_display_name,
      waybill_number: input.waybill_number,
      current_status: input.current_status ?? "created",
      raw_status: input.raw_status ?? null,
      status_description: input.status_description ?? null,
      pickup_location: input.pickup_location ?? null,
      pickup_instructions: input.pickup_instructions ?? null,
      expected_delivery_date: input.expected_delivery_date ?? null,
      handed_over_at: input.handed_over_at ?? null,
      ready_for_collection_at: input.ready_for_collection_at ?? null,
      collected_at: input.collected_at ?? null,
      last_checked_at: input.last_checked_at ?? null,
      created_at: now,
      updated_at: now,
    };
    this.shipments.set(record.id, record);
    return { ...record };
  }

  async getShipmentByOrderId(orderId: string): Promise<ShipmentTrackingRecord | null> {
    for (const s of this.shipments.values()) {
      if (s.order_id === orderId) return { ...s };
    }
    return null;
  }

  async getShipmentByCourierWaybill(
    courier: CourierCode,
    waybillNumber: string
  ): Promise<ShipmentTrackingRecord | null> {
    for (const s of this.shipments.values()) {
      if (s.courier === courier && s.waybill_number === waybillNumber) return { ...s };
    }
    return null;
  }

  async listActiveShipmentsForPolling(limit = 100): Promise<ShipmentTrackingRecord[]> {
    const terminal = new Set<NormalizedShipmentStatus>(["collected", "delivered", "returned", "cancelled"]);
    return Array.from(this.shipments.values())
      .filter((s) => !terminal.has(s.current_status))
      .slice(0, limit)
      .map((s) => ({ ...s }));
  }

  async listReadyUncollectedShipments(): Promise<ShipmentTrackingRecord[]> {
    return Array.from(this.shipments.values())
      .filter((s) => s.ready_for_collection_at !== null && s.collected_at === null && s.current_status !== "collected" && s.current_status !== "delivered" && s.current_status !== "returned" && s.current_status !== "cancelled")
      .map((s) => ({ ...s }));
  }

  async addShipmentEvents(
    shipmentId: string,
    events: Array<{
      event_code: string | null;
      normalized_status: NormalizedShipmentStatus;
      description: string | null;
      location: string | null;
      occurred_at: Date;
      raw_payload: unknown;
    }>
  ): Promise<void> {
    for (const ev of events) {
      const exists = this.events.some(
        (e) =>
          e.shipment_id === shipmentId &&
          e.normalized_status === ev.normalized_status &&
          e.occurred_at.getTime() === ev.occurred_at.getTime() &&
          (e.event_code ?? "") === (ev.event_code ?? "")
      );
      if (!exists) {
        this.events.push({
          id: crypto.randomUUID(),
          shipment_id: shipmentId,
          event_code: ev.event_code,
          normalized_status: ev.normalized_status,
          description: ev.description,
          location: ev.location,
          occurred_at: ev.occurred_at,
          raw_payload: ev.raw_payload,
          created_at: new Date(),
        });
      }
    }
  }

  async listShipmentEvents(shipmentId: string): Promise<ShipmentEventRecord[]> {
    return this.events
      .filter((e) => e.shipment_id === shipmentId)
      .sort((a, b) => b.occurred_at.getTime() - a.occurred_at.getTime())
      .map((e) => ({ ...e }));
  }

  async getTemplate(type: NotificationType): Promise<NotificationTemplateRecord | null> {
    const t = this.templates.get(type);
    return t ? { ...t } : null;
  }

  async listTemplates(): Promise<NotificationTemplateRecord[]> {
    return Array.from(this.templates.values()).map((t) => ({ ...t }));
  }

  async updateTemplate(
    type: NotificationType,
    patch: Partial<Pick<NotificationTemplateRecord, "name" | "body" | "viber_enabled" | "sms_fallback_enabled" | "active">>
  ): Promise<NotificationTemplateRecord | null> {
    const existing = this.templates.get(type);
    if (!existing) return null;
    const updated: NotificationTemplateRecord = {
      ...existing,
      ...patch,
      updated_at: new Date(),
    };
    this.templates.set(type, updated);
    return { ...updated };
  }

  async createNotification(input: CreateNotificationInput): Promise<{ record: OrderNotificationRecord; duplicate: boolean }> {
    const isResend = Boolean(input.is_resend);

    // Check idempotency key uniqueness
    for (const n of this.notifications.values()) {
      if (n.idempotency_key === input.idempotency_key) {
        return { record: { ...n }, duplicate: true };
      }
    }

    // Enforce unique automated notification per (order_id, notification_type)
    if (!isResend) {
      for (const n of this.notifications.values()) {
        if (
          n.order_id === input.order_id &&
          n.notification_type === input.notification_type &&
          !n.is_resend &&
          n.status !== "cancelled"
        ) {
          return { record: { ...n }, duplicate: true };
        }
      }
    }

    const now = new Date();
    const record: OrderNotificationRecord = {
      id: crypto.randomUUID(),
      order_id: input.order_id,
      notification_type: input.notification_type,
      channel: input.channel,
      delivered_channel: null,
      status: input.status,
      bulkgate_message_id: null,
      recipient_phone_masked: input.recipient_phone_masked,
      rendered_message: input.rendered_message,
      idempotency_key: input.idempotency_key,
      is_resend: isResend,
      attempts: 0,
      max_attempts: input.max_attempts ?? 3,
      next_retry_at: null,
      sent_at: null,
      delivered_at: null,
      error_message: null,
      created_at: now,
      updated_at: now,
    };
    this.notifications.set(record.id, record);
    return { record: { ...record }, duplicate: false };
  }

  async getNotificationById(id: string): Promise<OrderNotificationRecord | null> {
    const n = this.notifications.get(id);
    return n ? { ...n } : null;
  }

  async getNotificationByBulkGateId(messageId: string): Promise<OrderNotificationRecord | null> {
    for (const n of this.notifications.values()) {
      if (n.bulkgate_message_id === messageId) return { ...n };
    }
    return null;
  }

  async hasNonCancelledNotification(orderId: string, type: NotificationType): Promise<boolean> {
    for (const n of this.notifications.values()) {
      if (n.order_id === orderId && n.notification_type === type && !n.is_resend && n.status !== "cancelled") {
        return true;
      }
    }
    return false;
  }

  async listNotificationsForOrder(orderId: string): Promise<OrderNotificationRecord[]> {
    return Array.from(this.notifications.values())
      .filter((n) => n.order_id === orderId)
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      .map((n) => ({ ...n }));
  }

  async listNotificationsForRetry(now: Date, limit = 50): Promise<OrderNotificationRecord[]> {
    return Array.from(this.notifications.values())
      .filter(
        (n) =>
          n.status === "failed" &&
          n.attempts < n.max_attempts &&
          n.next_retry_at !== null &&
          n.next_retry_at.getTime() <= now.getTime()
      )
      .slice(0, limit)
      .map((n) => ({ ...n }));
  }

  async updateNotificationAfterSend(
    id: string,
    patch: {
      status: NotificationStatus;
      channel?: NotificationChannel;
      bulkgate_message_id?: string | null;
      attempts: number;
      sent_at?: Date | null;
      next_retry_at?: Date | null;
      error_message?: string | null;
    }
  ): Promise<OrderNotificationRecord | null> {
    const n = this.notifications.get(id);
    if (!n) return null;
    const updated: OrderNotificationRecord = {
      ...n,
      status: patch.status,
      channel: patch.channel ?? n.channel,
      bulkgate_message_id:
        patch.bulkgate_message_id !== undefined ? patch.bulkgate_message_id : n.bulkgate_message_id,
      attempts: patch.attempts,
      sent_at: patch.sent_at !== undefined ? patch.sent_at : n.sent_at,
      next_retry_at: patch.next_retry_at !== undefined ? patch.next_retry_at : n.next_retry_at,
      error_message: patch.error_message !== undefined ? patch.error_message : n.error_message,
      updated_at: new Date(),
    };
    this.notifications.set(id, updated);
    return { ...updated };
  }

  async updateNotificationDeliveryReport(
    id: string,
    patch: {
      status: NotificationStatus;
      delivered_channel?: DeliveredChannel | null;
      delivered_at?: Date | null;
      error_message?: string | null;
    }
  ): Promise<OrderNotificationRecord | null> {
    const n = this.notifications.get(id);
    if (!n) return null;
    const updated: OrderNotificationRecord = {
      ...n,
      status: patch.status,
      delivered_channel:
        patch.delivered_channel !== undefined ? patch.delivered_channel : n.delivered_channel,
      delivered_at: patch.delivered_at !== undefined ? patch.delivered_at : n.delivered_at,
      error_message: patch.error_message !== undefined ? patch.error_message : n.error_message,
      updated_at: new Date(),
    };
    this.notifications.set(id, updated);
    return { ...updated };
  }

  async cancelPendingNotifications(orderId: string, type: NotificationType, reason: string): Promise<number> {
    let count = 0;
    for (const n of this.notifications.values()) {
      if (
        n.order_id === orderId &&
        n.notification_type === type &&
        (n.status === "pending" || n.status === "queued" || n.status === "failed")
      ) {
        n.status = "cancelled";
        n.next_retry_at = null;
        n.error_message = reason;
        n.updated_at = new Date();
        count += 1;
      }
    }
    return count;
  }

  async listAdminOrders(filter?: {
    statusFilter?: "all" | "failed" | "pending" | "delivered";
    search?: string;
    limit?: number;
  }): Promise<AdminOrderListItem[]> {
    const search = (filter?.search || "").trim().toLowerCase();
    const statusFilter = filter?.statusFilter || "all";
    const limit = filter?.limit ?? 100;

    const orders = Array.from(this.orders.values()).sort(
      (a, b) => b.created_at.getTime() - a.created_at.getTime()
    );

    const results: AdminOrderListItem[] = [];
    for (const order of orders) {
      const shipment = await this.getShipmentByOrderId(order.id);
      const activeToken = await this.getActiveTrackingTokenForOrder(order.id);
      const notifications = await this.listNotificationsForOrder(order.id);

      if (search) {
        const hay = [
          order.order_number,
          order.customer_name,
          shipment?.waybill_number ?? "",
          shipment?.courier_display_name ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(search)) continue;
      }

      if (statusFilter === "failed") {
        if (!notifications.some((n) => n.status === "failed" || n.status === "expired")) continue;
      } else if (statusFilter === "pending") {
        if (!notifications.some((n) => n.status === "pending" || n.status === "queued" || n.status === "sent")) continue;
      } else if (statusFilter === "delivered") {
        if (!notifications.some((n) => n.status === "delivered")) continue;
      }

      results.push({ order, shipment, activeToken, notifications });
      if (results.length >= limit) break;
    }

    return results;
  }

  async getSetting(key: string): Promise<string | null> {
    return this.settings.get(key)?.value ?? null;
  }

  async listSettings(): Promise<SettingRecord[]> {
    return Array.from(this.settings.values()).map((s) => ({ ...s }));
  }

  async setSetting(key: string, value: string): Promise<SettingRecord> {
    const existing = this.settings.get(key);
    const updated: SettingRecord = {
      key,
      value,
      description: existing?.description ?? null,
      updated_at: new Date(),
    };
    this.settings.set(key, updated);
    return { ...updated };
  }

  async createJobRun(jobName: string): Promise<JobRunRecord> {
    const run: JobRunRecord = {
      id: crypto.randomUUID(),
      job_name: jobName,
      status: "running",
      started_at: new Date(),
      finished_at: null,
      summary: null,
      error_message: null,
    };
    this.jobRuns.unshift(run);
    return { ...run };
  }

  async finishJobRun(
    id: string,
    status: "completed" | "failed",
    summary: Record<string, unknown> | null,
    errorMessage?: string | null
  ): Promise<JobRunRecord | null> {
    const run = this.jobRuns.find((r) => r.id === id);
    if (!run) return null;
    run.status = status;
    run.finished_at = new Date();
    run.summary = summary;
    run.error_message = errorMessage ?? null;
    return { ...run };
  }

  async listRecentJobRuns(limit = 20): Promise<JobRunRecord[]> {
    return this.jobRuns.slice(0, limit).map((r) => ({ ...r }));
  }

  async recordWebhookEventIfNew(
    provider: "bulkgate" | "boxnow" | "speedy" | "econt" | "intake",
    eventKey: string,
    _payloadHash: string
  ): Promise<boolean> {
    const key = `${provider}:${eventKey}`;
    if (this.webhookEvents.has(key)) return false;
    this.webhookEvents.add(key);
    return true;
  }

  async consumeRateLimit(
    bucketKey: string,
    maxRequests: number,
    windowSeconds: number,
    now = new Date()
  ): Promise<{ allowed: boolean; remaining: number; resetAt: Date }> {
    const existing = this.rateLimits.get(bucketKey);
    if (!existing || existing.expiresAt.getTime() <= now.getTime()) {
      const expiresAt = new Date(now.getTime() + windowSeconds * 1000);
      this.rateLimits.set(bucketKey, { windowStart: now, count: 1, expiresAt });
      return { allowed: true, remaining: Math.max(0, maxRequests - 1), resetAt: expiresAt };
    }
    if (existing.count >= maxRequests) {
      return { allowed: false, remaining: 0, resetAt: existing.expiresAt };
    }
    existing.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - existing.count),
      resetAt: existing.expiresAt,
    };
  }
}
