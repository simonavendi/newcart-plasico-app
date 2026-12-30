import { AppConfig } from "../config.js";
import { log, maskPhone } from "../logger.js";
import { DeliveredChannel, NotificationStatus } from "../types.js";

export interface BulkGateSendParams {
  phoneNumber: string;
  text: string;
  tag: string;
  viberEnabled: boolean;
  smsFallbackEnabled: boolean;
  country?: string;
}

export interface BulkGateSendResult {
  ok: boolean;
  messageId: string | null;
  channel: "viber" | "sms" | "viber_sms_cascade";
  initialStatus: NotificationStatus;
  rawStatus: string | null;
  errorMessage: string | null;
  retryable: boolean;
  attempts: number;
}

export interface BulkGateDeliveryReport {
  messageId: string;
  statusCode: number;
  status: NotificationStatus;
  channel: DeliveredChannel | null;
  deliveredAt: Date | null;
  tag: string | null;
  rawStatus: string;
}

export interface BulkGateClient {
  sendTransactional(params: BulkGateSendParams): Promise<BulkGateSendResult>;
}

/**
 * Normalizes a Bulgarian or international phone number to E.164 digits without "+" (e.g. 359888123456).
 */
export function normalizePhoneNumber(phone: string, defaultCountry = "bg"): string {
  const cleaned = phone.trim().replace(/[\s()\-\.]/g, "");
  if (cleaned.startsWith("+")) {
    return cleaned.slice(1).replace(/\D/g, "");
  }
  if (cleaned.startsWith("00")) {
    return cleaned.slice(2).replace(/\D/g, "");
  }
  const digits = cleaned.replace(/\D/g, "");
  if (defaultCountry.toLowerCase() === "bg" && digits.startsWith("0") && digits.length === 10) {
    return "359" + digits.slice(1);
  }
  return digits;
}

/**
 * Maps BulkGate numeric delivery report status codes to our normalized NotificationStatus.
 * Standard BulkGate HTTP API delivery status codes:
 *  1 = delivered
 *  2 = unavailable / undelivered (expired/unreachable)
 *  3 = accepted / sent to operator
 *  4 = scheduled
 *  5 = error / failed
 *  6 = expired
 *  7 = rejected / blacklisted / invalid
 *  8 = read (Viber/RCS)
 *  9 = clicked (Viber/RCS)
 * 10 = sent
 */
export function mapBulkGateStatusCode(code: number): NotificationStatus {
  switch (code) {
    case 1:
    case 8:
    case 9:
      return "delivered";
    case 3:
    case 10:
      return "sent";
    case 4:
      return "queued";
    case 6:
      return "expired";
    case 2:
    case 5:
    case 7:
    default:
      return "failed";
  }
}

/**
 * Parses BulkGate's "YYMMDDHHMM;YYMMDDHHMM" delivery date string (CET) into a Date if valid.
 */
