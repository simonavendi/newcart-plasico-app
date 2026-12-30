import type { ServerResponse } from "node:http";
import { loadConfig } from "../../src/config.js";
import { createDefaultCourierRegistry } from "../../src/couriers/registry.js";
import { getStore } from "../../src/db/index.js";
import { ApiRequest, readJsonBody, requireAdminSession, sendJson } from "../../src/http/utils.js";
import { log } from "../../src/logger.js";

const ALLOWED_SETTING_KEYS = new Set([
  "token_expiry_days",
  "token_auto_extend_days",
  "pickup_reminder_business_days",
]);

export default async function handler(req: ApiRequest, res: ServerResponse): Promise<void> {
  const cfg = loadConfig();
  if (!requireAdminSession(req, cfg.adminSessionSecret)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return;
  }

  try {
    const store = getStore(cfg);

    if (req.method === "GET") {
      const [settings, jobRuns] = await Promise.all([
        store.listSettings(),
        store.listRecentJobRuns(20),
      ]);
      const couriers = createDefaultCourierRegistry(cfg).listAll();
      sendJson(res, 200, {
        settings,
        jobRuns,
        couriers,
        bulkgateConfigured: Boolean(cfg.bulkgate.applicationId && cfg.bulkgate.applicationToken),
        bulkgateDryRun: cfg.bulkgate.dryRun,
      });
      return;
    }

    if (req.method === "PUT") {
      const { data } = await readJsonBody<{ key?: string; value?: string }>(req);
      if (!data?.key || !ALLOWED_SETTING_KEYS.has(data.key)) {
        sendJson(res, 400, { error: "Unsupported setting key" });
        return;
      }
      const num = Number.parseInt(String(data.value ?? ""), 10);
      if (!Number.isFinite(num) || num < 1 || num > 365) {
        sendJson(res, 400, { error: "Value must be an integer between 1 and 365" });
        return;
      }
      const updated = await store.setSetting(data.key, String(num));
      sendJson(res, 200, { ok: true, setting: updated });
      return;
    }

    sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    log("error", "api.admin.settings.error", { error: err instanceof Error ? err.message : String(err) });
    sendJson(res, 500, { error: "Internal server error" });
  }
}
