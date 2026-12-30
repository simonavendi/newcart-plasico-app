import { AppConfig } from "../config.js";
import { log } from "../logger.js";
import { NormalizedShipmentStatus } from "../types.js";
import { CourierAdapter, CourierTrackingResult, NormalizedCourierEvent } from "./types.js";

interface BoxNowEvent {
  type?: string;
  createTime?: string;
  locationDisplayName?: string;
}

interface BoxNowParcelResponse {
  id?: string;
  state?: string;
  events?: BoxNowEvent[];
  destination?: {
    locationId?: string;
    name?: string;
    addressLine1?: string;
  };
  estimatedDeliveryTime?: string;
}

/**
 * Maps documented BOX NOW parcel states/events to normalized statuses.
 */
export function mapBoxNowState(state?: string): NormalizedShipmentStatus {
  const s = (state || "").toLowerCase();
  switch (s) {
    case "new":
    case "accepted-for-delivery":
      return "created";
    case "in-depot":
    case "picked-up":
    case "handed-over":
      return "handed_over";
    case "in-transit":
    case "in-delivery":
      return "in_transit";
    case "in-final-destination":
    case "delivered-to-locker":
    case "ready-for-pickup":
      return "ready_for_collection";
    case "delivered":
    case "picked-up-by-customer":
      return "collected";
    case "returned":
    case "expired-return":
      return "returned";
    case "cancelled":
    case "canceled":
      return "cancelled";
    default:
      return "unknown";
  }
}

export class BoxNowCourierAdapter implements CourierAdapter {
  readonly code = "boxnow" as const;
  readonly displayName = "BOX NOW";
  readonly supportsWebhooks = true;

  private readonly cfg: AppConfig["couriers"]["boxnow"];
  private readonly fetchImpl: typeof fetch;
  private accessToken: string | null = null;
  private tokenExpiresAtMs = 0;

  constructor(cfg: AppConfig["couriers"]["boxnow"], fetchImpl: typeof fetch = fetch) {
    this.cfg = cfg;
    this.fetchImpl = fetchImpl;
  }

  isConfigured(): boolean {
    return Boolean(this.cfg.clientId && this.cfg.clientSecret);
  }

  private async getAccessToken(): Promise<string | null> {
    if (this.accessToken && Date.now() < this.tokenExpiresAtMs - 30_000) {
      return this.accessToken;
    }

    const res = await this.fetchImpl(`${this.cfg.apiUrl}/api/v1/auth-sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: this.cfg.clientId,
        client_secret: this.cfg.clientSecret,
      }),
    });

    if (!res.ok) {
      log("error", "courier.boxnow.auth_failed", { status: res.status });
      return null;
    }

    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) return null;
    this.accessToken = data.access_token;
    this.tokenExpiresAtMs = Date.now() + (data.expires_in ?? 3000) * 1000;
    return this.accessToken;
  }

  async trackShipment(waybillNumber: string): Promise<CourierTrackingResult | null> {
    if (!this.isConfigured()) return null;

    const token = await this.getAccessToken();
    if (!token) return null;

    const res = await this.fetchImpl(
      `${this.cfg.apiUrl}/api/v1/parcels?parcelId=${encodeURIComponent(waybillNumber)}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      }
    );

    if (!res.ok) {
      log("error", "courier.boxnow.http_error", { status: res.status, waybillNumber });
      return null;
    }

    const json = (await res.json()) as { data?: BoxNowParcelResponse[] } | BoxNowParcelResponse;
    const parcel = Array.isArray((json as { data?: BoxNowParcelResponse[] }).data)
      ? (json as { data: BoxNowParcelResponse[] }).data[0]
      : (json as BoxNowParcelResponse);

    if (!parcel || !parcel.id) return null;
    return this.normalizeParcel(parcel);
  }

  parseWebhookPayload(payload: unknown): CourierTrackingResult | null {
    if (!payload || typeof payload !== "object") return null;
    const p = payload as Record<string, unknown>;
    const parcelId = String(p.parcelId ?? p.id ?? "").trim();
    if (!parcelId) return null;

    const state = typeof p.state === "string" ? p.state : typeof p.eventType === "string" ? p.eventType : "";
    const occurredAt = typeof p.createTime === "string" ? new Date(p.createTime) : new Date();
    const status = mapBoxNowState(state);

    const events: NormalizedCourierEvent[] = [
      {
        eventCode: state || null,
        status,
        description: state || null,
        location: typeof p.locationName === "string" ? p.locationName : null,
        occurredAt: Number.isNaN(occurredAt.getTime()) ? new Date() : occurredAt,
        rawPayload: payload,
      },
    ];

    return {
      courier: "boxnow",
      courierDisplayName: this.displayName,
      waybillNumber: parcelId,
      currentStatus: status,
      rawStatus: state || null,
      statusDescription: state || null,
      expectedDeliveryDate:
        typeof p.estimatedDeliveryTime === "string" ? p.estimatedDeliveryTime.slice(0, 10) : null,
      pickupLocation: typeof p.locationName === "string" ? p.locationName : null,
      pickupInstructions:
        status === "ready_for_collection"
          ? "Пратката е поставена в автомат на BOX NOW. Използвайте ПИН кода от BOX NOW за отваряне на клетката."
          : null,
      handedOverAt: status === "handed_over" ? events[0].occurredAt : null,
      readyForCollectionAt: status === "ready_for_collection" ? events[0].occurredAt : null,
      collectedAt: status === "collected" ? events[0].occurredAt : null,
      events,
    };
  }

  private normalizeParcel(parcel: BoxNowParcelResponse): CourierTrackingResult {
    const rawEvents = Array.isArray(parcel.events) ? parcel.events : [];
    const events: NormalizedCourierEvent[] = [];

    let handedOverAt: Date | null = null;
    let readyForCollectionAt: Date | null = null;
    let collectedAt: Date | null = null;

    for (const ev of rawEvents) {
      const occurredAt = ev.createTime ? new Date(ev.createTime) : new Date();
      if (Number.isNaN(occurredAt.getTime())) continue;
      const status = mapBoxNowState(ev.type);

      events.push({
        eventCode: ev.type ?? null,
        status,
        description: ev.type ?? null,
        location: ev.locationDisplayName ?? null,
        occurredAt,
        rawPayload: ev,
      });

      if (status === "handed_over" && !handedOverAt) handedOverAt = occurredAt;
      if (status === "ready_for_collection" && !readyForCollectionAt) readyForCollectionAt = occurredAt;
      if ((status === "collected" || status === "delivered") && !collectedAt) collectedAt = occurredAt;
    }

    events.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
    const currentStatus = mapBoxNowState(parcel.state) !== "unknown"
      ? mapBoxNowState(parcel.state)
      : events[events.length - 1]?.status ?? "created";

    const pickupLocation =
      parcel.destination?.name || parcel.destination?.addressLine1 || null;

    return {
      courier: "boxnow",
      courierDisplayName: this.displayName,
      waybillNumber: parcel.id || "",
      currentStatus,
      rawStatus: parcel.state ?? null,
      statusDescription: parcel.state ?? null,
      expectedDeliveryDate: parcel.estimatedDeliveryTime
        ? parcel.estimatedDeliveryTime.slice(0, 10)
        : null,
      pickupLocation,
      pickupInstructions:
        currentStatus === "ready_for_collection"
          ? "Пратката е в автомат на BOX NOW. Въведете ПИН кода, получен от BOX NOW, за да я вземете."
          : null,
      handedOverAt,
      readyForCollectionAt,
      collectedAt,
      events,
    };
  }
}
