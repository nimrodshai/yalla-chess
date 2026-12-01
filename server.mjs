import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { randomBytes, randomInt } from 'node:crypto';

import { config, hasTwilioCredentials, validateConfig } from './lib/config.mjs';
import {
  buildClearedSessionCookie,
  buildSessionCookie,
  checkRateLimit,
  getClientIp,
  getCorsHeaders,
  getSecurityHeaders,
  isForbiddenCrossSiteWrite,
  pruneRateLimits,
  refundRateLimit
} from './lib/security.mjs';
import { logError, logInfo, logWarn } from './lib/log.mjs';
import {
  closeDatabase,
  deleteExpiredSessions,
  deleteSession,
  deleteSessionsForUser,
  getMeta,
  getSession,
  getUserRole,
  insertSession,
  listContactRequests,
  listGroups,
  listUsers,
  openDatabase,
  replaceContactRequests,
  replaceGroups,
  replaceUsers,
  seedIfEmpty,
  setMeta,
  updateSession
} from './lib/db.mjs';
import { withWriteLock } from './lib/mutex.mjs';
import { isBusinessStoreEmpty, openBusinessStore, teachers as teacherRecords } from './lib/business-db.mjs';
import { applyPaymeSaleState, fetchPaymeSaleState, findPaymeSaleByPaymeId, forgetGroup, getSettings, groupHasStudents, groupIdsOf, handleBusinessRequest, HttpError, migrateStudentPrices, openGroupRequests, paymeSalesToCheck, requestGroupPlace, teacherForPhone, teacherGroupIds } from './lib/business.mjs';
import { familyStudents, handleFamilyTournaments, publicSignup, publicTournament } from './lib/tournaments.mjs';
import { seedBusinessDemo } from './lib/business-seed.mjs';
import { answerInbound, recordDeliveryStatus, runAutoMessages } from './lib/auto-messages.mjs';
import { getWhatsAppConfig, isValidTwilioSignature } from './lib/whatsapp.mjs';
import { forgetWaiting, runLessonSummaries } from './lib/lesson-summaries.mjs';
import { runBackupEmail } from './lib/backup.mjs';
import * as businessStore from './lib/business-db.mjs';

const ROOT = process.cwd();
const PORT = config.port;
const USERS_FILE = join(ROOT, 'auth-users.json');
const GROUPS_FILE = join(ROOT, 'groups.json');
const CONTACT_REQUESTS_FILE = join(ROOT, 'contact-requests.json');
const CONTACT_NOTIFY_TO = config.contactNotifyTo;
const SESSION_COOKIE = 'yalla_session';
const SESSION_TTL_MS = config.sessionTtlMs;
const OTP_TTL_MS = config.otpTtlMs;
const OTP_MAX_ATTEMPTS = config.otpMaxAttempts;
// Sessions live in SQLite so they survive a restart; OTP challenges stay in
// memory because they expire in minutes and holding codes at rest is worse
// than making someone request a new one after a deploy.
const otpChallenges = new Map();

// Development-only seed data. Production seeds from BOOTSTRAP_TEACHER_PHONE
// instead, so these placeholders never reach a real database. Keep real names,
// emails and phone numbers out of here: this file is committed. The demo
// business data adds a teacher who signs in with +972500000005
// (lib/business-seed.mjs).
const DEFAULT_USERS = [
  { role: 'admin', username: 'admin@yalla-chess.test', phone: '+972500000001' },
  { role: 'admin', username: 'teacher@yalla-chess.test', phone: '+972500000002' },
  { role: 'admin', username: 'coach@yalla-chess.test', phone: '+972500000003' },
  { role: 'student', username: 'student@yalla-chess.test', phone: '+972500000004' }
];

const DEFAULT_GROUPS = [
  {
    id: 'rookies',
    title: { en: 'Rookies', he: 'מתחילים' },
    members: ['+972500000004'],
    schedule: {
      weekday: 1,
      startTime: '17:00',
      durationMinutes: 60,
      timezone: 'Asia/Jerusalem'
    },
    zoomLink: '',
    updatedAt: '',
    updatedBy: ''
  },
  {
    id: 'tactics',
    title: { en: 'Tactics Lab', he: 'מעבדת טקטיקה' },
    members: ['+972500000003'],
    schedule: {
      weekday: 3,
      startTime: '18:30',
      durationMinutes: 60,
      timezone: 'Asia/Jerusalem'
    },
    zoomLink: '',
    updatedAt: '',
    updatedBy: ''
  },
  {
    id: 'champions',
    title: { en: 'Champions', he: 'אלופים' },
    members: [],
    schedule: {
      weekday: 4,
      startTime: '19:15',
      durationMinutes: 75,
      timezone: 'Asia/Jerusalem'
    },
    zoomLink: '',
    updatedAt: '',
    updatedBy: ''
  }
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.mp4': 'video/mp4',
  '.ico': 'image/x-icon'
};

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(text);
}

function parseCookies(cookieHeader = '') {
  return cookieHeader.split(';').reduce((acc, pair) => {
    const index = pair.indexOf('=');
    if (index === -1) return acc;
    const key = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    if (key) acc[key] = decodeURIComponent(value);
    return acc;
  }, {});
}

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }

  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function getMailConfig() {
  const apiKey = (process.env.RESEND_API_KEY || process.env.EMAIL_API_KEY || '').trim();
  const from = (process.env.RESEND_FROM || process.env.EMAIL_FROM || '').trim();
  const allowConsoleFallback = parseBoolean(
    process.env.EMAIL_ALLOW_CONSOLE_FALLBACK ?? process.env.OTP_ALLOW_CONSOLE_FALLBACK,
    false
  );
  const userAgent = (process.env.RESEND_USER_AGENT || 'Yalla-Chess/1.0').trim();
  // Tests point this at a stub; production always talks to Resend.
  const apiBase = (!config.isProduction && (process.env.RESEND_API_BASE || '').trim()) || 'https://api.resend.com';

  return {
    apiKey,
    from,
    allowConsoleFallback,
    userAgent,
    apiBase
  };
}

function getTwilioConfig() {
  const apiKeySid = (process.env.TWILIO_API_KEY_SID || '').trim();
  const apiKeySecret = (process.env.TWILIO_API_KEY_SECRET || '').trim();
  const accountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  const serviceSid = (process.env.TWILIO_VERIFY_SERVICE_SID || '').trim();
  const allowConsoleFallback = config.smsConsoleFallback;
  const userAgent = (process.env.TWILIO_USER_AGENT || 'Yalla-Chess/1.0').trim();

  return {
    apiKeySid,
    apiKeySecret,
    accountSid,
    authToken,
    serviceSid,
    allowConsoleFallback,
    userAgent,
    hasCredentials: Boolean(
      (apiKeySid && apiKeySecret) || (accountSid && authToken)
    )
  };
}

function readResendError(response, data) {
  const detail =
    data?.error?.message ||
    data?.message ||
    data?.error ||
    data?.errors?.[0]?.message ||
    '';

  if (detail) {
    return detail;
  }

  switch (response.status) {
    case 401:
      return 'Resend API key is missing or invalid.';
    case 403:
      return 'Resend rejected this email request.';
    case 429:
      return 'Resend rate limit exceeded.';
    default:
      return `Resend request failed (${response.status}).`;
  }
}

async function sendResendMail({ to, subject, text, headers = {}, from, attachments = [] }) {
  const config = getMailConfig();
  if (!config.apiKey || !config.from) {
    return { delivery: 'console', configured: false };
  }

  const payload = {
    from: from || config.from,
    to,
    subject,
    text
  };

  if (headers && Object.keys(headers).length) {
    payload.headers = headers;
  }

  // [{ filename, content }] with the content in base64.
  if (attachments.length) {
    payload.attachments = attachments;
  }

  const response = await fetch(`${config.apiBase}/emails`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
      'User-Agent': config.userAgent
    },
    body: JSON.stringify(payload)
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(readResendError(response, data));
  }

  return {
    delivery: 'resend',
    configured: true,
    id: typeof data?.id === 'string' ? data.id : ''
  };
}

