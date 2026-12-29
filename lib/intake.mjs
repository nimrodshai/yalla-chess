// The bot at /chat, for families who come from the ads. It asks for what the
// school needs to place a student (name, age, experience, when they are free,
// the parent's name and a phone), saves them as leads, and tells the family
// whether the school is checking a group or has none open right now.
//
// OpenAI holds the conversation and reads the details out of it. What decides
// anything is code: whether a phone is valid, what is still missing, whether
// a group fits, and the closing message. When it cannot answer, the bot
// goes on with fixed questions, so no family is lost.
//
// Nothing here knows about the web page: chatTurn takes a text and returns a
// text, so the same conversation can move to WhatsApp later.

import { randomBytes } from 'node:crypto';

import * as store from './business-db.mjs';
import { buildGroupViews, getSettings, HttpError, LEVELS, normalizeAvailability, normalizeLead, openGroupRequests, parseAvailability, SEXES, suggestGroupFor } from './business.mjs';
import { intakeTurn } from './openai.mjs';
import { logInfo, logWarn } from './log.mjs';
import { withWriteLock } from './mutex.mjs';
import { signupPhone } from './tournaments.mjs';
import { DEFAULT_TIMEZONE, normalizeTimeZone } from './time.mjs';

const MAX_TEXT = 600;
const MAX_MESSAGES = 60;
const MAX_CHILDREN = 5;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

// The Hebrew speaks to one parent, in words spelled the same for a man and a
// woman (לך, אליך, איתך).
const TEXTS = {
  he: {
    greeting: 'היי, איזה כיף שהגעת! ♟️ אני הבוט של יאללה צ׳ס.\nכמה שאלות קצרות, ונבדוק אם יש קבוצה מתאימה.\nאיך קוראים לתלמיד או לתלמידה?',
    childName: 'איך קוראים לתלמיד או לתלמידה?',
    childAge: 'נעים מאוד! באיזה גיל?',
    experience: 'מה הניסיון בשחמט עד עכשיו?',
    availability: 'באילו ימים ושעות נוח לך שהשיעור יתקיים?',
    parentName: 'ואיך קוראים לך? (שם ההורה)',
    phone: 'לאיזה מספר טלפון נוכל לחזור אליך?',
    ageAgain: 'לא הצלחתי להבין את הגיל. אפשר לכתוב אותו במספר?',
    phoneAgain: 'המספר לא נראה לי תקין. אפשר לשלוח אותו שוב? אם הוא לא ישראלי, צריך גם קידומת מדינה.',
    noted: 'תודה, רשמתי ואעביר את זה לצוות.',
    checking: (names, phone) => `תודה רבה, קיבלנו את כל הפרטים! 🙏\nאנחנו בודקים אם יש קבוצה פנויה שמתאימה לגיל ולרמה של ${names}, בימים ובשעות שנוחים לך.\nניצור איתך קשר בקרוב במספר ${phone}.`,
    noGroup: (names, phone) => `תודה רבה, קיבלנו את כל הפרטים! 🙏\nכרגע אין לנו קבוצה פנויה שמתאימה לגיל ולרמה של ${names}, בימים ובשעות שנוחים לך.\nשמרנו את הפרטים, ואם תיפתח קבוצה מתאימה בקרוב ניצור איתך קשר במספר ${phone}.`,
    and: ' ו'
  },
  en: {
    greeting: 'Hi, great to have you here! ♟️ I\'m the Yalla Chess bot.\nA few short questions and we\'ll check whether there\'s a group that suits you.\nWhat\'s the student\'s name?',
    childName: 'What\'s the student\'s name?',
    childAge: 'Nice to meet you! How old is the student?',
    experience: 'How much chess experience so far?',
    availability: 'Which days and hours work for you?',
    parentName: 'And what\'s your name? (the parent\'s name)',
    phone: 'What phone number can we reach you on?',
    ageAgain: 'I didn\'t catch the age. Could you write it as a number?',
    phoneAgain: 'That number doesn\'t look right to me. Could you send it again, with the country code?',
    noted: 'Thanks, I\'ve noted that for the team.',
    checking: (names, phone) => `Thank you, we have everything we need! 🙏\nWe're checking for an open group that suits the age and level of ${names}, at the days and hours that work for you.\nWe'll be in touch soon on ${phone}.`,
    noGroup: (names, phone) => `Thank you, we have everything we need! 🙏\nRight now we don't have an open group that suits the age and level of ${names}, at the days and hours that work for you.\nWe've saved your details, and if one opens soon we'll contact you on ${phone}.`,
    and: ' and '
  }
};

