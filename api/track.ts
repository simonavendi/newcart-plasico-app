import type { ServerResponse } from "node:http";
import { loadConfig } from "../src/config.js";
import { getStore } from "../src/db/index.js";
import { ApiRequest, getClientIp, getQueryParam, sendJson } from "../src/http/utils.js";
import { log } from "../src/logger.js";
import { TrackingService } from "../src/services/tracking-service.js";

export default async function handler(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method !== "GET") {
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  try {
    const cfg = loadConfig();
    const store = getStore(cfg);
    const tracking = new TrackingService(store, cfg);

    const token = getQueryParam(req, "token") || "";
    const clientIp = getClientIp(req);
    const result = await tracking.lookupPublicTracking(token, clientIp);

    if (result.status === "rate_limited") {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((result.resetAt.getTime() - Date.now()) / 1000))));
      sendJson(res, 429, { error: "Твърде много заявки. Моля, опитайте отново след малко." });
      return;
    }

    if (result.status === "not_found") {
      // Generic 404 — never disclose whether token is invalid, expired, or revoked
      sendJson(res, 404, { error: "Линкът за проследяване е невалиден или изтекъл." });
      return;
    }

    sendJson(res, 200, { tracking: result.view });
  } catch (err) {
    log("error", "api.track.error", { error: err instanceof Error ? err.message : String(err) });
    sendJson(res, 500, { error: "Възникна временна грешка. Моля, опитайте отново." });
  }
}
