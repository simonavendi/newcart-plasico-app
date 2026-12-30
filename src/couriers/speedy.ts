import { AppConfig } from "../config.js";
import { log } from "../logger.js";
import { NormalizedShipmentStatus } from "../types.js";
import { CourierAdapter, CourierTrackingResult, NormalizedCourierEvent } from "./types.js";

interface SpeedyOperation {
  dateTime?: string;
  operationCode?: number;
  description?: string;
  comment?: string;
  place?: string;
}

interface SpeedyTrackResponse {
  parcels?: Array<{
    id?: string;
    operations?: SpeedyOperation[];
    error?: { message?: string };
  }>;
  error?: { message?: string };
}

/**
 * Maps documented Speedy REST API v1 operation codes & descriptions to normalized statuses.
 * Reference: https://api.speedy.bg/v1/track
 * Common Speedy operation codes:
 * -14 = Delivered
 * 148 = Ready for pickup at Speedy office / Automats (APS)
 * 124 = Loaded / accepted at office / handover from sender
 * 128 = In transit / hub processing
 * 111 = Out for delivery with courier
 * 112 = Returned to sender
 * 117 = Cancelled
 */
export function mapSpeedyOperation(op: SpeedyOperation): NormalizedShipmentStatus {
  const code = op.operationCode;
  const desc = (op.description || "").toLowerCase();

  if (code === -14 || desc.includes("доставена") || desc.includes("delivered")) {
    return "collected";
  }
  if (
    code === 148 ||
    desc.includes("очаква получател") ||
    desc.includes("готов за взимане") ||
    desc.includes("ready for pickup") ||
    desc.includes("available for pickup") ||
    desc.includes("в офис за получаване") ||
    desc.includes("автомат")
  ) {
    return "ready_for_collection";
  }
  if (code === 111 || desc.includes("разнос") || desc.includes("out for delivery")) {
    return "out_for_delivery";
  }
  if (
    code === 124 ||
    code === 121 ||
    desc.includes("приета от подател") ||
    desc.includes("взета от адрес") ||
    desc.includes("picked up") ||
    desc.includes("handover")
  ) {
    return "handed_over";
  }
  if (code === 128 || code === 125 || desc.includes("транзит") || desc.includes("в склад") || desc.includes("transit")) {
    return "in_transit";
  }
  if (code === 112 || desc.includes("върната") || desc.includes("returned")) {
    return "returned";
  }
  if (code === 117 || desc.includes("анулирана") || desc.includes("cancelled")) {
    return "cancelled";
  }
  if (desc.includes("създадена") || desc.includes("created")) {
    return "created";
  }
  return "unknown";
}

export class SpeedyCourierAdapter implements CourierAdapter {
  readonly code = "speedy" as const;
  readonly displayName = "Спиди";
  readonly supportsWebhooks = false;

  private readonly cfg: AppConfig["couriers"]["speedy"];
  private readonly fetchImpl: typeof fetch;

  constructor(cfg: AppConfig["couriers"]["speedy"], fetchImpl: typeof fetch = fetch) {
    this.cfg = cfg;
    this.fetchImpl = fetchImpl;
  }

  isConfigured(): boolean {
    return Boolean(this.cfg.username && this.cfg.password);
  }

  async trackShipment(waybillNumber: string): Promise<CourierTrackingResult | null> {
    if (!this.isConfigured()) return null;

    const res = await this.fetchImpl(`${this.cfg.apiUrl}/track`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        userName: this.cfg.username,
        password: this.cfg.password,
        language: "BG",
        parcels: [{ id: waybillNumber }],
      }),
    });

    if (!res.ok) {
      log("error", "courier.speedy.http_error", { status: res.status, waybillNumber });
      return null;
    }

    const data = (await res.json()) as SpeedyTrackResponse;
    const parcel = data.parcels?.[0];
    if (!parcel || parcel.error) {
      log("warn", "courier.speedy.parcel_error", {
        waybillNumber,
        error: parcel?.error?.message ?? data.error?.message ?? "No parcel found",
      });
      return null;
    }

    const ops = Array.isArray(parcel.operations) ? parcel.operations : [];
    const events: NormalizedCourierEvent[] = [];
    let handedOverAt: Date | null = null;
    let readyForCollectionAt: Date | null = null;
    let collectedAt: Date | null = null;
    let pickupLocation: string | null = null;

    for (const op of ops) {
      const occurredAt = op.dateTime ? new Date(op.dateTime) : new Date();
      if (Number.isNaN(occurredAt.getTime())) continue;
      const status = mapSpeedyOperation(op);

      events.push({
        eventCode: op.operationCode !== undefined ? String(op.operationCode) : null,
        status,
        description: op.description || op.comment || null,
        location: op.place || null,
        occurredAt,
        rawPayload: op,
      });

      if (status === "handed_over" && !handedOverAt) handedOverAt = occurredAt;
      if (status === "ready_for_collection") {
        if (!readyForCollectionAt) readyForCollectionAt = occurredAt;
        if (op.place) pickupLocation = op.place;
      }
      if ((status === "collected" || status === "delivered") && !collectedAt) {
        collectedAt = occurredAt;
      }
    }

    events.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
    const latest = events[events.length - 1];

    return {
      courier: "speedy",
      courierDisplayName: this.displayName,
      waybillNumber,
      currentStatus: latest?.status ?? "created",
      rawStatus: latest?.eventCode ?? null,
      statusDescription: latest?.description ?? null,
      expectedDeliveryDate: null, // Speedy /track does not return a guaranteed ETA; never fabricate
      pickupLocation,
      pickupInstructions: readyForCollectionAt
        ? "Пратката Ви очаква за получаване в посочения офис/автомат на Спиди."
        : null,
      handedOverAt,
      readyForCollectionAt,
      collectedAt,
      events,
    };
  }
}