function buildTwilioAuthorization(config) {
  const username = config.apiKeySid && config.apiKeySecret ? config.apiKeySid : config.accountSid;
  const password = config.apiKeySid && config.apiKeySecret ? config.apiKeySecret : config.authToken;

  if (!username || !password) {
    return '';
  }

  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

function readTwilioError(response, data) {
  const detail =
    data?.message ||
    data?.error_message ||
    data?.error ||
    data?.errors?.[0]?.message ||
    '';

  if (detail) {
    return detail;
  }

  switch (response.status) {
    case 401:
      return 'Twilio credentials are missing or invalid.';
    case 403:
      return 'Twilio rejected this verification request.';
    case 404:
      return 'Twilio Verify service or verification was not found.';
    case 429:
      return 'Twilio rate limit exceeded.';
    default:
      return `Twilio request failed (${response.status}).`;
  }
}

function normalizePhone(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';

  const cleaned = raw.replace(/[^\d+]/g, '');
  if (cleaned.startsWith('00')) {
    return `+${cleaned.slice(2)}`;
  }

  if (cleaned.startsWith('+')) {
    return `+${cleaned.slice(1).replace(/\D/g, '')}`;
  }

  return cleaned;
}

function isPhoneNumber(value) {
  return /^\+[1-9]\d{1,14}$/.test(normalizePhone(value));
}

function getUserPhone(user) {
  const phone = normalizePhone(user?.phone || '');
  if (phone && isPhoneNumber(phone)) {
    return phone;
  }

  const usernamePhone = normalizePhone(user?.username || '');
  if (usernamePhone && isPhoneNumber(usernamePhone)) {
    return usernamePhone;
  }

  return '';
}

async function sendTwilioVerification(phone) {
  const config = getTwilioConfig();
  const authorization = buildTwilioAuthorization(config);

  if (!config.serviceSid || !authorization) {
    throw new Error('SMS delivery is not configured on this server.');
  }

  const response = await fetch(`https://verify.twilio.com/v2/Services/${config.serviceSid}/Verifications`, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': config.userAgent
    },
    body: new URLSearchParams({
      To: phone,
      Channel: 'sms'
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(readTwilioError(response, data));
  }

  return {
    delivery: 'twilio',
    configured: true,
    sid: typeof data?.sid === 'string' ? data.sid : '',
    status: typeof data?.status === 'string' ? data.status : '',
    phone
  };
}

async function checkTwilioVerification({ phone, verificationSid, code }) {
  const config = getTwilioConfig();
  const authorization = buildTwilioAuthorization(config);

  if (!config.serviceSid || !authorization) {
    throw new Error('SMS delivery is not configured on this server.');
  }

  const response = await fetch(`https://verify.twilio.com/v2/Services/${config.serviceSid}/VerificationCheck`, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': config.userAgent
    },
    body: new URLSearchParams({
      To: phone,
      Code: code,
      VerificationSid: verificationSid
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(readTwilioError(response, data));
  }

  if (data?.status && data.status !== 'approved') {
    throw new Error('That code is not correct. Try again.');
  }

  return {
    delivery: 'twilio',
    configured: true,
    approved: true,
    status: typeof data?.status === 'string' ? data.status : '',
    phone
  };
}

async function notifyContactRequest(request) {
  const config = getMailConfig();
  if (!config.apiKey || !config.from || !CONTACT_NOTIFY_TO || !isEmailAddress(CONTACT_NOTIFY_TO)) {
    return { delivery: 'skipped', configured: false };
  }

  const subject = `Yalla-Chess contact request from ${request.fullName}`;
  const text = [
    'A new Yalla-Chess access request was submitted.',
    '',
    `Name: ${request.fullName}`,
    `Email: ${request.email}`,
    request.phone ? `Phone: ${request.phone}` : 'Phone: -',
    request.message ? `Notes: ${request.message}` : 'Notes: -',
    '',
    `Source: ${request.source || 'login-denied'}`,
    `Submitted: ${request.createdAt}`,
    request.ip ? `IP: ${request.ip}` : null,
    request.userAgent ? `User agent: ${request.userAgent}` : null
  ].filter(Boolean).join('\n');

  return sendResendMail({
    to: CONTACT_NOTIFY_TO,
    subject,
    text,
    headers: request.email ? {
      'Reply-To': request.email
    } : {}
  });
}

function normalizeLocalizedText(value, fallback = '') {
  const text = typeof fallback === 'string' ? fallback.trim() : '';

  if (typeof value === 'string') {
    const trimmed = value.trim();
    return {
      en: trimmed,
      he: trimmed
    };
  }

  if (value && typeof value === 'object') {
    const en = typeof value.en === 'string' ? value.en.trim() : '';
    const he = typeof value.he === 'string' ? value.he.trim() : '';
    return {
      en: en || he || text,
      he: he || en || text
    };
  }

  return {
    en: text,
    he: text
  };
}

function normalizeScheduleWeekday(value, fallback = 1) {
  const weekday = Number(value);
  return Number.isInteger(weekday) && weekday >= 0 && weekday <= 6 ? weekday : fallback;
}

function parseScheduleTimeMinutes(value) {
  const match = typeof value === 'string' ? value.trim().match(/^(\d{2}):(\d{2})$/) : null;
  if (!match) {
    return null;
  }

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return null;
  }

  return hours * 60 + minutes;
}

function formatScheduleTime(minutes) {
  const normalized = ((Number(minutes) % 1440) + 1440) % 1440;
  const hours = Math.floor(normalized / 60);
  const mins = normalized % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

function normalizeScheduleTime(value, fallback = '17:00') {
  const minutes = parseScheduleTimeMinutes(value);
  return minutes == null ? fallback : formatScheduleTime(minutes);
}

function clampScheduleDuration(minutes, fallback = 60) {
  const value = Number(minutes);
  return Number.isFinite(value) ? Math.max(30, Math.min(180, Math.round(value))) : fallback;
}

function getScheduleDurationMinutes(source = {}, fallback = 60) {
  if (Number.isFinite(Number(source.durationMinutes))) {
    return clampScheduleDuration(source.durationMinutes, fallback);
  }

  const startMinutes = parseScheduleTimeMinutes(source.startTime);
  const endMinutes = parseScheduleTimeMinutes(source.endTime);
  if (startMinutes != null && endMinutes != null) {
    const diff = (endMinutes - startMinutes + 1440) % 1440;
    if (diff > 0) {
      return clampScheduleDuration(diff, fallback);
    }
  }

  return fallback;
}

function normalizeGroupScheduleRow(row, fallback) {
  const source = row && typeof row === 'object' ? row : {};
  const weekday = normalizeScheduleWeekday(source.weekday, fallback.weekday);
  const startTime = normalizeScheduleTime(source.startTime, fallback.startTime);
  const durationMinutes = getScheduleDurationMinutes({ ...source, startTime }, fallback.durationMinutes);
  const endTime = normalizeScheduleTime(source.endTime, formatScheduleTime(parseScheduleTimeMinutes(startTime) + durationMinutes));

  return {
    weekday,
    startTime,
    endTime,
    durationMinutes
  };
}

function normalizeGroupSchedule(schedule) {
  const source = schedule && typeof schedule === 'object' ? schedule : {};
  const timezone = typeof source.timezone === 'string' && source.timezone.trim() ? source.timezone.trim() : 'Asia/Jerusalem';
  const fallbackStart = normalizeScheduleTime(source.startTime, '17:00');
  const fallbackDuration = getScheduleDurationMinutes({
    startTime: fallbackStart,
    endTime: source.endTime,
    durationMinutes: source.durationMinutes
  }, 60);
  const fallback = {
    weekday: normalizeScheduleWeekday(source.weekday, 1),
    startTime: fallbackStart,
    endTime: normalizeScheduleTime(source.endTime, formatScheduleTime(parseScheduleTimeMinutes(fallbackStart) + fallbackDuration)),
    durationMinutes: fallbackDuration
  };
  const rowSource = Array.isArray(source.rows)
    ? source.rows
    : Array.isArray(source.entries)
      ? source.entries
      : [];
  const rows = rowSource.length
    ? rowSource.map((row) => normalizeGroupScheduleRow(row, fallback))
    : [normalizeGroupScheduleRow(fallback, fallback)];
  const primary = rows[0] || fallback;

  return {
    weekday: primary.weekday,
    startTime: primary.startTime,
    endTime: primary.endTime,
    durationMinutes: primary.durationMinutes,
    timezone,
    rows
  };
}

function normalizeGroupMembers(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  return Array.from(new Set(value
    .map((entry) => typeof entry === 'string' ? entry.trim() : '')
    .filter(Boolean)
    .filter((entry) => isUserIdentifier(entry))));
}

function isZoomLink(value) {
  if (typeof value !== 'string') {
    return false;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }

  try {
    const url = new URL(trimmed);
    return url.protocol === 'https:' && /(^|\.)zoom\.us$/i.test(url.hostname);
  } catch {
    return false;
  }
}

function normalizeGroup(group) {
  const schedule = normalizeGroupSchedule(group?.schedule);
  const zoomLink = typeof group?.zoomLink === 'string' ? group.zoomLink.trim() : '';

  return {
    id: typeof group?.id === 'string' ? group.id.trim() : '',
    title: normalizeLocalizedText(group?.title, typeof group?.id === 'string' ? group.id : ''),
    members: normalizeGroupMembers(group?.members),
    schedule,
    zoomLink: isZoomLink(zoomLink) ? zoomLink : '',
    updatedAt: typeof group?.updatedAt === 'string' ? group.updatedAt : '',
    updatedBy: typeof group?.updatedBy === 'string' ? group.updatedBy.trim() : ''
  };
}

function normalizeGroupsPayload(payload) {
  const groups = Array.isArray(payload?.groups) ? payload.groups : [];
  return groups
    .map(normalizeGroup)
    .filter((group) => group.id);
}

// Reads no longer fall back to DEFAULT_GROUPS: seeding happens once at boot,
// so deleting the last group keeps it deleted instead of resurrecting demo data.
async function loadGroups() {
  return normalizeGroupsPayload({ groups: listGroups() });
}

async function saveGroups(groups) {
  replaceGroups(normalizeGroupsPayload({ groups }));
}

function slugifyGroupId(value) {
  const source = normalizeLocalizedText(value, '');
  const preferred = source.en || source.he || '';
  const slug = preferred
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  return slug || 'group';
}

function getUniqueGroupId(baseId, groups, currentId = '') {
  const existing = new Set(groups.map((group) => group.id).filter(Boolean));
  if (currentId) {
    existing.delete(currentId);
  }

  let candidate = baseId || 'group';
  let suffix = 2;
  while (existing.has(candidate)) {
    candidate = `${baseId || 'group'}-${suffix++}`;
  }

  return candidate;
}

function applyGroupPatch(group, payload) {
  const nextGroup = {
    ...group
  };
  let zoomLinkProvided = false;

  if (Object.prototype.hasOwnProperty.call(payload, 'title')) {
    nextGroup.title = normalizeLocalizedText(payload.title, group.title);
    if (!(nextGroup.title.en || nextGroup.title.he)) {
      throw new Error('Please enter a group name.');
    }
  }

  if (Object.prototype.hasOwnProperty.call(payload, 'members')) {
    nextGroup.members = normalizeGroupMembers(payload.members);
  }

  if (Object.prototype.hasOwnProperty.call(payload, 'schedule')) {
    nextGroup.schedule = normalizeGroupSchedule(payload.schedule);
  }

  if (Object.prototype.hasOwnProperty.call(payload, 'zoomLink') || Object.prototype.hasOwnProperty.call(payload, 'link')) {
    zoomLinkProvided = true;
    const zoomLink = typeof payload.zoomLink === 'string'
      ? payload.zoomLink.trim()
      : typeof payload.link === 'string'
        ? payload.link.trim()
        : '';

    if (zoomLink && !isZoomLink(zoomLink)) {
      throw new Error('Please enter a valid Zoom meeting link.');
    }

    nextGroup.zoomLink = zoomLink;
  }

  if (!Object.prototype.hasOwnProperty.call(payload, 'members') && !Object.prototype.hasOwnProperty.call(payload, 'title') && !Object.prototype.hasOwnProperty.call(payload, 'schedule') && !zoomLinkProvided) {
    return null;
  }

  nextGroup.updatedAt = new Date().toISOString();

  return nextGroup;
}

function buildNewGroup(payload, groups) {
  const titleSource = Object.prototype.hasOwnProperty.call(payload, 'title')
    ? payload.title
    : Object.prototype.hasOwnProperty.call(payload, 'name')
      ? payload.name
      : '';
  const title = normalizeLocalizedText(titleSource, 'New group');
  const normalizedTitle = (title.en || title.he || '').trim();
  if (!normalizedTitle) {
    throw new Error('Please enter a group name.');
  }

  const group = normalizeGroup({
    id: getUniqueGroupId(slugifyGroupId(title), groups),
    title,
    members: payload.members,
    schedule: payload.schedule,
    zoomLink: payload.zoomLink
  });

  group.updatedAt = new Date().toISOString();
  return group;
}

// Roles: the admin (the owner) runs everything, in the portal and in the
// management app. A teacher signs in to the management app and sees only
// their own groups, students and lessons (lib/business.mjs). A student sees
// their own group in the portal.
function canManageGroups(user) {
  return user?.role === 'admin';
}

function isStaff(user) {
  return user?.role === 'admin' || user?.role === 'teacher';
}

function parseLessonClock(startTime) {
  const match = typeof startTime === 'string' ? startTime.trim().match(/^(\d{2}):(\d{2})$/) : null;
  if (!match) {
    return { hour: 17, minute: 0 };
  }

  return {
    hour: Number(match[1]),
    minute: Number(match[2])
  };
}

function getTimeZoneParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hour12: false
  });

  const parts = formatter.formatToParts(date).reduce((acc, part) => {
    if (part.type !== 'literal') {
      acc[part.type] = part.value;
    }
    return acc;
  }, {});

  return {
    weekday: parts.weekday,
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second)
  };
}

function weekdayNameToIndex(value) {
  switch (String(value || '').slice(0, 3).toLowerCase()) {
    case 'sun': return 0;
    case 'mon': return 1;
    case 'tue': return 2;
    case 'wed': return 3;
    case 'thu': return 4;
    case 'fri': return 5;
    case 'sat': return 6;
    default: return 0;
  }
}

function zonedTimeToUtc({ year, month, day, hour, minute, second = 0 }, timeZone) {
  let utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);

  for (let i = 0; i < 4; i += 1) {
    const current = getTimeZoneParts(new Date(utcGuess), timeZone);
    const currentAsUtc = Date.UTC(current.year, current.month - 1, current.day, current.hour, current.minute, current.second);
    const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
    const diff = targetAsUtc - currentAsUtc;
    utcGuess += diff;

    if (Math.abs(diff) < 1000) {
      break;
    }
  }

  return utcGuess;
}

function computeNextLessonTimestamp(schedule, entry, now = new Date()) {
  const timeZone = schedule.timezone;
  const lessonClock = parseLessonClock(entry.startTime);
  const current = getTimeZoneParts(now, timeZone);
  const currentWeekday = weekdayNameToIndex(current.weekday);
  const daysUntilLesson = (entry.weekday - currentWeekday + 7) % 7;

  const targetLocal = new Date(Date.UTC(current.year, current.month - 1, current.day + daysUntilLesson, lessonClock.hour, lessonClock.minute, 0));
  let nextLessonAt = zonedTimeToUtc({
    year: targetLocal.getUTCFullYear(),
    month: targetLocal.getUTCMonth() + 1,
    day: targetLocal.getUTCDate(),
    hour: lessonClock.hour,
    minute: lessonClock.minute,
    second: 0
  }, timeZone);

  if (nextLessonAt <= now.getTime()) {
    const nextWeek = new Date(Date.UTC(targetLocal.getUTCFullYear(), targetLocal.getUTCMonth(), targetLocal.getUTCDate() + 7, lessonClock.hour, lessonClock.minute, 0));
    nextLessonAt = zonedTimeToUtc({
      year: nextWeek.getUTCFullYear(),
      month: nextWeek.getUTCMonth() + 1,
      day: nextWeek.getUTCDate(),
      hour: lessonClock.hour,
      minute: lessonClock.minute,
      second: 0
    }, timeZone);
  }

  return nextLessonAt;
}

