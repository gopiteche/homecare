import 'dotenv/config';
import { z } from 'zod';

/**
 * All environment-specific values come from process.env.
 * The process refuses to start in staging/production if a secret is missing
 * or still set to a development placeholder.
 */
const bool = (def) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined ? def : ['1', 'true', 'yes'].includes(v.toLowerCase())));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().default(4000),
  MONGODB_URI: z.string().default('mongodb://127.0.0.1:27017/homecare_dev'),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  // Express "trust proxy": a hop count (e.g. 1) or a comma-separated list of trusted
  // proxy addresses/subnets (e.g. "loopback, linklocal, uniquelocal" behind Docker proxies).
  // Shared secret the website's server sends as "x-site-key" so its server-side page reads are not
  // counted against the per-IP API rate limit (all visitors share the website server's IP).
  WEBSITE_SERVER_KEY: z.string().min(24).optional().or(z.literal('').transform(() => undefined)),
  TRUST_PROXY: z
    .string()
    .default('0')
    .transform((v) => (/^\s*\d+\s*$/.test(v) ? Number(v) : v.split(',').map((s) => s.trim()).filter(Boolean))),

  JWT_ACCESS_SECRET: z.string().min(32).default('dev-only-access-secret-change-me-0123456789'),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_ISSUER: z.string().default('homecare-api'),
  JWT_AUDIENCE: z.string().default('homecare-clients'),
  REFRESH_TTL_DAYS: z.coerce.number().default(30),
  REFRESH_IDLE_DAYS: z.coerce.number().default(7),

  OTP_LOGIN_REQUIRED: bool(false),
  OTP_TTL_SECONDS: z.coerce.number().default(300),
  OTP_MAX_ATTEMPTS: z.coerce.number().default(5),
  OTP_RESEND_COOLDOWN_SECONDS: z.coerce.number().default(60),
  OTP_HMAC_SECRET: z.string().min(32).default('dev-only-otp-hmac-secret-change-me-0123456'),

  LOGIN_MAX_FAILURES: z.coerce.number().default(5),
  LOGIN_LOCK_MINUTES: z.coerce.number().default(15),

  STUN_URLS: z.string().default('stun:stun.l.google.com:19302'),
  TURN_URLS: z.string().default(''),
  TURN_STATIC_AUTH_SECRET: z.string().default(''),
  TURN_CREDENTIAL_TTL_SECONDS: z.coerce.number().default(3600),

  CONSULT_RING_TIMEOUT_SECONDS: z.coerce.number().default(60),
  CONSULT_MAX_ESCALATIONS: z.coerce.number().default(3),
  CALL_RECONNECT_GRACE_SECONDS: z.coerce.number().default(45),

  UPLOAD_DIR: z.string().default('./uploads'),
  UPLOAD_MAX_MB: z.coerce.number().default(15),
  RECORDING_MAX_MB: z.coerce.number().default(150),
  CLINIC_TIMEZONE: z.string().default('Asia/Kolkata'), // appointment slots and reminders use this zone
  // 32-byte key, base64 (openssl rand -base64 32). Uploaded files are AES-256-GCM encrypted with it.
  FILE_ENCRYPTION_KEY: z.string().default(''),
  // Encrypted database backups (mongodump). The key is 32 bytes, base64; keep a copy OFF the server,
  // or the backups cannot be opened. BACKUP_DIR should be copied off the server too (see docs).
  BACKUP_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  BACKUP_DIR: z.string().default('./backups'),
  BACKUP_ENCRYPTION_KEY: z.string().default(''),
  BACKUP_KEEP_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  BACKUP_HOUR_IST: z.coerce.number().int().min(0).max(23).default(2),
  MONGODUMP_PATH: z.string().default('mongodump'),
  MONGORESTORE_PATH: z.string().default('mongorestore'),
  // Restore tests go to this server (default: the same server, database "<name>_restore_test").
  RESTORE_TEST_URI: z.string().default(''),

  // One-time code delivery. SMS: none | twilio | msg91 | webhook.  Email: none | sendgrid | webhook.
  OTP_SMS_PROVIDER: z.enum(['none', 'twilio', 'msg91', 'webhook']).default('none'),
  OTP_EMAIL_PROVIDER: z.enum(['none', 'sendgrid', 'webhook']).default('none'),
  TWILIO_ACCOUNT_SID: z.string().default(''),
  TWILIO_AUTH_TOKEN: z.string().default(''),
  TWILIO_FROM: z.string().default(''),
  MSG91_AUTH_KEY: z.string().default(''),
  MSG91_TEMPLATE_ID: z.string().default(''),
  SENDGRID_API_KEY: z.string().default(''),
  OTP_EMAIL_FROM: z.string().default(''),
  OTP_WEBHOOK_URL: z.string().default(''),
  OTP_WEBHOOK_SECRET: z.string().default(''),

  // Public website (CareNest) customer messages. SMS: none | twilio | webhook. Email: none | sendgrid | webhook.
  // WhatsApp: none | webhook (deliver through your WhatsApp Business provider). Texts never include medical details.
  WEBSITE_SMS_PROVIDER: z.enum(['none', 'twilio', 'webhook']).default('none'),
  WEBSITE_EMAIL_PROVIDER: z.enum(['none', 'sendgrid', 'webhook']).default('none'),
  WEBSITE_WHATSAPP_PROVIDER: z.enum(['none', 'webhook']).default('none'),
  WEBSITE_EMAIL_FROM: z.string().default(''),
  MESSAGE_WEBHOOK_URL: z.string().default(''),
  MESSAGE_WEBHOOK_SECRET: z.string().default(''),
  PUBLIC_SITE_URL: z.string().default('http://localhost:3000'),
  ADMIN_PORTAL_URL: z.string().default('http://localhost:5173'),
  PUBLIC_MEDIA_MAX_MB: z.coerce.number().default(3),
  TESTIMONIAL_VIDEO_MAX_MB: z.coerce.number().default(80),
  // Online payments for website bookings: none | razorpay | test (test = simulated checkout, development only)
  PAYMENT_PROVIDER: z.enum(['none', 'razorpay', 'test']).default('none'),
  RAZORPAY_KEY_ID: z.string().default(''),
  RAZORPAY_KEY_SECRET: z.string().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().default(''),
  // Family account sessions on the website (signed with JWT_ACCESS_SECRET)
  FAMILY_SESSION_HOURS: z.coerce.number().min(1).max(168).default(12),

  FIREBASE_SERVICE_ACCOUNT_JSON: z.string().default(''),
  LOG_LEVEL: z.string().default('info'),
  EXPOSE_DEV_OTP: bool(false),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
