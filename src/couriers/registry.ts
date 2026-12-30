import { AppConfig } from "../config.js";
import { CourierCode } from "../types.js";
import { BoxNowCourierAdapter } from "./boxnow.js";
import { EcontCourierAdapter } from "./econt.js";
import { SpeedyCourierAdapter } from "./speedy.js";
import { CourierAdapter } from "./types.js";

export class CourierRegistry {
  private readonly adapters = new Map<CourierCode, CourierAdapter>();

  constructor(adapters: CourierAdapter[]) {
    for (const adapter of adapters) {
      this.adapters.set(adapter.code, adapter);
    }
  }

  get(code: CourierCode): CourierAdapter | undefined {
    return this.adapters.get(code);
  }

  listConfigured(): CourierAdapter[] {
    return Array.from(this.adapters.values()).filter((a) => a.isConfigured());
  }

  listAll(): Array<{ code: CourierCode; displayName: string; configured: boolean; supportsWebhooks: boolean }> {
    return Array.from(this.adapters.values()).map((a) => ({
      code: a.code,
      displayName: a.displayName,
      configured: a.isConfigured(),
      supportsWebhooks: a.supportsWebhooks,
    }));
  }
}

export function createDefaultCourierRegistry(cfg: AppConfig, fetchImpl: typeof fetch = fetch): CourierRegistry {
  return new CourierRegistry([
    new SpeedyCourierAdapter(cfg.couriers.speedy, fetchImpl),
    new EcontCourierAdapter(cfg.couriers.econt, fetchImpl),
    new BoxNowCourierAdapter(cfg.couriers.boxnow, fetchImpl),
  ]);
}