function computeNextLessonAt(group, now = new Date()) {
  const schedule = normalizeGroupSchedule(group?.schedule);
  const rows = Array.isArray(schedule.rows) && schedule.rows.length ? schedule.rows : [schedule];
  const nextLessonAt = Math.min(...rows.map((row) => computeNextLessonTimestamp(schedule, row, now)));

  return new Date(nextLessonAt).toISOString();
}

function serializeDashboardGroup(group, session) {
  const members = normalizeGroupMembers(group.members);
  const isMember = Boolean(session) && members.some((member) => sameUserIdentifier(member, session.username) || sameUserIdentifier(member, session.phone));
  const canEdit = canManageGroups(session);

  return {
    id: group.id,
    title: group.title,
    members: canEdit ? members : [],
    membersCount: members.length,
    schedule: group.schedule,
    zoomLink: group.zoomLink,
    updatedAt: group.updatedAt,
    updatedBy: group.updatedBy,
    nextLessonAt: computeNextLessonAt(group),
    isMember,
    canEdit
  };
}

function normalizeUserList(users) {
  return users
    .map((user) => normalizeUserRecord(user))
    .filter((user) => user.role && (isUserIdentifier(user.username) || isUserIdentifier(user.phone)));
}

async function loadUsers() {
  return normalizeUserList(listUsers());
}

async function saveUsers(users) {
  replaceUsers(normalizeUserList(users));
}

function normalizeContactRequest(request) {
  return {
    id: typeof request?.id === 'string' ? request.id : '',
    createdAt: typeof request?.createdAt === 'string' ? request.createdAt : '',
    fullName: typeof request?.fullName === 'string' ? request.fullName.trim() : '',
    email: typeof request?.email === 'string' ? request.email.trim() : '',
    phone: typeof request?.phone === 'string' ? request.phone.trim() : '',
    message: typeof request?.message === 'string' ? request.message.trim() : '',
    source: typeof request?.source === 'string' ? request.source.trim() : '',
    userAgent: typeof request?.userAgent === 'string' ? request.userAgent.trim() : '',
    ip: typeof request?.ip === 'string' ? request.ip.trim() : ''
  };
}

function normalizeContactRequestList(requests) {
  return requests
    .map(normalizeContactRequest)
    .filter((request) => request.id && request.createdAt && request.fullName && isEmailAddress(request.email));
}

async function loadContactRequests() {
  return normalizeContactRequestList(listContactRequests());
}

async function saveContactRequests(requests) {
  replaceContactRequests(normalizeContactRequestList(requests));
}

function normalizeRole(role) {
  if (role === 'admin' || role === 'teacher' || role === 'student') return role;
  return null;
}

function normalizeEmail(value) {
  return String(value || '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trim()
    .toLowerCase();
}

function isEmailAddress(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(value));
}

function normalizeContactEmail(value) {
  const email = normalizeEmail(value);
  return email && isEmailAddress(email) ? email : '';
}

function normalizeProfileName(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isUserIdentifier(value) {
  return isEmailAddress(value) || isPhoneNumber(value);
}

function normalizeUserIdentifier(value) {
  const phone = normalizePhone(value);
  if (phone && isPhoneNumber(phone)) {
    return phone;
  }

  const email = normalizeEmail(value);
  if (email && isEmailAddress(email)) {
    return email;
  }

  return '';
}

function sameUserIdentifier(a, b) {
  const aIdentifier = normalizeUserIdentifier(a);
  const bIdentifier = normalizeUserIdentifier(b);
  if (aIdentifier && bIdentifier) {
    return aIdentifier === bIdentifier;
  }

  return false;
}

function getUserContactEmail(user) {
  return normalizeContactEmail(user?.contactEmail);
}

function normalizePaymentStatus(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) return 'paid';
  if (['paid', 'trial', 'overdue', 'inactive', 'pending'].includes(normalized)) {
    return normalized;
  }
  return 'paid';
}

function normalizePaidUntil(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    return '';
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }

  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    return '';
  }

  return date.toISOString().slice(0, 10);
}

function normalizeUserNotes(value) {
  return typeof value === 'string' ? value.trim().slice(0, 500) : '';
}

function normalizeUserRecord(user, fallback = {}) {
  const fallbackUsername = typeof fallback.username === 'string' ? fallback.username.trim() : '';
  const fallbackPhone = typeof fallback.phone === 'string' ? fallback.phone.trim() : '';
  const phone = normalizePhone(user?.phone || fallbackPhone || '');
  const username = typeof user?.username === 'string' && user.username.trim()
    ? user.username.trim()
    : fallbackUsername || phone;

  return {
    role: normalizeRole(user?.role) || normalizeRole(fallback.role) || 'student',
    username,
    phone,
    contactEmail: normalizeContactEmail(user?.contactEmail || fallback.contactEmail || ''),
    firstName: normalizeProfileName(user?.firstName || fallback.firstName || ''),
    lastName: normalizeProfileName(user?.lastName || fallback.lastName || ''),
    paymentStatus: normalizePaymentStatus(user?.paymentStatus || fallback.paymentStatus),
    planName: normalizeProfileName(user?.planName || fallback.planName || ''),
    paidUntil: normalizePaidUntil(user?.paidUntil || fallback.paidUntil || ''),
    notes: normalizeUserNotes(user?.notes || fallback.notes || '')
  };
}

function getUserIdentifierSet(user) {
  return Array.from(new Set([
    normalizeUserIdentifier(user?.username),
    normalizeUserIdentifier(user?.phone),
    normalizeUserIdentifier(user?.contactEmail)
  ].filter(Boolean)));
}

function findUserIndexByIdentifier(users, identifier) {
  const normalized = normalizeUserIdentifier(identifier);
  if (!normalized) {
    return -1;
  }

  return users.findIndex((entry) => getUserIdentifierSet(entry).some((value) => value === normalized));
}

function serializeUser(user, phone = '') {
  return {
    username: user.username,
    role: user.role,
    phone: phone || getUserPhone(user),
    contactEmail: getUserContactEmail(user),
    firstName: normalizeProfileName(user?.firstName),
    lastName: normalizeProfileName(user?.lastName),
    paymentStatus: normalizePaymentStatus(user?.paymentStatus),
    planName: normalizeProfileName(user?.planName),
    paidUntil: normalizePaidUntil(user?.paidUntil),
    notes: normalizeUserNotes(user?.notes),
    canManageGroups: canManageGroups(user),
    canUseManagement: isStaff(user)
  };
}

function getUserByEmail(users, email) {
  const normalizedEmail = normalizeEmail(email);
  return users.find((entry) => normalizeEmail(entry.username) === normalizedEmail) || null;
}

function getUserByPhone(users, phone) {
  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone || !isPhoneNumber(normalizedPhone)) {
    return null;
  }

  return users.find((entry) => getUserPhone(entry) === normalizedPhone) || null;
}

function generateOtpCode() {
  return String(randomInt(0, 1000000)).padStart(6, '0');
}

function clearExpiredOtpChallenges() {
  const now = Date.now();
  for (const [challengeId, challenge] of otpChallenges.entries()) {
    if (challenge.expiresAt <= now) {
      otpChallenges.delete(challengeId);
    }
  }
}

function clearOtpChallengesForPhone(phone) {
  const normalizedPhone = normalizePhone(phone);
  for (const [challengeId, challenge] of otpChallenges.entries()) {
    if (challenge.phone === normalizedPhone) {
      otpChallenges.delete(challengeId);
    }
  }
}

function getOtpChallengeForPhone(phone) {
  const normalizedPhone = normalizePhone(phone);
  for (const challenge of otpChallenges.values()) {
    if (challenge.phone === normalizedPhone) {
      return challenge;
    }
  }
  return null;
}

function createOtpChallenge(user, remember) {
  clearExpiredOtpChallenges();
  const phone = getUserPhone(user);
  clearOtpChallengesForPhone(phone);

  const challengeId = randomBytes(18).toString('hex');
  const challenge = {
    challengeId,
    email: normalizeEmail(user.username),
    phone,
    verificationSid: '',
    code: '',
    delivery: 'twilio',
    expiresAt: Date.now() + OTP_TTL_MS,
    attemptsLeft: OTP_MAX_ATTEMPTS,
    remember: remember !== false
  };

  otpChallenges.set(challengeId, challenge);
  return challenge;
}

function createSession(user) {
  const id = randomBytes(24).toString('hex');
  const expiresAt = Date.now() + SESSION_TTL_MS;
  insertSession({
    id,
    username: user.username,
    role: user.role,
    phone: getUserPhone(user),
    contactEmail: getUserContactEmail(user),
    firstName: normalizeProfileName(user?.firstName),
    lastName: normalizeProfileName(user?.lastName),
    canManageGroups: canManageGroups(user),
    expiresAt
  });
  return { id, expiresAt };
}

function getSessionFromRequest(req) {
  const cookies = parseCookies(req.headers.cookie || '');
  const sessionId = cookies[SESSION_COOKIE];
  if (!sessionId) return null;
  const session = getSession(sessionId);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    deleteSession(sessionId);
    return null;
  }
  // The account decides the role, not the session: a teacher who is
  // removed or changed is signed out or narrowed on their next request.
  const role = normalizeRole(getUserRole(session.username));
  if (!role) {
    deleteSession(sessionId);
    return null;
  }
  session.role = role;
  session.canManageGroups = canManageGroups(session);
  return session;
}

function clearExpiredSessions() {
  deleteExpiredSessions();
}

async function readRequestBody(req, limitBytes = 16 * 1024) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body, 'utf8') > limitBytes) {
      const err = new Error('Request body too large');
      err.statusCode = 413;
      throw err;
    }
  }
  return body;
}

// A parent's phone on a current student is enough to sign in: the account is
// opened the first time they do, so the school has nothing to set up.
async function openFamilyAccount(phone) {
  const number = normalizePhone(phone);
  const child = familyStudents(number)[0];
  if (!child) return null;
  return withWriteLock(async () => {
    const users = await loadUsers();
    const existing = getUserByPhone(users, number);
    if (existing) return existing;
    const account = normalizeUserRecord({
      role: 'student',
      username: number,
      phone: number,
      firstName: child.parentFirstName || '',
      lastName: child.parentLastName || '',
      contactEmail: child.parentEmail || ''
    });
    users.push(account);
    await saveUsers(users);
    logInfo('portal.family_account_opened', { student: child.id });
    return account;
  });
}