// What someone in distress is told: fixed words that send them to people who
// can help. The bot never holds that conversation itself. The first text is
// said once, the second for as long as they go on about it.
const HELP = {
  he: {
    israel: [
      'אני רק הבוט של בית הספר ואין לי אפשרות לעזור בזה, אבל חשוב לדבר עם מישהו עכשיו.\nער״ן זמינים בטלפון 1201 בכל שעה, ובסכנה מיידית מתקשרים למד״א, 101.\nאם זה ילד או ילדה, כדאי לספר עכשיו גם למבוגר קרוב.',
      'חשוב לדבר על זה עם מישהו שיכול לעזור: ער״ן בטלפון 1201, ובסכנה מיידית מד״א, 101.'
    ],
    abroad: [
      'אני רק הבוט של בית הספר ואין לי אפשרות לעזור בזה, אבל חשוב לדבר עם מישהו עכשיו.\nבסכנה מיידית מתקשרים למספר החירום המקומי. בארצות הברית ובקנדה אפשר להתקשר בכל שעה ל-988, ובבריטניה ל-116 123.\nאם זה ילד או ילדה, כדאי לספר עכשיו גם למבוגר קרוב.',
      'חשוב לדבר על זה עם מישהו שיכול לעזור: מספר החירום המקומי, 988 בארצות הברית ובקנדה, או 116 123 בבריטניה.'
    ],
    back: 'ואם רוצים להמשיך בהרשמה: '
  },
  en: {
    israel: [
      'I\'m only the school\'s bot and I can\'t help with this, but it\'s important to talk to someone now.\nIn Israel, ERAN answers at 1201 at any hour. In immediate danger, call 101.\nIf you\'re a child, please tell an adult you trust right now too.',
      'Please talk to someone who can help: ERAN at 1201, or 101 in immediate danger.'
    ],
    abroad: [
      'I\'m only the school\'s bot and I can\'t help with this, but it\'s important to talk to someone now.\nIn immediate danger, call your local emergency number. At any hour you can call 988 in the US and Canada, or 116 123 in the UK.\nIf you\'re a child, please tell an adult you trust right now too.',
      'Please talk to someone who can help: your local emergency number, 988 in the US and Canada, or 116 123 in the UK.'
    ],
    back: 'And if you\'d like to go on with signing up: '
  }
};
// Read without the AI, so only words that leave no doubt.
const CRISIS = /להתאבד|אתאבד|מתאבד|התאבדות|אובדני|(לפגוע|לחתוך|להרוג|פוגע|פוגעת|חותך|חותכת) (ב|את )עצמי|(רוצה|בא לי) למות|לא רוצה לחיות|suicidal|commit(ting)? suicide|(kill|hurt|harm|cut)(ing)? myself|end my life|(want|wanna) (to )?die/i;

