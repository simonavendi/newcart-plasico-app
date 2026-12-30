# Automated Order Notifications & Secure Tracking (BulkGate Viber + SMS)

Production-ready standalone order tracking and automated notification system built for **Plasico** inside `newcart-plasico-app` (Vercel Serverless Functions + PostgreSQL).

Existing storefront/cart/checkout pages and the static `/orderdetails` demo page remain completely untouched. Tokenized links at `/orderdetails/{token}` (and `/track/{token}`) serve the live, mobile-first Bulgarian tracking page.

---

## 1. Environment Variables

Copy `.env.example` and configure the following variables in **Vercel Project Settings → Environment Variables** (never commit secrets to this public repository):

| Variable | Required | Description |
| --- | --- | --- |
| `APP_BASE_URL` | Yes | Public HTTPS base URL without trailing slash (e.g. `https://newcart-plasico-app.vercel.app`) |
| `TRACKING_URL_PATH` | No | URL path prefix for tracking links: `/orderdetails` (default) or `/track` |
| `DATABASE_URL` | Yes | PostgreSQL connection string (Supabase, Neon, or Vercel Postgres) |
| `ADMIN_PASSWORD` | Yes | Password for `/admin/notifications` |
| `ADMIN_SESSION_SECRET` | Yes | Random 32+ byte hex secret for signing admin `HttpOnly` session cookies |
| `INTAKE_HMAC_SECRET` | Yes | Shared HMAC-SHA256 secret used by the legacy PHP shop when calling `POST /api/intake/orders` |
| `CRON_SECRET` | Yes | Bearer secret protecting `/api/cron/notifications` (sent automatically by Vercel Cron) |
| `BULKGATE_APPLICATION_ID` | Yes | BulkGate HTTP API Application ID |
| `BULKGATE_APPLICATION_TOKEN` | Yes | BulkGate HTTP API Application Token |
| `BULKGATE_VIBER_SENDER` | Yes | Approved Viber Business Sender name in BulkGate (e.g. `Plasico`) |
| `BULKGATE_VIBER_EXPIRATION_SECONDS` | No | Seconds before BulkGate falls back from Viber to SMS (default: `3600`) |
| `BULKGATE_SMS_SENDER_ID` | No | `gText` (default), `gSystem`, `gShort`, `gMobile`, or `gOwn` |
| `BULKGATE_SMS_SENDER_VALUE` | No | Alphanumeric SMS sender (max 11 chars, e.g. `Plasico`) |
| `BULKGATE_WEBHOOK_SECRET` | Yes | Shared secret appended as `?secret=...` to the BulkGate Delivery Report webhook URL |
| `BULKGATE_DRY_RUN` | No | Set `true` in staging/preview to log sends without calling BulkGate |
| `SPEEDY_USERNAME`, `SPEEDY_PASSWORD` | Optional | Enables Speedy REST API v1 polling (`https://api.speedy.bg/v1/track`) |
| `ECONT_USERNAME`, `ECONT_PASSWORD` | Optional | Enables Econt REST API polling (`ee.econt.com`) |
| `BOXNOW_CLIENT_ID`, `BOXNOW_CLIENT_SECRET`, `BOXNOW_WEBHOOK_SECRET` | Optional | Enables BOX NOW API v1 polling and webhook receiver |
| `COURIER_WEBHOOK_SECRET` | Optional | Fallback shared secret for `/api/webhooks/courier` |

Generate strong random secrets locally with:
```bash
openssl rand -hex 32
```

---

## 2. Database Setup & Migrations (Supabase / Neon / Vercel Postgres)

1. Provision a PostgreSQL database (e.g. a free Neon or Supabase project).
2. Copy the PostgreSQL connection URI into `DATABASE_URL`.
3. Run the migration once against your database:

```bash
DATABASE_URL="postgres://..." npm run db:migrate
```

This applies `db/migrations/001_init_order_notifications.sql`, creating all tables, indexes, constraints, default settings (`token_expiry_days = 60`), and the 3 Bulgarian notification templates.

---

## 3. BulkGate Portal Configuration