async function handleLogin(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readRequestBody(req));
  } catch (error) {
    sendJson(res, error.statusCode || 400, { ok: false, error: 'Invalid JSON payload.' }, getCorsHeaders(req));
    return;
  }

  const phone = typeof payload.phone === 'string'
    ? payload.phone.trim()
    : typeof payload.username === 'string'
      ? payload.username.trim()
      : typeof payload.email === 'string'
        ? payload.email.trim()
        : '';
  const remember = payload.remember !== false;

  if (!isPhoneNumber(phone)) {
    sendJson(res, 400, { ok: false, error: 'Please enter a valid phone number.' }, getCorsHeaders(req));
    return;
  }

  // Each accepted request sends a billable SMS, so cap both the caller and the
  // destination number before doing any work.
  const ipKey = `login:ip:${getClientIp(req)}`;
  const phoneKey = `login:phone:${normalizePhone(phone)}`;
  const ipLimit = checkRateLimit(ipKey, config.rateLimits.loginPerIp);
  if (!ipLimit.allowed) {
    sendJson(res, 429, { ok: false, error: 'Too many attempts. Request a new code.' }, {
      ...getCorsHeaders(req),
      'Retry-After': String(ipLimit.retryAfterSeconds)
    });
    return;
  }

  const phoneLimit = checkRateLimit(phoneKey, config.rateLimits.loginPerPhone);
  if (!phoneLimit.allowed) {
    sendJson(res, 429, { ok: false, error: 'Too many attempts. Request a new code.' }, {
      ...getCorsHeaders(req),
      'Retry-After': String(phoneLimit.retryAfterSeconds)
    });
    return;
  }

  const users = await loadUsers();
  const user = getUserByPhone(users, phone) || await openFamilyAccount(phone);

  if (!user) {
    // No SMS goes out, so do not spend this number's budget; the per-IP cap
    // still bounds enumeration attempts.
    refundRateLimit(phoneKey);
    sendJson(res, 403, { ok: false, error: "This phone number isn't on the paid list yet." }, {
      ...getCorsHeaders(req)
    });
    return;
  }

  const userPhone = getUserPhone(user);
  const twilioConfig = getTwilioConfig();
  if (twilioConfig.hasCredentials && twilioConfig.serviceSid && !userPhone && !twilioConfig.allowConsoleFallback) {
    sendJson(res, 503, { ok: false, error: "This account doesn't have a phone number on file yet. Please contact Dolev." }, getCorsHeaders(req));
    return;
  }

  const challenge = createOtpChallenge(user, remember);
  try {
    if (twilioConfig.hasCredentials && twilioConfig.serviceSid && userPhone) {
      const verification = await sendTwilioVerification(userPhone);
      challenge.delivery = 'twilio';
      challenge.phone = userPhone;
      challenge.verificationSid = verification.sid;
    } else if (twilioConfig.allowConsoleFallback) {
      challenge.delivery = 'console';
      challenge.code = generateOtpCode();
      console.log(`[Yalla-Chess SMS OTP] ${user.username}: ${challenge.code}`);
    } else {
      throw new Error('SMS delivery is not configured on this server.');
    }
  } catch (error) {
    otpChallenges.delete(challenge.challengeId);
    refundRateLimit(phoneKey);
    logError('otp.send_failed', error, { phone: userPhone });
    sendJson(res, 503, { ok: false, error: error.message || 'SMS delivery is not configured on this server.' }, {
      ...getCorsHeaders(req)
    });
    return;
  }

  sendJson(res, 200, {
    ok: true,
    challengeId: challenge.challengeId,
    email: user.username,
    phone: userPhone,
    contactEmail: getUserContactEmail(user)
  }, {
    ...getCorsHeaders(req)
  });
}

async function handleLoginVerify(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readRequestBody(req));
  } catch (error) {
    sendJson(res, error.statusCode || 400, { ok: false, error: 'Invalid JSON payload.' }, getCorsHeaders(req));
    return;
  }

  const phone = typeof payload.phone === 'string'
    ? payload.phone.trim()
    : typeof payload.username === 'string'
      ? payload.username.trim()
      : typeof payload.email === 'string'
        ? payload.email.trim()
        : '';
  const challengeId = typeof payload.challengeId === 'string' ? payload.challengeId.trim() : '';
  const code = typeof payload.code === 'string' ? payload.code.replace(/\s+/g, '') : '';
  const remember = payload.remember !== false;

  if (!isPhoneNumber(phone)) {
    sendJson(res, 400, { ok: false, error: 'Please enter a valid phone number.' }, getCorsHeaders(req));
    return;
  }

  if (!challengeId || !/^\d{6}$/.test(code)) {
    sendJson(res, 400, { ok: false, error: 'Enter the 6-digit code from your text message.' }, getCorsHeaders(req));
    return;
  }

  // Per-challenge attempts are capped already; this bounds an attacker cycling
  // through fresh challenges from one host.
  const verifyLimit = checkRateLimit(`verify:ip:${getClientIp(req)}`, config.rateLimits.verifyPerIp);
  if (!verifyLimit.allowed) {
    sendJson(res, 429, { ok: false, error: 'Too many attempts. Request a new code.' }, {
      ...getCorsHeaders(req),
      'Retry-After': String(verifyLimit.retryAfterSeconds)
    });
    return;
  }

  clearExpiredOtpChallenges();
  const challenge = otpChallenges.get(challengeId);
  if (!challenge || challenge.phone !== normalizePhone(phone)) {
    sendJson(res, 401, { ok: false, error: 'That code has expired. Request a new one.' }, getCorsHeaders(req));
    return;
  }

  if (challenge.expiresAt <= Date.now()) {
    otpChallenges.delete(challengeId);
    sendJson(res, 401, { ok: false, error: 'That code has expired. Request a new one.' }, getCorsHeaders(req));
    return;
  }

  const users = await loadUsers();
  const user = getUserByPhone(users, phone);
  if (!user) {
    otpChallenges.delete(challengeId);
    sendJson(res, 403, { ok: false, error: "This phone number isn't on the paid list yet." }, {
      ...getCorsHeaders(req)
    });
    return;
  }

  if (challenge.delivery === 'twilio') {
    const phone = challenge.phone || getUserPhone(user);
    if (!phone) {
      otpChallenges.delete(challengeId);
      sendJson(res, 503, { ok: false, error: "This account doesn't have a phone number on file yet. Please contact Dolev." }, getCorsHeaders(req));
      return;
    }

    try {
      await checkTwilioVerification({
        phone,
        verificationSid: challenge.verificationSid || challengeId,
        code
      });
    } catch (error) {
      const message = String(error?.message || '');
      if (message === 'SMS delivery is not configured on this server.') {
        sendJson(res, 503, { ok: false, error: message }, getCorsHeaders(req));
        return;
      }

      if (/not found|expired/i.test(message)) {
        otpChallenges.delete(challengeId);
        sendJson(res, 401, { ok: false, error: 'That code has expired. Request a new one.' }, getCorsHeaders(req));
        return;
      }

      if (/rate limit|too many/i.test(message)) {
        sendJson(res, 429, { ok: false, error: 'Too many attempts. Request a new code.' }, getCorsHeaders(req));
        return;
      }

      sendJson(res, 401, { ok: false, error: 'That code is not correct. Try again.' }, getCorsHeaders(req));
      return;
    }
  } else {
    challenge.attemptsLeft -= 1;
    if (challenge.code !== code) {
      if (challenge.attemptsLeft <= 0) {
        otpChallenges.delete(challengeId);
        sendJson(res, 429, { ok: false, error: 'Too many attempts. Request a new code.' }, getCorsHeaders(req));
        return;
      }

      sendJson(res, 401, { ok: false, error: 'That code is not correct. Try again.' }, getCorsHeaders(req));
      return;
    }
  }

  otpChallenges.delete(challengeId);

  const session = createSession(user);
  const persist = remember !== false && challenge.remember !== false;
  const cookie = buildSessionCookie(session.id, { maxAgeMs: persist ? SESSION_TTL_MS : null });

  sendJson(res, 200, {
    ok: true,
    user: serializeUser(user, challenge.phone || getUserPhone(user))
  }, {
    ...getCorsHeaders(req),
    'Set-Cookie': cookie
  });
}

function handleDebugOtp(req, res, url) {
  if (!config.enableDebugEndpoints) {
    sendJson(res, 404, { ok: false, error: 'Not found.' }, getCorsHeaders(req));
    return;
  }

  const email = url.searchParams.get('email') || '';
  const phone = url.searchParams.get('phone') || email || url.searchParams.get('username') || '';
  if (!isPhoneNumber(phone)) {
    sendJson(res, 400, { ok: false, error: 'Please enter a valid phone number.' }, getCorsHeaders(req));
    return;
  }

  clearExpiredOtpChallenges();
  const challenge = getOtpChallengeForPhone(phone);
  if (!challenge) {
    sendJson(res, 404, { ok: false, error: 'No active OTP challenge found.' }, getCorsHeaders(req));
    return;
  }

  sendJson(res, 200, {
    ok: true,
    email: challenge.email,
    phone: challenge.phone,
    challengeId: challenge.challengeId,
    code: challenge.delivery === 'console' ? challenge.code : '',
    delivery: challenge.delivery,
    expiresAt: challenge.expiresAt
  }, getCorsHeaders(req));
}

async function handleDebugSession(req, res, url) {
  if (!config.enableDebugEndpoints) {
    sendJson(res, 404, { ok: false, error: 'Not found.' }, getCorsHeaders(req));
    return;
  }

  const phone = url.searchParams.get('phone') || url.searchParams.get('username') || url.searchParams.get('email') || '';
  const users = await loadUsers();
  const user = getUserByPhone(users, phone) || getUserByEmail(users, phone);
  if (!user) {
    sendJson(res, 404, { ok: false, error: 'User not found.' }, getCorsHeaders(req));
    return;
  }

  const session = createSession(user);
  const cookie = buildSessionCookie(session.id, { maxAgeMs: SESSION_TTL_MS });

  sendText(res, 302, '', 'text/plain; charset=utf-8', {
    ...getCorsHeaders(req),
    'Set-Cookie': cookie,
    Location: '/'
  });
}

async function handleProfileUpdate(req, res) {
  const session = getSessionFromRequest(req);
  if (!session) {
    sendJson(res, 401, { ok: false, error: 'Not authenticated.' }, getCorsHeaders(req));
    return;
  }

  let payload;
  try {
    payload = JSON.parse(await readRequestBody(req));
  } catch (error) {
    sendJson(res, error.statusCode || 400, { ok: false, error: 'Invalid JSON payload.' }, getCorsHeaders(req));
    return;
  }

  const contactEmail = typeof payload.contactEmail === 'string' ? payload.contactEmail.trim() : '';
  const firstName = normalizeProfileName(payload.firstName);
  const lastName = normalizeProfileName(payload.lastName);
  if (contactEmail && !isEmailAddress(contactEmail)) {
    sendJson(res, 400, {
      ok: false,
      field: 'contactEmail',
      error: 'Please enter a valid email address.'
    }, getCorsHeaders(req));
    return;
  }

  if (firstName.length > 80) {
    sendJson(res, 400, {
      ok: false,
      field: 'firstName',
      error: 'First name must be 80 characters or fewer.'
    }, getCorsHeaders(req));
    return;
  }

  if (lastName.length > 80) {
    sendJson(res, 400, {
      ok: false,
      field: 'lastName',
      error: 'Last name must be 80 characters or fewer.'
    }, getCorsHeaders(req));
    return;
  }

  const users = await loadUsers();
  const userIndex = users.findIndex((entry) => sameUserIdentifier(entry.username, session.username));
  if (userIndex === -1) {
    sendJson(res, 404, { ok: false, error: 'Account not found.' }, getCorsHeaders(req));
    return;
  }

  users[userIndex].contactEmail = normalizeContactEmail(contactEmail);
  users[userIndex].firstName = firstName;
  users[userIndex].lastName = lastName;
  await saveUsers(users);

  const updatedUser = users[userIndex];
  updateSession(session.id, {
    contactEmail: getUserContactEmail(updatedUser),
    firstName: normalizeProfileName(updatedUser.firstName),
    lastName: normalizeProfileName(updatedUser.lastName)
  });

  sendJson(res, 200, {
    ok: true,
    user: serializeUser(updatedUser)
  }, getCorsHeaders(req));
}