export const isProd = ['staging', 'production'].includes(env.NODE_ENV);
export const isTest = env.NODE_ENV === 'test';

if (isProd) {
  const problems = [];
  if (env.JWT_ACCESS_SECRET.startsWith('dev-only')) problems.push('JWT_ACCESS_SECRET');
  if (env.OTP_HMAC_SECRET.startsWith('dev-only')) problems.push('OTP_HMAC_SECRET');
  if (!env.TURN_URLS) problems.push('TURN_URLS (a TURN server is required outside development)');
  if (!env.TURN_STATIC_AUTH_SECRET) problems.push('TURN_STATIC_AUTH_SECRET');
  if (env.EXPOSE_DEV_OTP) problems.push('EXPOSE_DEV_OTP must be false');
  if (!env.FILE_ENCRYPTION_KEY) problems.push('FILE_ENCRYPTION_KEY');
  if (env.BACKUP_ENABLED && Buffer.from(env.BACKUP_ENCRYPTION_KEY, 'base64').length !== 32) problems.push('BACKUP_ENCRYPTION_KEY (32 bytes, base64) when BACKUP_ENABLED=true');
  if (env.OTP_SMS_PROVIDER === 'none' && env.OTP_EMAIL_PROVIDER === 'none') problems.push('OTP_SMS_PROVIDER or OTP_EMAIL_PROVIDER (codes cannot be delivered)');
  if (env.PAYMENT_PROVIDER === 'test') problems.push('PAYMENT_PROVIDER=test (simulated payments) is for development only');
  if (env.PAYMENT_PROVIDER === 'razorpay' && !(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET && env.RAZORPAY_WEBHOOK_SECRET)) problems.push('RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET');
  if (problems.length) {
    console.error(`Refusing to start in ${env.NODE_ENV}: fix ${problems.join(', ')}`);
    process.exit(1);
  }
  if (!env.WEBSITE_SERVER_KEY) {
    console.warn('WEBSITE_SERVER_KEY is not set: the public website\'s page reads will share one per-IP rate limit and may be throttled under load (see docs/website/DEPLOYMENT.md).');
  }
}

export const corsOrigins = env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean);
