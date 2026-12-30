// The bot at /chat: the conversation with OpenAI (a stub in this process),
// the same conversation with fixed questions when OpenAI is away, and the
// leads both leave in the admin app. Chess.com, where the bot reads a
// student's rating by their username, is a stub here too.

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { devEnv, signIn, startServer } from './helpers.mjs';

const ADMIN = '+972500000001';

const post = (body, cookie) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });

async function say(server, body) {
  const response = await server.fetch('/api/public/chat', post({ lang: 'he', timezone: 'Asia/Jerusalem', ...body }));
  return { status: response.status, ...(await response.json()) };
}

const last = (chat) => chat.messages.at(-1).text;

// What the stub of Chess.com knows, by username in lower case: the rating
// and the games played, for each kind of game.
const stats = (kinds) => Object.fromEntries(Object.entries(kinds).map(([kind, [rating, games]]) => [`chess_${kind}`, { last: { rating, rd: 50 }, record: { win: games, loss: 0, draw: 0 } }]));
const PLAYERS = {
  noam1500: stats({ rapid: [950, 40], blitz: [1010, 12] }),
  // Too few rapid games to go by, so the blitz rating is the one.
  dana_k: stats({ rapid: [600, 3], blitz: [1400, 300] }),
  newbie_1: stats({ rapid: [420, 3] }),
  magnusfan: {}
};
const chesscom = { down: false, asked: [], env: {} };
before(async () => {
  chesscom.server = createServer((req, res) => {
    const username = /^\/pub\/player\/([^/]+)\/stats$/.exec(req.url)?.[1];
    chesscom.asked.push(username);
    const found = PLAYERS[username];
    res.writeHead(chesscom.down ? 503 : found ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(chesscom.down ? {} : found || { code: 0, message: 'not found' }));
  });
  await new Promise((resolve) => chesscom.server.listen(0, '127.0.0.1', resolve));
  chesscom.env.CHESSCOM_API_BASE = `http://127.0.0.1:${chesscom.server.address().port}`;
});
after(async () => { await new Promise((resolve) => chesscom.server.close(resolve)); });

// Sends each text in turn and returns the chat after the last one.
async function talk(server, texts, options = {}) {
  let chat = { id: '' };
  for (const text of texts) {
    chat = await say(server, { ...options, id: chat.id, text });
    assert.equal(chat.status, 200, JSON.stringify(chat));
  }
  return chat;
}

async function leadsOf(server, admin, phone) {
  const { leads } = await (await server.fetch('/api/business/leads', { headers: { Cookie: admin.cookie } })).json();
  return leads.filter((lead) => lead.parentPhone === phone);
}

// Closes every group, or opens one empty group on Mondays at 17:00 for
// ages 8 to 10.
async function setGroups(server, admin, open) {
  const headers = { 'Content-Type': 'application/json', Cookie: admin.cookie };
  const { groups } = await (await server.fetch('/api/business/groups', { headers })).json();
  for (const group of groups) {
    const response = await server.fetch(`/api/business/groups/${group.id}/profile`, { method: 'PATCH', headers, body: JSON.stringify({ status: 'closed' }) });
    assert.equal(response.status, 200, await response.text());
  }
  if (!open) return;
  const created = await (await server.fetch('/api/groups', post({ name: 'בדיקה', nameEn: 'Test', schedule: [{ weekday: 1, startTime: '17:00', endTime: '18:00', durationMinutes: 60 }] }, admin.cookie))).json();
  assert.ok(created.group?.id, JSON.stringify(created));
  const response = await server.fetch(`/api/business/groups/${created.group.id}/profile`, { method: 'PATCH', headers, body: JSON.stringify({ status: 'active', minAge: 8, maxAge: 10, level: 'beginner', language: 'he', ...open }) });
  assert.equal(response.status, 200, await response.text());
}