async function handleContactRequest(req, res) {
  const contactLimit = checkRateLimit(`contact:ip:${getClientIp(req)}`, config.rateLimits.contactPerIp);
  if (!contactLimit.allowed) {
    sendJson(res, 429, { ok: false, error: 'Too many requests. Please try again later.' }, {
      ...getCorsHeaders(req),
      'Retry-After': String(contactLimit.retryAfterSeconds)
    });
    return;
  }

  let payload;
  try {
    payload = JSON.parse(await readRequestBody(req, 32 * 1024));
  } catch (error) {
    sendJson(res, error.statusCode || 400, { ok: false, error: 'Invalid JSON payload.' }, getCorsHeaders(req));
    return;
  }

  const fullName = typeof payload.fullName === 'string'
    ? payload.fullName.trim()
    : typeof payload.name === 'string'
      ? payload.name.trim()
      : '';
  const email = typeof payload.email === 'string' ? payload.email.trim() : '';
  const phone = typeof payload.phone === 'string' ? payload.phone.trim() : '';
  const message = typeof payload.message === 'string' ? payload.message.trim() : '';
  const source = typeof payload.source === 'string' ? payload.source.trim() : 'login-denied';

  if (!fullName) {
    sendJson(res, 400, { ok: false, error: 'Please enter your full name.' }, getCorsHeaders(req));
    return;
  }

  if (!isEmailAddress(email)) {
    sendJson(res, 400, { ok: false, error: 'Please enter a valid email address.' }, getCorsHeaders(req));
    return;
  }

  if (!phone && !message) {
    sendJson(res, 400, { ok: false, error: 'Please share a phone number or a short note.' }, getCorsHeaders(req));
    return;
  }

  const request = {
    id: randomBytes(12).toString('hex'),
    createdAt: new Date().toISOString(),
    fullName: fullName.slice(0, 120),
    email: email.slice(0, 180),
    phone: phone.slice(0, 80),
    message: message.slice(0, 1000),
    source: source.slice(0, 80),
    userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
    ip: String(req.socket.remoteAddress || '').slice(0, 80)
  };

  const requests = await loadContactRequests();
  requests.unshift(request);
  await saveContactRequests(requests.slice(0, 500));

  void notifyContactRequest(request).catch((error) => {
    console.error(`[Yalla-Chess contact] notification failed for ${request.email}: ${error.message}`);
  });

  sendJson(res, 200, {
    ok: true,
    requestId: request.id
  }, getCorsHeaders(req));
}

function handleMe(req, res) {
  const session = getSessionFromRequest(req);
  if (!session) {
    sendJson(res, 401, { ok: false, error: 'Not authenticated.' }, getCorsHeaders(req));
    return;
  }

  sendJson(res, 200, {
    ok: true,
    user: serializeUser(session, session.phone || '')
  }, getCorsHeaders(req));
}

async function handleDashboard(req, res) {
  const session = getSessionFromRequest(req);
  if (!session) {
    sendJson(res, 401, { ok: false, error: 'Not authenticated.' }, getCorsHeaders(req));
    return;
  }

  const groups = await loadGroups();
  // A teacher sees the groups they teach; a student the ones they are in.
  const taught = session.role === 'teacher' ? teacherGroupIds(teacherForPhone(session.phone)) : new Set();
  // A parent signing in sees the groups of all their children.
  const family = session.role === 'student' ? new Set(familyStudents(session.phone).flatMap(groupIdsOf)) : new Set();
  const visibleSource = canManageGroups(session)
    ? groups
    : groups.filter((group) => {
      if (taught.has(group.id) || family.has(group.id)) return true;
      const members = normalizeGroupMembers(group.members);
      return members.some((member) => sameUserIdentifier(member, session.username) || sameUserIdentifier(member, session.phone));
    });

  const visibleGroups = visibleSource
    .map((group) => serializeDashboardGroup(group, session))
    .sort((a, b) => new Date(a.nextLessonAt).getTime() - new Date(b.nextLessonAt).getTime());

  sendJson(res, 200, {
    ok: true,
    serverTime: new Date().toISOString(),
    user: serializeUser(session, session.phone || ''),
    activeGroupId: visibleGroups[0]?.id || '',
    groups: visibleGroups,
    // A family with no group that already asked for a place in one.
    joinRequested: session.role === 'student' && !visibleGroups.length && openGroupRequests(session.phone).length > 0
  }, getCorsHeaders(req));
}

// The portal's "I want to join a group" button, for a family in no group.
async function handleJoinRequest(req, res) {
  const session = getSessionFromRequest(req);
  if (!session) {
    sendJson(res, 401, { ok: false, error: 'Not authenticated.' }, getCorsHeaders(req));
    return;
  }
  if (session.role !== 'student' || !session.phone) {
    sendJson(res, 403, { ok: false, error: 'Not authorized.' }, getCorsHeaders(req));
    return;
  }
  const parentName = [normalizeProfileName(session.firstName), normalizeProfileName(session.lastName)].filter(Boolean).join(' ');
  const created = requestGroupPlace(session.phone, familyStudents(session.phone), parentName);
  if (created.length) logInfo('portal.join_request', { leads: created.length });
  sendJson(res, 200, { ok: true, joinRequested: true }, getCorsHeaders(req));
}

async function handleGroupCreate(req, res) {
  const session = getSessionFromRequest(req);
  if (!session) {
    sendJson(res, 401, { ok: false, error: 'Not authenticated.' }, getCorsHeaders(req));
    return;
  }

  if (!canManageGroups(session)) {
    sendJson(res, 403, { ok: false, error: 'Not authorized.' }, getCorsHeaders(req));
    return;
  }

  let payload;
  try {
    payload = JSON.parse(await readRequestBody(req));
  } catch (error) {
    sendJson(res, error.statusCode || 400, { ok: false, error: 'Invalid JSON payload.' }, getCorsHeaders(req));
    return;
  }

  const groups = await loadGroups();
  let group;

  try {
    group = buildNewGroup(payload || {}, groups);
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error.message || 'Unable to create group.' }, getCorsHeaders(req));
    return;
  }

  group.updatedBy = session.username;
  groups.push(group);

  await saveGroups(groups);

  sendJson(res, 200, {
    ok: true,
    group: serializeDashboardGroup(group, session),
    serverTime: new Date().toISOString()
  }, getCorsHeaders(req));
}

async function handleGroupUpdate(req, res, groupId) {
  const session = getSessionFromRequest(req);
  if (!session) {
    sendJson(res, 401, { ok: false, error: 'Not authenticated.' }, getCorsHeaders(req));
    return;
  }

  if (!canManageGroups(session)) {
    sendJson(res, 403, { ok: false, error: 'Not authorized.' }, getCorsHeaders(req));
    return;
  }

  let payload;
  try {
    payload = JSON.parse(await readRequestBody(req));
  } catch (error) {
    sendJson(res, error.statusCode || 400, { ok: false, error: 'Invalid JSON payload.' }, getCorsHeaders(req));
    return;
  }

  const groups = await loadGroups();
  const index = groups.findIndex((group) => group.id === groupId);
  if (index === -1) {
    sendJson(res, 404, { ok: false, error: 'Group not found.' }, getCorsHeaders(req));
    return;
  }

  let nextGroup;
  try {
    nextGroup = applyGroupPatch(groups[index], payload || {});
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error.message || 'Unable to update group.' }, getCorsHeaders(req));
    return;
  }

  if (!nextGroup) {
    sendJson(res, 400, { ok: false, error: 'No changes provided.' }, getCorsHeaders(req));
    return;
  }

  nextGroup.updatedBy = session.username;
  groups[index] = nextGroup;
  await saveGroups(groups);

  sendJson(res, 200, {
    ok: true,
    group: serializeDashboardGroup(groups[index], session),
    serverTime: new Date().toISOString()
  }, getCorsHeaders(req));
}

async function handleGroupDelete(req, res, groupId) {
  const session = getSessionFromRequest(req);
  if (!session) {
    sendJson(res, 401, { ok: false, error: 'Not authenticated.' }, getCorsHeaders(req));
    return;
  }

  if (!canManageGroups(session)) {
    sendJson(res, 403, { ok: false, error: 'Not authorized.' }, getCorsHeaders(req));
    return;
  }

  const groups = await loadGroups();
  const nextGroups = groups.filter((group) => group.id !== groupId);
  if (nextGroups.length === groups.length) {
    sendJson(res, 404, { ok: false, error: 'Group not found.' }, getCorsHeaders(req));
    return;
  }

  if (groupHasStudents(groupId)) {
    sendJson(res, 409, { ok: false, error: 'Move or remove the group\'s students first.' }, getCorsHeaders(req));
    return;
  }

  await saveGroups(nextGroups);
  forgetGroup(groupId);

  sendJson(res, 200, {
    ok: true,
    serverTime: new Date().toISOString()
  }, getCorsHeaders(req));
}

// ------------------------------------------------------ business management
//
// Everything under /api/business/* is for teachers. Reads run directly;
// writes go through the write lock because some of them also rewrite the
// portal's users and groups collections.

function removePhoneFromGroups(groups, phone, updatedBy) {
  let changed = false;
  for (const group of groups) {
    const before = normalizeGroupMembers(group.members);
    const after = before.filter((member) => !sameUserIdentifier(member, phone));
    if (after.length !== before.length) {
      group.members = after;
      group.updatedAt = new Date().toISOString();
      group.updatedBy = updatedBy;
      changed = true;
    }
  }
  return changed;
}

// Keeps the member portal consistent with a student record: a student with a
// portal phone gets a sign-in account, and appears in exactly the group they
// are assigned to.
async function syncStudentPortal(student, previous, session) {
  const nextPhone = normalizePhone(student?.userPhone || '');
  const previousPhone = normalizePhone(previous?.userPhone || '');
  const actor = session?.username || '';

  if (nextPhone) {
    const users = await loadUsers();
    const index = findUserIndexByIdentifier(users, nextPhone);
    if (index === -1) {
      users.push(normalizeUserRecord({
        role: 'student',
        username: nextPhone,
        phone: nextPhone,
        firstName: student.firstName,
        lastName: student.lastName,
        contactEmail: student.parentEmail,
        planName: student.lessonType === 'private' ? 'Private lessons' : student.lessonType === 'spontaneous' ? 'Occasional lessons' : 'Group lessons'
      }));
      await saveUsers(users);
      logInfo('business.portal_account_created', { phone: nextPhone, student: student.id });
    } else if (users[index].role === 'student' && (users[index].firstName !== student.firstName || users[index].lastName !== student.lastName)) {
      users[index] = normalizeUserRecord({ ...users[index], firstName: student.firstName, lastName: student.lastName });
      await saveUsers(users);
    }
  }

  const groups = await loadGroups();
  let changed = false;
  if (previousPhone && previousPhone !== nextPhone) changed = removePhoneFromGroups(groups, previousPhone, actor) || changed;
  if (nextPhone) {
    const active = ['active', 'trial'].includes(student.status);
    const groupIds = groupIdsOf(student);
    for (const group of groups) {
      const members = normalizeGroupMembers(group.members);
      const has = members.some((member) => sameUserIdentifier(member, nextPhone));
      const shouldHave = active && groupIds.includes(group.id);
      if (has === shouldHave) continue;
      group.members = shouldHave ? [...members, nextPhone] : members.filter((member) => !sameUserIdentifier(member, nextPhone));
      group.updatedAt = new Date().toISOString();
      group.updatedBy = actor;
      changed = true;
    }
  }
  if (changed) await saveGroups(groups);
}