// Answers offered as buttons. With fixed questions they are also how an
// answer is read, so each carries its meaning.
const EXPERIENCE = {
  he: [['none', 'מתחילים מאפס'], ['basic', 'יודעים איך הכלים זזים'], ['beginner', 'משחקים קצת'], ['intermediate', 'משחקים באופן קבוע'], ['advanced', 'משתתפים בתחרויות']],
  en: [['none', 'Starting from zero'], ['basic', 'Knows how the pieces move'], ['beginner', 'Plays a little'], ['intermediate', 'Plays regularly'], ['advanced', 'Plays in tournaments']]
};
const TIMES = {
  he: [['afternoon', 'אמצע השבוע, אחר הצהריים'], ['evening', 'אמצע השבוע, בערב'], ['weekend', 'סוף השבוע'], ['any', 'גמישים']],
  en: [['afternoon', 'Weekday afternoons'], ['evening', 'Weekday evenings'], ['weekend', 'Weekends'], ['any', 'We\'re flexible']]
};

const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const nowIso = () => new Date().toISOString();

// ------------------------------------------------------------- details

function readPhone(value, timezone) {
  const raw = String(value ?? '').trim();
  const digits = raw.replace(/\D/g, '');
  // Ten digits typed in North America are a local number.
  if (!raw.startsWith('+') && timezone.startsWith('America/') && /^1?[2-9]\d{9}$/.test(digits)) return `+1${digits.slice(-10)}`;
  const phone = signupPhone(raw).replace(/^\+9720/, '+972');
  if (phone.startsWith('+972') && !/^\+972\d{8,9}$/.test(phone)) return '';
  return phone;
}

function displayPhone(phone) {
  const israeli = /^\+972(5\d)(\d{3})(\d{4})$/.exec(phone);
  // Isolated, so the number reads left to right inside Hebrew.
  return `\u2066${israeli ? `0${israeli[1]}-${israeli[2]}-${israeli[3]}` : phone}\u2069`;
}

const isAge = (age) => Number.isInteger(age) && age >= 3 && age <= 99;

// The first detail still missing, in the order they are asked.
function nextMissing(details) {
  const children = details.children.length ? details.children : [{}];
  if (children.some((child) => !child.name)) return 'childName';
  if (children.some((child) => !child.age)) return 'childAge';
  if (children.some((child) => !child.experience)) return 'experience';
  if (!details.availabilityText) return 'availability';
  // An adult student is their own contact.
  if (!details.parentName && children.some((child) => child.age < 18)) return 'parentName';
  if (!details.phone) return 'phone';
  return '';
}

// What the AI read from the conversation, over what was known: an answer it
// left empty never erases one we have.
function mergeTurn(details, turn, timezone) {
  const children = turn.children.slice(0, MAX_CHILDREN).map((child, index) => {
    const known = details.children[index] || {};
    return {
      name: clean(child?.name, 80) || known.name || '',
      age: isAge(child?.age) ? child.age : known.age || null,
      sex: SEXES.includes(child?.sex) ? child.sex : known.sex || '',
      experience: clean(child?.experience, 300) || known.experience || '',
      level: LEVELS.includes(child?.level) ? child.level : known.level || ''
    };
  });
  const availabilityText = clean(turn.availabilityText, 300);
  return {
    children: children.length ? children : details.children,
    parentName: clean(turn.parentName, 80) || details.parentName,
    phone: readPhone(turn.phone, timezone) || details.phone,
    availabilityText: availabilityText || details.availabilityText,
    availability: availabilityText ? normalizeAvailability(turn.availability) : details.availability,
    notes: clean(turn.notes, 1000) || details.notes
  };
}

// ---------------------------------------------------- fixed questions

// When a family is free, from a button or a few words. Hours in words are
// not guessed at: with no windows, placement leaves the hours to the team.
function readTimes(text, lang, timezone) {
  const picked = TIMES[lang].find(([, label]) => label === text)?.[0];
  const israel = timezone === DEFAULT_TIMEZONE;
  const on = (days, startTime, endTime) => days.map((weekday) => ({ weekday, startTime, endTime }));
  const weekdays = israel ? [0, 1, 2, 3, 4] : [1, 2, 3, 4, 5];
  if (picked === 'afternoon') return on(weekdays, '14:00', '19:00');
  if (picked === 'evening') return on(weekdays, '17:00', '21:00');
  if (picked === 'weekend') return on(israel ? [5, 6] : [6, 0], '08:00', '21:00');
  if (picked || /\d|לא |חוץ|not |except/i.test(text)) return [];
  return on(parseAvailability(text), '08:00', '21:00');
}

