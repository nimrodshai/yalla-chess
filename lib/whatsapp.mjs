// WhatsApp through Meta's Cloud API: the templates Meta approved, the
// sending calls, and the check that a webhook really came from Meta.
//
// A message a business starts has to use a template Meta approved, so the
// wording lives here rather than in the editable templates in settings.
// Each template is created in WhatsApp Manager under the name of its kind
// (lesson_reminder, payment_reminder), in Hebrew (he) and English (en),
// category Utility, with exactly this text.

import { createHmac, timingSafeEqual } from 'node:crypto';

import { config } from './config.mjs';

// {{n}} are the template's variables, in the order of `variables`. Meta
// refuses a template that starts or ends with a variable.
export const TEMPLATES = {
  lesson_reminder: {
    variables: ['parentName', 'studentName', 'when', 'zoomLink', 'teacherName'],
    he: 'היי {{1}}! תזכורת: השיעור של {{2}} מתחיל {{3}}.\nקישור לזום: {{4}}\nנתראה!\n{{5}} מ-Yalla-Chess',
    en: 'Hi {{1}}! Reminder: {{2}}\'s chess lesson starts {{3}}.\nZoom link: {{4}}\nSee you soon!\n{{5}} from Yalla-Chess'
  },
  payment_reminder: {
    variables: ['parentName', 'studentName', 'amount', 'teacherName'],
    he: 'היי {{1}}, הגיע מועד התשלום עבור השיעורים של {{2}}: {{3}}.\nתודה רבה!\n{{4}} מ-Yalla-Chess',
    en: 'Hi {{1}}, the payment for {{2}}\'s lessons is now due: {{3}}.\nThank you!\n{{4}} from Yalla-Chess'
  }
};

const LANGUAGES = ['he', 'en'];

const env = (name) => (process.env[name] || '').trim();

export function getWhatsAppConfig() {
  const accessToken = env('WHATSAPP_ACCESS_TOKEN');
  const phoneNumberId = env('WHATSAPP_PHONE_NUMBER_ID');
  const businessAccountId = env('WHATSAPP_BUSINESS_ACCOUNT_ID');
  const appSecret = env('WHATSAPP_APP_SECRET');
  const verifyToken = env('WHATSAPP_VERIFY_TOKEN');
  // Tests point this at a stub. Never in production, where the token must
  // only ever go to Meta.
  const apiBase = (!config.isProduction && env('WHATSAPP_API_BASE')) || 'https://graph.facebook.com';
  const apiVersion = env('WHATSAPP_API_VERSION') || 'v23.0';
  return {
    accessToken,
    phoneNumberId,
    businessAccountId,
    appSecret,
    verifyToken,
    apiBase,
    apiVersion,
    canSend: Boolean(accessToken && phoneNumberId),
    // Meta signs webhooks with the app secret, and confirms the address
    // with the verify token; without both no webhook is accepted.
    canVerifyWebhooks: Boolean(appSecret && verifyToken)
  };
}

