import { AppConfig } from "../config.js";
import { log } from "../logger.js";
import { NormalizedShipmentStatus } from "../types.js";
import { CourierAdapter, CourierTrackingResult, NormalizedCourierEvent } from "./types.js";

interface EcontTrackingEvent {
  time?: number; // epoch ms
  destinationType?: string;
  destinationDetails?: string;
  officeName?: string;
  cityName?: string;
}

interface EcontShipmentStatusItem {
  status?: {
    shipmentNumber?: string;
    shortDeliveryStatus?: string;
    shortDeliveryStatusEn?: string;
    expectedDeliveryDate?: number; // epoch ms
    deliveryTime?: number; // epoch ms
    receiverOfficeName?: string;
    trackingEvents?: EcontTrackingEvent[];
  };
  error?: { message?: string };
}

interface EcontResponse {
  shipmentStatuses?: EcontShipmentStatusItem[];
}

export function mapEcontEventType(destinationType?: string, details?: string): NormalizedShipmentStatus {
  const dt = (destinationType || "").toLowerCase();
  const det = (details || "").toLowerCase();

  if (dt === "client" || det.includes("доставена") || det.includes("delivered") || det.includes("получена")) {
    return "collected";
  }
  if (
    dt === "office" ||
    dt === "econtomat" ||
    det.includes("в офис") ||
    det.includes("еконтомат") ||
    det.includes("очаква получател") ||
    det.includes("ready for pickup")
  ) {
    return "ready_for_collection";
  }
  if (dt === "courier" || det.includes("при куриер") || det.includes("разнос")) {
    return "out_for_delivery";
  }
  if (dt === "hub" || dt === "line" || det.includes("разпределителен") || det.includes("транзит")) {
    return "in_transit";
  }
  if (dt === "accepted" || det.includes("приета") || det.includes("предадена")) {
    return "handed_over";
  }
  if (dt === "return" || det.includes("върната")) {
    return "returned";
  }
  return "unknown";
}

function formatEpochDate(epochMs?: number): string | null {
  if (!epochMs || !Number.isFinite(epochMs)) return null;
  const d = new Date(epochMs);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

export class EcontCourierAdapter implements CourierAdapter {
  readonly code = "econt" as const;
  readonly displayName = "Еконт";
  readonly supportsWebhooks = false;

  private readonly cfg: AppConfig["couriers"]["econt"];
  private readonly fetchImpl: typeof fetch;

  constructor(cfg: AppConfig["couriers"]["econt"], fetchImpl: typeof fetch = fetch) {
    this.cfg = cfg;
    this.fetchImpl = fetchImpl;
  }

  isConfigured(): boolean {
    return Boolean(this.cfg.username && this.cfg.password);
  }

  async trackShipment(waybillNumber: string): Promise<CourierTrackingResult | null> {
    if (!this.isConfigured()) return null;

    const auth = Buffer.from(`${this.cfg.username}:${this.cfg.password}`, "utf8").toString("base64");
    const res = await this.fetchImpl(
      `${this.cfg.apiUrl}/Shipments/ShipmentService.getShipmentStatuses.json`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Basic ${auth}`,
        },
        body: JSON.stringify({
          shipmentNumbers: [waybillNumber],
        }),
      }
    );

    if (!res.ok) {
      log("error", "courier.econt.http_error", { status: res.status, waybillNumber });
      return null;
    }

    const data = (await res.json()) as EcontResponse;
    const item = data.shipmentStatuses?.[0];
    if (!item || item.error || !item.status) {
      log("warn", "courier.econt.parcel_error", {
        waybillNumber,
        error: item?.error?.message ?? "No status found",
      });
      return null;
    }

    const st = item.status;
    const rawEvents = Array.isArray(st.trackingEvents) ? st.trackingEvents : [];
    const events: NormalizedCourierEvent[] = [];

    let handedOverAt: Date | null = null;
    let readyForCollectionAt: Date | null = null;
    let collectedAt: Date | null = st.deliveryTime ? new Date(st.deliveryTime) : null;
    let pickupLocation: string | null = st.receiverOfficeName ?? null;

    for (const ev of rawEvents) {
      const occurredAt = ev.time ? new Date(ev.time) : new Date();
      if (Number.isNaN(occurredAt.getTime())) continue;
      const status = mapEcontEventType(ev.destinationType, ev.destinationDetails);

      events.push({
        eventCode: ev.destinationType ?? null,
        status,
        description: ev.destinationDetails ?? null,
        location: ev.officeName || ev.cityName || null,
        occurredAt,
        rawPayload: ev,
      });

      if (status === "handed_over" && !handedOverAt) handedOverAt = occurredAt;
      if (status === "ready_for_collection") {
        if (!readyForCollectionAt) readyForCollectionAt = occurredAt;
        if (ev.officeName) pickupLocation = ev.officeName;
      }
      if ((status === "collected" || status === "delivered") && !collectedAt) {
        collectedAt = occurredAt;
      }
    }

    events.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
    const latest = events[events.length - 1];
    const currentStatus: NormalizedShipmentStatus = collectedAt
      ? "collected"
      : latest?.status ?? "created";

    return {
      courier: "econt",
      courierDisplayName: this.displayName,
      waybillNumber,
      currentStatus,
      rawStatus: st.shortDeliveryStatus ?? latest?.eventCode ?? null,
      statusDescription: st.shortDeliveryStatus ?? latest?.description ?? null,
      expectedDeliveryDate: formatEpochDate(st.expectedDeliveryDate),
      pickupLocation,
      pickupInstructions: readyForCollectionAt
        ? "Пратката Ви очаква в посочения офис/Еконтомат на Еконт."
        : null,
      handedOverAt: handedOverAt ?? (events.length > 0 ? events[0].occurredAt : null),
      readyForCollectionAt,
      collectedAt,
      events,
    };
  }
}
