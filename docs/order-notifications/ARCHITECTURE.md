# Order Notifications & Tracking Architecture

## 1. Existing Repository Assessment

Inspected `simonavendi/newcart-plasico-app`:
- **Stack:** Static HTML/CSS/JS storefront redesign hosted on Vercel (`index.html`, `poruchka.html`, `boxnowno.html`, `thanks.html`, `orderdetails.html`, `theme-overrides.css`), with one static JSON file under `api/delivery-eta.json` and `vercel.json` clean-URL/header rules.
- **No existing backend or database:** Real orders currently live in a separate legacy Valival PHP/MySQL shop whose source is outside this repo.
- **Existing `/orderdetails`:** A static demo tracking page with hardcoded sample data and a mock 4-digit OTP modal.
- **Design language:** Light-mode spatial minimalism (`--theme-accent: #07a857`, clean cards, mobile-first Bulgarian UI).

## 2. Proposed Standalone Architecture

To preserve all existing cart/checkout/demo pages while delivering a production-ready notification and tracking backend inside this Vercel project:

### Runtime & Hosting
- **Vercel Serverless Functions (Node.js + TypeScript)** under `api/` (10 functions total, staying within Vercel's 12-function Hobby limit).
- **Shared domain & infrastructure modules** under `src/` (not exposed as HTTP endpoints).
- **PostgreSQL** via `pg` (`DATABASE_URL`), compatible with Supabase, Neon, or Vercel Postgres, managed via SQL migrations in `db/migrations/`.
- **Vercel Cron** (`/api/cron/notifications`, secured with `CRON_SECRET`) for scheduled courier polling, reminder dispatch, and transient retry handling.

### Core Modules
1. **Order Intake API (`POST /api/intake/orders`)**: HMAC-SHA256 signed server-to-server endpoint (with timestamp + replay protection) allowing the legacy PHP shop (or admin UI) to upsert orders, mark orders confirmed/paid (triggering Notification #1), and attach courier + waybill numbers.
2. **Secure Tracking Links (`/orderdetails/:token`, `/track/:token`, `GET /api/track/:token`)**:
   - 256-bit cryptographically random URL-safe tokens (`crypto.randomBytes(32)`).
   - Only SHA-256 hashes are persisted in `order_tracking_tokens`; raw tokens are never stored in the DB.
   - 1:1 token-to-order association, no sequential IDs or PII in URLs or public API responses.
   - Admin-configurable TTL (default 60 days), automatically extended while a shipment remains active.
   - Immediate revocation and regeneration from Admin.
   - DB-backed sliding-window rate limiting + generic `404` for invalid, expired, or revoked tokens.
   - Existing `/orderdetails` (without a token) remains intact as the static demo page; tokenized links serve `track.html` with `noindex, nofollow` and HSTS.
3. **BulkGate Advanced Transactional API 2.0 (`src/bulkgate/client.ts`)**:
   - Calls `https://portal.bulkgate.com/api/2.0/advanced/transactional`.
   - Channel cascade: `viber` primary (with configurable expiration) → `sms` fallback (Unicode enabled for Cyrillic).
   - Credentials strictly from environment variables; phone numbers masked in structured logs.
   - Retry with exponential backoff for transient 5xx/429/network errors; strict idempotency keys (`order_notifications.idempotency_key` unique constraint).
   - Delivery report webhook (`/api/webhooks/bulkgate`) supporting GET query params and POST JSON payloads with secret validation and replay protection (`webhook_events`).
4. **Courier Abstraction Layer (`src/couriers/`)**:
   - Common `CourierAdapter` interface returning normalized status, handover timestamp, expected delivery date, ready-for-collection timestamp, pickup location, and collected/delivered timestamp.
   - Adapters for **Speedy** (`api.speedy.bg/v1/track`), **Econt** (`ee.econt.com/services/Shipments/ShipmentService.getShipmentStatuses.json`), and **BOX NOW** (API v1 + webhooks).
   - Adapters automatically disable themselves when credentials are absent and never fabricate statuses or delivery dates (`null` when unknown).
5. **Three Automated Notifications & Bulgarian Business-Day Engine**:
   - `order_confirmed`: Triggered on order confirmation/payment.
   - `shipment_dispatched`: Triggered when courier confirms handover.
   - `pickup_reminder`: Triggered when courier reports ready-for-collection, 5 Bulgarian business days have elapsed (excluding weekends, fixed Bulgarian public holidays with Labor Code Art. 154(2) Monday substitution, and Orthodox Easter holidays), and a fresh live courier status re-check confirms the parcel is still uncollected.
   - Templates stored in `notification_templates` and editable in the Admin UI without code changes.
6. **Admin Dashboard (`/admin/notifications`)**:
   - Server-side env password auth with timing-safe verification and HMAC-signed `HttpOnly; Secure; SameSite=Lax` session cookie.
   - Order & notification listing with `failed` / `pending` / `delivered` filters, full notification history, API error inspection, resend/manual trigger/revoke/regenerate actions, manual order entry, template editor, settings (`token_expiry_days`), and cron job run logs.

## 3. Database Schema Overview

Defined in `db/migrations/001_init_order_notifications.sql`:
- `orders`
- `order_tracking_tokens`
- `shipment_tracking`
- `shipment_events`
- `notification_templates`
- `order_notifications`
- `settings`
- `job_runs`
- `webhook_events`
- `rate_limits`