// The answer to the question that was asked, read without the AI. Returns
// the question to ask again when it cannot be read.
function answerFixed(state, asking, message) {
  const { details, lang, timezone } = state;
  const text = clean(message, 300);
  if (!details.children.length) details.children.push({ name: '', age: null, sex: '', experience: '', level: '' });
  const childMissing = (key) => details.children.find((child) => !child[key]) || details.children[0];
  if (asking === 'childName') childMissing('name').name = text.slice(0, 80);
  if (asking === 'childAge') {
    const age = Number(/\d+/.exec(text)?.[0]);
    if (!isAge(age)) return 'ageAgain';
    childMissing('age').age = age;
  }
  if (asking === 'experience') {
    const child = childMissing('experience');
    child.experience = text;
    child.level = EXPERIENCE[lang].find(([, label]) => label === text)?.[0] || '';
  }
  if (asking === 'availability') {
    details.availabilityText = text;
    details.availability = readTimes(text, lang, timezone);
  }
  if (asking === 'parentName') details.parentName = text.slice(0, 80);
  if (asking === 'phone') {
    const phone = readPhone(text, timezone);
    if (!phone) return 'phoneAgain';
    details.phone = phone;
  }
  return '';
}

// --------------------------------------------------- leads and groups

function leadSpec(state, index) {
  const { details } = state;
  const child = details.children[index] || {};
  const notes = [
    'הגיעו דרך הצ\'אט באתר.',
    child.experience ? `ניסיון: ${child.experience}` : '',
    details.availabilityText ? `מתי נוח: ${details.availabilityText}` : '',
    details.notes,
    !state.outcome ? 'השיחה לא הושלמה, חלק מהפרטים חסרים.' : state.outcome === 'checking' ? 'נאמר להם שבודקים אם יש קבוצה ושניצור קשר בקרוב.' : 'נאמר להם שכרגע אין קבוצה פנויה ושניצור קשר אם תיפתח אחת.'
  ].filter(Boolean).join('\n');
  return {
    parentName: details.parentName,
    parentPhone: details.phone,
    childName: child.name || '',
    childAge: child.age || null,
    childSex: child.sex || '',
    level: child.level || '',
    language: state.lang,
    timezone: state.timezone,
    availability: details.availability,
    source: 'paid_ad',
    notes
  };
}

// Whether the school has a group with room for any of the students. While
// a child's sex is unknown, a girls' or boys' group counts: the team asks.
function findGroup(state, groups) {
  const settings = getSettings();
  const views = buildGroupViews(groups, settings);
  return state.details.children.some((child, index) => {
    const lead = { preference: 'either', ...leadSpec(state, index) };
    const sexes = child.sex ? [child.sex] : SEXES;
    return sexes.some((childSex) => suggestGroupFor({ ...lead, childSex }, views, settings).group);
  });
}

