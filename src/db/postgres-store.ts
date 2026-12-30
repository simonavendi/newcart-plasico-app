import { Pool } from "pg";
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

function toDate(val: unknown): Date | null {
  if (!val) return null;
  return val instanceof Date ? val : new Date(String(val));
}

function mapOrder(row: Record<string, unknown>): OrderRecord {
  return {
    id: String(row.id),
    external_order_id: row.external_order_id ? String(row.external_order_id) : null,
    order_number: String(row.order_number),
    status: row.status as OrderStatus,
    customer_name: String(row.customer_name),
    customer_phone: String(row.customer_phone),
    customer_email: row.customer_email ? String(row.customer_email) : null,
    shipping_address: row.shipping_address ? String(row.shipping_address) : null,
    currency: String(row.currency ?? "EUR"),
    total_amount: row.total_amount !== null && row.total_amount !== undefined ? Number(row.total_amount) : null,
    confirmed_at: toDate(row.confirmed_at),
    created_at: toDate(row.created_at)!,
    updated_at: toDate(row.updated_at)!,
  };
}

function mapToken(row: Record<string, unknown>): TrackingTokenRecord {
  return {
    id: String(row.id),
    order_id: String(row.order_id),
    token_hash: String(row.token_hash),
    expires_at: toDate(row.expires_at)!,
    revoked_at: toDate(row.revoked_at),
    last_accessed_at: toDate(row.last_accessed_at),
    created_at: toDate(row.created_at)!,
  };
}

function mapShipment(row: Record<string, unknown>): ShipmentTrackingRecord {
  let expectedDelivery: string | null = null;
  if (row.expected_delivery_date instanceof Date) {
    expectedDelivery = row.expected_delivery_date.toISOString().slice(0, 10);
  } else if (typeof row.expected_delivery_date === "string" && row.expected_delivery_date) {
    expectedDelivery = row.expected_delivery_date.slice(0, 10);
  }

  return {
    id: String(row.id),
    order_id: String(row.order_id),
    courier: row.courier as CourierCode,
    courier_display_name: String(row.courier_display_name),
    waybill_number: String(row.waybill_number),
    current_status: row.current_status as NormalizedShipmentStatus,
    raw_status: row.raw_status ? String(row.raw_status) : null,
    status_description: row.status_description ? String(row.status_description) : null,
    pickup_location: row.pickup_location ? String(row.pickup_location) : null,
    pickup_instructions: row.pickup_instructions ? String(row.pickup_instructions) : null,
    expected_delivery_date: expectedDelivery,
    handed_over_at: toDate(row.handed_over_at),
    ready_for_collection_at: toDate(row.ready_for_collection_at),
    collected_at: toDate(row.collected_at),
    last_checked_at: toDate(row.last_checked_at),
    created_at: toDate(row.created_at)!,
    updated_at: toDate(row.updated_at)!,
  };
}

function mapNotification(row: Record<string, unknown>): OrderNotificationRecord {
  return {
    id: String(row.id),
    order_id: String(row.order_id),
    notification_type: row.notification_type as NotificationType,
    channel: row.channel as NotificationChannel,
    delivered_channel: (row.delivered_channel as DeliveredChannel | null) ?? null,
    status: row.status as NotificationStatus,
    bulkgate_message_id: row.bulkgate_message_id ? String(row.bulkgate_message_id) : null,
    recipient_phone_masked: String(row.recipient_phone_masked),
    rendered_message: String(row.rendered_message),
    idempotency_key: String(row.idempotency_key),
    is_resend: Boolean(row.is_resend),
    attempts: Number(row.attempts ?? 0),
    max_attempts: Number(row.max_attempts ?? 3),
    next_retry_at: toDate(row.next_retry_at),
    sent_at: toDate(row.sent_at),
    delivered_at: toDate(row.delivered_at),
    error_message: row.error_message ? String(row.error_message) : null,
    created_at: toDate(row.created_at)!,
    updated_at: toDate(row.updated_at)!,
  };
}

export class PostgresOrderNotificationStore implements OrderNotificationStore {
  private readonly pool: Pool;

