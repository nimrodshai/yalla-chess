// The bot at /chat, for families who come from the ads. It asks for what the
// school needs to place a student (name, age, experience, when they are free,
// the parent's name and a phone), saves them as leads, and tells the family
// that the school is looking for a group and will be in touch soon. Whether
// one is open now is for the team to see: the family is never told there is
// none.
//
// OpenAI holds the conversation and reads the details out of it. What decides
// anything is code: whether a phone is valid, what is still missing,
// and the closing message. When it cannot answer, the bot
// goes on with fixed questions, so no family is lost.
//
// A student with an account on Chess.com is asked for the username, not the
// rating: the rating is read from Chess.com itself (lib/chesscom.mjs).
//
// Nothing here knows about the web page: chatTurn takes a text and returns a
// text, so the same conversation can move to WhatsApp later.

import { randomBytes } from 'node:crypto';

import * as store from './business-db.mjs';
import { chesscomRatings, chesscomUsername } from './chesscom.mjs';
import { HttpError, LEVELS, normalizeAvailability, normalizeLead, openGroupRequests, parseAvailability, SEXES } from './business.mjs';
import { intakeTurn } from './openai.mjs';
import { logInfo, logWarn } from './log.mjs';
import { withWriteLock } from './mutex.mjs';
import { signupPhone } from './tournaments.mjs';
import { DEFAULT_TIMEZONE, normalizeTimeZone } from './time.mjs';

const MAX_TEXT = 600;
const MAX_MESSAGES = 60;
const MAX_CHILDREN = 5;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
// A conversation this quiet has stopped, and is not just waiting for an answer.
const QUIET_MS = 30 * 60 * 1000;
// How many times one conversation may ask Chess.com about a username.
const MAX_LOOKUPS = 8;