// One lead per student, from the moment there is a phone, so a family that
// leaves halfway can still be called back. This conversation rewrites only a
// lead it opened itself and nobody has touched since; on any other it fills
// in blanks and adds its notes, since anyone can type any phone here.
function saveLeads(state) {
  const { details } = state;
  if (!details.phone) return;
  store.transaction(() => {
    details.children.forEach((child, index) => {
      if (!child.name && index) return;
      const spec = leadSpec(state, index);
      const saved = state.leads[index];
      const own = saved && store.leads.get(saved.id);
      if (saved && !own) return; // Deleted by the school.
      const existing = own || openGroupRequests(details.phone).find((lead) => lead.childName.toLowerCase() === (child.name || '').toLowerCase());
      if (!existing) {
        const lead = normalizeLead(spec);
        store.leads.put(lead);
        state.leads[index] = { id: lead.id, updatedAt: lead.updatedAt };
        return;
      }
      if (own && own.status === 'converted') return;
      let lead;
      if (own && saved.updatedAt === own.updatedAt) {
        lead = normalizeLead(spec, own);
      } else {
        if (!state.outcome) return;
        const blank = (value) => value === null || value === '' || (Array.isArray(value) && !value.length);
        const patch = Object.fromEntries(Object.entries(spec).filter(([key]) => key !== 'notes' && blank(existing[key])));
        if (!existing.notes.includes(spec.notes)) patch.notes = [existing.notes, spec.notes].filter(Boolean).join('\n\n');
        if (!Object.keys(patch).length) return;
        // The school has not seen what they said now, so it is new again.
        lead = { ...normalizeLead(patch, existing), seenAt: '' };
      }
      store.leads.put(lead);
      // A lead from elsewhere never becomes this conversation's to rewrite.
      state.leads[index] = { id: lead.id, updatedAt: own && saved.updatedAt === own.updatedAt ? lead.updatedAt : '' };
    });
  });
}

// -------------------------------------------------------- the conversation

function newState(lang, timezone) {
  return {
    lang,
    timezone,
    messages: [{ role: 'bot', text: TEXTS[lang].greeting }],
    details: { children: [], parentName: '', phone: '', availabilityText: '', availability: [], notes: '' },
    asking: 'childName',
    // '' until every detail is in, then what the family was told:
    // 'checking' or 'no_group'.
    outcome: '',
    // Whether their last message was about distress, and they were sent to help.
    crisis: false,
    leads: []
  };
}

function quickReplies(state) {
  if (state.outcome) return [];
  if (state.asking === 'experience') return EXPERIENCE[state.lang].map(([, label]) => label);
  if (state.asking === 'availability') return TIMES[state.lang].map(([, label]) => label);
  return [];
}

const view = (state) => ({ messages: state.messages, lang: state.lang, asking: state.outcome ? '' : state.asking, quickReplies: quickReplies(state), done: Boolean(state.outcome) });

function statusFor(state) {
  if (state.outcome) {
    return `Every detail is in, and the visitor was told ${state.outcome === 'checking' ? 'that the school is checking for a group and will be in touch soon' : 'that no suitable group is open right now and the school will be in touch if one opens'}. Do not ask for anything more. Answer what they write in a sentence, record corrections and additions in the fields, and do not add anything about groups. asking is none.`;
  }
  // Names of details only: what visitors wrote stays in the conversation.
  const phoneNote = state.details.phone ? 'The website accepted their phone number.' : 'The website has no valid phone number from them yet, whatever they typed earlier.';
  return `The visitor's time zone is ${state.timezone}. Before their last message, the first detail still missing was ${nextMissing(state.details)}. ${phoneNote}`;
}

// The details the closing message rests on, to tell a correction from thanks.
const whatWasClosed = ({ details }) => JSON.stringify([details.phone, details.children.map((child) => [child.name, child.age])]);

function helpText(state) {
  const texts = HELP[state.lang][state.timezone === DEFAULT_TIMEZONE ? 'israel' : 'abroad'];
  const text = texts[state.crisis ? 1 : 0];
  state.crisis = true;
  state.asking = 'none';
  return text;
}