// A server of its own: these conversations would use up the other one's
// limit on messages.
describe('answers in free words, without OpenAI', () => {
  let server;
  let admin;
  before(async () => {
    server = await startServer({ ...devEnv, ...chesscom.env });
    admin = await signIn(server, ADMIN);
  });
  after(async () => { await server.stop(); });

  it('reads the level and the times from their own words', async () => {
    const cases = [
      ['היא משחקת קצת עם סבא', 'רק בערבים', 'beginner', [0, 1, 2, 3, 4], '17:00', '21:00'],
      ['יודע איך הכלים זזים', 'בסופי שבוע', 'basic', [5, 6], '08:00', '21:00'],
      ['כבר השתתף בתחרויות', 'שני או רביעי אחר הצהריים', 'advanced', [1, 3], '14:00', '19:00'],
      ['לא משחק בתחרויות', 'שני אחרי 16:00', '', [], '', ''],
      ['אף פעם לא שיחקה', 'בבוקר או בערב', 'none', [], '', ''],
      ['לא משחקת בתחרויות, דירוג 950 ב-Chess.com', 'גמישים', 'intermediate', [], '', ''],
      ['1,450 בצ׳ס.קום', 'גמישים', 'advanced', [], '', ''],
      ['620', 'גמישים', 'beginner', [], '', ''],
      ['משחק קצת ב-chess.com, שכחנו את שם המשתמש', 'גמישים', 'beginner', [], '', '']
    ];
    for (const [index, [experience, times, level, days, start, end]] of cases.entries()) {
      await talk(server, ['נועם', '9', experience, times, 'רון', `052777130${index}`]);
      const [lead] = await leadsOf(server, admin, `+97252777130${index}`);
      assert.equal(lead.level, level, experience);
      assert.deepEqual(lead.availability.map(({ weekday, startTime, endTime }) => [weekday, startTime, endTime]), days.map((day) => [day, start, end]), times);
    }
  });

  it('reads a Chess.com username, and the rating from Chess.com', async () => {
    const cases = [
      // The rating decides the level over their words, and a number inside a username is not a rating.
      ['he', 'משחק קצת, המשתמש ב-chess.com הוא noam1500', 'noam1500', 950, 'intermediate', /ניסיון: משחק קצת[^\n]*\nדירוג ב-Chess\.com:\nRapid 950 \(40 משחקים\)\nBlitz 1010 \(12 משחקים\)\n/],
      ['he', 'Dana_K', 'Dana_K', 1400, 'advanced', /Rapid 600 \(3 משחקים\)\nBlitz 1400/],
      // A rating from a few games stays in the notes and decides nothing.
      ['he', 'משתתף בתחרויות, שם המשתמש שלו newbie_1', 'newbie_1', null, 'advanced', /Rapid 420 \(3 משחקים\)/],
      ['he', 'משחקת קצת https://www.chess.com/member/NoSuchKid.', 'NoSuchKid', null, 'beginner', /לא נמצא ב-Chess\.com משתמש בשם NoSuchKid\./],
      ['en', 'Plays a little, username is MagnusFan', 'MagnusFan', null, 'beginner', /ב-Chess\.com אין עדיין משחקים מדורגים\./],
      ['en', 'plays regularly on chess.com as @dana_k', 'dana_k', 1400, 'advanced', /Blitz 1400/],
      // Not usernames: a rating, a device, plain words.
      ['he', 'משחקת ב-chess.com, דירוג 950', '', null, 'intermediate', null],
      ['he', 'משחק קצת ב-chess.com עם iPad', '', null, 'beginner', null],
      ['he', 'אין לו משתמש, משחק קצת', '', null, 'beginner', null],
      ['en', 'He plays regularly on chess.com, no idea what his username is', '', null, 'intermediate', null]
    ];
    for (const [index, [lang, experience, username, rating, level, notes]] of cases.entries()) {
      await talk(server, ['Noam', '9', experience, lang === 'he' ? 'גמישים' : 'flexible', 'Ron', `052777140${index}`], { lang });
      const [lead] = await leadsOf(server, admin, `+97252777140${index}`);
      assert.equal(lead.chesscomUsername, username, experience);
      assert.equal(lead.chesscomRating, rating, experience);
      assert.equal(lead.level, level, experience);
      if (notes) assert.match(lead.notes, notes); else assert.doesNotMatch(lead.notes, /דירוג ב-Chess\.com:|ב-Chess\.com (משתמש|אין)/, experience);
    }
    assert.ok(chesscom.asked.includes('dana_k') && !chesscom.asked.includes('Dana_K'), 'asked in lower case');

    // The username goes on to the student.
    const [lead] = await leadsOf(server, admin, '+972527771400');
    const { student } = await (await server.fetch(`/api/business/leads/${lead.id}/convert`, post({}, admin.cookie))).json();
    assert.equal(student.chesscomUsername, 'noam1500');
    assert.equal(student.chesscomRating, 950);
  });

  it('goes on when Chess.com does not answer, and asks it again later', async () => {
    chesscom.down = true;
    let chat = await talk(server, ['נועם', '9', 'המשתמש הוא noam1500', 'גמישים', 'רון']);
    chat = await say(server, { id: chat.id, text: '0527771450' });
    assert.equal(chat.done, true);
    let [lead] = await leadsOf(server, admin, '+972527771450');
    assert.equal(lead.chesscomUsername, 'noam1500');
    assert.equal(lead.chesscomRating, null);
    chesscom.down = false;
    await say(server, { id: chat.id, text: 'תודה' });
    [lead] = await leadsOf(server, admin, '+972527771450');
    assert.equal(lead.chesscomRating, 950);
    assert.equal(lead.level, 'intermediate');
  });
});

