import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config({ quiet: true } as Parameters<typeof dotenv.config>[0]);

/** Meta runs this app's calls on v27.0 even when an older version is requested. */
export const DEFAULT_META_GRAPH_API_VERSION = 'v27.0';

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  API_PREFIX: z
    .string()
    .trim()
    .min(1)
    .refine((val) => val.startsWith('/'), 'API_PREFIX must start with /')
    .default('/api/v1'),
  CORS_ORIGINS: z
    .string()
    .trim()
    .default('http://localhost:3000')
    .transform((val) =>
      val
        .split(',')
        .map((origin) => origin.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    )
    .refine((origins) => origins.length > 0, 'CORS_ORIGINS must include at least one origin'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().trim().min(1).optional(),
  REDIS_URL: z.string().trim().min(1).optional(),
  JWT_ACCESS_SECRET: z.string().trim().min(32).optional(),
  JWT_REFRESH_SECRET: z.string().trim().min(32).optional(),
  JWT_ACCESS_EXPIRES_IN: z.string().trim().min(1).default('15m'),
  JWT_REFRESH_EXPIRES_IN: z.string().trim().min(1).default('7d'),
  JWT_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  WALLET_WEBHOOK_SECRET: z.string().trim().min(16).optional(),
  // Hold the price on send and debit on delivery, instead of debiting on send.
  WALLET_HOLDS_ENABLED: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .default('false')
    .transform((val) => val === true || val === 'true'),
  // Days of notice before a price change starts.
  RATE_CARD_NOTICE_DAYS: z.coerce.number().int().min(0).max(90).default(15),
  // Off until the client asks for it: an expired subscription then blocks nothing.
  SUBSCRIPTION_ENFORCEMENT_ENABLED: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .default('false')
    .transform((val) => val === true || val === 'true'),
  WALLET_HOLD_EXPIRY_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  // Lowest low-balance alert level a workspace may set, per wallet currency. 0: no minimum.
  LOW_BALANCE_MIN_INR: z.coerce.number().min(0).default(100),
  LOW_BALANCE_MIN_USD: z.coerce.number().min(0).default(0),
  LOW_BALANCE_MIN_GBP: z.coerce.number().min(0).default(0),
  LOW_BALANCE_MIN_EUR: z.coerce.number().min(0).default(0),
  // Platform alerts over WhatsApp: off until the sender and the event's approved template are set.
  PLATFORM_WHATSAPP_PHONE_NUMBER_ID: z.string().trim().optional(),
  PLATFORM_WHATSAPP_ACCESS_TOKEN: z.string().trim().optional(),
  WHATSAPP_TEMPLATE_LOW_BALANCE: z.string().trim().optional(),
  WHATSAPP_TEMPLATE_PAYMENT_SUCCESS: z.string().trim().optional(),
  WHATSAPP_TEMPLATE_PAYMENT_FAILED: z.string().trim().optional(),
  WHATSAPP_TEMPLATE_LANGUAGE: z.string().trim().min(2).default('en'),
  // Email is off until SMTP_HOST and SMTP_FROM are both set.
  SMTP_HOST: z.string().trim().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_USER: z.string().trim().min(1).optional(),
  SMTP_PASS: z.string().min(1).optional(),
  SMTP_FROM: z.string().trim().min(3).optional(),
  TELEGRAM_WEBHOOK_SECRET: z.string().trim().min(16).optional(),
  ENCRYPTION_KEY: z.string().trim().min(32).optional(),
  INBOUND_SIGNATURE_TOLERANCE_SEC: z.coerce.number().int().min(30).max(3600).default(300),
  APP_PUBLIC_URL: z.string().trim().url().default('http://localhost:4000'),
  META_GRAPH_API_VERSION: z.string().trim().min(2).default(DEFAULT_META_GRAPH_API_VERSION),
  META_APP_ID: z.string().trim().min(4).optional(),
  META_APP_SECRET: z.string().trim().min(16).optional(),
  META_WEBHOOK_VERIFY_TOKEN: z.string().trim().min(8).optional(),
  META_EMBEDDED_SIGNUP_CONFIG_ID: z.string().trim().min(4).optional(),
  META_OAUTH_REDIRECT_URI: z.string().trim().url().optional(),
  GOOGLE_CLIENT_ID: z.string().trim().min(6).optional(),
  GOOGLE_CLIENT_SECRET: z.string().trim().min(6).optional(),
  GOOGLE_REDIRECT_URI: z.string().trim().url().optional(),
  GOOGLE_ADS_REDIRECT_URI: z.string().trim().url().optional(),
  // Meta ad account OAuth. Separate from META_OAUTH_REDIRECT_URI, which the Page login uses.
  META_ADS_REDIRECT_URI: z.string().trim().url().optional(),
  // Frontend page that receives the ad OAuth result. Defaults to <first CORS origin>/ads-connect.
  ADS_CONNECT_RETURN_URL: z.string().trim().url().optional(),
  // How old an ad click may be to get credit for a conversion. Meta documents no limit.
  CAPI_CLICK_MAX_AGE_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  // Pasting a Meta token by hand. Turn off once Meta approves the app.
  ADS_TOKEN_PASTE_ENABLED: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .default('true')
    .transform((value) => value === true || value === 'true'),
  GOOGLE_OAUTH_SUCCESS_REDIRECT_URL: z.string().trim().url().optional(),
  OPENAI_API_KEY: z.string().trim().min(10).optional(),
  OPENAI_MODEL: z.string().trim().min(2).default('gpt-4o-mini'),
  OPENAI_FALLBACK_MODEL: z.string().trim().min(2).default('gpt-6-luna'),
  RAZORPAY_KEY_ID: z.string().trim().min(6).optional(),
  RAZORPAY_KEY_SECRET: z.string().trim().min(8).optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().trim().min(8).optional(),
  GOOGLE_PLACES_API_KEY: z.string().trim().min(10).optional(),
  GOOGLE_SCRAPER_URL: z.string().trim().url().optional(),
  GOOGLE_SCRAPER_MAX_TIME_SEC: z.coerce.number().int().min(30).max(600).default(180),
});

export type AppEnv = z.infer<typeof envSchema>;

export interface AuthSecrets {
  accessSecret: string;
  refreshSecret: string;
}

export function getAuthSecrets(env: AppEnv = getEnv()): AuthSecrets {
  if (!env.JWT_ACCESS_SECRET || !env.JWT_REFRESH_SECRET) {
    throw new Error('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET (min 32 chars each) must be configured.');
  }
  return {
    accessSecret: env.JWT_ACCESS_SECRET,
    refreshSecret: env.JWT_REFRESH_SECRET,
  };
}

function normalizeRawEnv(rawEnv: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const normalized: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (typeof value === 'string' && value.trim() === '') {
      continue;
    }
    normalized[key] = value;
  }
  return normalized;
}

export function parseEnv(rawEnv: NodeJS.ProcessEnv): AppEnv {
  const result = envSchema.safeParse(normalizeRawEnv(rawEnv));
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    console.error(`Environment validation failed: ${details}`);
    throw result.error;
  }
  return result.data;
}

let cachedEnv: AppEnv | null = null;

export function getEnv(): AppEnv {
  if (!cachedEnv) {
    cachedEnv = parseEnv(process.env);
  }
  return cachedEnv;
}