// A teacher record with a phone is a sign-in: saving it creates or updates a
// teacher account, and removing the record or its phone closes the account.
// An admin's account is left as it is, so the owner can be on the teachers
// list too. A phone that already signs in a student is refused before
// anything changes.
async function syncTeacherAccount(teacher, previous) {
  const nextPhone = normalizePhone(teacher?.phone || '');
  const previousPhone = normalizePhone(previous?.phone || '');
  const users = await loadUsers();
  const [firstName = '', ...rest] = String(teacher?.name || '').trim().split(/\s+/);
  const names = { firstName, lastName: rest.join(' ') };

  const nextIndex = nextPhone ? findUserIndexByIdentifier(users, nextPhone) : -1;
  if (nextIndex !== -1 && users[nextIndex].role === 'student') {
    throw new HttpError(409, 'This phone number already signs in a student. Use a different number for the teacher.');
  }
  const previousIndex = previousPhone && previousPhone !== nextPhone ? findUserIndexByIdentifier(users, previousPhone) : -1;
  const previousAccount = previousIndex !== -1 && users[previousIndex].role === 'teacher' ? users[previousIndex] : null;

  let changed = false;
  if (nextPhone && nextIndex === -1) {
    if (previousAccount) {
      // A new number moves the account; sessions on the old number end.
      deleteSessionsForUser(previousAccount.username);
      users[previousIndex] = normalizeUserRecord({ ...previousAccount, username: nextPhone, phone: nextPhone, ...names });
    } else {
      users.push(normalizeUserRecord({ role: 'teacher', username: nextPhone, phone: nextPhone, contactEmail: teacher.email, ...names }));
      logInfo('business.teacher_account_created', { phone: nextPhone, teacher: teacher.id });
    }
    changed = true;
  } else {
    if (nextIndex !== -1 && users[nextIndex].role === 'teacher' && (users[nextIndex].firstName !== names.firstName || users[nextIndex].lastName !== names.lastName)) {
      users[nextIndex] = normalizeUserRecord({ ...users[nextIndex], ...names });
      changed = true;
    }
    if (previousAccount) {
      deleteSessionsForUser(previousAccount.username);
      users.splice(previousIndex, 1);
      logInfo('business.teacher_account_removed', { phone: previousPhone });
      changed = true;
    }
  }
  if (changed) await saveUsers(users);
}

async function handleBusiness(req, res, url) {
  const session = getSessionFromRequest(req);
  if (!session) {
    sendJson(res, 401, { ok: false, error: 'Not authenticated.' }, getCorsHeaders(req));
    return;
  }

  if (!isStaff(session)) {
    sendJson(res, 403, { ok: false, error: 'Not authorized.' }, getCorsHeaders(req));
    return;
  }

  // A teacher's view is built from their teacher record, found by phone.
  const teacher = session.role === 'teacher' ? teacherForPhone(session.phone) : null;
  if (session.role === 'teacher' && !teacher) {
    sendJson(res, 403, { ok: false, error: 'This account is not linked to a teacher. Ask the admin to add your phone number to your teacher record.' }, getCorsHeaders(req));
    return;
  }

  const path = url.pathname.slice('/api/business'.length) || '/';
  const method = req.method;
  let bodyCache;
  const ctx = {
    session,
    url,
    teacher,
    async body() {
      if (bodyCache !== undefined) return bodyCache;
      try {
        // PGN uploads can be a few megabytes of text.
        const raw = await readRequestBody(req, 8 * 1024 * 1024);
        bodyCache = raw ? JSON.parse(raw) : {};
      } catch (error) {
        const err = new Error('Invalid JSON payload.');
        err.statusCode = error.statusCode || 400;
        throw err;
      }
      if (!bodyCache || typeof bodyCache !== 'object' || Array.isArray(bodyCache)) bodyCache = {};
      return bodyCache;
    },
    groups: () => loadGroups(),
    // Synchronous, so a business route can save groups inside a transaction.
    saveGroups: (groups) => replaceGroups(normalizeGroupsPayload({ groups })),
    // The portal's own group edit (name, schedule, Zoom link), applied
    // without saving; null when it changes nothing.
    applyGroupPatch: (group, patch) => {
      const next = applyGroupPatch(group, patch);
      if (next) next.updatedBy = session.username;
      return next;
    },
    syncStudentPortal: (student, previous) => syncStudentPortal(student, previous, session),
    syncTeacherAccount
  };

  const run = () => handleBusinessRequest(method, path, ctx);
  const result = method === 'GET' ? await run() : await withWriteLock(run);
  sendJson(res, result.status, result.payload, getCorsHeaders(req));
}

function handleLogout(req, res) {
  const cookies = parseCookies(req.headers.cookie || '');
  const sessionId = cookies[SESSION_COOKIE];
  if (sessionId) deleteSession(sessionId);

  sendJson(res, 200, { ok: true }, {
    'Set-Cookie': buildClearedSessionCookie()
  }, getCorsHeaders(req));
}

// Long-lived caching for media, revalidation for the app shell. index.html is
// never cached because it contains the whole application.
function getCacheControl(type) {
  if (type.startsWith('text/html')) return 'no-cache';
  if (type.startsWith('video/') || type.startsWith('image/') || type.startsWith('font/')) return 'public, max-age=86400';
  return 'no-cache';
}

function buildEtag(fileStat) {
  return `W/"${fileStat.size.toString(16)}-${Math.floor(fileStat.mtimeMs).toString(16)}"`;
}

// Parse a single byte range. Multi-range requests are answered in full, which
// is allowed and is all any browser needs for media seeking.
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!match) return null;

  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return null;

  let start;
  let end;

  if (rawStart === '') {
    // Suffix form: the last N bytes.
    const length = Number(rawEnd);
    if (!Number.isFinite(length) || length <= 0) return null;
    start = Math.max(0, size - length);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === '' ? size - 1 : Number(rawEnd);
  }

  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start > end || start >= size) return { unsatisfiable: true };

  return { start, end: Math.min(end, size - 1) };
}

function resolveStaticPath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null; // Malformed percent-encoding.
  }

  if (decoded.includes('\0')) return null;

  const safePath = normalize(decoded).replace(/^(\.\.(\/|\\|$))+/, '');
  const absolute = resolve(ROOT, `.${safePath}`);

  // Prefix alone would also match a sibling directory such as <ROOT>-backup.
  if (absolute !== ROOT && !absolute.startsWith(ROOT + sep)) return null;

  return absolute;
}

async function serveStatic(req, res, pathname) {
  const requested = pathname === '/' ? '/index.html' : pathname;
  const absolute = resolveStaticPath(requested);

  if (!absolute) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  let fileStat;
  try {
    fileStat = await stat(absolute);
    if (!fileStat.isFile()) throw new Error('Not a file');
  } catch {
    // A request for a missing asset must be a 404, not the app shell with a
    // 200, which hides broken references from browsers and monitoring. Paths
    // without an extension fall through to the single-page app.
    if (extname(absolute)) {
      sendText(res, 404, 'Not Found');
      return;
    }

    await serveStatic(req, res, '/index.html');
    return;
  }

  const type = MIME_TYPES[extname(absolute).toLowerCase()] || 'application/octet-stream';
  const etag = buildEtag(fileStat);
  const lastModified = new Date(fileStat.mtimeMs).toUTCString();

  const baseHeaders = {
    'Content-Type': type,
    'Cache-Control': getCacheControl(type),
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Last-Modified': lastModified
  };

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, baseHeaders);
    res.end();
    return;
  }

  const range = req.headers.range ? parseRange(req.headers.range, fileStat.size) : null;

  if (range?.unsatisfiable) {
    res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${fileStat.size}` });
    res.end();
    return;
  }

  // Serving a video without this means re-sending the whole file for
  // every seek, and browsers cannot scrub at all.
  if (range) {
    const length = range.end - range.start + 1;
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${range.start}-${range.end}/${fileStat.size}`,
      'Content-Length': String(length)
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    createReadStream(absolute, { start: range.start, end: range.end }).pipe(res);
    return;
  }

  res.writeHead(200, { ...baseHeaders, 'Content-Length': String(fileStat.size) });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  createReadStream(absolute).pipe(res);
}

// ------------------------------------------------- automatic WhatsApp

// Where Twilio reports on each message sent; without a public origin there
// is no address Twilio could reach, so no reports are asked for.
function whatsAppStatusCallback() {
  return config.publicOrigin ? `${config.publicOrigin}/api/whatsapp/status` : '';
}

let autoMessagesRunning = false;

// Under the write lock, like any other change to the data; a run still in
// progress makes the next one skip rather than queue up behind it.
async function runAutoMessagesOnce(now = new Date()) {
  if (autoMessagesRunning) return null;
  autoMessagesRunning = true;
  try {
    return await withWriteLock(async () => runAutoMessages({ groups: await loadGroups(), now, statusCallback: whatsAppStatusCallback() }));
  } finally {
    autoMessagesRunning = false;
  }
}

function startAutoMessages() {
  const tick = () => runAutoMessagesOnce().catch((error) => logError('auto_messages.failed', error));
  // A first run soon after boot catches up on what came due while the
  // server was asleep or restarting.
  setTimeout(tick, 15_000).unref();
  setInterval(tick, 60_000).unref();
}

// A Twilio webhook: form fields, signed with the account's auth token over
// the exact URL Twilio called. Anything unsigned is refused.
async function readTwilioWebhook(req, res) {
  let raw;
  try {
    raw = await readRequestBody(req, 64 * 1024);
  } catch (error) {
    sendText(res, error.statusCode || 400, 'Bad Request');
    return null;
  }
  const params = Object.fromEntries(new URLSearchParams(raw));
  const origin = config.publicOrigin || `http://${req.headers.host || '127.0.0.1'}`;
  if (!isValidTwilioSignature({ url: `${origin}${req.url}`, params, signature: req.headers['x-twilio-signature'] }, getWhatsAppConfig().authToken)) {
    logWarn('whatsapp.webhook_rejected', { path: req.url?.split('?')[0] });
    sendText(res, 403, 'Forbidden');
    return null;
  }
  return params;
}

async function handleWhatsAppStatus(req, res) {
  const params = await readTwilioWebhook(req, res);
  if (!params) return;
  await withWriteLock(async () => recordDeliveryStatus({
    sid: params.MessageSid || params.SmsSid || '',
    status: String(params.MessageStatus || params.SmsStatus || '').toLowerCase(),
    errorCode: params.ErrorCode || '',
    errorMessage: params.ErrorMessage || ''
  }));
  sendText(res, 200, '');
}

