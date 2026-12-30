import crypto from "node:crypto";

/**
 * Generates a cryptographically secure 256-bit random tracking token (base64url, 43 chars).
 */
export function generateTrackingToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

/**
 * Computes hex SHA-256 hash of a raw tracking token or arbitrary payload.
 */
export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * Validates that a candidate tracking token has the expected base64url 256-bit format.
 */
export function isValidTokenFormat(token: string): boolean {
  return /^[A-Za-z0-9_-]{32,128}$/.test(token);
}

/**
 * Computes HMAC-SHA256 hex digest.
 */
export function hmacSha256Hex(secret: string, payload: string): string {
  return crypto.createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

/**
 * Constant-time string comparison (hashes both sides with SHA-256 first to avoid length leaks).
 */
export function timingSafeEqualString(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Verifies an HMAC-SHA256 signed server-to-server request with timestamp freshness window.
 * Signed message format: "<timestamp>.<rawBody>"
 */
export function verifySignedRequest(params: {
  secret: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  rawBody: string;
  nowMs?: number;
  maxSkewSeconds?: number;
}): { ok: boolean; reason?: string } {
  const { secret, timestampHeader, signatureHeader, rawBody } = params;
  const nowMs = params.nowMs ?? Date.now();
  const maxSkewSeconds = params.maxSkewSeconds ?? 300;

  if (!secret) return { ok: false, reason: "Signing secret not configured" };
  if (!timestampHeader || !signatureHeader) {
    return { ok: false, reason: "Missing signature or timestamp header" };
  }

  const tsSeconds = Number.parseInt(timestampHeader, 10);
  if (!Number.isFinite(tsSeconds)) {
    return { ok: false, reason: "Invalid timestamp header" };
  }

  const skew = Math.abs(Math.floor(nowMs / 1000) - tsSeconds);
  if (skew > maxSkewSeconds) {
    return { ok: false, reason: "Request timestamp outside allowed window" };
  }

  const normalizedSig = signatureHeader.replace(/^sha256=/i, "").trim().toLowerCase();
  const expected = hmacSha256Hex(secret, `${timestampHeader}.${rawBody}`);
  if (!timingSafeEqualString(normalizedSig, expected)) {
    return { ok: false, reason: "Invalid HMAC signature" };
  }

  return { ok: true };
}

export const ADMIN_SESSION_COOKIE = "plasico_admin_session";

export interface AdminSessionPayload {
  sub: "admin";
  iat: number;
  exp: number;
}

export function createAdminSessionToken(secret: string, ttlSeconds = 12 * 3600, nowMs = Date.now()): string {
  const iat = Math.floor(nowMs / 1000);
  const payload: AdminSessionPayload = {
    sub: "admin",
    iat,
    exp: iat + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = hmacSha256Hex(secret, encoded);
  return `${encoded}.${sig}`;
}

export function verifyAdminSessionToken(
  token: string | undefined,
  secret: string,
  nowMs = Date.now()
): AdminSessionPayload | null {
  if (!token || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expected = hmacSha256Hex(secret, encoded);
  if (!timingSafeEqualString(sig, expected)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as AdminSessionPayload;
    if (parsed.sub !== "admin" || typeof parsed.exp !== "number") return null;
    if (Math.floor(nowMs / 1000) >= parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}
