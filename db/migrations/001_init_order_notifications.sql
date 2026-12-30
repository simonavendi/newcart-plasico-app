-- =============================================================================
-- Migration 001: Automated Order Notifications & Secure Tracking (PostgreSQL)
-- Compatible with Supabase, Neon, and Vercel Postgres.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Orders (minimal standalone representation synced from legacy PHP shop or admin)
CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_order_id TEXT UNIQUE,
  order_number TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'confirmed', 'processing', 'shipped', 'ready_for_collection', 'delivered', 'cancelled', 'returned')),
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  customer_email TEXT,
  shipping_address TEXT,
  currency TEXT NOT NULL DEFAULT 'EUR',
  total_amount NUMERIC(12, 2),
  confirmed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC);

-- 2. Order Tracking Tokens (only SHA-256 hashes stored; 1 active token per order)
CREATE TABLE IF NOT EXISTS order_tracking_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  last_accessed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_order_tracking_tokens_one_active
  ON order_tracking_tokens(order_id)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_order_tracking_tokens_expires_at
  ON order_tracking_tokens(expires_at);

-- 3. Shipment Tracking
CREATE TABLE IF NOT EXISTS shipment_tracking (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  courier TEXT NOT NULL
    CHECK (courier IN ('speedy', 'econt', 'boxnow', 'transpress', 'other')),
  courier_display_name TEXT NOT NULL,
  waybill_number TEXT NOT NULL,
  current_status TEXT NOT NULL DEFAULT 'created'
    CHECK (current_status IN (
      'created', 'handed_over', 'in_transit', 'out_for_delivery',
      'ready_for_collection', 'collected', 'delivered', 'returned',
      'cancelled', 'exception', 'unknown'
    )),
  raw_status TEXT,
  status_description TEXT,
  pickup_location TEXT,
  pickup_instructions TEXT,
  expected_delivery_date DATE,
  handed_over_at TIMESTAMPTZ,
  ready_for_collection_at TIMESTAMPTZ,
  collected_at TIMESTAMPTZ,
  last_checked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (courier, waybill_number)
);

CREATE INDEX IF NOT EXISTS idx_shipment_tracking_status
  ON shipment_tracking(current_status);

CREATE INDEX IF NOT EXISTS idx_shipment_tracking_ready_uncollected
  ON shipment_tracking(ready_for_collection_at)
  WHERE ready_for_collection_at IS NOT NULL AND collected_at IS NULL;

-- 4. Shipment Events (audit trail of courier status updates)
CREATE TABLE IF NOT EXISTS shipment_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id UUID NOT NULL REFERENCES shipment_tracking(id) ON DELETE CASCADE,
  event_code TEXT,
  normalized_status TEXT NOT NULL,
  description TEXT,
  location TEXT,
  occurred_at TIMESTAMPTZ NOT NULL,
  raw_payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_shipment_events_dedup
  ON shipment_events(shipment_id, normalized_status, occurred_at, COALESCE(event_code, ''));

CREATE INDEX IF NOT EXISTS idx_shipment_events_shipment_occurred
  ON shipment_events(shipment_id, occurred_at DESC);

-- 5. Notification Templates (editable in admin without code changes)
CREATE TABLE IF NOT EXISTS notification_templates (
  notification_type TEXT PRIMARY KEY
    CHECK (notification_type IN ('order_confirmed', 'shipment_dispatched', 'pickup_reminder')),
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  viber_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  sms_fallback_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Order Notifications (BulkGate message tracking, delivery reports, idempotency)
CREATE TABLE IF NOT EXISTS order_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  notification_type TEXT NOT NULL REFERENCES notification_templates(notification_type),
  channel TEXT NOT NULL DEFAULT 'viber'
    CHECK (channel IN ('viber', 'sms', 'viber_sms_cascade')),
  delivered_channel TEXT
    CHECK (delivered_channel IS NULL OR delivered_channel IN ('viber', 'sms')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'queued', 'sent', 'delivered', 'failed', 'cancelled', 'expired')),
  bulkgate_message_id TEXT,
  recipient_phone_masked TEXT NOT NULL,
  rendered_message TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  is_resend BOOLEAN NOT NULL DEFAULT FALSE,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_retry_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Prevent duplicate automated notifications of the same type per order
CREATE UNIQUE INDEX IF NOT EXISTS idx_order_notifications_once_per_type
  ON order_notifications(order_id, notification_type)
  WHERE is_resend = FALSE AND status <> 'cancelled';

CREATE INDEX IF NOT EXISTS idx_order_notifications_order_id
  ON order_notifications(order_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_order_notifications_status
  ON order_notifications(status);

CREATE INDEX IF NOT EXISTS idx_order_notifications_bulkgate_id
  ON order_notifications(bulkgate_message_id)
  WHERE bulkgate_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_order_notifications_retry
  ON order_notifications(next_retry_at)
  WHERE status = 'failed' AND next_retry_at IS NOT NULL;

-- 7. System Settings (admin-configurable without redeployment)
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  description TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. Scheduled Job Runs
CREATE TABLE IF NOT EXISTS job_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  summary JSONB,
  error_message TEXT
);

CREATE INDEX IF NOT EXISTS idx_job_runs_started_at
  ON job_runs(started_at DESC);

-- 9. Webhook Events (replay protection)
CREATE TABLE IF NOT EXISTS webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL CHECK (provider IN ('bulkgate', 'boxnow', 'speedy', 'econt', 'intake')),
  event_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider, event_key)
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_received_at
  ON webhook_events(received_at);

-- 10. Rate Limits (DB-backed sliding window for public tracking endpoint)
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_start TIMESTAMPTZ NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 1,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_expires_at
  ON rate_limits(expires_at);

-- =============================================================================
-- Seed Default Bulgarian Notification Templates
-- =============================================================================
INSERT INTO notification_templates (notification_type, name, body, viber_enabled, sms_fallback_enabled, active)
VALUES
  (
    'order_confirmed',
    'Потвърждение на поръчка',
    'Здравейте! Вашата поръчка №{order_number} е потвърдена. Можете да следите статуса ѝ тук: {tracking_url}',
    TRUE,
    TRUE,
    TRUE
  ),
  (
    'shipment_dispatched',
    'Изпратена пратка',
    'Вашата поръчка №{order_number} е изпратена с {courier_name}. Очаквана доставка: {delivery_date}. Проследете пратката тук: {tracking_url}',
    TRUE,
    TRUE,
    TRUE
  ),
  (
    'pickup_reminder',
    'Напомняне за невзета пратка (5 работни дни)',
    'Напомняме Ви, че пратка №{order_number} все още Ви очаква в офис на {courier_name}. Моля, вземете я възможно най-скоро. Информация: {tracking_url}',
    TRUE,
    TRUE,
    TRUE
  )
ON CONFLICT (notification_type) DO NOTHING;

-- =============================================================================
-- Seed Default Settings
-- =============================================================================
INSERT INTO settings (key, value, description)
VALUES
  ('token_expiry_days', '60', 'Брой дни валидност на линка за проследяване по подразбиране'),
  ('token_auto_extend_days', '30', 'Автоматично удължаване (в дни) при активна пратка, когато остават по-малко от 14 дни'),
  ('pickup_reminder_business_days', '5', 'Брой български работни дни преди напомняне за невзета пратка')
ON CONFLICT (key) DO NOTHING;
