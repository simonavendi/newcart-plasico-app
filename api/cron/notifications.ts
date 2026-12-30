import type { ServerResponse } from "node:http";
import { HttpBulkGateClient } from "../../src/bulkgate/client.js";
import { loadConfig } from "../../src/config.js";
import { createDefaultCourierRegistry } from "../../src/couriers/registry.js";
import { timingSafeEqualString } from "../../src/crypto.js";
import { getStore } from "../../src/db/index.js";
import { ApiRequest, sendJson } from "../../src/http/utils.js";
import { log } from "../../src/logger.js";
import { NotificationCronService } from "../../src/services/cron-service.js";
import { NotificationService } from "../../src/services/notification-service.js";
import { TrackingService } from "../../src/services/tracking-service.js";

export default async function handler(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method !== "GET" && req.method !== "POST") {
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  const cfg = loadConfig();
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

  if (!cfg.cronSecret || !timingSafeEqualString(token, cfg.cronSecret)) {
    sendJson(res, 401, { error: "Unauthorized cron invocation" });
    return;
  }

  try {
    const store = getStore(cfg);
    const tracking = new TrackingService(store, cfg);
    const bulkgate = new HttpBulkGateClient(cfg.bulkgate);
    const notifications = new NotificationService(store, bulkgate, tracking, cfg);
    const couriers = createDefaultCourierRegistry(cfg);
    const cron = new NotificationCronService(store, couriers, notifications);

    const result = await cron.run();
    sendJson(res, 200, { ok: true, ...result });
  } catch (err) {
    log("error", "api.cron.notifications.error", { error: err instanceof Error ? err.message : String(err) });
    sendJson(res, 500, { error: "Cron execution failed" });
  }
}