const escapeXml = (value) => String(value).replace(/[<>&'"]/g, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[char]);

// A parent wrote to the reminders number. Nobody reads it, so they get the
// automatic reply, or, when they asked to stop, are taken off the automatic
// messages and told so. The answer goes in the webhook's own TwiML
// response: replying to someone who just wrote needs no approved template.
async function handleWhatsAppInbound(req, res) {
  const params = await readTwilioWebhook(req, res);
  if (!params) return;
  const from = String(params.From || '').replace(/^whatsapp:/, '');
  logInfo('whatsapp.inbound', { from: from.slice(0, -4).replace(/\d/g, '•') + from.slice(-4) });
  const reply = await withWriteLock(async () => answerInbound({ from, body: params.Body || '' }));
  const twiml = reply ? `<Response><Message>${escapeXml(reply)}</Message></Response>` : '<Response/>';
  sendText(res, 200, `<?xml version="1.0" encoding="UTF-8"?>${twiml}`, 'text/xml; charset=utf-8');
}

// Runs the automatic messages as if it were `now`, for tests.
async function handleDebugAutoMessages(req, res) {
  if (!config.enableDebugEndpoints) {
    sendJson(res, 404, { ok: false, error: 'Not found.' }, getCorsHeaders(req));
    return;
  }
  let payload = {};
  try {
    payload = JSON.parse((await readRequestBody(req)) || '{}');
  } catch {
    sendJson(res, 400, { ok: false, error: 'Invalid JSON payload.' });
    return;
  }
  const now = payload.now ? new Date(payload.now) : new Date();
  if (Number.isNaN(now.getTime())) {
    sendJson(res, 400, { ok: false, error: 'Invalid time.' });
    return;
  }
  // Wait for a run already under way rather than skip.
  while (autoMessagesRunning) await new Promise((resolve) => setTimeout(resolve, 20));
  sendJson(res, 200, { ok: true, summary: await runAutoMessagesOnce(now) });
}

// ------------------------------------------- lesson summaries from Zoom

let lessonSummariesRunning = false;

// Only the change to the lesson takes the write lock: the calls to Zoom
// and Claude in between can take a minute and must not hold up the admin.
async function runLessonSummariesOnce(now = new Date()) {
  if (lessonSummariesRunning) return null;
  lessonSummariesRunning = true;
  try {
    return await runLessonSummaries({ groups: await loadGroups(), now, write: (change) => withWriteLock(async () => change()) });
  } finally {
    lessonSummariesRunning = false;
  }
}

function startLessonSummaries() {
  const tick = () => runLessonSummariesOnce().catch((error) => logError('lesson_summaries.failed', error));
  setTimeout(tick, 60_000).unref();
  setInterval(tick, 5 * 60_000).unref();
}

// Runs the lesson summaries as if it were `now`, for tests; `fresh` forgets
// which lessons were waiting for a transcript.
async function handleDebugLessonSummaries(req, res) {
  if (!config.enableDebugEndpoints) {
    sendJson(res, 404, { ok: false, error: 'Not found.' }, getCorsHeaders(req));
    return;
  }
  let payload = {};
  try {
    payload = JSON.parse((await readRequestBody(req)) || '{}');
  } catch {
    sendJson(res, 400, { ok: false, error: 'Invalid JSON payload.' });
    return;
  }
  const now = payload.now ? new Date(payload.now) : new Date();
  if (Number.isNaN(now.getTime())) {
    sendJson(res, 400, { ok: false, error: 'Invalid time.' });
    return;
  }
  if (payload.fresh) forgetWaiting();
  while (lessonSummariesRunning) await new Promise((resolve) => setTimeout(resolve, 20));
  sendJson(res, 200, { ok: true, summary: await runLessonSummariesOnce(now) });
}

// ------------------------------------------------------------ PayMe

// One look at PayMe per link at a time; a look already under way answers
// for the callbacks that arrive meanwhile.
const paymeChecking = new Map();

// Asks PayMe about one link and applies the answer. The question goes out
// without the write lock (it can take seconds); only the change takes it.
function checkPaymeSale(id) {
  if (paymeChecking.has(id)) return paymeChecking.get(id);
  const run = (async () => {
    const sale = businessStore.paymeSales.get(id);
    if (!sale) return null;
    const state = await fetchPaymeSaleState(sale);
    const result = await withWriteLock(async () => applyPaymeSaleState(id, state));
    if (result.recorded) logInfo('payme.payment_recorded', { sale: id, student: sale.studentId });
    if (result.sale?.checkError) logWarn('payme.check_failed', { sale: id, error: result.sale.checkError });
    return result;
  })().finally(() => paymeChecking.delete(id));
  paymeChecking.set(id, run);
  return run;
}

let paymeRecheckRunning = false;

async function runPaymeRecheck(now = new Date()) {
  if (paymeRecheckRunning) return null;
  paymeRecheckRunning = true;
  try {
    const due = paymeSalesToCheck(now);
    for (const sale of due) {
      try {
        await checkPaymeSale(sale.id);
      } catch (error) {
        logError('payme.recheck_failed', error, { sale: sale.id });
      }
    }
    return { checked: due.length };
  } finally {
    paymeRecheckRunning = false;
  }
}

// Callbacks can be lost, and without a public origin none are asked for,
// so every open link is also looked up on a timer.
function startPaymeRecheck() {
  const tick = () => runPaymeRecheck().catch((error) => logError('payme.recheck_failed', error));
  setTimeout(tick, 30_000).unref();
  setInterval(tick, 5 * 60_000).unref();
}

// PayMe's server-to-server callback, form-encoded. It is unsigned for a
// direct seller, so its content decides nothing: it only says which of our
// links to look up. PayMe wants an answer within five seconds, so it gets
// one at once and the look-up runs after.
async function handlePaymeCallback(req, res) {
  let raw;
  try {
    raw = await readRequestBody(req, 64 * 1024);
  } catch (error) {
    sendText(res, error.statusCode || 400, 'Bad Request');
    return;
  }
  const params = new URLSearchParams(raw);
  const paymeSaleId = String(params.get('payme_sale_id') || '').slice(0, 80);
  const sale = findPaymeSaleByPaymeId(paymeSaleId);
  logInfo('payme.callback', { notifyType: String(params.get('notify_type') || '').slice(0, 40), sale: sale?.id || '', known: Boolean(sale) });
  sendText(res, 200, 'OK');
  if (sale) checkPaymeSale(sale.id).catch((error) => logError('payme.callback_check_failed', error, { sale: sale.id }));
}

const PAID_PAGE = `<!doctype html>
<html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Yalla Chess · תודה</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f4ee;color:#1f2a24;font:17px/1.6 system-ui,-apple-system,"Segoe UI",Arial,sans-serif}
  main{max-width:420px;margin:24px 16px;padding:32px 24px;background:#fff;border-radius:16px;box-shadow:0 2px 16px rgba(0,0,0,.06);text-align:center}
  h1{font-size:24px;margin:0 0 8px}
  p{margin:6px 0}
  .en{direction:ltr;color:#5b6660;font-size:15px;margin-top:20px;border-top:1px solid #eee;padding-top:16px}
  img{width:64px;height:64px;margin-bottom:8px}
</style></head>
<body><main>
  <img src="/logo.png" alt="">
  <h1>התשלום התקבל, תודה!</h1>
  <p>הקבלה תישלח אליכם מ-PayMe.</p>
  <p>אפשר לסגור את החלון, או <a href="/">לחזור לאתר</a>.</p>
  <div class="en"><p><strong>Payment received, thank you!</strong></p><p>PayMe will send you the receipt. You can close this window or <a href="/">go back to the site</a>.</p></div>
</main></body></html>`;

// Where PayMe sends the parent after paying: /paid/<our order id>. The page
// only thanks them; the order id prompts a look-up, which is what decides.
function handlePaidPage(req, res, url) {
  const id = decodeURIComponent(url.pathname.slice('/paid/'.length)).slice(0, 80);
  if (id && businessStore.paymeSales.get(id)) checkPaymeSale(id).catch((error) => logError('payme.return_check_failed', error, { sale: id }));
  sendText(res, 200, PAID_PAGE, 'text/html; charset=utf-8', { 'Cache-Control': 'no-store' });
}

// Runs the PayMe re-check as if it were `now`, for tests.
async function handleDebugPaymeRecheck(req, res) {
  if (!config.enableDebugEndpoints) {
    sendJson(res, 404, { ok: false, error: 'Not found.' }, getCorsHeaders(req));
    return;
  }
  let payload = {};
  try {
    payload = JSON.parse((await readRequestBody(req)) || '{}');
  } catch {
    sendJson(res, 400, { ok: false, error: 'Invalid JSON payload.' });
    return;
  }
  const now = payload.now ? new Date(payload.now) : new Date();
  while (paymeRecheckRunning) await new Promise((resolve) => setTimeout(resolve, 20));
  sendJson(res, 200, { ok: true, summary: await runPaymeRecheck(now) });
}

// ------------------------------------------------- nightly backup email

let backupEmailRunning = false;

// Everything in the database, emailed to the owner once every evening. The
// file is built from one synchronous read; only marking the day as done
// takes the write lock.
async function runBackupEmailOnce(now = new Date(), { force = false } = {}) {
  if (backupEmailRunning) return null;
  backupEmailRunning = true;
  try {
    const summary = await runBackupEmail({
      groups: await loadGroups(),
      now,
      to: config.backupEmailTo,
      hour: config.backupEmailHour,
      send: sendResendMail,
      write: (change) => withWriteLock(async () => change()),
      force
    });
    if (summary.sent) logInfo('backup_email.sent', { date: summary.date, ...summary.counts, bytes: summary.files.reduce((sum, file) => sum + file.bytes, 0) });
    return summary;
  } finally {
    backupEmailRunning = false;
  }
}

// Checked every few minutes rather than scheduled for one instant, so an
// evening when the server was restarting or asleep at the hour still gets
// its backup as soon as it is back.
function startBackupEmail() {
  if (!config.backupEmailTo) return;
  const tick = () => runBackupEmailOnce().catch((error) => logError('backup_email.failed', error));
  setTimeout(tick, 45_000).unref();
  setInterval(tick, 5 * 60_000).unref();
}

// Runs the backup email as if it were `now`, for tests; `force` sends it
// whatever the hour and even if today's already went out.
async function handleDebugBackupEmail(req, res) {
  if (!config.enableDebugEndpoints) {
    sendJson(res, 404, { ok: false, error: 'Not found.' }, getCorsHeaders(req));
    return;
  }
  let payload = {};
  try {
    payload = JSON.parse((await readRequestBody(req)) || '{}');
  } catch {
    sendJson(res, 400, { ok: false, error: 'Invalid JSON payload.' });
    return;
  }
  const now = payload.now ? new Date(payload.now) : new Date();
  if (Number.isNaN(now.getTime())) {
    sendJson(res, 400, { ok: false, error: 'Invalid time.' });
    return;
  }
  while (backupEmailRunning) await new Promise((resolve) => setTimeout(resolve, 20));
  try {
    sendJson(res, 200, { ok: true, summary: await runBackupEmailOnce(now, { force: Boolean(payload.force) }) });
  } catch (error) {
    sendJson(res, 502, { ok: false, error: error.message });
  }
}

async function handleRequest(req, res) {
  clearExpiredSessions();
  pruneRateLimits();

  // Set before any handler writes, so every response carries them. Values
  // passed later to writeHead take precedence over these.
  for (const [header, value] of Object.entries(getSecurityHeaders())) {
    res.setHeader(header, value);
  }

  if (!req.url) {
    sendText(res, 400, 'Bad Request');
    return;
  }

  const url = new URL(req.url, 'http://127.0.0.1');

  // Unauthenticated liveness probe for the reverse proxy or container runtime.
  if (url.pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
    sendJson(res, 200, { ok: true, status: 'ok', uptimeSeconds: Math.round(process.uptime()) });
    return;
  }

  // Crawlers: index the landing page, keep out of the API. Both files use
  // PUBLIC_ORIGIN so they follow the domain without a code change.
  if ((url.pathname === '/robots.txt' || url.pathname === '/sitemap.xml') && (req.method === 'GET' || req.method === 'HEAD')) {
    const origin = config.publicOrigin || `http://${req.headers.host || '127.0.0.1'}`;
    const headers = { 'Cache-Control': 'public, max-age=86400' };
    if (url.pathname === '/robots.txt') {
      sendText(res, 200, `User-agent: *\nDisallow: /api/\nDisallow: /healthz\n\nSitemap: ${origin}/sitemap.xml\n`, 'text/plain; charset=utf-8', headers);
    } else {
      sendText(res, 200, `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${origin}/</loc></url>\n  <url><loc>${origin}/tournament</loc></url>\n</urlset>\n`, 'application/xml; charset=utf-8', headers);
    }
    return;
  }

  // The session cookie is SameSite, but reject cross-site state changes
  // explicitly rather than relying on that alone.
  if (url.pathname.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    if (isForbiddenCrossSiteWrite(req)) {
      logWarn('cors.blocked_write', { path: url.pathname, origin: req.headers.origin });
      sendJson(res, 403, { ok: false, error: 'Cross-site requests are not allowed.' });
      return;
    }
  }

  if (url.pathname === '/api/login' && req.method === 'POST') {
    await handleLogin(req, res);
    return;
  }

  if (url.pathname === '/api/login/verify' && req.method === 'POST') {
    await handleLoginVerify(req, res);
    return;
  }

  if (url.pathname === '/api/debug/otp' && req.method === 'GET') {
    handleDebugOtp(req, res, url);
    return;
  }

  if (url.pathname === '/api/debug/session' && req.method === 'GET') {
    await handleDebugSession(req, res, url);
    return;
  }

  if (url.pathname === '/api/debug/auto-messages' && req.method === 'POST') {
    await handleDebugAutoMessages(req, res);
    return;
  }

  if (url.pathname === '/api/debug/lesson-summaries' && req.method === 'POST') {
    await handleDebugLessonSummaries(req, res);
    return;
  }

  if (url.pathname === '/api/debug/payme-recheck' && req.method === 'POST') {
    await handleDebugPaymeRecheck(req, res);
    return;
  }

  if (url.pathname === '/api/debug/backup-email' && req.method === 'POST') {
    await handleDebugBackupEmail(req, res);
    return;
  }

  if (url.pathname === '/api/payme/callback' && req.method === 'POST') {
    await handlePaymeCallback(req, res);
    return;
  }

  if (url.pathname.startsWith('/paid/') && (req.method === 'GET' || req.method === 'HEAD')) {
    handlePaidPage(req, res, url);
    return;
  }

  if (url.pathname === '/api/whatsapp/status' && req.method === 'POST') {
    await handleWhatsAppStatus(req, res);
    return;
  }

  if (url.pathname === '/api/whatsapp/inbound' && req.method === 'POST') {
    await handleWhatsAppInbound(req, res);
    return;
  }

  if (url.pathname.startsWith('/api/') && req.method === 'OPTIONS') {
    sendText(res, 204, '', 'text/plain; charset=utf-8', {
      ...getCorsHeaders(req),
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Accept',
      'Access-Control-Max-Age': '600'
    });
    return;
  }

  if (url.pathname === '/api/business' || url.pathname.startsWith('/api/business/')) {
    await handleBusiness(req, res, url);
    return;
  }

  // The public landing page's facts: no sign-in, nothing about who entered.
  if (url.pathname === '/api/public/tournament' && (req.method === 'GET' || req.method === 'HEAD')) {
    sendJson(res, 200, { ok: true, ...publicTournament(url.searchParams.get('id') || '') }, getCorsHeaders(req));
    return;
  }

  // The landing page's sign-up form: anyone, no sign-in. The school reads
  // each one in the admin app before anyone is registered.
  const signupMatch = /^\/api\/public\/tournament\/([^/]+)\/signup$/.exec(url.pathname);
  if (signupMatch && req.method === 'POST') {
    const limit = checkRateLimit(`signup:ip:${getClientIp(req)}`, config.rateLimits.contactPerIp);
    if (!limit.allowed) {
      sendJson(res, 429, { ok: false, error: 'rate_limited' }, { ...getCorsHeaders(req), 'Retry-After': String(limit.retryAfterSeconds) });
      return;
    }
    let payload;
    try {
      payload = JSON.parse((await readRequestBody(req, 8 * 1024)) || '{}');
    } catch (error) {
      sendJson(res, error.statusCode || 400, { ok: false, error: 'invalid_request' }, getCorsHeaders(req));
      return;
    }
    // A field people never see: a bot that fills it is told it worked.
    if (payload?.website) {
      sendJson(res, 200, { ok: true }, getCorsHeaders(req));
      return;
    }
    try {
      sendJson(res, 200, { ok: true, ...(await publicSignup(decodeURIComponent(signupMatch[1]), payload)) }, getCorsHeaders(req));
    } catch (error) {
      if (!Number.isInteger(error?.statusCode)) throw error;
      sendJson(res, error.statusCode, { ok: false, error: error.message }, getCorsHeaders(req));
    }
    return;
  }

  if (url.pathname === '/api/tournaments' || url.pathname.startsWith('/api/tournaments/')) {
    const session = getSessionFromRequest(req);
    if (!session) {
      sendJson(res, 401, { ok: false, error: 'Not authenticated.' }, getCorsHeaders(req));
      return;
    }
    const readBody = async () => {
      try {
        const parsed = JSON.parse((await readRequestBody(req)) || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch (error) {
        throw Object.assign(new Error('invalid_request'), { statusCode: error.statusCode || 400 });
      }
    };
    const result = await handleFamilyTournaments(req.method, url.pathname.slice('/api/tournaments'.length) || '/', session, readBody);
    sendJson(res, result.status, result.payload, getCorsHeaders(req));
    return;
  }

  if (url.pathname === '/api/me' && req.method === 'GET') {
    handleMe(req, res);
    return;
  }

  if (url.pathname === '/api/dashboard' && req.method === 'GET') {
    await handleDashboard(req, res);
    return;
  }

  if (url.pathname === '/api/groups' && req.method === 'POST') {
    await withWriteLock(() => handleGroupCreate(req, res));
    return;
  }

  const groupUpdateMatch = url.pathname.match(/^\/api\/groups\/([^/]+)$/);
  if (groupUpdateMatch && req.method === 'PATCH') {
    await withWriteLock(() => handleGroupUpdate(req, res, groupUpdateMatch[1]));
    return;
  }

  if (groupUpdateMatch && req.method === 'DELETE') {
    await withWriteLock(() => handleGroupDelete(req, res, groupUpdateMatch[1]));
    return;
  }

  if ((url.pathname === '/api/profile' || url.pathname === '/api/contact-email') && req.method === 'POST') {
    await withWriteLock(() => handleProfileUpdate(req, res));
    return;
  }

  if (url.pathname === '/api/join-request' && req.method === 'POST') {
    await withWriteLock(() => handleJoinRequest(req, res));
    return;
  }

  if (url.pathname === '/api/contact-request' && req.method === 'POST') {
    await withWriteLock(() => handleContactRequest(req, res));
    return;
  }

  if (url.pathname === '/api/logout' && req.method === 'POST') {
    handleLogout(req, res);
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    // The management app lives in its own directory; /admin and /admin/
    // both open it, and its assets resolve next to it.
    if (url.pathname === '/admin' || url.pathname === '/admin/') {
      await serveStatic(req, res, '/admin/index.html');
      return;
    }
    // The tournament landing page, shared as /tournament or /tournament/<id>.
    if (url.pathname === '/tournament' || url.pathname === '/tournament/' || /^\/tournament\/trn_[\w-]+\/?$/.test(url.pathname)) {
      await serveStatic(req, res, '/tournament/index.html');
      return;
    }
    await serveStatic(req, res, url.pathname);
    return;
  }

  sendText(res, 405, 'Method Not Allowed');
}

const server = createServer((req, res) => {
  const startedAt = process.hrtime.bigint();

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    // Static asset noise is not worth a line each; API traffic and errors are.
    if (req.url?.startsWith('/api/') || res.statusCode >= 400) {
      logInfo('request', {
        method: req.method,
        path: req.url?.split('?')[0],
        status: res.statusCode,
        durationMs: Math.round(durationMs)
      });
    }
  });

  // Without this a throwing handler becomes an unhandled rejection, which
  // terminates the process in Node 15 and later.
  handleRequest(req, res).catch((error) => {
    logError('request.failed', error, { method: req.method, path: req.url?.split('?')[0] });

    if (res.headersSent) {
      res.destroy();
      return;
    }

    sendJson(res, 500, { ok: false, error: 'Internal server error.' });
  });
});

// Give in-flight requests a chance to finish, then release the database so the
// WAL is folded back into the main file.
let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logInfo('server.shutdown', { signal });

  const timer = setTimeout(() => {
    logWarn('server.shutdown_forced', { signal });
    closeDatabase();
    process.exit(1);
  }, 10_000);
  timer.unref();

  server.close(() => {
    clearTimeout(timer);
    closeDatabase();
    logInfo('server.stopped', { signal });
    process.exit(0);
  });

  server.closeIdleConnections?.();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logError('process.unhandled_rejection', reason instanceof Error ? reason : new Error(String(reason)));
});