// The Hebrew speaks to one parent, in words spelled the same for a man and a
// woman (לך, אליך, איתך).
const TEXTS = {
  he: {
    // The price is for families in Israel. Abroad the team gives it.
    greeting: (israel) => `שלום :) אני הבוט של יאללה צ׳ס, בית ספר לשחמט אונליין.\n\nאצלנו לומדים שחמט בקבוצות קטנות של עד 6 תלמידים, מחולקות לפי גיל ורמה.\n\nבשיעורים אנחנו פותרים תרגילים, מנתחים משחקים ולומדים דרך משחקים מודרכים, במטרה לשפר את ההבנה במשחק, החשיבה והריכוז.\n\nהשיעורים מתקיימים פעם בשבוע, שעה בכל מפגש${israel ? ', והעלות היא 200 ₪ לחודש' : ''}.\n\nאפשר להצטרף לשיעור ניסיון ללא עלות, כדי לראות אם אתם מתחברים לפורמט ♟️`,
    childName: 'איך קוראים לתלמיד או לתלמידה?',
    childAge: 'נעים מאוד! באיזה גיל?',
    experience: 'כמה ניסיון יש בשחמט עד עכשיו? למשל: מתחילים מאפס, יודעים איך הכלים זזים, משחקים קצת, משחקים באופן קבוע או משתתפים בתחרויות.\nאם יש חשבון ב-Chess.com, חשוב לכתוב את שם המשתמש: כך נוכל לראות את הדירוג, וזה המדד שהכי עוזר לנו לדעת מה הרמה.',
    availability: 'באילו ימים ושעות נוח לך שהשיעור יתקיים?',
    parentName: 'ואיך קוראים לך? (שם ההורה)',
    phone: 'לאיזה מספר טלפון נוכל לחזור אליך?',
    ageAgain: 'לא הצלחתי להבין את הגיל. אפשר לכתוב אותו במספר?',
    phoneAgain: 'המספר לא נראה לי תקין. אפשר לשלוח אותו שוב? אם הוא לא ישראלי, צריך גם קידומת מדינה.',
    noted: 'תודה, רשמתי ואעביר את זה לצוות.',
    closing: (names, phone) => `תודה רבה, קיבלנו את כל הפרטים! 🙏\nאנחנו מחפשים קבוצה שמתאימה לגיל ולרמה של ${names}, בימים ובשעות שנוחים לך.\nניצור איתך קשר בקרוב במספר ${phone}.`,
    and: ' ו'
  },
  en: {
    greeting: (israel) => `Hello :) I'm the bot of Yalla Chess, an online chess school.\n\nWe teach chess in small groups of up to 6 students, arranged by age and level.\n\nIn the lessons we solve puzzles, analyze games and learn through guided games, to build chess understanding, thinking and focus.\n\nLessons are once a week, an hour each time${israel ? ', and the cost is ₪200 a month' : ''}.\n\nYou can join a free trial lesson, to see if the format is a good fit for you ♟️`,
    childName: 'What\'s the student\'s name?',
    childAge: 'Nice to meet you! How old is the student?',
    experience: 'How much chess experience so far? For example: starting from zero, knows how the pieces move, plays a little, plays regularly, or plays in tournaments.\nIf there is a Chess.com account, please include the username: it lets us see the rating, which tells us more about the level than anything else.',
    availability: 'Which days and hours work for you?',
    parentName: 'And what\'s your name? (the parent\'s name)',
    phone: 'What phone number can we reach you on?',
    ageAgain: 'I didn\'t catch the age. Could you write it as a number?',
    phoneAgain: 'That number doesn\'t look right to me. Could you send it again, with the country code?',
    noted: 'Thanks, I\'ve noted that for the team.',
    closing: (names, phone) => `Thank you, we have everything we need! 🙏\nWe're looking for a group that suits the age and level of ${names}, at the days and hours that work for you.\nWe'll be in touch soon on ${phone}.`,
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

const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const nowIso = () => new Date().toISOString();

// ------------------------------------------------------------- details

const WEEKDAYS = {
  he: ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'],
  en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
};

// The hours a family marked on the week board, in words: a line for the days
// that share the same hours.
function windowsText(windows, lang) {
  const byDay = new Map();
  for (const { weekday, startTime, endTime } of windows) byDay.set(weekday, [...(byDay.get(weekday) || []), `${startTime}-${endTime}`]);
  const lines = new Map();
  for (const [weekday, hours] of byDay) lines.set(hours.join(', '), [...(lines.get(hours.join(', ')) || []), WEEKDAYS[lang][weekday]]);
  return [...lines].map(([hours, days]) => `${days.join(', ')}: ${hours}`).join('\n');
}

// Whether a message may be about when they are free.
const aboutTimes = (text) => parseAvailability(text).length > 0 || /\d{1,2}:\d{2}|שעה|שעות|בוקר|ערב|צהריים|צהרים|גמיש|hour|morning|noon|evening|flexible/i.test(text);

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
    const username = chesscomUsername(child?.chesscomUsername) || known.chesscomUsername || '';
    return {
      name: clean(child?.name, 80) || known.name || '',
      age: isAge(child?.age) ? child.age : known.age || null,
      sex: SEXES.includes(child?.sex) ? child.sex : known.sex || '',
      // A username alone is an answer about experience: the rating says the rest.
      experience: clean(child?.experience, 300) || known.experience || (username ? `Chess.com: ${username}` : ''),
      level: LEVELS.includes(child?.level) ? child.level : known.level || '',
      chesscomUsername: username,
      chesscom: known.chesscom || null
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

// A rating they wrote: a number of its own next to a word about ratings, or
// the whole answer. A number inside a username is not one.
function readRating(text) {
  if (!/דירוג|דורג|chess\.?com|צ['׳]?ס ?\.?קום|rating|rated|\belo\b/i.test(text) && !/^\D{0,3}\d[\d,]{2,4}\D{0,3}$/.test(text)) return 0;
  const numbers = [...text.replace(/(\d),(?=\d{3}(?!\d))/g, '$1').matchAll(/(?<![\w.])\d{3,4}(?!\w)/g)].map(([number]) => Number(number));
  return numbers.find((number) => number >= 100 && number <= 3300) || 0;
}

const ratingLevel = (rating) => (rating < 800 ? 'beginner' : rating <= 1300 ? 'intermediate' : 'advanced');

// Latin words about the site or the game, never a username.
const NOT_A_USERNAME = /^(?:https?|www|chess|com|chesscom|lichess|org|user|username|name|handle|account|rapid|blitz|bullet|daily|elo|rating|rated|online|app)$/i;

// A Chess.com username in their answer: a link to the profile, a name after
// an @ or after "username is", or a Latin word in a Hebrew answer that speaks
// of a username or is nothing else. Next to the site's name alone, and in
// English, only a word with a digit, _ or - in it: a plain word there is
// too often just a word.
function readUsername(text, lang) {
  const link = /chess\.com\/(?:[a-z]{2}\/)?member\/[\w-]+/i.exec(text);
  if (link) return chesscomUsername(link[0]);
  const words = (text.replace(/\S+@\S+\.\S+/g, ' ').match(/@?[A-Za-z0-9_][A-Za-z0-9_-]*/g) || [])
    .filter((word) => /[a-z]/i.test(word) && chesscomUsername(word) && !NOT_A_USERNAME.test(word));
  const named = /(?:user ?name|user|handle)\s*(?:is\s|[:=])\s*(@?[A-Za-z0-9_-]+)/i.exec(text)?.[1];
  const aboutUser = /משתמש|יוזר|כינוי|בשם|user|handle|nick/i.test(text);
  const aboutSite = /chess\.?com|צ['׳]?ס ?\.?קום/i.test(text);
  const alone = words.length === 1 && /^[^A-Za-z0-9\u0590-\u05FF]*@?[A-Za-z0-9_-]+[^A-Za-z0-9\u0590-\u05FF]*$/.test(text);
  const found = words.find((word) => word.startsWith('@'))
    || (named && words.includes(named) ? named : '')
    || (lang === 'he' && (aboutUser || alone) ? words[0] : '')
    || (aboutUser || aboutSite || alone ? words.find((word) => /[\d_-]/.test(word)) : '');
  return chesscomUsername(found);
}

// The level, when their words leave little doubt. Otherwise it stays empty
// and the team asks: their own words are in the notes either way.
function readLevel(text) {
  const rating = readRating(text);
  if (rating) return ratingLevel(rating);
  if (/מאפס|(אין|בלי|ללא) (שום )?ני?סיון|לא יודע\S* לשחק|(from|at) (zero|scratch)|no experience|(אף פעם לא שיחק\S*|never played( chess)?)[\s.!]*$/i.test(text)) return 'none';
  if (/(^|\s)(לא|not|never)\s|n['’]t\s/i.test(text)) return '';
  if (/תחרו|טורניר|tournament/i.test(text)) return 'advanced';
  if (/קבוע|regularly/i.test(text)) return 'intermediate';
  if (/הכלים|pieces/i.test(text)) return 'basic';
  if (/קצת|a little|a bit/i.test(text)) return 'beginner';
  return '';
}

// When a family is free, from a few words. Hours in words are not guessed
// at: with no windows, placement leaves the hours to the team.
function readTimes(text, timezone) {
  if (/\d|לא |חוץ|not |except/i.test(text)) return [];
  const israel = timezone === DEFAULT_TIMEZONE;
  const weekdays = israel ? [0, 1, 2, 3, 4] : [1, 2, 3, 4, 5];
  const evening = /ערב|evening/i.test(text);
  const afternoon = /אחר(י)? ה?צה?ריי?ם|אחה["״]צ|afternoon|after school/i.test(text);
  const morning = /בוקר|morning/i.test(text);
  const days = new Set(parseAvailability(text));
  if (/סו(ף|פי) ה?שבוע|סופ["״]ש|weekend/i.test(text)) (israel ? [5, 6] : [6, 0]).forEach((day) => days.add(day));
  if (/אמצע ה?שבוע|ימי חול|weekday/i.test(text)) weekdays.forEach((day) => days.add(day));
  if (!days.size && (evening || afternoon) && !morning) weekdays.forEach((day) => days.add(day));
  const startTime = morning || !(evening || afternoon) ? '08:00' : afternoon ? '14:00' : '17:00';
  const endTime = afternoon && !evening && !morning ? '19:00' : '21:00';
  return [...days].sort().map((weekday) => ({ weekday, startTime, endTime }));
}

// The answer to the question that was asked, read without the AI. Returns
// the question to ask again when it cannot be read.
function answerFixed(state, asking, message) {
  const { details, lang, timezone } = state;
  const text = clean(message, 300);
  if (!details.children.length) details.children.push({ name: '', age: null, sex: '', experience: '', level: '', chesscomUsername: '', chesscom: null });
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
    child.level = readLevel(text);
    child.chesscomUsername = readUsername(text, lang) || child.chesscomUsername || '';
  }
  if (asking === 'availability') {
    details.availabilityText = text;
    details.availability = readTimes(text, timezone);
  }
  if (asking === 'parentName') details.parentName = text.slice(0, 80);
  if (asking === 'phone') {
    const phone = readPhone(text, timezone);
    if (!phone) return 'phoneAgain';
    details.phone = phone;
  }
  return '';
}

// ------------------------------------------------------------ Chess.com

// Asks Chess.com about each username it has not been asked about yet. A
// rating found there decides the level, over their own words. When Chess.com
// does not answer, their next message asks it again.
async function lookUpRatings(state) {
  for (const child of state.details.children) {
    const username = (child.chesscomUsername || '').toLowerCase();
    if (!username) continue;
    if (child.chesscom?.username !== username) {
      child.chesscom = null;
      if ((state.lookups || 0) >= MAX_LOOKUPS) continue;
      state.lookups = (state.lookups || 0) + 1;
      try {
        child.chesscom = { username, ...(await chesscomRatings(username)) };
      } catch (error) {
        logWarn('intake.chesscom_failed', { reason: error.message });
      }
    }
    if (child.chesscom?.rating) child.level = ratingLevel(child.chesscom.rating);
  }
}

const KIND_NAMES = { rapid: 'Rapid', blitz: 'Blitz', bullet: 'Bullet', daily: 'Daily' };

// What Chess.com said about the username, for the team: every rating with
// the games behind it, since only one of them goes into the lead.
function chesscomNote(child) {
  const known = child.chesscom;
  if (!child.chesscomUsername || !known) return '';
  if (!known.found) return `לא נמצא ב-Chess.com משתמש בשם ${child.chesscomUsername}.`;
  if (!known.ratings.length) return 'ב-Chess.com אין עדיין משחקים מדורגים.';
  // A line each: Hebrew and Latin words in turns read badly on one line.
  return ['דירוג ב-Chess.com:', ...known.ratings.map(({ kind, rating, games }) => `${KIND_NAMES[kind]} ${rating} (${games} משחקים)`)].join('\n');
}

// --------------------------------------------------- leads and groups

function leadSpec(state, index) {
  const { details } = state;
  const child = details.children[index] || {};
  const notes = [
    'הגיעו דרך הצ\'אט באתר.',
    child.experience ? `ניסיון: ${child.experience}` : '',
    chesscomNote(child),
    details.availabilityText ? `מתי נוח: ${details.availabilityText}` : '',
    details.notes,
    state.outcome ? 'נאמר להם שמחפשים קבוצה מתאימה ושניצור קשר בקרוב.' : 'השיחה לא הושלמה, חלק מהפרטים חסרים.'
  ].filter(Boolean).join('\n');
  return {
    parentName: details.parentName,
    parentPhone: details.phone,
    childName: child.name || '',
    childAge: child.age || null,
    childSex: child.sex || '',
    level: child.level || '',
    chesscomUsername: child.chesscomUsername || '',
    chesscomRating: child.chesscom?.rating || null,
    language: state.lang,
    timezone: state.timezone,
    availability: details.availability,
    source: 'paid_ad',
    campaign: state.campaign || '',
    notes
  };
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
    // The ad campaign they came from, and their row in the visit numbers.
    campaign: '',
    visit: '',
    messages: [TEXTS[lang].greeting(timezone === DEFAULT_TIMEZONE), TEXTS[lang].childName].map((text) => ({ role: 'bot', text })),
    details: { children: [], parentName: '', phone: '', availabilityText: '', availability: [], notes: '' },
    asking: 'childName',
    // '' until every detail is in, then 'checking'. Older conversations may
    // hold 'no_group' too.
    outcome: '',
    // Whether their last message was about distress, and they were sent to help.
    crisis: false,
    // Whether the hours were marked on the week board, and not read from words.
    marked: false,
    leads: []
  };
}

const view = (state) => ({ messages: state.messages, lang: state.lang, asking: state.outcome ? '' : state.asking, done: Boolean(state.outcome) });

function statusFor(state) {
  if (state.outcome) {
    return `Every detail is in, and the visitor was told that the school is looking for a suitable group and will be in touch soon. Do not ask for anything more. Answer what they write in a sentence, record corrections and additions in the fields, and do not add anything about groups: if they ask whether there is one, say only that the school is looking and will be in touch soon. asking is none.`;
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
async function respond(state, text, mayUseAI, marking) {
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
    // Hours marked on the board are exact. Only words about times change them.
    const { availability, availabilityText } = state.details;
    if (!marking && aboutTimes(text)) state.marked = false;
    state.details = mergeTurn(state.details, turn, state.timezone);
    if (state.marked) Object.assign(state.details, { availability, availabilityText });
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
    if (!marking) {
      const asked = wasAsking && wasAsking !== 'none' ? wasAsking : nextMissing(state.details);
      fixed = answerFixed(state, asked, text);
    }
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
  return texts.closing(names.length ? `${names.join(', ')}${texts.and}${last}` : last, displayPhone(state.details.phone));
}

// ---------------------------------------------------------- the numbers

function openVisit(campaign) {
  const now = nowIso();
  const visit = { id: randomBytes(12).toString('hex'), campaign, started: false, step: '', hasPhone: false, outcome: '', leadIds: [], createdAt: now, updatedAt: now };
  store.intakeVisits.put(visit);
  return visit;
}

const stoppedAt = (state) => (state.asking && state.asking !== 'none' ? state.asking : nextMissing(state.details));

function saveVisit(state, now) {
  const visit = state.visit && store.intakeVisits.get(state.visit);
  if (!visit) return;
  store.intakeVisits.put({
    ...visit,
    started: true,
    step: state.outcome ? '' : stoppedAt(state),
    hasPhone: Boolean(state.details.phone),
    outcome: state.outcome,
    leadIds: state.leads.filter(Boolean).map(({ id }) => id),
    updatedAt: now
  });
}

const busy = new Set();

export async function chatTurn(payload, { mayUseAI, countVisit = false }) {
  if (!payload || typeof payload !== 'object') throw new HttpError(400, 'invalid_request');
  let text = typeof payload.text === 'string' ? payload.text.trim() : '';
  if (text.length > MAX_TEXT) throw new HttpError(400, 'too_long');
  const id = payload.id ? String(payload.id) : '';
  const record = id && /^[0-9a-f]{48}$/.test(id) ? store.intakeChats.get(id) : null;
  if (id && !record) throw new HttpError(404, 'unknown_chat');

  const state = record?.state || newState(payload.lang === 'en' ? 'en' : 'he', normalizeTimeZone(clean(payload.timezone, 60) || DEFAULT_TIMEZONE));
  const campaign = clean(payload.campaign, 120);
  // Hours marked on the page's week board, in place of a text.
  const windows = text ? [] : normalizeAvailability(payload.availability);
  const marking = windows.length > 0;
  if (marking) {
    if (state.asking !== 'availability' || state.outcome) throw new HttpError(400, 'invalid_request');
    text = windowsText(windows, state.lang);
  }
  // The page says when it has just been opened, so a reload or a change of
  // language is not another visit.
  if (!text) return { id, ...(payload.visit === 'new' && countVisit && !record ? { visit: openVisit(campaign).id } : {}), ...view(state) };
  if (state.messages.length >= MAX_MESSAGES * 2) throw new HttpError(429, 'chat_full');
  if (id && busy.has(id)) throw new HttpError(409, 'busy');

  const chatId = id || randomBytes(24).toString('hex');
  busy.add(chatId);
  try {
    if (!record) {
      // A second conversation from the same page is a visit of its own.
      const opened = payload.visit ? store.intakeVisits.get(String(payload.visit)) : null;
      const visit = opened && !opened.started ? opened : countVisit ? openVisit(campaign) : null;
      state.visit = visit?.id || '';
      state.campaign = visit?.campaign || campaign;
    }
    state.messages.push({ role: 'user', text });
    if (marking) {
      state.marked = true;
      state.details.availability = windows;
      state.details.availabilityText = text.replaceAll('\n', ' · ');
    }
    let reply = await respond(state, text, mayUseAI, marking);
    await lookUpRatings(state);
    await withWriteLock(async () => {
      if (!reply) {
        const earlier = state.outcome;
        state.outcome = 'checking';
        state.asking = 'none';
        reply = closing(state);
        if (!earlier) logInfo('intake.completed', { students: state.details.children.length });
      }
      state.messages.push({ role: 'bot', text: reply });
      saveLeads(state);
      const now = nowIso();
      if (!record) store.intakeChats.removeBefore(new Date(Date.now() - KEEP_MS).toISOString());
      saveVisit(state, now);
      store.intakeChats.put({ id: chatId, state, createdAt: record?.createdAt || now, updatedAt: now });
    });
    return { id: chatId, ...view(state) };
  } finally {
    busy.delete(chatId);
  }
}

// ------------------------------------------------ where families stopped

const HELP_TEXTS = Object.values(HELP).flatMap(({ israel, abroad }) => [...israel, ...abroad]);

// Whether distress came up at any point, not only in the last message.
const hadCrisis = ({ messages }) => messages.some(({ role, text }) => (role === 'bot' ? HELP_TEXTS.some((help) => text.startsWith(help)) : CRISIS.test(text)));

// Takes out what says who the family is, as far as the bot knows it: names,
// Chess.com usernames, phones and emails. In Hebrew a name can carry a prefix (ולוטן, ללוטן).
function withoutIdentity(state) {
  const { details, lang } = state;
  const he = lang === 'he';
  const names = [
    ...details.children.map((child, index) => [child.name, he ? `[ילד ${index + 1}]` : `[child ${index + 1}]`]),
    ...details.children.map((child) => [child.chesscomUsername, he ? '[שם משתמש]' : '[username]']),
    [details.parentName, he ? '[הורה]' : '[parent]']
  ].flatMap(([name, label]) => [name, ...String(name || '').split(/\s+/)].filter((part) => part && part.length > 1).map((part) => [part, label]))
    .sort(([a], [b]) => b.length - a.length)
    .map(([part, label]) => [new RegExp(`(?<!\\p{L})([ובלהמשכ]{0,3})${part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\p{L})`, 'giu'), label]);
  return (text) => names
    .reduce((result, [pattern, label]) => result.replace(pattern, (_, prefix) => prefix + label), String(text || '')
      .replace(/\S+@\S+\.\S+/g, he ? '[אימייל]' : '[email]')
      .replace(/\+?\d[\d\s().-]{5,}\d/g, (match) => (match.replace(/\D/g, '').length >= 7 ? (he ? '[טלפון]' : '[phone]') : match)));
}

// The conversations that stopped before every detail was in, newest first,
// for reading outside the app: no names, phones or emails, and only a count
// of those where distress came up.
export function unfinishedChats() {
  const quietSince = new Date(Date.now() - QUIET_MS).toISOString();
  const rows = store.intakeChats.list({ where: 'updated_at < ?', params: [quietSince] }).filter(({ state }) => !state.outcome);
  const shown = rows.filter(({ state }) => !hadCrisis(state));
  return {
    withheld: rows.length - shown.length,
    chats: shown.map(({ state, createdAt, updatedAt }) => {
      const { details } = state;
      const hide = withoutIdentity(state);
      return {
        startedAt: createdAt,
        lastMessageAt: updatedAt,
        language: state.lang,
        timezone: state.timezone,
        campaign: state.campaign || '',
        stoppedAt: stoppedAt(state),
        gavePhone: Boolean(details.phone),
        children: details.children.map((child) => ({ age: child.age, level: child.level, experience: hide(child.experience) })),
        availability: hide(details.availabilityText),
        notes: hide(details.notes),
        messages: state.messages.map(({ role, text }) => ({ role, text: hide(text) }))
      };
    })
  };
}

// Counts for the admin's page about the bot, over the last `days` (all of
// them when empty) and for one campaign when it is given ('' is none).
export function chatStats({ days = null, campaign = null } = {}) {
  const since = days ? new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString() : '';
  const quietSince = new Date(Date.now() - QUIET_MS).toISOString();
  const all = store.intakeVisits.list({ where: 'created_at >= ?', params: [since] });
  const students = new Set(store.leads.list({ where: "status = 'converted'" }).map(({ id }) => id));
  const count = (visits) => {
    const of = (test) => visits.filter(test).length;
    // Someone who wrote a moment ago is not lost yet.
    const gone = (visit) => !visit.hasPhone && visit.updatedAt < quietSince;
    return {
      entered: visits.length,
      started: of((visit) => visit.started),
      leads: of((visit) => visit.hasPhone),
      completed: of((visit) => visit.outcome),
      students: of((visit) => visit.leadIds.some((id) => students.has(id))),
      lostSilent: of((visit) => gone(visit) && !visit.started),
      lostMidway: of((visit) => gone(visit) && visit.started)
    };
  };
  const names = [...new Set(all.map((visit) => visit.campaign))];
  const visits = campaign === null ? all : all.filter((visit) => visit.campaign === campaign);
  const stopped = visits.filter((visit) => visit.started && !visit.outcome && visit.updatedAt < quietSince);
  return {
    totals: count(visits),
    stops: ['childName', 'childAge', 'experience', 'availability', 'parentName', 'phone'].map((step) => ({ step, count: stopped.filter((visit) => visit.step === step).length })),
    campaigns: names.map((name) => ({ campaign: name, ...count(all.filter((visit) => visit.campaign === name)) })).sort((a, b) => b.entered - a.entered)
  };
}
