// Central configuration, resolved once at boot.
//
// Guiding rule: every development convenience must FAIL CLOSED. Anything that
// weakens authentication has to be opted into explicitly and is force-disabled
// when NODE_ENV=production, so that a deploy which forgets an environment
// variable is safe rather than wide open.

import { join, resolve } from 'node:path';

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }

  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function parseInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseList(value) {
  return String(value || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function normalizeOrigin(value) {
  try {
    return new URL(value).origin;
  } catch {
    return '';
  }
}

const nodeEnv = (process.env.NODE_ENV || 'development').trim().toLowerCase();
const isProduction = nodeEnv === 'production';

// Opt-in only, and never available in production regardless of what is set.
const debugEndpointsRequested = parseBoolean(process.env.ENABLE_DEBUG_ENDPOINTS, false);
const smsConsoleFallbackRequested = parseBoolean(process.env.TWILIO_ALLOW_CONSOLE_FALLBACK, false);

const dataDir = resolve(process.env.DATA_DIR || process.cwd());

export const config = {
  nodeEnv,
  isProduction,

  port: parseInteger(process.env.PORT, 8001),
  // Bind loopback by default so an unconfigured process is not exposed; set
  // HOST=0.0.0.0 when running inside a container.
  host: (process.env.HOST || '127.0.0.1').trim(),
  // Only honour X-Forwarded-For when a trusted proxy sets it, otherwise a
  // client could spoof its address and bypass per-IP rate limits.
  trustProxy: parseBoolean(process.env.TRUST_PROXY, false),

  // Public origin of the deployed site, used to decide cookie flags.
  publicOrigin: normalizeOrigin(process.env.PUBLIC_ORIGIN || ''),

  // Empty means same-origin only: no CORS headers are emitted at all.
  allowedOrigins: parseList(process.env.ALLOWED_ORIGINS).map(normalizeOrigin).filter(Boolean),

  dataDir,
  dbFile: join(dataDir, process.env.DB_FILE || 'yalla-chess.db'),
  // How the WAL is checkpointed when the database closes. TRUNCATE leaves one
  // self-contained file behind. PASSIVE leaves the WAL in place, which is what
  // a replicator such as Litestream needs so it can ship the final frames.
  dbCloseCheckpoint: (process.env.DB_CLOSE_CHECKPOINT || 'truncate').trim().toLowerCase() === 'passive' ? 'PASSIVE' : 'TRUNCATE',

  sessionTtlMs: parseInteger(process.env.SESSION_TTL_DAYS, 180) * 24 * 60 * 60 * 1000,
  otpTtlMs: parseInteger(process.env.OTP_TTL_MINUTES, 10) * 60 * 1000,
  otpMaxAttempts: parseInteger(process.env.OTP_MAX_ATTEMPTS, 5),

  // Requests allowed per window, per key. Login is deliberately tight because
  // each accepted request spends money on an SMS.
  rateLimits: {
    loginPerPhone: { limit: parseInteger(process.env.RATE_LIMIT_LOGIN_PER_PHONE, 5), windowMs: 15 * 60 * 1000 },
    loginPerIp: { limit: parseInteger(process.env.RATE_LIMIT_LOGIN_PER_IP, 20), windowMs: 15 * 60 * 1000 },
    verifyPerIp: { limit: parseInteger(process.env.RATE_LIMIT_VERIFY_PER_IP, 30), windowMs: 15 * 60 * 1000 },
    contactPerIp: { limit: parseInteger(process.env.RATE_LIMIT_CONTACT_PER_IP, 5), windowMs: 60 * 60 * 1000 },
    // The bot at /chat. Families on one mobile network can share an address,
    // so these are loose; intakeAI caps what OpenAI can cost in a day,
    // and past it the bot goes on with its fixed questions.
    intakeStartPerIp: { limit: parseInteger(process.env.RATE_LIMIT_INTAKE_START_PER_IP, 20), windowMs: 60 * 60 * 1000 },
    intakePerIp: { limit: parseInteger(process.env.RATE_LIMIT_INTAKE_PER_IP, 200), windowMs: 60 * 60 * 1000 },
    intakeAI: { limit: parseInteger(process.env.RATE_LIMIT_INTAKE_AI_PER_DAY, 3000), windowMs: 24 * 60 * 60 * 1000 },
    writePerSession: { limit: parseInteger(process.env.RATE_LIMIT_WRITE_PER_SESSION, 240), windowMs: 60 * 1000 }
  },

  enableDebugEndpoints: debugEndpointsRequested && !isProduction,
  smsConsoleFallback: smsConsoleFallbackRequested && !isProduction,

  contactNotifyTo: (process.env.CONTACT_NOTIFY_TO || '').trim(),

  // The nightly backup email (lib/backup.mjs): who gets it, and from which
  // hour of the evening, Israel time, it goes out. No address means no email.
  backupEmailTo: (process.env.BACKUP_EMAIL_TO || '').trim(),
  backupEmailHour: Math.min(parseInteger(process.env.BACKUP_EMAIL_HOUR, 21), 23),

  // Creates a single teacher account on first boot, so a fresh production
  // database is reachable without shipping demo users.
  bootstrapTeacherPhone: (process.env.BOOTSTRAP_TEACHER_PHONE || '').trim(),

  logLevel: (process.env.LOG_LEVEL || 'info').trim().toLowerCase()
};

export function hasTwilioCredentials() {
  const apiKeySid = (process.env.TWILIO_API_KEY_SID || '').trim();
  const apiKeySecret = (process.env.TWILIO_API_KEY_SECRET || '').trim();
  const accountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  const serviceSid = (process.env.TWILIO_VERIFY_SERVICE_SID || '').trim();

  return Boolean(serviceSid && ((apiKeySid && apiKeySecret) || (accountSid && authToken)));
}

// Refuse to boot a production process that cannot actually authenticate
// anyone, instead of discovering it at the first login attempt.
export function validateConfig() {
  const problems = [];
  const warnings = [];

  if (config.isProduction) {
    if (!hasTwilioCredentials()) {
      problems.push('TWILIO_VERIFY_SERVICE_SID plus either TWILIO_API_KEY_SID/SECRET or TWILIO_ACCOUNT_SID/AUTH_TOKEN are required in production.');
    }

    if (!config.publicOrigin) {
      problems.push('PUBLIC_ORIGIN must be set in production (for example https://yalla-chess.com) so session cookies can be marked Secure.');
    } else if (!config.publicOrigin.startsWith('https://')) {
      problems.push(`PUBLIC_ORIGIN must be an https:// URL in production, got ${config.publicOrigin}.`);
    }

    if (!config.contactNotifyTo) {
      warnings.push('CONTACT_NOTIFY_TO is not set; contact requests will be stored but not emailed.');
    }

    if (config.backupEmailTo && !((process.env.RESEND_API_KEY || '').trim() && (process.env.RESEND_FROM || '').trim())) {
      warnings.push('BACKUP_EMAIL_TO is set but RESEND_API_KEY / RESEND_FROM are not; the nightly backup will not be emailed.');
    }

    if (!config.bootstrapTeacherPhone) {
      warnings.push('BOOTSTRAP_TEACHER_PHONE is not set; if the database is empty nobody will be able to sign in.');
    }

    if (debugEndpointsRequested) {
      warnings.push('ENABLE_DEBUG_ENDPOINTS was set but is ignored in production.');
    }

    if (smsConsoleFallbackRequested) {
      warnings.push('TWILIO_ALLOW_CONSOLE_FALLBACK was set but is ignored in production.');
    }
  } else if (!hasTwilioCredentials() && !config.smsConsoleFallback) {
    warnings.push('No Twilio credentials and no console fallback: logins will fail. Set TWILIO_ALLOW_CONSOLE_FALLBACK=true for local development.');
  }

  return { problems, warnings };
}
