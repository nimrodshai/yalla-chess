// The bot at /chat: the conversation with OpenAI (a stub in this process),
// the same conversation with fixed questions when OpenAI is away, and the
// leads both leave in the admin app.

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { devEnv, signIn, startServer } from './helpers.mjs';

const ADMIN = '+972500000001';

const post = (body, cookie) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });

async function say(server, body) {
  const response = await server.fetch('/api/public/chat', post({ lang: 'he', timezone: 'Asia/Jerusalem', ...body }));
  return { status: response.status, ...(await response.json()) };
}

const last = (chat) => chat.messages.at(-1).text;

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

describe('the bot without OpenAI', () => {
  let server;
  let admin;
  before(async () => {
    server = await startServer(devEnv);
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
    assert.equal(chat.messages.length, 1);
    assert.match(last(await say(server, { lang: 'en' })), /student's name/);
  });

  it('asks for each detail and says it is checking when a group fits', async () => {
    await setGroups(server, admin, {});
    let chat = await talk(server, ['נועה', 'בת 9']);
    assert.equal(chat.asking, 'experience');
    assert.ok(chat.quickReplies.includes('משחקים קצת'));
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
    assert.match(last(chat), /אנחנו בודקים/);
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

  it('says there is no open group when the hours or the age do not fit', async () => {
    const answers = (age, times, phone) => ['איתי', age, 'משחקים קצת', times, 'רון', phone];
    const wrongDay = await talk(server, answers('9', 'סוף השבוע', '0527771235'));
    assert.match(last(wrongDay), /כרגע אין לנו קבוצה פנויה/);
    const wrongAge = await talk(server, answers('16', 'גמישים', '0527771236'));
    assert.match(last(wrongAge), /כרגע אין לנו קבוצה פנויה/);
    assert.equal((await leadsOf(server, admin, '+972527771236')).length, 1, 'kept for when a group opens');
  });

  it('counts a girls group while the sex is unknown', async () => {
    await setGroups(server, admin, { gender: 'girls' });
    const chat = await talk(server, ['שחר', '9', 'משחקים קצת', 'גמישים', 'רון', '0527771237']);
    assert.match(last(chat), /אנחנו בודקים/);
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
    assert.deepEqual(chat.quickReplies, []);
    chat = await say(server, { id: chat.id, text: 'אולי' });
    assert.match(last(chat), /1201[\s\S]*איך קוראים לתלמיד/);
    chat = await say(server, { id: chat.id, text: 'נועה' });
    assert.equal(chat.asking, 'childAge');
    const abroad = await say(server, { lang: 'en', timezone: 'America/New_York', text: 'I want to kill myself' });
    assert.match(last(abroad), /988/);
    assert.doesNotMatch(last(abroad), /1201/);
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
  const child = (fields) => ({ name: '', age: 0, sex: 'unknown', experience: '', level: 'unknown', ...fields });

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
    server = await startServer({ ...devEnv, OPENAI_API_KEY: 'test-key', OPENAI_API_BASE: `http://127.0.0.1:${stub.address().port}` });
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
    assert.ok(chat.quickReplies.length);
    const partial = await leadsOf(server, admin, '+972527772222');
    assert.equal(partial.length, 2, 'kept even if they leave now');
    assert.match(partial[0].notes, /לא הושלמה/);

    const { body, headers } = calls.at(-1);
    assert.equal(headers.authorization, 'Bearer test-key');
    assert.equal(body.store, false);
    assert.deepEqual(body.input.map((item) => item.role), ['developer', 'assistant', 'user', 'developer']);

    // An answer OpenAI leaves out does not erase one already known, and a
    // promise of its own never reaches the family.
    const complete = { children: [noa, child({ name: 'גל', experience: 'מתחיל', level: 'none' })], parentName: 'דנה', availabilityText: 'שני אחרי 16', availability: [{ weekday: 1, startTime: '16:00', endTime: '21:00' }] };
    answer = turn({ ...complete, reply: 'יש לכם מקום!' });
    chat = await say(server, { id: chat.id, text: 'מתחיל. דנה. שני אחרי 16' });
    assert.equal(chat.done, true);
    assert.match(last(chat), /אנחנו בודקים/);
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