1. Log in to **BulkGate Portal** → **Modules & APIs** → create an **HTTP API** module.
2. Copy **Application ID** and **Application Token** into `BULKGATE_APPLICATION_ID` and `BULKGATE_APPLICATION_TOKEN`.
3. Ensure your **Viber Business Sender** and **SMS Text Sender** are approved and match `BULKGATE_VIBER_SENDER` / `BULKGATE_SMS_SENDER_VALUE`.
4. Under the HTTP API module → **Settings → Web hooks → Delivery reports**:
   - Set **URL delivery reports** to:
     `https://<your-domain>/api/webhooks/bulkgate?secret=<BULKGATE_WEBHOOK_SECRET>`
   - Leave **Bulk DLRs** off (or on — our endpoint handles both GET query params and POST JSON batches).

---

## 4. Courier Webhooks & Polling

- **BOX NOW** supports webhooks: configure your BOX NOW webhook URL as:
  `https://<your-domain>/api/webhooks/courier?courier=boxnow&secret=<BOXNOW_WEBHOOK_SECRET>`
- **Speedy** and **Econt** are polled automatically by `/api/cron/notifications` whenever their credentials are configured. Any courier without credentials is cleanly disabled.

---

## 5. Scheduled Automation (Vercel Cron)

`vercel.json` configures:
```json
"crons": [{ "path": "/api/cron/notifications", "schedule": "0 8 * * *" }]
```
- `0 8 * * *` (daily at 08:00 UTC / 10:00 EET) works on **both Vercel Hobby and Pro**.
- On **Vercel Pro**, you can change the schedule to `"0 * * * *"` for hourly polling, or trigger `GET https://<your-domain>/api/cron/notifications` hourly from an external scheduler (e.g. GitHub Actions or cron-job.org) with header:
  `Authorization: Bearer <CRON_SECRET>`.

---

## 6. Calling the Order Intake API from the Legacy PHP Shop (PHP 7.1+)

When an order is confirmed/paid or a waybill is generated in the legacy Valival PHP shop, send a signed POST request to `https://<your-domain>/api/intake/orders`:

```php
<?php
function plasico_notify_order(array $payload) {
    $url    = 'https://newcart-plasico-app.vercel.app/api/intake/orders';
    $secret = getenv('INTAKE_HMAC_SECRET'); // Same value as in Vercel env
    $ts     = (string) time();
    $body   = json_encode($payload, JSON_UNESCAPED_UNICODE);
    $sig    = hash_hmac('sha256', $ts . '.' . $body, $secret);

    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_POST           => true,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT        => 8,
        CURLOPT_HTTPHEADER     => [
            'Content-Type: application/json',
            'X-Plasico-Timestamp: ' . $ts,
            'X-Plasico-Signature: sha256=' . $sig,
        ],
        CURLOPT_POSTFIELDS     => $body,
    ]);
    $response = curl_exec($ch);
    $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);

    return [$httpCode, $response];
}

// Example 1: Order confirmed (triggers Notification #1 + creates tracking link)
plasico_notify_order([
    'event_id'       => 'order-12345-confirmed',
    'order_number'   => '12345',
    'status'         => 'confirmed',
    'confirmed'      => true,
    'customer_name'  => 'Иван Иванов',
    'customer_phone' => '+359888123456',
    'total_amount'   => 649.00,
    'currency'       => 'EUR',
]);

// Example 2: Attach Speedy / Econt / BOX NOW waybill later
plasico_notify_order([
    'event_id'       => 'order-12345-waybill',
    'order_number'   => '12345',
    'customer_name'  => 'Иван Иванов',
    'customer_phone' => '+359888123456',
    'shipment'       => [
        'courier'        => 'speedy', // speedy | econt | boxnow | transpress
        'waybill_number' => '60123456789',
        'handed_over'    => false,    // set true if already handed over to trigger #2 immediately
    ],
]);
```

---

## 7. Local Development & Testing

```bash
npm install
npm run typecheck
npm test
```

All unit and integration tests run completely offline using the in-memory store and mocked BulkGate/courier HTTP clients — no live database or real SMS/Viber credits are touched.