async function graph(path, { method = 'GET', body } = {}, whatsApp = getWhatsAppConfig()) {
  const response = await fetch(`${whatsApp.apiBase}/${whatsApp.apiVersion}/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${whatsApp.accessToken}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000)
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.error?.error_data?.details || data?.error?.message || `WhatsApp request failed (${response.status}).`);
    error.code = data?.error?.code ? String(data.error.code) : String(response.status);
    throw error;
  }
  return data;
}

// Which templates Meta has approved, as { kind: { he, en } }, from the
// business account; null when that can't be told (no account id set, or
// Meta did not answer), and then sending is simply tried. Kept for a few
// minutes, since it changes once in a long while.
const APPROVALS_TTL_MS = 5 * 60_000;
let approvalsCache = { key: '', at: 0, value: null };

export async function templateApprovals(whatsApp = getWhatsAppConfig()) {
  if (!whatsApp.accessToken || !whatsApp.businessAccountId) return null;
  const key = `${whatsApp.apiBase}|${whatsApp.businessAccountId}`;
  if (approvalsCache.key === key && Date.now() - approvalsCache.at < APPROVALS_TTL_MS) return approvalsCache.value;
  let value = null;
  try {
    const data = await graph(`${encodeURIComponent(whatsApp.businessAccountId)}/message_templates?fields=name,language,status&limit=200`, {}, whatsApp);
    value = {};
    for (const kind of Object.keys(TEMPLATES)) {
      value[kind] = Object.fromEntries(LANGUAGES.map((language) => [language, (data?.data || []).some((template) =>
        template.name === kind && String(template.language).split('_')[0] === language && template.status === 'APPROVED')]));
    }
  } catch {
    value = null;
  }
  approvalsCache = { key, at: Date.now(), value };
  return value;
}

// What the settings page shows: which parts are set up, never the values.
// A template counts as ready once Meta approved it; when that can't be
// told, it shows as not ready.
export async function whatsAppReadiness(whatsApp = getWhatsAppConfig()) {
  const approvals = await templateApprovals(whatsApp);
  const templates = {};
  for (const kind of Object.keys(TEMPLATES)) {
    templates[kind] = Object.fromEntries(LANGUAGES.map((language) => [language, Boolean(approvals?.[kind]?.[language])]));
  }
  return { sender: whatsApp.canSend, webhooks: whatsApp.canVerifyWebhooks, templates };
}

// The template's text with its variables filled, as the parent will read it.
export function renderTemplate(kind, language, values) {
  const template = TEMPLATES[kind];
  return template[language].replace(/\{\{(\d+)\}\}/g, (match, index) => values[template.variables[Number(index) - 1]] ?? '');
}

// Meta takes the number as digits with the country code, no plus.
const toWaId = (phone) => String(phone || '').replace(/\D/g, '');

// Sends one approved template. Resolves with Meta's message id and status;
// rejects with Meta's reason when it refuses the message.
export async function sendTemplate({ to, kind, language, values }, whatsApp = getWhatsAppConfig()) {
  const template = TEMPLATES[kind];
  if (!whatsApp.canSend || !template?.[language]) throw new Error(`WhatsApp is not set up for ${kind} (${language}).`);
  const parameters = template.variables.map((name) => ({
    type: 'text',
    // An empty variable is refused by WhatsApp.
    text: String(values[name] ?? '').trim() || '-'
  }));
  const data = await graph(`${encodeURIComponent(whatsApp.phoneNumberId)}/messages`, {
    method: 'POST',
    body: {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: toWaId(to),
      type: 'template',
      template: { name: kind, language: { code: language }, components: [{ type: 'body', parameters }] }
    }
  }, whatsApp);
  const message = data?.messages?.[0] || {};
  return { id: String(message.id || ''), status: String(message.message_status || 'accepted') };
}

// Sends plain text. Only allowed within 24 hours of the person writing to
// the number, which is when the automatic reply goes out.
export async function sendText({ to, body }, whatsApp = getWhatsAppConfig()) {
  if (!whatsApp.canSend) throw new Error('WhatsApp is not set up.');
  const data = await graph(`${encodeURIComponent(whatsApp.phoneNumberId)}/messages`, {
    method: 'POST',
    body: { messaging_product: 'whatsapp', recipient_type: 'individual', to: toWaId(to), type: 'text', text: { body } }
  }, whatsApp);
  return { id: String(data?.messages?.[0]?.id || '') };
}

// Meta signs each webhook: X-Hub-Signature-256 is "sha256=" and the hex
// HMAC-SHA256 of the raw body with the app secret.
export function isValidMetaSignature({ body, signature }, appSecret = getWhatsAppConfig().appSecret) {
  if (!appSecret || !signature) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', appSecret).update(body, 'utf8').digest('hex')}`);
  const given = Buffer.from(String(signature));
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// The delivery reports and the messages people wrote, out of one webhook
// call. Phones come back with the plus the rest of the app keeps.
export function readWebhook(payload) {
  const statuses = [];
  const messages = [];
  for (const entry of payload?.entry || []) {
    for (const change of entry?.changes || []) {
      if (change?.field !== 'messages') continue;
      const value = change.value || {};
      for (const status of value.statuses || []) {
        const error = status.errors?.[0];
        statuses.push({
          id: String(status.id || ''),
          status: String(status.status || '').toLowerCase(),
          errorCode: error?.code ? String(error.code) : '',
          errorMessage: error ? String(error.error_data?.details || error.message || error.title || '') : ''
        });
      }
      for (const message of value.messages || []) {
        messages.push({
          id: String(message.id || ''),
          from: message.from ? `+${toWaId(message.from)}` : '',
          body: String(message.text?.body ?? message.button?.text ?? message.interactive?.button_reply?.title ?? '')
        });
      }
    }
  }
  return { statuses, messages };
}

// Meta's message statuses, as the message log keeps them.
export const DELIVERY_STATUSES = {
  accepted: 'queued',
  held_for_quality_assessment: 'queued',
  paused: 'queued',
  sent: 'sent',
  delivered: 'delivered',
  read: 'read',
  failed: 'failed'
};

