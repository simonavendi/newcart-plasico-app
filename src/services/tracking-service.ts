import { AppConfig } from "../config.js";
import { generateTrackingToken, isValidTokenFormat, sha256Hex } from "../crypto.js";
import { OrderNotificationStore } from "../db/types.js";
import { log } from "../logger.js";
import { NormalizedShipmentStatus, OrderStatus, PublicTrackingView, TrackingTokenRecord } from "../types.js";

const ORDER_STATUS_LABELS_BG: Record<OrderStatus, string> = {
  pending: "Изчаква потвърждение",
  confirmed: "Потвърдена",
  processing: "Обработва се",
  shipped: "Изпратена",
  ready_for_collection: "Очаква получаване",
  delivered: "Доставена",
  cancelled: "Отказана",
  returned: "Върната",
};

const SHIPMENT_STATUS_LABELS_BG: Record<NormalizedShipmentStatus, string> = {
  created: "Създадена товарителница",
  handed_over: "Предадена на куриер",
  in_transit: "В транзит",
  out_for_delivery: "При куриер за доставка",
  ready_for_collection: "Готова за получаване",
  collected: "Получена",
  delivered: "Доставена",
  returned: "Върната към подател",
  cancelled: "Анулирана",
  exception: "Има нужда от внимание",
  unknown: "Обработва се",
};

const TERMINAL_SHIPMENT_STATUSES = new Set<NormalizedShipmentStatus>([
  "collected",
  "delivered",
  "returned",
  "cancelled",
]);

export interface IssuedTrackingLink {
  rawToken: string;
  trackingUrl: string;
  token: TrackingTokenRecord;
}

export type TrackingLookupResult =
  | { status: "ok"; view: PublicTrackingView }
  | { status: "rate_limited"; resetAt: Date }
  | { status: "not_found" };

export class TrackingService {
  constructor(
    private readonly store: OrderNotificationStore,
    private readonly cfg: AppConfig
  ) {}

  buildTrackingUrl(rawToken: string): string {
    return `${this.cfg.appBaseUrl}${this.cfg.trackingUrlPath}/${rawToken}`;
  }

