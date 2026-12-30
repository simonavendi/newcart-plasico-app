import type { ServerResponse } from "node:http";
import { loadConfig } from "../../src/config.js";
import { getStore } from "../../src/db/index.js";
import { ApiRequest, readJsonBody, requireAdminSession, sendJson } from "../../src/http/utils.js";
import { log } from "../../src/logger.js";
import { NotificationType } from "../../src/types.js";

const VALID_TYPES = new Set<NotificationType>(["order_confirmed", "shipment_dispatched", "pickup_reminder"]);

export default async function handler(req: ApiRequest, res: ServerResponse): Promise<void> {
  const cfg = loadConfig();
  if (!requireAdminSession(req, cfg.adminSessionSecret)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return;
  }

  try {
    const store = getStore(cfg);

    if (req.method === "GET") {
      const templates = await store.listTemplates();
      sendJson(res, 200, { templates });
      return;
    }

    if (req.method === "PUT") {
      const { data } = await readJsonBody<{
        notification_type?: NotificationType;
        name?: string;
        body?: string;
        viber_enabled?: boolean;
        sms_fallback_enabled?: boolean;
        active?: boolean;
      }>(req);

      if (!data?.notification_type || !VALID_TYPES.has(data.notification_type)) {
        sendJson(res, 400, { error: "Invalid notification_type" });
        return;
      }
      if (data.body !== undefined && !data.body.trim()) {
        sendJson(res, 400, { error: "Template body cannot be empty" });
        return;
      }

      const updated = await store.updateTemplate(data.notification_type, {
        name: data.name?.trim(),
        body: data.body?.trim(),
        viber_enabled: data.viber_enabled,
        sms_fallback_enabled: data.sms_fallback_enabled,
        active: data.active,
      });
      sendJson(res, 200, { ok: true, template: updated });
      return;
    }

    sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    log("error", "api.admin.templates.error", { error: err instanceof Error ? err.message : String(err) });
    sendJson(res, 500, { error: "Internal server error" });
  }
}