describe('the bot without OpenAI', () => {
  let server;
  let admin;
  before(async () => {
    server = await startServer({ ...devEnv, ...chesscom.env });
    admin = await signIn(server, ADMIN);
  });
  after(async () => { await server.stop(); });

  it('serves the page', async () => {
    for (const path of ['/chat', '/chat/', '/chat/chat.js', '/chat/chat.css']) assert.equal((await server.fetch(path)).status, 200, path);
    assert.match(await (await server.fetch('/chat')).text(), /chLog/);
  });

  it('greets without opening a conversation', async () => {
    const chat = await say(server, {});
    assert.equal(chat.id, '');
    assert.equal(chat.messages.length, 2);
    assert.match(chat.messages[0].text, /200 ₪ לחודש/);
    assert.match(last(chat), /^איך קוראים לתלמיד/);
    const abroad = await say(server, { timezone: 'America/New_York' });
    assert.doesNotMatch(abroad.messages[0].text, /₪/, 'the price is for Israel');
    assert.match(last(await say(server, { lang: 'en' })), /student's name/);
  });

  it('asks for each detail and says the school is looking for a group', async () => {
    await setGroups(server, admin, {});
    let chat = await talk(server, ['נועה', 'בת 9']);
    assert.equal(chat.asking, 'experience');
    assert.match(last(chat), /למשל: מתחילים מאפס[\s\S]*חשבון ב-Chess\.com, חשוב לכתוב את שם המשתמש/);
    assert.doesNotMatch(last(chat), /אם יש דירוג/);
    chat = await say(server, { id: chat.id, text: 'משחקים קצת' });
    chat = await say(server, { id: chat.id, text: 'אמצע השבוע, אחר הצהריים' });
    assert.equal(chat.asking, 'parentName');
    chat = await say(server, { id: chat.id, text: 'דנה לוי' });
    assert.equal(chat.asking, 'phone');
    chat = await say(server, { id: chat.id, text: '12345' });
    assert.match(last(chat), /לא נראה לי תקין/);
    assert.equal(chat.done, false);
    chat = await say(server, { id: chat.id, text: '052-777-1234' });
    assert.equal(chat.done, true);
    assert.match(last(chat), /אנחנו מחפשים קבוצה/);
    assert.match(last(chat), /052-777-1234/);

    const [lead, ...others] = await leadsOf(server, admin, '+972527771234');
    assert.equal(others.length, 0);
    assert.equal(lead.childName, 'נועה');
    assert.equal(lead.childAge, 9);
    assert.equal(lead.level, 'beginner');
    assert.equal(lead.parentName, 'דנה לוי');
    assert.equal(lead.source, 'paid_ad');
    assert.equal(lead.availability.length, 5);
    assert.ok(lead.suggestedGroup.group);

    // New until the school opens it, and looking is not an edit.
    assert.equal(lead.seenAt, '');
    assert.equal((await server.fetch(`/api/business/leads/${lead.id}/seen`, post({}, admin.cookie))).status, 200);
    const [seen] = await leadsOf(server, admin, '+972527771234');
    assert.ok(seen.seenAt);
    assert.equal(seen.updatedAt, lead.updatedAt);

    // A reload shows the same conversation.
    assert.deepEqual((await say(server, { id: chat.id })).messages, chat.messages);
  });

  it('takes the hours marked on the week board', async () => {
    const early = await talk(server, ['איתי', '9']);
    const mon = { weekday: 1, startTime: '16:00', endTime: '19:00' };
    assert.equal((await say(server, { id: early.id, availability: [mon] })).status, 400, 'only when asked for');
    const asked = await talk(server, ['איתי', '9', 'משחקים קצת']);
    assert.equal(asked.asking, 'availability');
    const windows = [{ ...mon, weekday: 3 }, mon, { weekday: 5, startTime: '08:00', endTime: '10:00' }];
    let chat = await say(server, { id: asked.id, availability: windows });
    assert.equal(chat.messages.at(-2).text, 'שני, רביעי: 16:00-19:00\nשישי: 08:00-10:00');
    assert.equal(chat.asking, 'parentName');
    chat = await say(server, { id: chat.id, text: 'רון' });
    await say(server, { id: chat.id, text: '0527771239' });
    const [lead] = await leadsOf(server, admin, '+972527771239');
    assert.deepEqual(lead.availability, [mon, { ...mon, weekday: 3 }, windows[2]]);
    assert.match(lead.notes, /מתי נוח: שני, רביעי: 16:00-19:00 · שישי: 08:00-10:00/);
  });

  it('never says there is no group, also when none fits', async () => {
    const chat = await talk(server, ['איתי', '16', 'משחקים קצת', 'סוף השבוע', 'רון', '0527771236']);
    assert.match(last(chat), /אנחנו מחפשים קבוצה/);
    assert.match(last(chat), /בקרוב/);
    assert.doesNotMatch(last(chat), /אין /);
    const [lead] = await leadsOf(server, admin, '+972527771236');
    assert.equal(lead.suggestedGroup?.group ?? null, null, 'the school still sees that none fits');
  });

  it('does not ask an adult for a parent', async () => {
    const chat = await talk(server, ['Alex', '34', 'Plays a little', 'We\'re flexible'], { lang: 'en' });
    assert.equal(chat.asking, 'phone');
  });

  it('never overwrites a lead the school already has', async () => {
    const existing = await (await server.fetch('/api/business/leads', post({ parentFirstName: 'Real', parentPhone: '+972527771238', childName: 'תום', childAge: 10, notes: 'חשוב' }, admin.cookie))).json();
    await talk(server, ['תום', '7', 'משחקים קצת', 'גמישים', 'אחר', '0527771238']);
    const leads = await leadsOf(server, admin, '+972527771238');
    assert.equal(leads.length, 1);
    assert.equal(leads[0].id, existing.lead.id);
    assert.equal(leads[0].childAge, 10);
    assert.equal(leads[0].parentName, 'Real');
    assert.equal(leads[0].level, 'beginner', 'a blank is filled in');
    assert.match(leads[0].notes, /^חשוב\n/);
    assert.ok(existing.lead.seenAt, 'seen by whoever typed it in');
    assert.equal(leads[0].seenAt, '', 'new again, with what they said now');
  });

  it('sends someone in distress to help, and does not read it as an answer', async () => {
    let chat = await say(server, { text: 'אני רוצה להתאבד' });
    assert.match(last(chat), /1201/);
    assert.match(last(chat), /101/);
    chat = await say(server, { id: chat.id, text: 'אולי' });
    assert.match(last(chat), /1201[\s\S]*איך קוראים לתלמיד/);
    chat = await say(server, { id: chat.id, text: 'נועה' });
    assert.equal(chat.asking, 'childAge');
    const abroad = await say(server, { lang: 'en', timezone: 'America/New_York', text: 'I want to kill myself' });
    assert.match(last(abroad), /988/);
    assert.doesNotMatch(last(abroad), /1201/);
  });

  it('gives the admin the conversations that stopped halfway, without who they are', async () => {
    const get = async (cookie) => server.fetch('/api/business/unfinished-chats', cookie ? { headers: { Cookie: cookie } } : {});
    const age = (id, minutes) => {
      const db = new DatabaseSync(join(server.dataDir, 'yalla-chess.db'));
      db.exec('PRAGMA busy_timeout = 5000');
      db.prepare('UPDATE intake_chats SET updated_at = ? WHERE id = ?').run(new Date(Date.now() - minutes * 60_000).toISOString(), id);
      db.close();
    };
    const texts = (chats) => JSON.stringify(chats);
    const before = await (await get(admin.cookie)).json();

    const stopped = await talk(server, ['רוני כהן', '8', 'רוני אוהבת לשחק, ולרוני יש לוח. המשתמש שלה roni_2017. כתבו לי ל-a@b.com או 052-777-1234']);
    const waiting = await talk(server, ['ממתינה']);
    const distress = await talk(server, ['אני רוצה להתאבד', 'אולי', 'נועה']);
    age(stopped.id, 45);
    age(distress.id, 45);

    assert.equal((await get()).status, 401);
    const { chats, withheld } = await (await get(admin.cookie)).json();
    assert.equal(withheld, before.withheld + 1);
    assert.equal(chats.length, before.chats.length + 1);
    const chat = chats.find(({ children }) => children[0]?.age === 8 && children[0].experience.includes('לוח'));
    assert.equal(chat.stoppedAt, 'availability');
    assert.equal(chat.gavePhone, false);
    assert.match(texts(chat), /\[ילד 1\] אוהבת לשחק, ול\[ילד 1\] יש לוח/);
    assert.match(texts(chat), /המשתמש שלה \[שם משתמש\]/);
    assert.doesNotMatch(texts(chat), /רוני|כהן|a@b\.com|777|roni_2017/);
    assert.doesNotMatch(texts(chats), /ממתינה|להתאבד/, 'neither one still going nor distress');
    assert.ok(waiting.id && !texts(chats).includes(stopped.id), 'the id opens the conversation, so it stays out');
  });

  it('counts visits, how far they got and their campaign', async () => {
    const campaign = 'facebook · בדיקה';
    const stats = async (query = '') => (await server.fetch(`/api/business/chat-stats?${query}`, { headers: { Cookie: admin.cookie } })).json();
    const only = `campaign=${encodeURIComponent(campaign)}`;
    const open = async () => (await say(server, { visit: 'new', campaign })).visit;

    assert.equal((await server.fetch('/api/business/chat-stats')).status, 401);
    const silent = await open();
    assert.ok(silent);
    assert.equal((await say(server, { visit: silent, campaign })).visit, undefined, 'a reload is not another visit');
    await talk(server, ['נועה', '9'], { visit: await open(), campaign });
    const done = await talk(server, ['גיל', '30', 'מתחילים מאפס', 'גמישים', '0527776601'], { visit: await open(), campaign });
    assert.equal(done.done, true);
    // The school's own visits and link previews.
    for (const headers of [{ Cookie: admin.cookie }, { 'User-Agent': 'facebookexternalhit/1.1' }]) {
      const init = post({ visit: 'new', campaign });
      const response = await server.fetch('/api/public/chat', { ...init, headers: { ...init.headers, ...headers } });
      assert.equal((await response.json()).visit, undefined);
    }

    let { totals, stops } = await stats(only);
    assert.deepEqual(totals, { entered: 3, started: 2, leads: 1, completed: 1, students: 0, lostSilent: 0, lostMidway: 0 });
    assert.equal(stops.reduce((sum, { count }) => sum + count, 0), 0, 'nobody is lost while they may still be writing');

    const db = new DatabaseSync(join(server.dataDir, 'yalla-chess.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('UPDATE intake_visits SET updated_at = ? WHERE campaign = ?').run(new Date(Date.now() - 45 * 60_000).toISOString(), campaign);
    db.close();
    const [lead] = await leadsOf(server, admin, '+972527776601');
    assert.equal(lead.campaign, campaign);
    assert.equal((await server.fetch(`/api/business/leads/${lead.id}/convert`, post({}, admin.cookie))).status, 200);

    ({ totals, stops } = await stats(`${only}&days=7`));
    assert.deepEqual(totals, { entered: 3, started: 2, leads: 1, completed: 1, students: 1, lostSilent: 1, lostMidway: 1 });
    assert.deepEqual(stops.filter(({ count }) => count), [{ step: 'experience', count: 1 }]);
    const everyone = await stats();
    assert.equal(everyone.campaigns.find((row) => row.campaign === campaign).leads, 1);
    assert.ok(everyone.totals.entered > 3, 'conversations without a campaign count too');
  });

  it('refuses unknown conversations and oversized messages', async () => {
    assert.equal((await say(server, { id: 'f'.repeat(48), text: 'hi' })).status, 404);
    assert.equal((await say(server, { text: 'x'.repeat(601) })).status, 400);
  });
});

describe('the bot with OpenAI', () => {
  let stub;
  let server;
  let admin;
  const calls = [];
  let answer;

  const turn = (fields) => ({ children: [], parentName: '', phone: '', availabilityText: '', availability: [], notes: '', language: 'he', asking: 'none', reply: 'תשובה', ...fields });
  const child = (fields) => ({ name: '', age: 0, sex: 'unknown', experience: '', level: 'unknown', chesscomUsername: '', ...fields });

  before(async () => {
    stub = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        calls.push({ headers: req.headers, body: JSON.parse(body) });
        res.writeHead(answer ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer ? { status: 'completed', output: [{ type: 'reasoning' }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }] } : { error: { type: 'server_error' } }));
      });
    });
    await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
    server = await startServer({ ...devEnv, ...chesscom.env, OPENAI_API_KEY: 'test-key', OPENAI_API_BASE: `http://127.0.0.1:${stub.address().port}` });
    admin = await signIn(server, ADMIN);
    await setGroups(server, admin, {});
  });
  after(async () => {
    await server.stop();
    await new Promise((resolve) => stub.close(resolve));
  });

  it('saves one lead per child, and writes the closing itself', async () => {
    const noa = child({ name: 'נועה', age: 9, sex: 'girl', experience: 'משחקת עם אבא', level: 'beginner' });
    answer = turn({ children: [noa, child({ name: 'גל', age: 8 })], phone: '0527772222', asking: 'experience', reply: 'ומה הניסיון של גל?' });
    let chat = await say(server, { text: 'נועה בת 9 משחקת עם אבא, וגל בן 8. 0527772222' });
    assert.equal(last(chat), 'ומה הניסיון של גל?');
    const partial = await leadsOf(server, admin, '+972527772222');
    assert.equal(partial.length, 2, 'kept even if they leave now');
    assert.match(partial[0].notes, /לא הושלמה/);

    const { body, headers } = calls.at(-1);
    assert.equal(headers.authorization, 'Bearer test-key');
    assert.equal(body.store, false);
    assert.deepEqual(body.input.map((item) => item.role), ['developer', 'assistant', 'assistant', 'user', 'developer']);

    // An answer OpenAI leaves out does not erase one already known, and a
    // promise of its own never reaches the family.
    const complete = { children: [noa, child({ name: 'גל', experience: 'מתחיל', level: 'none' })], parentName: 'דנה', availabilityText: 'שני אחרי 16', availability: [{ weekday: 1, startTime: '16:00', endTime: '21:00' }] };
    answer = turn({ ...complete, reply: 'יש לכם מקום!' });
    chat = await say(server, { id: chat.id, text: 'מתחיל. דנה. שני אחרי 16' });
    assert.equal(chat.done, true);
    assert.match(last(chat), /אנחנו מחפשים קבוצה/);
    assert.match(last(chat), /נועה וגל/);
    const leads = await leadsOf(server, admin, '+972527772222');
    assert.equal(leads.length, 2);
    assert.ok(leads.every((lead) => lead.parentName === 'דנה' && !/לא הושלמה/.test(lead.notes)));
    assert.equal(leads.find((lead) => lead.childName === 'גל').childAge, 8);

    // Thanks get an answer, not the closing again; a correction is saved.
    answer = turn({ ...complete, reply: 'בשמחה!' });
    chat = await say(server, { id: chat.id, text: 'תודה' });
    assert.equal(last(chat), 'בשמחה!');
    answer = turn({ ...complete, phone: '0527773333' });
    chat = await say(server, { id: chat.id, text: 'טעות, 0527773333' });
    assert.match(last(chat), /052-777-3333/);
    assert.equal((await leadsOf(server, admin, '+972527772222')).length, 0);
    assert.equal((await leadsOf(server, admin, '+972527773333')).length, 2);
  });

  it('looks up the username OpenAI read, and lets the rating decide the level', async () => {
    // A username alone answers the question about experience.
    const omer = child({ name: 'עומר', age: 10, chesscomUsername: '@Noam1500' });
    answer = turn({ children: [omer], asking: 'availability', reply: 'מתי נוח?' });
    let chat = await say(server, { text: 'עומר בן 10, המשתמש שלו Noam1500' });
    assert.equal(last(chat), 'מתי נוח?');
    assert.deepEqual(calls.at(-1).body.text.format.schema.properties.children.items.required.at(-1), 'chesscomUsername');
    // What OpenAI makes of their words never undoes the level from the rating.
    answer = turn({ children: [{ ...omer, chesscomUsername: '', level: 'beginner' }], parentName: 'דנה', phone: '0527775555', availabilityText: 'גמישים' });
    chat = await say(server, { id: chat.id, text: 'גמישים. דנה 0527775555' });
    assert.equal(chat.done, true);
    const [lead] = await leadsOf(server, admin, '+972527775555');
    assert.equal(lead.chesscomUsername, 'Noam1500');
    assert.equal(lead.chesscomRating, 950);
    assert.equal(lead.level, 'intermediate');
    assert.match(lead.notes, /ניסיון: Chess\.com: Noam1500\nדירוג ב-Chess\.com:\nRapid 950/);
    assert.equal(chesscom.asked.filter((username) => username === 'noam1500').length >= 1, true);

    // A corrected username is looked up again.
    answer = turn({ children: [{ ...omer, chesscomUsername: 'dana_k' }], parentName: 'דנה', phone: '0527775555', availabilityText: 'גמישים', reply: 'עודכן' });
    await say(server, { id: chat.id, text: 'טעות, המשתמש הוא dana_k' });
    const [fixed] = await leadsOf(server, admin, '+972527775555');
    assert.equal(fixed.chesscomUsername, 'dana_k');
    assert.equal(fixed.chesscomRating, 1400);
    assert.equal(fixed.level, 'advanced');
  });

  it('keeps the marked hours as they are, until words change them', async () => {
    const gil = { children: [child({ name: 'גיל', age: 9, experience: 'קצת', level: 'beginner' })] };
    const mon = { weekday: 1, startTime: '16:00', endTime: '19:00' };
    const wrong = { availabilityText: 'שני', availability: [{ ...mon, startTime: '08:00' }] };
    answer = turn({ ...gil, asking: 'availability', reply: 'מתי נוח?' });
    let chat = await say(server, { text: 'גיל בן 9, משחק קצת' });
    answer = turn({ ...gil, ...wrong, asking: 'phone', reply: 'מה הטלפון?' });
    chat = await say(server, { id: chat.id, availability: [mon] });
    answer = turn({ ...gil, ...wrong, parentName: 'דנה', phone: '0527774444' });
    chat = await say(server, { id: chat.id, text: 'דנה 0527774444' });
    assert.deepEqual((await leadsOf(server, admin, '+972527774444'))[0].availability, [mon]);
    const tue = { ...mon, weekday: 2 };
    answer = turn({ ...gil, availabilityText: 'שלישי', availability: [tue], reply: 'עודכן' });
    await say(server, { id: chat.id, text: 'בעצם רק שלישי' });
    assert.deepEqual((await leadsOf(server, admin, '+972527774444'))[0].availability, [tue]);
  });

  it('answers distress with its own words, never those of OpenAI', async () => {
    const mia = { children: [child({ name: 'מאיה', age: 9 })] };
    answer = turn({ ...mia, asking: 'experience', reply: 'מה הניסיון?' });
    let chat = await say(server, { text: 'מאיה בת 9' });
    answer = turn({ ...mia, crisis: true, notes: 'סוד', reply: 'יש לידך משהו?' });
    chat = await say(server, { id: chat.id, text: 'איך אפשר להתאבד?' });
    assert.match(last(chat), /אני רק הבוט[\s\S]*1201/);
    const first = last(chat);
    answer = turn({ ...mia, crisis: true, reply: '' });
    chat = await say(server, { id: chat.id, text: 'אולי' });
    assert.match(last(chat), /1201/);
    assert.doesNotMatch(last(chat), /הרשמה/, 'read by the AI, not the fixed questions');
    assert.notEqual(last(chat), first);
    assert.doesNotMatch(last(chat), /לידך/);

    // Back to the lessons when they are, with what was said kept out of the notes.
    answer = turn({ ...mia, phone: '0527774444', asking: 'experience', reply: 'מה הניסיון של מאיה?' });
    chat = await say(server, { id: chat.id, text: 'נחזור לשיעורים. 0527774444' });
    assert.equal(last(chat), 'מה הניסיון של מאיה?');
    const [lead] = await leadsOf(server, admin, '+972527774444');
    assert.doesNotMatch(lead.notes, /סוד/);
  });

  it('goes on with fixed questions in the middle of a conversation', async () => {
    answer = turn({ children: [child({ name: 'Mia' })], language: 'en', asking: 'childAge', reply: 'How old is Mia?' });
    let chat = await say(server, { text: 'Mia' });
    assert.equal(chat.lang, 'en');
    answer = null;
    chat = await say(server, { id: chat.id, text: 'she is 9' });
    assert.equal(chat.asking, 'experience');
    assert.match(last(chat), /experience/);
  });
});
