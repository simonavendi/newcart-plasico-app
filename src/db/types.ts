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

export interface UpsertOrderInput {
  external_order_id?: string | null;
  order_number: string;
  status?: OrderStatus;
  customer_name: string;
  customer_phone: string;
  customer_email?: string | null;
  shipping_address?: string | null;
  currency?: string;
  total_amount?: number | null;
  confirmed_at?: Date | null;
}

export interface UpsertShipmentInput {
  order_id: string;
  courier: CourierCode;
  courier_display_name: string;
  waybill_number: string;
  current_status?: NormalizedShipmentStatus;
  raw_status?: string | null;
  status_description?: string | null;
  pickup_location?: string | null;
  pickup_instructions?: string | null;
  expected_delivery_date?: string | null;
  handed_over_at?: Date | null;
  ready_for_collection_at?: Date | null;
  collected_at?: Date | null;
  last_checked_at?: Date | null;
}

export interface CreateNotificationInput {
  order_id: string;
  notification_type: NotificationType;
  channel: NotificationChannel;
  status: NotificationStatus;
  recipient_phone_masked: string;
  rendered_message: string;
  idempotency_key: string;
  is_resend?: boolean;
  max_attempts?: number;
}

export interface AdminOrderListItem {
  order: OrderRecord;
  shipment: ShipmentTrackingRecord | null;
  activeToken: TrackingTokenRecord | null;
  notifications: OrderNotificationRecord[];
}

export interface OrderNotificationStore {
  // Orders
  upsertOrder(input: UpsertOrderInput): Promise<{ order: OrderRecord; created: boolean }>;
  getOrderById(id: string): Promise<OrderRecord | null>;
  getOrderByNumber(orderNumber: string): Promise<OrderRecord | null>;
  updateOrderStatus(orderId: string, status: OrderStatus, confirmedAt?: Date | null): Promise<OrderRecord | null>;

  // Tracking tokens
  createTrackingToken(input: { order_id: string; token_hash: string; expires_at: Date }): Promise<TrackingTokenRecord>;
  replaceTrackingToken(input: { order_id: string; token_hash: string; expires_at: Date; now?: Date }): Promise<TrackingTokenRecord>;
  revokeActiveTrackingToken(orderId: string, now?: Date): Promise<boolean>;
  getActiveTrackingTokenForOrder(orderId: string): Promise<TrackingTokenRecord | null>;
  findTrackingTokenByHash(tokenHash: string): Promise<TrackingTokenRecord | null>;
  extendTrackingTokenExpiry(tokenId: string, newExpiresAt: Date): Promise<TrackingTokenRecord | null>;
  touchTrackingTokenAccess(tokenId: string, accessedAt: Date): Promise<void>;

  // Shipments & events
  upsertShipment(input: UpsertShipmentInput): Promise<ShipmentTrackingRecord>;
  getShipmentByOrderId(orderId: string): Promise<ShipmentTrackingRecord | null>;
  getShipmentByCourierWaybill(courier: CourierCode, waybillNumber: string): Promise<ShipmentTrackingRecord | null>;
  listActiveShipmentsForPolling(limit?: number): Promise<ShipmentTrackingRecord[]>;
  listReadyUncollectedShipments(): Promise<ShipmentTrackingRecord[]>;
  addShipmentEvents(
    shipmentId: string,
    events: Array<{
      event_code: string | null;
      normalized_status: NormalizedShipmentStatus;
      description: string | null;
      location: string | null;
      occurred_at: Date;
      raw_payload: unknown;
    }>
  ): Promise<void>;
  listShipmentEvents(shipmentId: string): Promise<ShipmentEventRecord[]>;

  // Templates
  getTemplate(type: NotificationType): Promise<NotificationTemplateRecord | null>;
  listTemplates(): Promise<NotificationTemplateRecord[]>;
  updateTemplate(
    type: NotificationType,
    patch: Partial<Pick<NotificationTemplateRecord, "name" | "body" | "viber_enabled" | "sms_fallback_enabled" | "active">>
  ): Promise<NotificationTemplateRecord | null>;

  // Notifications
  createNotification(input: CreateNotificationInput): Promise<{ record: OrderNotificationRecord; duplicate: boolean }>;
  getNotificationById(id: string): Promise<OrderNotificationRecord | null>;
  getNotificationByBulkGateId(messageId: string): Promise<OrderNotificationRecord | null>;
  hasNonCancelledNotification(orderId: string, type: NotificationType): Promise<boolean>;
  listNotificationsForOrder(orderId: string): Promise<OrderNotificationRecord[]>;
  listNotificationsForRetry(now: Date, limit?: number): Promise<OrderNotificationRecord[]>;
  updateNotificationAfterSend(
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
  ): Promise<OrderNotificationRecord | null>;
  updateNotificationDeliveryReport(
    id: string,
    patch: {
      status: NotificationStatus;
      delivered_channel?: DeliveredChannel | null;
      delivered_at?: Date | null;
      error_message?: string | null;
    }
  ): Promise<OrderNotificationRecord | null>;
  cancelPendingNotifications(orderId: string, type: NotificationType, reason: string): Promise<number>;

  // Admin overview
  listAdminOrders(filter?: {
    statusFilter?: "all" | "failed" | "pending" | "delivered";
    search?: string;
    limit?: number;
  }): Promise<AdminOrderListItem[]>;

  // Settings
  getSetting(key: string): Promise<string | null>;
  listSettings(): Promise<SettingRecord[]>;
  setSetting(key: string, value: string): Promise<SettingRecord>;

  // Job runs
  createJobRun(jobName: string): Promise<JobRunRecord>;
  finishJobRun(
    id: string,
    status: "completed" | "failed",
    summary: Record<string, unknown> | null,
    errorMessage?: string | null
  ): Promise<JobRunRecord | null>;
  listRecentJobRuns(limit?: number): Promise<JobRunRecord[]>;

  // Webhook replay protection
  recordWebhookEventIfNew(provider: "bulkgate" | "boxnow" | "speedy" | "econt" | "intake", eventKey: string, payloadHash: string): Promise<boolean>;

  // Rate limiting
  consumeRateLimit(bucketKey: string, maxRequests: number, windowSeconds: number, now?: Date): Promise<{
    allowed: boolean;
    remaining: number;
    resetAt: Date;
  }>;
}
