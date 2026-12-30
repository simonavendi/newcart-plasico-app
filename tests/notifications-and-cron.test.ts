import { describe, expect, it, vi } from "vitest";
import {
  HttpBulkGateClient,
  parseBulkGateDeliveryReport,
} from "../src/bulkgate/client.js";
import { loadConfig } from "../src/config.js";
import { BoxNowCourierAdapter } from "../src/couriers/boxnow.js";
import { CourierRegistry } from "../src/couriers/registry.js";
import { CourierAdapter, CourierTrackingResult } from "../src/couriers/types.js";
import { MemoryOrderNotificationStore } from "../src/db/memory-store.js";
import { NotificationCronService } from "../src/services/cron-service.js";
import { NotificationService } from "../src/services/notification-service.js";
import { TrackingService } from "../src/services/tracking-service.js";

describe("BulkGate Viber->SMS cascade, duplicate prevention, webhooks, couriers & cron", () => {
  const cfg = loadConfig({
    APP_BASE_URL: "https://newcart-plasico-app.vercel.app",
    TRACKING_URL_PATH: "/orderdetails",
    BULKGATE_APPLICATION_ID: "451",
    BULKGATE_APPLICATION_TOKEN: "test-token",
    BULKGATE_VIBER_SENDER: "Plasico",
    BULKGATE_VIBER_EXPIRATION_SECONDS: "1800",
    BULKGATE_SMS_SENDER_ID: "gText",
    BULKGATE_SMS_SENDER_VALUE: "Plasico",
    BULKGATE_DEFAULT_COUNTRY: "bg",
  });

  it("sends Viber primary + SMS fallback payload, retries transient 503, prevents duplicates, and handles DLR Viber fail -> SMS delivered + replay protection", async () => {
    const store = new MemoryOrderNotificationStore();
    const tracking = new TrackingService(store, cfg);

    let callCount = 0;
    const capturedBodies: Array<{ number?: string; channel?: { viber?: unknown; sms?: unknown } }> = [];
    const mockFetch: typeof fetch = vi.fn(async (_url, init) => {
      callCount += 1;
      capturedBodies.push(JSON.parse(String(init?.body || "{}")) as { number?: string; channel?: { viber?: unknown; sms?: unknown } });
      if (callCount === 1) {
        return new Response(JSON.stringify({ error: "Service Unavailable" }), { status: 503 });
      }
      return new Response(
        JSON.stringify({
          data: {
            response: [
              {
                status: "accepted",
                message_id: "bg-msg-1001",
                channel: "viber",
              },
            ],
          },
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const bulkgate = new HttpBulkGateClient(cfg.bulkgate, {
      fetchImpl: mockFetch,
      maxRetries: 3,
      baseBackoffMs: 1,
    });
    const notifications = new NotificationService(store, bulkgate, tracking, cfg);

    const { order } = await store.upsertOrder({
      order_number: "PL-7001",
      customer_name: "Георги",
      customer_phone: "0888123456",
      status: "confirmed",
    });

    const first = await notifications.sendOrderNotification({
      orderId: order.id,
      type: "order_confirmed",
    });

    expect(first.sent).toBe(true);
    expect(first.duplicate).toBe(false);
    expect(callCount).toBe(2); // 1 transient 503 + 1 retry success
    expect(first.notification?.bulkgate_message_id).toBe("bg-msg-1001");
    expect(first.notification?.channel).toBe("viber_sms_cascade");
    // Raw token must be redacted in stored rendered_message
    expect(first.notification?.rendered_message).toContain("[REDACTED]");

    // Verify exact BulkGate API 2.0 Viber -> SMS cascade structure
    const lastBody = capturedBodies[capturedBodies.length - 1];
    const ch = lastBody?.channel;
    expect(ch?.viber).toEqual({ sender: "Plasico", expiration: 1800 });
    expect(ch?.sms).toEqual({ sender_id: "gText", sender_id_value: "Plasico", unicode: true });
    expect(Object.keys(ch || {})).toEqual(["viber", "sms"]);
    expect(lastBody?.number).toBe("359888123456");

    // Duplicate automatic notification is blocked
    const dup = await notifications.sendOrderNotification({
      orderId: order.id,
      type: "order_confirmed",
    });
    expect(dup.sent).toBe(false);
    expect(dup.duplicate).toBe(true);
    expect(callCount).toBe(2);

    // Webhook 1: Viber expired (status=6)
    const viberExpired = parseBulkGateDeliveryReport({
      smsID: "bg-msg-1001",
      status: "6",
      channel: "viber",
    })!;
    const r1 = await notifications.handleBulkGateDeliveryReport(viberExpired, "raw-1");
    expect(r1.processed).toBe(true);
    expect(r1.updated?.status).toBe("expired");

    // Webhook 2: SMS fallback delivered (status=1)
    const smsDelivered = parseBulkGateDeliveryReport({
      smsID: "bg-msg-1001",
      status: "1",
      channel: "sms",
      date: "2612221700;2612221701",
    })!;
    const r2 = await notifications.handleBulkGateDeliveryReport(smsDelivered, "raw-2");
    expect(r2.processed).toBe(true);
    expect(r2.updated?.status).toBe("delivered");
    expect(r2.updated?.delivered_channel).toBe("sms");
    expect(r2.updated?.delivered_at).toBeInstanceOf(Date);

    // Replay of identical webhook is ignored
    const r2Replay = await notifications.handleBulkGateDeliveryReport(smsDelivered, "raw-2");
    expect(r2Replay.replay).toBe(true);
    expect(r2Replay.processed).toBe(false);
  });

  it("handles courier status transitions, sends #2 on handover, sends #3 after 5 BG business days, and skips #3 if parcel was collected", async () => {
    const store = new MemoryOrderNotificationStore();
    const tracking = new TrackingService(store, cfg);
    const bulkgate = new HttpBulkGateClient({ ...cfg.bulkgate, dryRun: true });
    const notifications = new NotificationService(store, bulkgate, tracking, cfg);

    // Stub configurable courier adapter
    const courierState = new Map<string, CourierTrackingResult>();
    const mockSpeedy: CourierAdapter = {
      code: "speedy",
      displayName: "Спиди",
      supportsWebhooks: false,
      isConfigured: () => true,
      async trackShipment(waybill) {
        return courierState.get(waybill) ?? null;
      },
    };
    const registry = new CourierRegistry([mockSpeedy]);
    const cron = new NotificationCronService(store, registry, notifications);

    // Order A: will stay uncollected for 5+ BG business days -> receives #2 and #3
    const { order: orderA } = await store.upsertOrder({
      order_number: "PL-8001",
      customer_name: "Анна",
      customer_phone: "+359888555111",
      status: "confirmed",
    });
    await store.upsertShipment({
      order_id: orderA.id,
      courier: "speedy",
      courier_display_name: "Спиди",
      waybill_number: "SP-A",
      current_status: "created",
    });

    // Order B: will be collected right before reminder check -> MUST NOT receive #3
    const { order: orderB } = await store.upsertOrder({
      order_number: "PL-8002",
      customer_name: "Борис",
      customer_phone: "+359888555222",
      status: "confirmed",
    });
    await store.upsertShipment({
      order_id: orderB.id,
      courier: "speedy",
      courier_display_name: "Спиди",
      waybill_number: "SP-B",
      current_status: "ready_for_collection",
      handed_over_at: new Date("2026-04-08T10:00:00+03:00"),
      ready_for_collection_at: new Date("2026-04-09T10:00:00+03:00"),
    });

    // Step 1: Courier confirms handover for Order A
    courierState.set("SP-A", {
      courier: "speedy",
      courierDisplayName: "Спиди",
      waybillNumber: "SP-A",
      currentStatus: "handed_over",
      rawStatus: "124",
      statusDescription: "Приета от подател",
      expectedDeliveryDate: "2026-04-10",
      pickupLocation: null,
      pickupInstructions: null,
      handedOverAt: new Date("2026-04-09T09:00:00+03:00"),
      readyForCollectionAt: null,
      collectedAt: null,
      events: [],
    });
    // Order B still ready on Apr 17 (only 4 business days after Apr 9 because of Easter Apr 10-13)
    courierState.set("SP-B", {
      courier: "speedy",
      courierDisplayName: "Спиди",
      waybillNumber: "SP-B",
      currentStatus: "ready_for_collection",
      rawStatus: "148",
      statusDescription: "Очаква получател в офис",
      expectedDeliveryDate: null,
      pickupLocation: "Офис София Център",
      pickupInstructions: "Вземете с лична карта",
      handedOverAt: new Date("2026-04-08T10:00:00+03:00"),
      readyForCollectionAt: new Date("2026-04-09T10:00:00+03:00"),
      collectedAt: null,
      events: [],
    });

    const run1 = await cron.run(new Date("2026-04-17T12:00:00+03:00"));
    expect(run1.summary.handoverNotificationsSent).toBe(1); // Order A got #2
    expect(run1.summary.remindersSent).toBe(0); // Only 4 BG business days elapsed for Order B

    // Step 2: Order A becomes ready on Apr 9 (simulate) and stays uncollected on Apr 20 (5 BG business days);
    // Order B gets collected on Apr 20 right before cron runs!
    await store.upsertShipment({
      order_id: orderA.id,
      courier: "speedy",
      courier_display_name: "Спиди",
      waybill_number: "SP-A",
      current_status: "ready_for_collection",
      ready_for_collection_at: new Date("2026-04-09T10:00:00+03:00"),
    });
    courierState.set("SP-A", {
      courier: "speedy",
      courierDisplayName: "Спиди",
      waybillNumber: "SP-A",
      currentStatus: "ready_for_collection",
      rawStatus: "148",
      statusDescription: "Очаква получател",
      expectedDeliveryDate: null,
      pickupLocation: "Офис Варна",
      pickupInstructions: null,
      handedOverAt: new Date("2026-04-09T09:00:00+03:00"),
      readyForCollectionAt: new Date("2026-04-09T10:00:00+03:00"),
      collectedAt: null,
      events: [],
    });
    courierState.set("SP-B", {
      courier: "speedy",
      courierDisplayName: "Спиди",
      waybillNumber: "SP-B",
      currentStatus: "collected",
      rawStatus: "-14",
      statusDescription: "Доставена",
      expectedDeliveryDate: null,
      pickupLocation: "Офис София Център",
      pickupInstructions: null,
      handedOverAt: new Date("2026-04-08T10:00:00+03:00"),
      readyForCollectionAt: new Date("2026-04-09T10:00:00+03:00"),
      collectedAt: new Date("2026-04-20T08:30:00+03:00"),
      events: [],
    });

    const run2 = await cron.run(new Date("2026-04-20T10:00:00+03:00"));
    expect(run2.summary.remindersSent).toBe(1); // Only Order A received #3

    const notifsA = await store.listNotificationsForOrder(orderA.id);
    const notifsB = await store.listNotificationsForOrder(orderB.id);
    expect(notifsA.some((n) => n.notification_type === "shipment_dispatched")).toBe(true);
    expect(notifsA.some((n) => n.notification_type === "pickup_reminder")).toBe(true);
    expect(notifsB.some((n) => n.notification_type === "pickup_reminder")).toBe(false);

    // Step 3: Running cron again is completely idempotent (no duplicate reminders)
    const run3 = await cron.run(new Date("2026-04-21T10:00:00+03:00"));
    expect(run3.summary.remindersSent).toBe(0);
  });

  it("parses BOX NOW webhook payloads accurately without fabricating dates", () => {
    const boxnow = new BoxNowCourierAdapter(cfg.couriers.boxnow);
    const parsed = boxnow.parseWebhookPayload({
      parcelId: "BN-123456",
      state: "delivered-to-locker",
      createTime: "2026-06-01T11:30:00Z",
      locationName: "BOX NOW София Лозенец",
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.currentStatus).toBe("ready_for_collection");
    expect(parsed?.pickupLocation).toBe("BOX NOW София Лозенец");
    expect(parsed?.expectedDeliveryDate).toBeNull();
    expect(parsed?.readyForCollectionAt).toBeInstanceOf(Date);
  });
});
