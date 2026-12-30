import { CourierCode, NormalizedShipmentStatus } from "../types.js";

export interface NormalizedCourierEvent {
  eventCode: string | null;
  status: NormalizedShipmentStatus;
  description: string | null;
  location: string | null;
  occurredAt: Date;
  rawPayload: unknown;
}

export interface CourierTrackingResult {
  courier: CourierCode;
  courierDisplayName: string;
  waybillNumber: string;
  currentStatus: NormalizedShipmentStatus;
  rawStatus: string | null;
  statusDescription: string | null;
  expectedDeliveryDate: string | null; // YYYY-MM-DD or null (never fabricated)
  pickupLocation: string | null;
  pickupInstructions: string | null;
  handedOverAt: Date | null;
  readyForCollectionAt: Date | null;
  collectedAt: Date | null;
  events: NormalizedCourierEvent[];
}

export interface CourierAdapter {
  readonly code: CourierCode;
  readonly displayName: string;
  readonly supportsWebhooks: boolean;
  isConfigured(): boolean;
  trackShipment(waybillNumber: string): Promise<CourierTrackingResult | null>;
  parseWebhookPayload?(payload: unknown): CourierTrackingResult | null;
}

export const COURIER_DISPLAY_NAMES: Record<CourierCode, string> = {
  speedy: "Спиди",
  econt: "Еконт",
  boxnow: "BOX NOW",
  transpress: "Транспрес",
  other: "Куриер",
};