  constructor(databaseUrl: string) {
    this.pool = new Pool({
      connectionString: databaseUrl,
      max: 5,
      ssl: databaseUrl.includes("localhost") || databaseUrl.includes("127.0.0.1")
        ? false
        : { rejectUnauthorized: false },
    });
  }

  async upsertOrder(input: UpsertOrderInput): Promise<{ order: OrderRecord; created: boolean }> {
    const res = await this.pool.query(
      `INSERT INTO orders (
        external_order_id, order_number, status, customer_name, customer_phone,
        customer_email, shipping_address, currency, total_amount, confirmed_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (order_number) DO UPDATE SET
        external_order_id = COALESCE(EXCLUDED.external_order_id, orders.external_order_id),
        status = COALESCE($3, orders.status),
        customer_name = EXCLUDED.customer_name,
        customer_phone = EXCLUDED.customer_phone,
        customer_email = COALESCE(EXCLUDED.customer_email, orders.customer_email),
        shipping_address = COALESCE(EXCLUDED.shipping_address, orders.shipping_address),
        currency = COALESCE(EXCLUDED.currency, orders.currency),
        total_amount = COALESCE(EXCLUDED.total_amount, orders.total_amount),
        confirmed_at = COALESCE(EXCLUDED.confirmed_at, orders.confirmed_at),
        updated_at = NOW()
      RETURNING *, (xmax = 0) AS inserted`,
      [
        input.external_order_id ?? null,
        input.order_number,
        input.status ?? "pending",
        input.customer_name,
        input.customer_phone,
        input.customer_email ?? null,
        input.shipping_address ?? null,
        input.currency ?? "EUR",
        input.total_amount ?? null,
        input.confirmed_at ?? null,
      ]
    );
    const row = res.rows[0] as Record<string, unknown>;
    return { order: mapOrder(row), created: Boolean(row.inserted) };
  }

  async getOrderById(id: string): Promise<OrderRecord | null> {
    const res = await this.pool.query("SELECT * FROM orders WHERE id = $1", [id]);
    return res.rows[0] ? mapOrder(res.rows[0]) : null;
  }

  async getOrderByNumber(orderNumber: string): Promise<OrderRecord | null> {
    const res = await this.pool.query("SELECT * FROM orders WHERE order_number = $1", [orderNumber]);
    return res.rows[0] ? mapOrder(res.rows[0]) : null;
  }

  async updateOrderStatus(orderId: string, status: OrderStatus, confirmedAt?: Date | null): Promise<OrderRecord | null> {
    const res = await this.pool.query(
      `UPDATE orders
       SET status = $2,
           confirmed_at = COALESCE($3, confirmed_at),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [orderId, status, confirmedAt ?? null]
    );
    return res.rows[0] ? mapOrder(res.rows[0]) : null;
  }

  async createTrackingToken(input: {
    order_id: string;
    token_hash: string;
    expires_at: Date;
  }): Promise<TrackingTokenRecord> {
    const res = await this.pool.query(
      `INSERT INTO order_tracking_tokens (order_id, token_hash, expires_at)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [input.order_id, input.token_hash, input.expires_at]
    );
    return mapToken(res.rows[0]);
  }