export function parseBulkGateDate(dateParam: string | undefined | null): Date | null {
  if (!dateParam) return null;
  const parts = dateParam.split(";");
  const deliveredPart = parts[1] || parts[0];
  if (!deliveredPart || !/^\d{10}$/.test(deliveredPart)) return null;

  const yy = Number.parseInt(deliveredPart.slice(0, 2), 10);
  const mm = Number.parseInt(deliveredPart.slice(2, 4), 10);
  const dd = Number.parseInt(deliveredPart.slice(4, 6), 10);
  const hh = Number.parseInt(deliveredPart.slice(6, 8), 10);
  const min = Number.parseInt(deliveredPart.slice(8, 10), 10);

  // BulkGate documents CET (UTC+1) for webhook date field
  const utcMs = Date.UTC(2000 + yy, mm - 1, dd, hh - 1, min, 0);
  const parsed = new Date(utcMs);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Parses a single BulkGate delivery report from query params or JSON body object.
 */
export function parseBulkGateDeliveryReport(input: Record<string, unknown>): BulkGateDeliveryReport | null {
  const messageId = String(input.smsID ?? input.message_id ?? input.id ?? "").trim();
  const statusRaw = input.status;
  if (!messageId || statusRaw === undefined || statusRaw === null || statusRaw === "") {
    return null;
  }

  let status: NotificationStatus;
  let statusCode = -1;

  if (typeof statusRaw === "number" || /^\d+$/.test(String(statusRaw))) {
    statusCode = Number.parseInt(String(statusRaw), 10);
    status = mapBulkGateStatusCode(statusCode);
  } else {
    const s = String(statusRaw).toLowerCase();
    if (s === "delivered" || s === "read" || s === "seen") status = "delivered";
    else if (s === "sent" || s === "accepted") status = "sent";
    else if (s === "scheduled" || s === "pending") status = "queued";
    else if (s === "expired") status = "expired";
    else status = "failed";
  }

  const rawChannel = String(input.channel ?? "").toLowerCase();
  const channel: DeliveredChannel | null =
    rawChannel === "viber" ? "viber" : rawChannel === "sms" ? "sms" : null;

  const deliveredAt =
    status === "delivered"
      ? parseBulkGateDate(typeof input.date === "string" ? input.date : null) ?? new Date()
      : null;

  return {
    messageId,
    statusCode,
    status,
    channel,
    deliveredAt,
    tag: input.tag ? String(input.tag) : null,
    rawStatus: String(statusRaw),
  };
}

export class HttpBulkGateClient implements BulkGateClient {
  private readonly cfg: AppConfig["bulkgate"];
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;

  constructor(
    cfg: AppConfig["bulkgate"],
    options?: {
      fetchImpl?: typeof fetch;
      maxRetries?: number;
      baseBackoffMs?: number;
    }
  ) {
    this.cfg = cfg;
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.maxRetries = options?.maxRetries ?? 3;
    this.baseBackoffMs = options?.baseBackoffMs ?? 400;
  }

  async sendTransactional(params: BulkGateSendParams): Promise<BulkGateSendResult> {
    const normalizedNumber = normalizePhoneNumber(params.phoneNumber, params.country ?? this.cfg.defaultCountry);
    const channelObj: Record<string, unknown> = {};

    if (params.viberEnabled) {
      channelObj.viber = {
        sender: this.cfg.viberSender,
        expiration: this.cfg.viberExpirationSeconds,
      };
    }
    if (params.smsFallbackEnabled || !params.viberEnabled) {
      channelObj.sms = {
        sender_id: this.cfg.smsSenderId,
        sender_id_value: this.cfg.smsSenderValue,
        unicode: true,
      };
    }

    const channelMode: "viber" | "sms" | "viber_sms_cascade" =
      params.viberEnabled && params.smsFallbackEnabled
        ? "viber_sms_cascade"
        : params.viberEnabled
          ? "viber"
          : "sms";

    if (this.cfg.dryRun) {
      const fakeId = `dryrun-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      log("info", "bulkgate.dry_run_send", {
        tag: params.tag,
        phone: maskPhone(normalizedNumber),
        channel: channelMode,
        messageId: fakeId,
      });
      return {
        ok: true,
        messageId: fakeId,
        channel: channelMode,
        initialStatus: "sent",
        rawStatus: "dry_run",
        errorMessage: null,
        retryable: false,
        attempts: 1,
      };
    }

    if (!this.cfg.applicationId || !this.cfg.applicationToken) {
      return {
        ok: false,
        messageId: null,
        channel: channelMode,
        initialStatus: "failed",
        rawStatus: null,
        errorMessage: "BulkGate credentials are not configured (BULKGATE_APPLICATION_ID / BULKGATE_APPLICATION_TOKEN)",
        retryable: false,
        attempts: 0,
      };
    }

    const appIdNumeric = Number.parseInt(this.cfg.applicationId, 10);
    const payload = {
      application_id: Number.isFinite(appIdNumeric) ? appIdNumeric : this.cfg.applicationId,
      application_token: this.cfg.applicationToken,
      number: normalizedNumber,
      text: params.text,
      country: params.country ?? this.cfg.defaultCountry,
      duplicates_check: "on",
      tag: params.tag,
      channel: channelObj,
    };

    let attempts = 0;
    let lastError = "Unknown BulkGate error";
    let retryable = false;

    while (attempts < this.maxRetries) {
      attempts += 1;
      try {
        const res = await this.fetchImpl(this.cfg.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(payload),
        });

        const textBody = await res.text();
        let json: Record<string, unknown> | null = null;
        try {
          json = textBody ? (JSON.parse(textBody) as Record<string, unknown>) : null;
        } catch {
          json = null;
        }

        if (res.status >= 500 || res.status === 429) {
          retryable = true;
          lastError = `BulkGate HTTP ${res.status}: ${json?.error ?? "transient error"}`;
          log("warn", "bulkgate.transient_error", {
            tag: params.tag,
            phone: maskPhone(normalizedNumber),
            status: res.status,
            attempt: attempts,
          });
          if (attempts < this.maxRetries) {
            await sleep(this.baseBackoffMs * Math.pow(2, attempts - 1));
            continue;
          }
          break;
        }

        if (!res.ok) {
          retryable = false;
          const errType = String(json?.type ?? "http_error");
          const errMsg = String(json?.error ?? `HTTP ${res.status}`);
          lastError = `${errType}: ${errMsg}`;
          log("error", "bulkgate.api_error", {
            tag: params.tag,
            phone: maskPhone(normalizedNumber),
            status: res.status,
            errorType: errType,
          });
          break;
        }

        const data = (json?.data ?? {}) as {
          response?: Array<{
            status?: string;
            message_id?: string;
            channel?: string;
          }>;
        };
        const first = Array.isArray(data.response) ? data.response[0] : undefined;
        const rawStatus = first?.status ?? "accepted";
        const messageId = first?.message_id ?? null;

        if (
          rawStatus === "error" ||
          rawStatus === "invalid_number" ||
          rawStatus === "invalid_sender" ||
          rawStatus === "blacklisted"
        ) {
          return {
            ok: false,
            messageId,
            channel: channelMode,
            initialStatus: "failed",
            rawStatus,
            errorMessage: `BulkGate rejected message with status: ${rawStatus}`,
            retryable: false,
            attempts,
          };
        }

        const initialStatus: NotificationStatus =
          rawStatus === "scheduled" ? "queued" : "sent";

        log("info", "bulkgate.sent", {
          tag: params.tag,
          phone: maskPhone(normalizedNumber),
          channel: first?.channel ?? channelMode,
          messageId,
          rawStatus,
        });

        return {
          ok: true,
          messageId,
          channel: channelMode,
          initialStatus,
          rawStatus,
          errorMessage: null,
          retryable: false,
          attempts,
        };
      } catch (err) {
        retryable = true;
        lastError = err instanceof Error ? err.message : "Network error calling BulkGate";
        log("warn", "bulkgate.network_error", {
          tag: params.tag,
          phone: maskPhone(normalizedNumber),
          attempt: attempts,
          error: lastError,
        });
        if (attempts < this.maxRetries) {
          await sleep(this.baseBackoffMs * Math.pow(2, attempts - 1));
          continue;
        }
      }
    }

    return {
      ok: false,
      messageId: null,
      channel: channelMode,
      initialStatus: "failed",
      rawStatus: null,
      errorMessage: lastError,
      retryable,
      attempts,
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
