import type { ServerResponse } from "node:http";
import { HttpBulkGateClient, parseBulkGateDeliveryReport } from "../../src/bulkgate/client.js";
import { loadConfig } from "../../src/config.js";
import { timingSafeEqualString } from "../../src/crypto.js";
import { getStore } from "../../src/db/index.js";
import { ApiRequest, getQueryParam, readJsonBody, sendJson } from "../../src/http/utils.js";
import { log } from "../../src/logger.js";
import { NotificationService } from "../../src/services/notification-service.js";
import { TrackingService } from "../../src/services/tracking-service.js";

export default async function handler(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method !== "GET" && req.method !== "POST") {
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  const cfg = loadConfig();
  const providedSecret =
    getQueryParam(req, "secret") ||
    (req.headers["x-bulkgate-webhook-secret"] as string | undefined) ||
    "";

  if (!cfg.bulkgate.webhookSecret || !timingSafeEqualString(providedSecret, cfg.bulkgate.webhookSecret)) {
    sendJson(res, 401, { error: "Unauthorized webhook request" });
    return;
  }

  try {
    const store = getStore(cfg);
    const tracking = new TrackingService(store, cfg);
    const bulkgate = new HttpBulkGateClient(cfg.bulkgate);
    const notifications = new NotificationService(store, bulkgate, tracking, cfg);

    const payloads: Array<{ raw: string; obj: Record<string, unknown> }> = [];

    if (req.method === "GET") {
      const url = new URL(req.url || "/", "https://localhost");
      const obj: Record<string, unknown> = {};
      for (const [k, v] of url.searchParams.entries()) {
        if (k !== "secret") obj[k] = v;
      }
      payloads.push({ raw: url.search, obj });
    } else {
      const { raw, data } = await readJsonBody<unknown>(req);
      if (Array.isArray(data)) {
        for (const item of data) {
          if (item && typeof item === "object") {
            payloads.push({ raw: JSON.stringify(item), obj: item as Record<string, unknown> });
          }
        }
      } else if (data && typeof data === "object") {
        payloads.push({ raw, obj: data as Record<string, unknown> });
      }
    }

    let processed = 0;
    let replays = 0;
    let ignored = 0;

    for (const item of payloads) {
      const report = parseBulkGateDeliveryReport(item.obj);
      if (!report) {
        ignored += 1;
        continue;
      }
      const outcome = await notifications.handleBulkGateDeliveryReport(report, item.raw);
      if (outcome.replay) replays += 1;
      else if (outcome.processed) processed += 1;
      else ignored += 1;
    }

    sendJson(res, 200, { ok: true, processed, replays, ignored });
  } catch (err) {
    log("error", "api.webhooks.bulkgate.error", { error: err instanceof Error ? err.message : String(err) });
    sendJson(res, 500, { error: "Internal server error" });
  }
}
