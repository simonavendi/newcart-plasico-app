import { AppConfig } from "../config.js";
import { PostgresOrderNotificationStore } from "./postgres-store.js";
import { OrderNotificationStore } from "./types.js";

let cachedStore: OrderNotificationStore | null = null;

export function getStore(cfg: AppConfig): OrderNotificationStore {
  if (cachedStore) return cachedStore;
  if (!cfg.databaseUrl) {
    throw new Error("DATABASE_URL environment variable is not configured.");
  }
  cachedStore = new PostgresOrderNotificationStore(cfg.databaseUrl);
  return cachedStore;
}
