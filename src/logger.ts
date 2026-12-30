export type LogLevel = "info" | "warn" | "error";

const SENSITIVE_KEYS = new Set([
  "password",
  "token",
  "secret",
  "application_token",
  "authorization",
  "cookie",
  "customer_phone",
  "phone",
  "number",
  "to",
  "email",
  "customer_email",
  "raw_token",
]);

export function maskPhone(phone: string): string {
  const digits = phone.replace(/[^\d+]/g, "");
  if (digits.length <= 4) return "***";
  const prefix = digits.slice(0, digits.startsWith("+") ? 4 : 3);
  const suffix = digits.slice(-2);
  return `${prefix}*****${suffix}`;
}

export function sanitizeLogValue(value: unknown, key?: string): unknown {
  if (key && SENSITIVE_KEYS.has(key.toLowerCase())) {
    if (typeof value === "string" && (key.toLowerCase().includes("phone") || key === "number" || key === "to")) {
      return maskPhone(value);
    }
    return "[REDACTED]";
  }
  if (typeof value === "string") {
    // Mask any Bulgarian or international phone numbers embedded in free-text error strings
    return value.replace(/(?:\+?359|0)8[7-9]\d{7}/g, (m) => maskPhone(m));
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeLogValue(v, k);
    }
    return out;
  }
  return value;
}

export function log(level: LogLevel, event: string, meta?: Record<string, unknown>): void {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...(meta ? (sanitizeLogValue(meta) as Record<string, unknown>) : {}),
  };
  const line = JSON.stringify(entry);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}