// An uncaught exception leaves the process in an undefined state, so log it and
// let the supervisor restart us rather than continuing to serve traffic.
process.on('uncaughtException', (error) => {
  logError('process.uncaught_exception', error);
  shutdown('uncaughtException');
});

// Import the JSON files this app used to persist to, exactly once. They are
// read and left untouched, so the originals remain as a backup.
async function readJsonFile(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function seedDatabase() {
  const usersJson = await readJsonFile(USERS_FILE);
  const groupsJson = await readJsonFile(GROUPS_FILE);
  const contactJson = await readJsonFile(CONTACT_REQUESTS_FILE);

  // The JSON file is from before teachers had their own sign-in, when every
  // staff account ran everything: its teachers are admins.
  let seedUsers = normalizeUserList((Array.isArray(usersJson?.users) ? usersJson.users : []).map((user) => (user?.role === 'teacher' ? { ...user, role: 'admin' } : user)));
  let seedGroups = normalizeGroupsPayload(groupsJson || {});
  const seedContact = normalizeContactRequestList(Array.isArray(contactJson?.requests) ? contactJson.requests : []);
  let source = 'auth-users.json';

  if (!seedUsers.length) {
    if (config.bootstrapTeacherPhone) {
      seedUsers = normalizeUserList([{
        role: 'admin',
        username: config.bootstrapTeacherPhone,
        phone: config.bootstrapTeacherPhone
      }]);
      source = 'BOOTSTRAP_TEACHER_PHONE';
    } else if (!config.isProduction) {
      // Demo accounts are a development convenience only; their phone numbers
      // are unroutable, but they have no business in a production database.
      seedUsers = normalizeUserList(DEFAULT_USERS);
      seedGroups = seedGroups.length ? seedGroups : DEFAULT_GROUPS.map(normalizeGroup);
      source = 'built-in defaults';
    }
  }

  return seedIfEmpty({ users: seedUsers, groups: seedGroups, contactRequests: seedContact, source });
}

const { problems, warnings } = validateConfig();
for (const warning of warnings) {
  logWarn('config.warning', { detail: warning });
}

if (problems.length) {
  for (const problem of problems) {
    logError('config.invalid', new Error(problem));
  }
  process.exit(78); // EX_CONFIG
}

// Before teachers had their own sign-in, every staff account was a
// "teacher" with full access. Once, make those accounts admins, except a
// phone on a teacher record other than the default teacher's (the owner):
// those are the teachers the narrower role is for.
async function splitStaffRoles() {
  if (getMeta('roles_split_at')) return;
  const users = await loadUsers();
  const owner = getSettings().teacherName;
  const staffPhones = new Set(teacherRecords.list().filter((teacher) => teacher.phone && teacher.name !== owner).map((teacher) => teacher.phone));
  const promoted = users.filter((user) => user.role === 'teacher' && !staffPhones.has(getUserPhone(user)));
  for (const user of promoted) user.role = 'admin';
  if (promoted.length) await saveUsers(users);
  setMeta('roles_split_at', new Date().toISOString());
  if (promoted.length) logInfo('db.roles_split', { admins: promoted.length });
}

// Every teacher record with a phone has its sign-in, including records
// saved before teachers could sign in.
async function syncTeacherAccounts() {
  for (const teacher of teacherRecords.list()) {
    if (!teacher.phone) continue;
    try {
      await syncTeacherAccount(teacher, teacher);
    } catch (error) {
      logWarn('business.teacher_account_skipped', { teacher: teacher.id, detail: error.message });
    }
  }
}

openDatabase();
openBusinessStore();
const pricesMigrated = migrateStudentPrices();
if (pricesMigrated) logInfo('business.prices_migrated', { students: pricesMigrated });
// Before seeding, so a fresh database's demo teacher accounts stay teachers.
await splitStaffRoles();
await seedDatabase();

// Demo students, lessons, payments and prospects, so the management app has
// something to show on a fresh development database. Never in production.
if (!config.isProduction && isBusinessStoreEmpty()) {
  const seeded = seedBusinessDemo({ groups: await loadGroups() });
  if (seeded) {
    logInfo('business.demo_seeded', { ...seeded, students: seeded.students.length });
    // Demo students that have portal phones must appear in their groups.
    const users = await loadUsers();
    for (const student of seeded.students) {
      if (student.userPhone) await syncStudentPortal(student, null, { username: 'seed' });
    }
    if (users.length !== (await loadUsers()).length) logInfo('business.demo_accounts_created');
  }
}
await syncTeacherAccounts();

server.listen(PORT, config.host, () => {
  logInfo('server.listening', {
    host: config.host,
    port: PORT,
    env: config.nodeEnv,
    sms: hasTwilioCredentials() ? 'twilio' : (config.smsConsoleFallback ? 'console' : 'disabled'),
    debugEndpoints: config.enableDebugEndpoints
  });
  startAutoMessages();
  startLessonSummaries();
  startPaymeRecheck();
  startBackupEmail();
});
