export interface AppConfig {
  appBaseUrl: string;
  trackingUrlPath: string;
  databaseUrl: string;
  adminPassword: string;
  adminSessionSecret: string;
  intakeHmacSecret: string;
  cronSecret: string;
  bulkgate: {
    endpoint: string;
    applicationId: string;
    applicationToken: string;
    viberSender: string;
    viberExpirationSeconds: number;
    smsSenderId: string;
    smsSenderValue: string;
    defaultCountry: string;
    webhookSecret: string;
    dryRun: boolean;
  };
  couriers: {
    speedy: { apiUrl: string; username: string; password: string };
    econt: { apiUrl: string; username: string; password: string };
    boxnow: { apiUrl: string; clientId: string; clientSecret: string; webhookSecret: string };
    webhookSecret: string;
  };
  defaultTokenExpiryDays: number;
  trackRateLimitMaxRequests: number;
  trackRateLimitWindowSeconds: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const baseUrl = (env.APP_BASE_URL || "https://newcart-plasico-app.vercel.app").replace(/\/+$/, "");
  const trackingPath = (env.TRACKING_URL_PATH || "/orderdetails").startsWith("/")
    ? (env.TRACKING_URL_PATH || "/orderdetails").replace(/\/+$/, "")
    : "/" + (env.TRACKING_URL_PATH || "orderdetails").replace(/\/+$/, "");

  return {
    appBaseUrl: baseUrl,
    trackingUrlPath: trackingPath,
    databaseUrl: env.DATABASE_URL || "",
    adminPassword: env.ADMIN_PASSWORD || "",
    adminSessionSecret: env.ADMIN_SESSION_SECRET || "",
    intakeHmacSecret: env.INTAKE_HMAC_SECRET || "",
    cronSecret: env.CRON_SECRET || "",
    bulkgate: {
      endpoint: "https://portal.bulkgate.com/api/2.0/advanced/transactional",
      applicationId: env.BULKGATE_APPLICATION_ID || "",
      applicationToken: env.BULKGATE_APPLICATION_TOKEN || "",
      viberSender: env.BULKGATE_VIBER_SENDER || "Plasico",
      viberExpirationSeconds: parseIntOrDefault(env.BULKGATE_VIBER_EXPIRATION_SECONDS, 3600),
      smsSenderId: env.BULKGATE_SMS_SENDER_ID || "gText",
      smsSenderValue: env.BULKGATE_SMS_SENDER_VALUE || "Plasico",
      defaultCountry: (env.BULKGATE_DEFAULT_COUNTRY || "bg").toLowerCase(),
      webhookSecret: env.BULKGATE_WEBHOOK_SECRET || "",
      dryRun: env.BULKGATE_DRY_RUN === "true",
    },
    couriers: {
      speedy: {
        apiUrl: (env.SPEEDY_API_URL || "https://api.speedy.bg/v1").replace(/\/+$/, ""),
        username: env.SPEEDY_USERNAME || "",
        password: env.SPEEDY_PASSWORD || "",
      },
      econt: {
        apiUrl: (env.ECONT_API_URL || "https://ee.econt.com/services").replace(/\/+$/, ""),
        username: env.ECONT_USERNAME || "",
        password: env.ECONT_PASSWORD || "",
      },
      boxnow: {
        apiUrl: (env.BOXNOW_API_URL || "https://api-production.boxnow.bg").replace(/\/+$/, ""),
        clientId: env.BOXNOW_CLIENT_ID || "",
        clientSecret: env.BOXNOW_CLIENT_SECRET || "",
        webhookSecret: env.BOXNOW_WEBHOOK_SECRET || "",
      },
      webhookSecret: env.COURIER_WEBHOOK_SECRET || "",
    },
    defaultTokenExpiryDays: parseIntOrDefault(env.DEFAULT_TOKEN_EXPIRY_DAYS, 60),
    trackRateLimitMaxRequests: parseIntOrDefault(env.TRACK_RATE_LIMIT_MAX_REQUESTS, 60),
    trackRateLimitWindowSeconds: parseIntOrDefault(env.TRACK_RATE_LIMIT_WINDOW_SECONDS, 60),
  };
}

function parseIntOrDefault(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
