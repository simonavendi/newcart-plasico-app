import type { ServerResponse } from "node:http";
import { loadConfig } from "../../src/config.js";
import { createAdminSessionToken, timingSafeEqualString } from "../../src/crypto.js";
import {
  ApiRequest,
  buildAdminSessionCookie,
  buildClearAdminSessionCookie,
  readJsonBody,
  requireAdminSession,
  sendJson,
} from "../../src/http/utils.js";

export default async function handler(req: ApiRequest, res: ServerResponse): Promise<void> {
  const cfg = loadConfig();

  if (req.method === "GET") {
    const authenticated = requireAdminSession(req, cfg.adminSessionSecret);
    sendJson(res, 200, { authenticated });
    return;
  }

  if (req.method === "POST") {
    const { data } = await readJsonBody<{ action?: string; password?: string }>(req);
    if (data?.action === "logout") {
      res.setHeader("Set-Cookie", buildClearAdminSessionCookie());
      sendJson(res, 200, { ok: true, authenticated: false });
      return;
    }

    if (!cfg.adminPassword || !cfg.adminSessionSecret) {
      sendJson(res, 503, { error: "Admin authentication is not configured (ADMIN_PASSWORD / ADMIN_SESSION_SECRET)" });
      return;
    }

    const password = typeof data?.password === "string" ? data.password : "";
    if (!password || !timingSafeEqualString(password, cfg.adminPassword)) {
      sendJson(res, 401, { error: "Невалидна парола." });
      return;
    }

    const token = createAdminSessionToken(cfg.adminSessionSecret);
    res.setHeader("Set-Cookie", buildAdminSessionCookie(token));
    sendJson(res, 200, { ok: true, authenticated: true });
    return;
  }

  sendJson(res, 405, { error: "Method not allowed" });
}