  async replaceTrackingToken(input: {
    order_id: string;
    token_hash: string;
    expires_at: Date;
    now?: Date;
  }): Promise<TrackingTokenRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE order_tracking_tokens
         SET revoked_at = $2
         WHERE order_id = $1 AND revoked_at IS NULL`,
        [input.order_id, input.now ?? new Date()]
      );
      const res = await client.query(
        `INSERT INTO order_tracking_tokens (order_id, token_hash, expires_at)
         VALUES ($1, $2, $3)
         RETURNING *`,
        [input.order_id, input.token_hash, input.expires_at]
      );
      await client.query("COMMIT");
      return mapToken(res.rows[0]);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async revokeActiveTrackingToken(orderId: string, now = new Date()): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE order_tracking_tokens
       SET revoked_at = $2
       WHERE order_id = $1 AND revoked_at IS NULL`,
      [orderId, now]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async getActiveTrackingTokenForOrder(orderId: string): Promise<TrackingTokenRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM order_tracking_tokens
       WHERE order_id = $1 AND revoked_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [orderId]
    );
    return res.rows[0] ? mapToken(res.rows[0]) : null;
  }

  async findTrackingTokenByHash(tokenHash: string): Promise<TrackingTokenRecord | null> {
    const res = await this.pool.query(
      "SELECT * FROM order_tracking_tokens WHERE token_hash = $1 LIMIT 1",
      [tokenHash]
    );
    return res.rows[0] ? mapToken(res.rows[0]) : null;
  }

  async extendTrackingTokenExpiry(tokenId: string, newExpiresAt: Date): Promise<TrackingTokenRecord | null> {
    const res = await this.pool.query(
      "UPDATE order_tracking_tokens SET expires_at = $2 WHERE id = $1 RETURNING *",
      [tokenId, newExpiresAt]
    );
    return res.rows[0] ? mapToken(res.rows[0]) : null;
  }

  async touchTrackingTokenAccess(tokenId: string, accessedAt: Date): Promise<void> {
    await this.pool.query(
      "UPDATE order_tracking_tokens SET last_accessed_at = $2 WHERE id = $1",
      [tokenId, accessedAt]
    );
  }

  async upsertShipment(input: UpsertShipmentInput): Promise<ShipmentTrackingRecord> {
    const res = await this.pool.query(
      `INSERT INTO shipment_tracking (
        order_id, courier, courier_display_name, waybill_number, current_status,
        raw_status, status_description, pickup_location, pickup_instructions,
        expected_delivery_date, handed_over_at, ready_for_collection_at,
        collected_at, last_checked_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      ON CONFLICT (order_id) DO UPDATE SET
        courier = EXCLUDED.courier,
        courier_display_name = EXCLUDED.courier_display_name,
        waybill_number = EXCLUDED.waybill_number,
        current_status = COALESCE(EXCLUDED.current_status, shipment_tracking.current_status),
        raw_status = COALESCE(EXCLUDED.raw_status, shipment_tracking.raw_status),
        status_description = COALESCE(EXCLUDED.status_description, shipment_tracking.status_description),
        pickup_location = COALESCE(EXCLUDED.pickup_location, shipment_tracking.pickup_location),
        pickup_instructions = COALESCE(EXCLUDED.pickup_instructions, shipment_tracking.pickup_instructions),
        expected_delivery_date = COALESCE(EXCLUDED.expected_delivery_date, shipment_tracking.expected_delivery_date),
        handed_over_at = COALESCE(shipment_tracking.handed_over_at, EXCLUDED.handed_over_at),
        ready_for_collection_at = COALESCE(shipment_tracking.ready_for_collection_at, EXCLUDED.ready_for_collection_at),
        collected_at = COALESCE(shipment_tracking.collected_at, EXCLUDED.collected_at),
        last_checked_at = COALESCE(EXCLUDED.last_checked_at, shipment_tracking.last_checked_at),
        updated_at = NOW()
      RETURNING *`,
      [
        input.order_id,
        input.courier,
        input.courier_display_name,
        input.waybill_number,
        input.current_status ?? "created",
        input.raw_status ?? null,
        input.status_description ?? null,
        input.pickup_location ?? null,
        input.pickup_instructions ?? null,
        input.expected_delivery_date ?? null,
        input.handed_over_at ?? null,
        input.ready_for_collection_at ?? null,
        input.collected_at ?? null,
        input.last_checked_at ?? null,
      ]
    );
    return mapShipment(res.rows[0]);
  }

  async getShipmentByOrderId(orderId: string): Promise<ShipmentTrackingRecord | null> {
    const res = await this.pool.query("SELECT * FROM shipment_tracking WHERE order_id = $1 LIMIT 1", [orderId]);
    return res.rows[0] ? mapShipment(res.rows[0]) : null;
  }

  async getShipmentByCourierWaybill(
    courier: CourierCode,
    waybillNumber: string
  ): Promise<ShipmentTrackingRecord | null> {
    const res = await this.pool.query(
      "SELECT * FROM shipment_tracking WHERE courier = $1 AND waybill_number = $2 LIMIT 1",
      [courier, waybillNumber]
    );
    return res.rows[0] ? mapShipment(res.rows[0]) : null;
  }

  async listActiveShipmentsForPolling(limit = 100): Promise<ShipmentTrackingRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM shipment_tracking
       WHERE current_status NOT IN ('collected', 'delivered', 'returned', 'cancelled')
       ORDER BY last_checked_at ASC NULLS FIRST
       LIMIT $1`,
      [limit]
    );
    return res.rows.map(mapShipment);
  }

  async listReadyUncollectedShipments(): Promise<ShipmentTrackingRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM shipment_tracking
       WHERE ready_for_collection_at IS NOT NULL
         AND collected_at IS NULL
         AND current_status NOT IN ('collected', 'delivered', 'returned', 'cancelled')
       ORDER BY ready_for_collection_at ASC`
    );
    return res.rows.map(mapShipment);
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
      await this.pool.query(
        `INSERT INTO shipment_events (
          shipment_id, event_code, normalized_status, description, location, occurred_at, raw_payload
        ) VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT DO NOTHING`,
        [
          shipmentId,
          ev.event_code,
          ev.normalized_status,
          ev.description,
          ev.location,
          ev.occurred_at,
          JSON.stringify(ev.raw_payload ?? null),
        ]
      );
    }
  }

  async listShipmentEvents(shipmentId: string): Promise<ShipmentEventRecord[]> {
    const res = await this.pool.query(
      "SELECT * FROM shipment_events WHERE shipment_id = $1 ORDER BY occurred_at DESC",
      [shipmentId]
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      shipment_id: String(r.shipment_id),
      event_code: r.event_code ? String(r.event_code) : null,
      normalized_status: r.normalized_status as NormalizedShipmentStatus,
      description: r.description ? String(r.description) : null,
      location: r.location ? String(r.location) : null,
      occurred_at: toDate(r.occurred_at)!,
      raw_payload: r.raw_payload,
      created_at: toDate(r.created_at)!,
    }));
  }

  async getTemplate(type: NotificationType): Promise<NotificationTemplateRecord | null> {
    const res = await this.pool.query(
      "SELECT * FROM notification_templates WHERE notification_type = $1",
      [type]
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      notification_type: r.notification_type as NotificationType,
      name: String(r.name),
      body: String(r.body),
      viber_enabled: Boolean(r.viber_enabled),
      sms_fallback_enabled: Boolean(r.sms_fallback_enabled),
      active: Boolean(r.active),
      updated_at: toDate(r.updated_at)!,
    };
  }

  async listTemplates(): Promise<NotificationTemplateRecord[]> {
    const res = await this.pool.query("SELECT * FROM notification_templates ORDER BY notification_type ASC");
    return res.rows.map((r) => ({
      notification_type: r.notification_type as NotificationType,
      name: String(r.name),
      body: String(r.body),
      viber_enabled: Boolean(r.viber_enabled),
      sms_fallback_enabled: Boolean(r.sms_fallback_enabled),
      active: Boolean(r.active),
      updated_at: toDate(r.updated_at)!,
    }));
  }

  async updateTemplate(
    type: NotificationType,
    patch: Partial<Pick<NotificationTemplateRecord, "name" | "body" | "viber_enabled" | "sms_fallback_enabled" | "active">>
  ): Promise<NotificationTemplateRecord | null> {
    const res = await this.pool.query(
      `UPDATE notification_templates
       SET name = COALESCE($2, name),
           body = COALESCE($3, body),
           viber_enabled = COALESCE($4, viber_enabled),
           sms_fallback_enabled = COALESCE($5, sms_fallback_enabled),
           active = COALESCE($6, active),
           updated_at = NOW()
       WHERE notification_type = $1
       RETURNING *`,
      [
        type,
        patch.name ?? null,
        patch.body ?? null,
        patch.viber_enabled ?? null,
        patch.sms_fallback_enabled ?? null,
        patch.active ?? null,
      ]
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      notification_type: r.notification_type as NotificationType,
      name: String(r.name),
      body: String(r.body),
      viber_enabled: Boolean(r.viber_enabled),
      sms_fallback_enabled: Boolean(r.sms_fallback_enabled),
      active: Boolean(r.active),
      updated_at: toDate(r.updated_at)!,
    };
  }

  async createNotification(input: CreateNotificationInput): Promise<{ record: OrderNotificationRecord; duplicate: boolean }> {
    try {
      const res = await this.pool.query(
        `INSERT INTO order_notifications (
          order_id, notification_type, channel, status, recipient_phone_masked,
          rendered_message, idempotency_key, is_resend, max_attempts
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        RETURNING *`,
        [
          input.order_id,
          input.notification_type,
          input.channel,
          input.status,
          input.recipient_phone_masked,
          input.rendered_message,
          input.idempotency_key,
          Boolean(input.is_resend),
          input.max_attempts ?? 3,
        ]
      );
      return { record: mapNotification(res.rows[0]), duplicate: false };
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      if (pgErr.code === "23505") {
        // Unique constraint violation (idempotency_key or once-per-type partial index)
        const existing = await this.pool.query(
          `SELECT * FROM order_notifications
           WHERE idempotency_key = $1
              OR (order_id = $2 AND notification_type = $3 AND is_resend = FALSE AND status <> 'cancelled')
           ORDER BY created_at DESC LIMIT 1`,
          [input.idempotency_key, input.order_id, input.notification_type]
        );
        if (existing.rows[0]) {
          return { record: mapNotification(existing.rows[0]), duplicate: true };
        }
      }
      throw err;
    }
  }

  async getNotificationById(id: string): Promise<OrderNotificationRecord | null> {
    const res = await this.pool.query("SELECT * FROM order_notifications WHERE id = $1", [id]);
    return res.rows[0] ? mapNotification(res.rows[0]) : null;
  }

  async getNotificationByBulkGateId(messageId: string): Promise<OrderNotificationRecord | null> {
    const res = await this.pool.query(
      "SELECT * FROM order_notifications WHERE bulkgate_message_id = $1 LIMIT 1",
      [messageId]
    );
    return res.rows[0] ? mapNotification(res.rows[0]) : null;
  }

  async hasNonCancelledNotification(orderId: string, type: NotificationType): Promise<boolean> {
    const res = await this.pool.query(
      `SELECT 1 FROM order_notifications
       WHERE order_id = $1 AND notification_type = $2 AND is_resend = FALSE AND status <> 'cancelled'
       LIMIT 1`,
      [orderId, type]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listNotificationsForOrder(orderId: string): Promise<OrderNotificationRecord[]> {
    const res = await this.pool.query(
      "SELECT * FROM order_notifications WHERE order_id = $1 ORDER BY created_at DESC",
      [orderId]
    );
    return res.rows.map(mapNotification);
  }

  async listNotificationsForRetry(now: Date, limit = 50): Promise<OrderNotificationRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM order_notifications
       WHERE status = 'failed'
         AND attempts < max_attempts
         AND next_retry_at IS NOT NULL
         AND next_retry_at <= $1
       ORDER BY next_retry_at ASC
       LIMIT $2`,
      [now, limit]
    );
    return res.rows.map(mapNotification);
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
    const res = await this.pool.query(
      `UPDATE order_notifications
       SET status = $2,
           channel = COALESCE($3, channel),
           bulkgate_message_id = COALESCE($4, bulkgate_message_id),
           attempts = $5,
           sent_at = COALESCE($6, sent_at),
           next_retry_at = $7,
           error_message = $8,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        patch.status,
        patch.channel ?? null,
        patch.bulkgate_message_id ?? null,
        patch.attempts,
        patch.sent_at ?? null,
        patch.next_retry_at ?? null,
        patch.error_message ?? null,
      ]
    );
    return res.rows[0] ? mapNotification(res.rows[0]) : null;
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
    const res = await this.pool.query(
      `UPDATE order_notifications
       SET status = $2,
           delivered_channel = COALESCE($3, delivered_channel),
           delivered_at = COALESCE($4, delivered_at),
           error_message = COALESCE($5, error_message),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        patch.status,
        patch.delivered_channel ?? null,
        patch.delivered_at ?? null,
        patch.error_message ?? null,
      ]
    );
    return res.rows[0] ? mapNotification(res.rows[0]) : null;
  }

  async cancelPendingNotifications(orderId: string, type: NotificationType, reason: string): Promise<number> {
    const res = await this.pool.query(
      `UPDATE order_notifications
       SET status = 'cancelled', next_retry_at = NULL, error_message = $3, updated_at = NOW()
       WHERE order_id = $1 AND notification_type = $2 AND status IN ('pending', 'queued', 'failed')`,
      [orderId, type, reason]
    );
    return res.rowCount ?? 0;
  }

  async listAdminOrders(filter?: {
    statusFilter?: "all" | "failed" | "pending" | "delivered";
    search?: string;
    limit?: number;
  }): Promise<AdminOrderListItem[]> {
    const limit = filter?.limit ?? 100;
    const search = (filter?.search || "").trim();
    const statusFilter = filter?.statusFilter || "all";

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (search) {
      params.push(`%${search}%`);
      const p = `$${params.length}`;
      conditions.push(
        `(o.order_number ILIKE ${p} OR o.customer_name ILIKE ${p} OR EXISTS (SELECT 1 FROM shipment_tracking st WHERE st.order_id = o.id AND (st.waybill_number ILIKE ${p} OR st.courier_display_name ILIKE ${p})))`
      );
    }

    if (statusFilter === "failed") {
      conditions.push(`EXISTS (SELECT 1 FROM order_notifications n WHERE n.order_id = o.id AND n.status IN ('failed', 'expired'))`);
    } else if (statusFilter === "pending") {
      conditions.push(`EXISTS (SELECT 1 FROM order_notifications n WHERE n.order_id = o.id AND n.status IN ('pending', 'queued', 'sent'))`);
    } else if (statusFilter === "delivered") {
      conditions.push(`EXISTS (SELECT 1 FROM order_notifications n WHERE n.order_id = o.id AND n.status = 'delivered')`);
    }

    params.push(limit);
    const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const orderRows = await this.pool.query(
      `SELECT o.* FROM orders o ${whereClause} ORDER BY o.created_at DESC LIMIT $${params.length}`,
      params
    );

    const orders = orderRows.rows.map(mapOrder);
    if (orders.length === 0) return [];

    const orderIds = orders.map((o) => o.id);
    const [shipRes, tokRes, notifRes] = await Promise.all([
      this.pool.query("SELECT * FROM shipment_tracking WHERE order_id = ANY($1::uuid[])", [orderIds]),
      this.pool.query(
        "SELECT * FROM order_tracking_tokens WHERE order_id = ANY($1::uuid[]) AND revoked_at IS NULL",
        [orderIds]
      ),
      this.pool.query(
        "SELECT * FROM order_notifications WHERE order_id = ANY($1::uuid[]) ORDER BY created_at DESC",
        [orderIds]
      ),
    ]);

    const shipByOrder = new Map<string, ShipmentTrackingRecord>();
    for (const r of shipRes.rows) shipByOrder.set(String(r.order_id), mapShipment(r));

    const tokByOrder = new Map<string, TrackingTokenRecord>();
    for (const r of tokRes.rows) tokByOrder.set(String(r.order_id), mapToken(r));

    const notifsByOrder = new Map<string, OrderNotificationRecord[]>();
    for (const r of notifRes.rows) {
      const n = mapNotification(r);
      const list = notifsByOrder.get(n.order_id) ?? [];
      list.push(n);
      notifsByOrder.set(n.order_id, list);
    }

    return orders.map((order) => ({
      order,
      shipment: shipByOrder.get(order.id) ?? null,
      activeToken: tokByOrder.get(order.id) ?? null,
      notifications: notifsByOrder.get(order.id) ?? [],
    }));
  }

  async getSetting(key: string): Promise<string | null> {
    const res = await this.pool.query("SELECT value FROM settings WHERE key = $1", [key]);
    return res.rows[0] ? String(res.rows[0].value) : null;
  }

  async listSettings(): Promise<SettingRecord[]> {
    const res = await this.pool.query("SELECT * FROM settings ORDER BY key ASC");
    return res.rows.map((r) => ({
      key: String(r.key),
      value: String(r.value),
      description: r.description ? String(r.description) : null,
      updated_at: toDate(r.updated_at)!,
    }));
  }

  async setSetting(key: string, value: string): Promise<SettingRecord> {
    const res = await this.pool.query(
      `INSERT INTO settings (key, value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
       RETURNING *`,
      [key, value]
    );
    const r = res.rows[0];
    return {
      key: String(r.key),
      value: String(r.value),
      description: r.description ? String(r.description) : null,
      updated_at: toDate(r.updated_at)!,
    };
  }

  async createJobRun(jobName: string): Promise<JobRunRecord> {
    const res = await this.pool.query(
      "INSERT INTO job_runs (job_name, status) VALUES ($1, 'running') RETURNING *",
      [jobName]
    );
    const r = res.rows[0];
    return {
      id: String(r.id),
      job_name: String(r.job_name),
      status: r.status as "running",
      started_at: toDate(r.started_at)!,
      finished_at: null,
      summary: null,
      error_message: null,
    };
  }

  async finishJobRun(
    id: string,
    status: "completed" | "failed",
    summary: Record<string, unknown> | null,
    errorMessage?: string | null
  ): Promise<JobRunRecord | null> {
    const res = await this.pool.query(
      `UPDATE job_runs
       SET status = $2, finished_at = NOW(), summary = $3, error_message = $4
       WHERE id = $1
       RETURNING *`,
      [id, status, summary ? JSON.stringify(summary) : null, errorMessage ?? null]
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      id: String(r.id),
      job_name: String(r.job_name),
      status: r.status as "completed" | "failed",
      started_at: toDate(r.started_at)!,
      finished_at: toDate(r.finished_at),
      summary: (r.summary as Record<string, unknown> | null) ?? null,
      error_message: r.error_message ? String(r.error_message) : null,
    };
  }

  async listRecentJobRuns(limit = 20): Promise<JobRunRecord[]> {
    const res = await this.pool.query(
      "SELECT * FROM job_runs ORDER BY started_at DESC LIMIT $1",
      [limit]
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      job_name: String(r.job_name),
      status: r.status as "running" | "completed" | "failed",
      started_at: toDate(r.started_at)!,
      finished_at: toDate(r.finished_at),
      summary: (r.summary as Record<string, unknown> | null) ?? null,
      error_message: r.error_message ? String(r.error_message) : null,
    }));
  }

  async recordWebhookEventIfNew(
    provider: "bulkgate" | "boxnow" | "speedy" | "econt" | "intake",
    eventKey: string,
    payloadHash: string
  ): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO webhook_events (provider, event_key, payload_hash)
       VALUES ($1, $2, $3)
       ON CONFLICT (provider, event_key) DO NOTHING`,
      [provider, eventKey, payloadHash]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async consumeRateLimit(
    bucketKey: string,
    maxRequests: number,
    windowSeconds: number,
    now = new Date()
  ): Promise<{ allowed: boolean; remaining: number; resetAt: Date }> {
    const expiresAt = new Date(now.getTime() + windowSeconds * 1000);
    const res = await this.pool.query(
      `INSERT INTO rate_limits (bucket_key, window_start, request_count, expires_at)
       VALUES ($1, $2, 1, $3)
       ON CONFLICT (bucket_key) DO UPDATE SET
         window_start = CASE WHEN rate_limits.expires_at <= $2 THEN $2 ELSE rate_limits.window_start END,
         request_count = CASE WHEN rate_limits.expires_at <= $2 THEN 1 ELSE rate_limits.request_count + 1 END,
         expires_at = CASE WHEN rate_limits.expires_at <= $2 THEN $3 ELSE rate_limits.expires_at END
       RETURNING request_count, expires_at`,
      [bucketKey, now, expiresAt]
    );
    const count = Number(res.rows[0].request_count);
    const resetAt = toDate(res.rows[0].expires_at)!;
    return {
      allowed: count <= maxRequests,
      remaining: Math.max(0, maxRequests - count),
      resetAt,
    };
  }
}
