import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { hmacSha256Hex, sha256Hex, verifySignedRequest } from "../src/crypto.js";
import { MemoryOrderNotificationStore } from "../src/db/memory-store.js";
import { TrackingService } from "../src/services/tracking-service.js";

describe("Secure tracking tokens, access control & HMAC validation", () => {
  const cfg = loadConfig({
    APP_BASE_URL: "https://newcart-plasico-app.vercel.app",
    TRACKING_URL_PATH: "/orderdetails",
    DEFAULT_TOKEN_EXPIRY_DAYS: "60",
    TRACK_RATE_LIMIT_MAX_REQUESTS: "3",
    TRACK_RATE_LIMIT_WINDOW_SECONDS: "60",
  });

  it("generates unique 256-bit tokens and stores only SHA-256 hashes", async () => {
    const store = new MemoryOrderNotificationStore();
    const tracking = new TrackingService(store, cfg);

    const { order: o1 } = await store.upsertOrder({
      order_number: "PL-1001",
      customer_name: "Иван Петров",
      customer_phone: "+359888111222",
      status: "confirmed",
    });
    const { order: o2 } = await store.upsertOrder({
      order_number: "PL-1002",
      customer_name: "Мария Георгиева",
      customer_phone: "+359888333444",
      status: "confirmed",
    });

    const t1 = await tracking.issueTokenForOrder(o1.id);
    const t2 = await tracking.issueTokenForOrder(o2.id);

    expect(t1.rawToken).not.toBe(t2.rawToken);
    expect(t1.rawToken.length).toBeGreaterThanOrEqual(43);
    expect(t1.token.token_hash).toBe(sha256Hex(t1.rawToken));
    expect(t1.token.token_hash).not.toContain(t1.rawToken);
    expect(t1.trackingUrl).toBe(`https://newcart-plasico-app.vercel.app/orderdetails/${t1.rawToken}`);

    // Each token accesses ONLY its own order and exposes NO PII or internal DB IDs
    const lookup1 = await tracking.lookupPublicTracking(t1.rawToken, "1.2.3.4");
    expect(lookup1.status).toBe("ok");
    if (lookup1.status === "ok") {
      expect(lookup1.view.orderNumber).toBe("PL-1001");
      const serialized = JSON.stringify(lookup1.view);
      expect(serialized).not.toContain("Иван Петров");
      expect(serialized).not.toContain("359888111222");
      expect(serialized).not.toContain(o1.id);
      expect(serialized).not.toContain("PL-1002");
    }
  });

  it("rejects expired, revoked, malformed, and unknown tokens with generic not_found", async () => {
    const store = new MemoryOrderNotificationStore();
    const tracking = new TrackingService(store, cfg);

    const { order } = await store.upsertOrder({
      order_number: "PL-2001",
      customer_name: "Петър",
      customer_phone: "+359888000111",
      status: "confirmed",
    });

    const start = new Date("2026-01-01T10:00:00Z");
    const issued = await tracking.issueTokenForOrder(order.id, start);

    // Malformed / unknown
    expect((await tracking.lookupPublicTracking("12345", "10.0.0.1", start)).status).toBe("not_found");
    expect((await tracking.lookupPublicTracking("a".repeat(43), "10.0.0.2", start)).status).toBe("not_found");

    // Expired after 61 days
    const after61Days = new Date(start.getTime() + 61 * 24 * 60 * 60 * 1000);
    expect((await tracking.lookupPublicTracking(issued.rawToken, "10.0.0.3", after61Days)).status).toBe("not_found");

    // Valid before expiry, then immediately invalid after revocation
    expect((await tracking.lookupPublicTracking(issued.rawToken, "10.0.0.4", start)).status).toBe("ok");
    await tracking.revokeTokensForOrder(order.id, start);
    expect((await tracking.lookupPublicTracking(issued.rawToken, "10.0.0.5", start)).status).toBe("not_found");

    // Regeneration issues a fresh valid token while old stays revoked
    const regenerated = await tracking.regenerateTokenForOrder(order.id, start);
    expect((await tracking.lookupPublicTracking(issued.rawToken, "10.0.0.6", start)).status).toBe("not_found");
    expect((await tracking.lookupPublicTracking(regenerated.rawToken, "10.0.0.7", start)).status).toBe("ok");
  });

  it("auto-extends token expiry for active shipments and enforces rate limiting", async () => {
    const store = new MemoryOrderNotificationStore();
    const tracking = new TrackingService(store, cfg);

    const { order } = await store.upsertOrder({
      order_number: "PL-3001",
      customer_name: "Елена",
      customer_phone: "+359888999000",
      status: "shipped",
    });
    await store.upsertShipment({
      order_id: order.id,
      courier: "speedy",
      courier_display_name: "Спиди",
      waybill_number: "SP-999",
      current_status: "in_transit",
    });

    const start = new Date("2026-01-01T00:00:00Z");
    const issued = await tracking.issueTokenForOrder(order.id, start);
    const day50 = new Date(start.getTime() + 50 * 24 * 60 * 60 * 1000);
    const extended = await tracking.extendExpiryForActiveShipment(order.id, day50);
    expect(extended).toBe(true);

    const active = await store.getActiveTrackingTokenForOrder(order.id);
    expect(active!.expires_at.getTime()).toBeGreaterThan(issued.token.expires_at.getTime());

    // Rate limit (max 3 requests per window)
    const ip = "203.0.113.10";
    expect((await tracking.lookupPublicTracking(issued.rawToken, ip, start)).status).toBe("ok");
    expect((await tracking.lookupPublicTracking(issued.rawToken, ip, start)).status).toBe("ok");
    expect((await tracking.lookupPublicTracking(issued.rawToken, ip, start)).status).toBe("ok");
    expect((await tracking.lookupPublicTracking(issued.rawToken, ip, start)).status).toBe("rate_limited");
  });

  it("validates HMAC-SHA256 signed intake requests and rejects stale timestamps", () => {
    const secret = "super-secret-intake-key";
    const body = JSON.stringify({ order_number: "PL-500" });
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const ts = String(Math.floor(nowMs / 1000));
    const sig = hmacSha256Hex(secret, `${ts}.${body}`);

    expect(verifySignedRequest({ secret, timestampHeader: ts, signatureHeader: sig, rawBody: body, nowMs }).ok).toBe(true);
    expect(verifySignedRequest({ secret, timestampHeader: ts, signatureHeader: "bad", rawBody: body, nowMs }).ok).toBe(false);

    const staleTs = String(Math.floor(nowMs / 1000) - 600);
    const staleSig = hmacSha256Hex(secret, `${staleTs}.${body}`);
    expect(verifySignedRequest({ secret, timestampHeader: staleTs, signatureHeader: staleSig, rawBody: body, nowMs }).ok).toBe(false);
  });
});
