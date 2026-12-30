export type OrderStatus =
  | "pending"
  | "confirmed"
  | "processing"
  | "shipped"
  | "ready_for_collection"
  | "delivered"
  | "cancelled"
  | "returned";

export type CourierCode = "speedy" | "econt" | "boxnow" | "transpress" | "other";

export type NormalizedShipmentStatus =
  | "created"
  | "handed_over"
  | "in_transit"
  | "out_for_delivery"
  | "ready_for_collection"
  | "collected"
  | "delivered"
  | "returned"
  | "cancelled"
  | "exception"
  | "unknown";

export type NotificationType =
  | "order_confirmed"
  | "shipment_dispatched"
  | "pickup_reminder";

export type NotificationChannel = "viber" | "sms" | "viber_sms_cascade";
export type DeliveredChannel = "viber" | "sms";

export type NotificationStatus =
  | "pending"
  | "queued"
  | "sent"
  | "delivered"
  | "failed"
  | "cancelled"
  | "expired";

export interface OrderRecord {
  id: string;
  external_order_id: string | null;
  order_number: string;
  status: OrderStatus;
  customer_name: string;
  customer_phone: string;
  customer_email: string | null;
  shipping_address: string | null;
  currency: string;
  total_amount: number | null;
  confirmed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface TrackingTokenRecord {
  id: string;
  order_id: string;
  token_hash: string;
  expires_at: Date;
  revoked_at: Date | null;
  last_accessed_at: Date | null;
  created_at: Date;
}

export interface ShipmentTrackingRecord {
  id: string;
  order_id: string;
  courier: CourierCode;
  courier_display_name: string;
  waybill_number: string;
  current_status: NormalizedShipmentStatus;
  raw_status: string | null;
  status_description: string | null;
  pickup_location: string | null;
  pickup_instructions: string | null;
  expected_delivery_date: string | null; // YYYY-MM-DD or null
  handed_over_at: Date | null;
  ready_for_collection_at: Date | null;
  collected_at: Date | null;
  last_checked_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ShipmentEventRecord {
  id: string;
  shipment_id: string;
  event_code: string | null;
  normalized_status: NormalizedShipmentStatus;
  description: string | null;
  location: string | null;
  occurred_at: Date;
  raw_payload: unknown;
  created_at: Date;
}

export interface NotificationTemplateRecord {
  notification_type: NotificationType;
  name: string;
  body: string;
  viber_enabled: boolean;
  sms_fallback_enabled: boolean;
  active: boolean;
  updated_at: Date;
}

export interface OrderNotificationRecord {
  id: string;
  order_id: string;
  notification_type: NotificationType;
  channel: NotificationChannel;
  delivered_channel: DeliveredChannel | null;
  status: NotificationStatus;
  bulkgate_message_id: string | null;
  recipient_phone_masked: string;
  rendered_message: string;
  idempotency_key: string;
  is_resend: boolean;
  attempts: number;
  max_attempts: number;
  next_retry_at: Date | null;
  sent_at: Date | null;
  delivered_at: Date | null;
  error_message: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface SettingRecord {
  key: string;
  value: string;
  description: string | null;
  updated_at: Date;
}

export interface JobRunRecord {
  id: string;
  job_name: string;
  status: "running" | "completed" | "failed";
  started_at: Date;
  finished_at: Date | null;
  summary: Record<string, unknown> | null;
  error_message: string | null;
}

export interface PublicTrackingView {
  orderNumber: string;
  orderStatus: OrderStatus;
  orderStatusLabel: string;
  courierCode: CourierCode | null;
  courierName: string | null;
  waybillNumber: string | null;
  expectedDeliveryDate: string | null;
  pickupLocation: string | null;
  pickupInstructions: string | null;
  shipmentStatus: NormalizedShipmentStatus | null;
  shipmentStatusLabel: string | null;
  shipmentStatusDescription: string | null;
  handedOverAt: string | null;
  readyForCollectionAt: string | null;
  collectedAt: string | null;
  lastCheckedAt: string | null;
  events: Array<{
    status: NormalizedShipmentStatus;
    statusLabel: string;
    description: string | null;
    location: string | null;
    occurredAt: string;
  }>;
}