  redactTrackingUrl(message: string): string {
    const escapedBase = this.cfg.appBaseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`(${escapedBase}(?:/orderdetails|/track)/)[A-Za-z0-9_-]{32,128}`, "g");
    return message.replace(regex, "$1[REDACTED]");
  }

  async getConfiguredExpiryDays(): Promise<number> {
    const raw = await this.store.getSetting("token_expiry_days");
    const parsed = raw ? Number.parseInt(raw, 10) : NaN;
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 365) {
      return parsed;
    }
    return this.cfg.defaultTokenExpiryDays;
  }

  async issueTokenForOrder(orderId: string, now = new Date()): Promise<IssuedTrackingLink> {
    const expiryDays = await this.getConfiguredExpiryDays();
    const rawToken = generateTrackingToken();
    const tokenHash = sha256Hex(rawToken);
    const expiresAt = new Date(now.getTime() + expiryDays * 24 * 60 * 60 * 1000);

    const token = await this.store.createTrackingToken({
      order_id: orderId,
      token_hash: tokenHash,
      expires_at: expiresAt,
    });

    return {
      rawToken,
      trackingUrl: this.buildTrackingUrl(rawToken),
      token,
    };
  }

  async regenerateTokenForOrder(orderId: string, now = new Date()): Promise<IssuedTrackingLink> {
    const expiryDays = await this.getConfiguredExpiryDays();
    const rawToken = generateTrackingToken();
    const tokenHash = sha256Hex(rawToken);
    const expiresAt = new Date(now.getTime() + expiryDays * 24 * 60 * 60 * 1000);

    const token = await this.store.replaceTrackingToken({
      order_id: orderId,
      token_hash: tokenHash,
      expires_at: expiresAt,
      now,
    });

    log("info", "tracking.token_regenerated", { orderId, expiresAt: expiresAt.toISOString() });
    return {
      rawToken,
      trackingUrl: this.buildTrackingUrl(rawToken),
      token,
    };
  }

  async revokeTokensForOrder(orderId: string, now = new Date()): Promise<boolean> {
    const revoked = await this.store.revokeActiveTrackingToken(orderId, now);
    log("info", "tracking.token_revoked", { orderId, revoked });
    return revoked;
  }

  async extendExpiryForActiveShipment(orderId: string, now = new Date()): Promise<boolean> {
    const shipment = await this.store.getShipmentByOrderId(orderId);
    if (!shipment || TERMINAL_SHIPMENT_STATUSES.has(shipment.current_status)) {
      return false;
    }

    const activeToken = await this.store.getActiveTrackingTokenForOrder(orderId);
    if (!activeToken) return false;

    const fourteenDaysMs = 14 * 24 * 60 * 60 * 1000;
    if (activeToken.expires_at.getTime() - now.getTime() > fourteenDaysMs) {
      return false;
    }

    const extendRaw = await this.store.getSetting("token_auto_extend_days");
    const extendDays = extendRaw ? Math.max(7, Number.parseInt(extendRaw, 10) || 30) : 30;
    const newExpiry = new Date(Math.max(now.getTime(), activeToken.expires_at.getTime()) + extendDays * 24 * 60 * 60 * 1000);
    await this.store.extendTrackingTokenExpiry(activeToken.id, newExpiry);
    log("info", "tracking.token_auto_extended", { orderId, newExpiry: newExpiry.toISOString() });
    return true;
  }

  async lookupPublicTracking(
    rawToken: string,
    clientIp: string,
    now = new Date()
  ): Promise<TrackingLookupResult> {
    const rl = await this.store.consumeRateLimit(
      `track:${clientIp || "unknown"}`,
      this.cfg.trackRateLimitMaxRequests,
      this.cfg.trackRateLimitWindowSeconds,
      now
    );

    if (!rl.allowed) {
      log("warn", "tracking.rate_limited", { ipHash: sha256Hex(clientIp || "unknown").slice(0, 12) });
      return { status: "rate_limited", resetAt: rl.resetAt };
    }

    if (!rawToken || !isValidTokenFormat(rawToken)) {
      return { status: "not_found" };
    }

    const tokenHash = sha256Hex(rawToken);
    const token = await this.store.findTrackingTokenByHash(tokenHash);
    if (!token || token.revoked_at !== null || token.expires_at.getTime() <= now.getTime()) {
      return { status: "not_found" };
    }

    const order = await this.store.getOrderById(token.order_id);
    if (!order) {
      return { status: "not_found" };
    }

    await this.store.touchTrackingTokenAccess(token.id, now);

    const shipment = await this.store.getShipmentByOrderId(order.id);
    const events = shipment ? await this.store.listShipmentEvents(shipment.id) : [];

    // Sanitized public DTO: strictly NO internal IDs and NO customer PII (name, phone, email, address)
    const view: PublicTrackingView = {
      orderNumber: order.order_number,
      orderStatus: order.status,
      orderStatusLabel: ORDER_STATUS_LABELS_BG[order.status] ?? order.status,
      courierCode: shipment?.courier ?? null,
      courierName: shipment?.courier_display_name ?? null,
      waybillNumber: shipment?.waybill_number ?? null,
      expectedDeliveryDate: shipment?.expected_delivery_date ?? null,
      pickupLocation: shipment?.pickup_location ?? null,
      pickupInstructions: shipment?.pickup_instructions ?? null,
      shipmentStatus: shipment?.current_status ?? null,
      shipmentStatusLabel: shipment
        ? SHIPMENT_STATUS_LABELS_BG[shipment.current_status] ?? shipment.current_status
        : null,
      shipmentStatusDescription: shipment?.status_description ?? null,
      handedOverAt: shipment?.handed_over_at ? shipment.handed_over_at.toISOString() : null,
      readyForCollectionAt: shipment?.ready_for_collection_at
        ? shipment.ready_for_collection_at.toISOString()
        : null,
      collectedAt: shipment?.collected_at ? shipment.collected_at.toISOString() : null,
      lastCheckedAt: shipment?.last_checked_at ? shipment.last_checked_at.toISOString() : null,
      events: events.map((ev) => ({
        status: ev.normalized_status,
        statusLabel: SHIPMENT_STATUS_LABELS_BG[ev.normalized_status] ?? ev.normalized_status,
        description: ev.description,
        location: ev.location,
        occurredAt: ev.occurred_at.toISOString(),
      })),
    };

    return { status: "ok", view };
  }
}