// What to say next; '' means every detail is in and it is time to close.
async function respond(state, text, mayUseAI) {
  const wasAsking = state.asking;
  const told = whatWasClosed(state);
  let reply = '';
  let fixed = '';
  try {
    if (!mayUseAI()) throw new Error('Daily limit reached.');
    const turn = await intakeTurn({ messages: state.messages, status: statusFor(state) });
    if (TEXTS[turn.language]) state.lang = turn.language;
    if (turn.crisis === true) return helpText(state);
    state.crisis = false;
    state.details = mergeTurn(state.details, turn, state.timezone);
    reply = String(turn.reply).trim().slice(0, 1000);
    state.asking = turn.asking;
    if (/\d{4}/.test(text) && String(turn.phone).trim() && !readPhone(turn.phone, state.timezone)) fixed = 'phoneAgain';
  } catch (error) {
    logWarn('intake.fixed_questions', { reason: error.message });
    if (CRISIS.test(text)) return helpText(state);
    if (state.crisis) {
      // Without the AI there is no telling whether they are still in it, so
      // the answer is not read as a detail: help again, and the way back.
      const help = helpText(state);
      state.crisis = false;
      state.asking = state.outcome ? 'none' : nextMissing(state.details);
      return state.asking && state.asking !== 'none' ? `${help}\n\n${HELP[state.lang].back}${TEXTS[state.lang][state.asking]}` : help;
    }
    if (state.outcome) {
      state.details.notes = clean(`${state.details.notes} ${text}`, 1000);
      return TEXTS[state.lang].noted;
    }
    const asked = wasAsking && wasAsking !== 'none' ? wasAsking : nextMissing(state.details);
    fixed = answerFixed(state, asked, text);
    state.asking = nextMissing(state.details);
    reply = TEXTS[state.lang][state.asking] || '';
  }
  if (fixed === 'phoneAgain') state.asking = 'phone';
  if (fixed) return TEXTS[state.lang][fixed];
  // Everything is in: the closing is worked out by the caller, never by
  // the AI. It is said again only when a correction changes what it says.
  if (!nextMissing(state.details) && (!state.outcome || whatWasClosed(state) !== told)) return '';
  return reply;
}

function closing(state) {
  const texts = TEXTS[state.lang];
  const names = state.details.children.map((child) => child.name);
  const last = names.pop();
  return texts[state.outcome === 'checking' ? 'checking' : 'noGroup'](names.length ? `${names.join(', ')}${texts.and}${last}` : last, displayPhone(state.details.phone));
}

const busy = new Set();

export async function chatTurn(payload, { groups, mayUseAI }) {
  if (!payload || typeof payload !== 'object') throw new HttpError(400, 'invalid_request');
  const text = typeof payload.text === 'string' ? payload.text.trim() : '';
  if (text.length > MAX_TEXT) throw new HttpError(400, 'too_long');
  const id = payload.id ? String(payload.id) : '';
  const record = id && /^[0-9a-f]{48}$/.test(id) ? store.intakeChats.get(id) : null;
  if (id && !record) throw new HttpError(404, 'unknown_chat');

  const state = record?.state || newState(payload.lang === 'en' ? 'en' : 'he', normalizeTimeZone(clean(payload.timezone, 60) || DEFAULT_TIMEZONE));
  if (!text) return { id, ...view(state) };
  if (state.messages.length >= MAX_MESSAGES * 2) throw new HttpError(429, 'chat_full');
  if (id && busy.has(id)) throw new HttpError(409, 'busy');

  const chatId = id || randomBytes(24).toString('hex');
  busy.add(chatId);
  try {
    state.messages.push({ role: 'user', text });
    let reply = await respond(state, text, mayUseAI);
    await withWriteLock(async () => {
      if (!reply) {
        const earlier = state.outcome;
        state.outcome = findGroup(state, await groups()) ? 'checking' : 'no_group';
        state.asking = 'none';
        reply = closing(state);
        if (!earlier) logInfo('intake.completed', { outcome: state.outcome, students: state.details.children.length });
      }
      state.messages.push({ role: 'bot', text: reply });
      saveLeads(state);
      const now = nowIso();
      if (!record) store.intakeChats.removeBefore(new Date(Date.now() - KEEP_MS).toISOString());
      store.intakeChats.put({ id: chatId, state, createdAt: record?.createdAt || now, updatedAt: now });
    });
    return { id: chatId, ...view(state) };
  } finally {
    busy.delete(chatId);
  }
}
