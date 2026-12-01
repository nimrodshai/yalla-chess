// The nightly backup email: due once an evening, carries a readable workbook
// and a full copy of the data, and leaves out what must not travel by email.
// Resend is a stub server in this process.

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { inflateRawSync } from 'node:zlib';

import { devEnv, signIn, startServer } from './helpers.mjs';

const ADMIN = '+972500000001';
const TO = 'owner@example.com';

function json(cookie, body, method = 'POST') {
  return { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) };
}

function startStub() {
  const state = { emails: [], fail: false };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (state.fail) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'stub is down' }));
        return;
      }
      state.emails.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: `email-${state.emails.length}` }));
    });
  });
  const stub = { state };
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    stub.base = `http://127.0.0.1:${server.address().port}`;
    stub.close = () => new Promise((done) => server.close(done));
    resolve(stub);
  }));
}

// Reads a zip through its central directory, the way Excel does.
function unzip(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'has an end-of-central-directory record');
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const files = {};
  for (let i = 0; i < count; i += 1) {
    assert.equal(buffer.readUInt32LE(at), 0x02014b50);
    const packedSize = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extra = buffer.readUInt16LE(at + 30);
    const comment = buffer.readUInt16LE(at + 32);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    assert.equal(buffer.readUInt32LE(local), 0x04034b50);
    const dataStart = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    files[name] = inflateRawSync(buffer.subarray(dataStart, dataStart + packedSize)).toString('utf8');
    at += 46 + nameLength + extra + comment;
  }
  return files;
}

describe('nightly backup email', () => {
  let stub;
  let server;
  let admin;

  const run = async (body) => (await (await server.fetch('/api/debug/backup-email', json('', body))).json());

  before(async () => {
    stub = await startStub();
    server = await startServer({
      ...devEnv,
      RESEND_API_KEY: 'test-key',
      RESEND_FROM: 'Yalla Chess <noreply@example.com>',
      RESEND_API_BASE: stub.base,
      BACKUP_EMAIL_TO: TO
    });
    admin = await signIn(server, ADMIN);

    const group = { id: 'rookies' };
    const saved = await server.fetch(`/api/groups/${group.id}`, json(admin.cookie, { zoomLink: 'https://zoom.us/j/5550001111' }, 'PATCH'));
    assert.equal(saved.status, 200, await saved.clone().text());

    const student = await server.fetch('/api/business/students', json(admin.cookie, {
      firstName: 'נועה', lastName: 'לוי <&> "בדיקה"', status: 'active', language: 'he', parentName: 'מיכל לוי',
      parentPhone: '+972500000104', currency: 'ILS', joinedAt: '2026-01-01', groupId: group.id
    }));
    assert.equal(student.status, 200, await student.clone().text());
    const { student: created } = await student.json();
    const payment = await server.fetch('/api/business/payments', json(admin.cookie, { studentId: created.id, amount: 321, currency: 'ILS', paidAt: '2026-11-20', method: 'bit' }));
    assert.equal(payment.status, 200, await payment.clone().text());
  });

  after(async () => {
    await server?.stop();
    await stub?.close();
  });

  it('waits for the evening in Israel', async () => {
    // 18:30 in Israel.
    const { summary } = await run({ now: '2026-11-30T16:30:00Z' });
    assert.equal(summary.sent, false);
    assert.equal(summary.reason, 'not_yet');
    assert.equal(stub.state.emails.length, 0);
  });

  it('is tried again when the mail service fails', async () => {
    stub.state.fail = true;
    const failed = await server.fetch('/api/debug/backup-email', json('', { now: '2026-11-30T19:05:00Z' }));
    assert.equal(failed.status, 502);
    stub.state.fail = false;
  });

  it('sends the workbook and the full copy once, at nine in the evening', async () => {
    // 21:05 in Israel.
    const { summary } = await run({ now: '2026-11-30T19:05:00Z' });
    assert.equal(summary.sent, true, JSON.stringify(summary));
    assert.equal(summary.date, '2026-11-30');
    assert.equal(stub.state.emails.length, 1);

    const { url, auth, body } = stub.state.emails[0];
    assert.equal(url, '/emails');
    assert.equal(auth, 'Bearer test-key');
    assert.equal(body.to, TO);
    assert.match(body.subject, /30\.11\.2026/);
    assert.deepEqual(body.attachments.map((file) => file.filename), ['yalla-chess-2026-11-30.xlsx', 'yalla-chess-2026-11-30-full.json']);

    const parts = unzip(Buffer.from(body.attachments[0].content, 'base64'));
    assert.ok(parts['[Content_Types].xml'] && parts['xl/workbook.xml'] && parts['xl/styles.xml']);
    for (const name of ['תלמידים', 'קבוצות', 'שיעורים', 'תשלומים']) assert.ok(parts['xl/workbook.xml'].includes(`name="${name}"`), name);
    const [students, groups, , payments] = [1, 2, 3, 4].map((n) => parts[`xl/worksheets/sheet${n}.xml`]);
    assert.ok(students.includes('נועה') && students.includes('לוי &lt;&amp;&gt; &quot;בדיקה&quot;'), 'the student, safely escaped');
    assert.ok(students.includes('https://zoom.us/j/5550001111'), "the student's group Zoom link");
    assert.ok(groups.includes('https://zoom.us/j/5550001111'), "the group's Zoom link");
    assert.ok(payments.includes('<v>321</v>') && payments.includes('נועה'), 'the payment, with the student named');

    const dump = JSON.parse(Buffer.from(body.attachments[1].content, 'base64').toString('utf8'));
    for (const table of ['students', 'groups', 'lessons', 'payments', 'users', 'teachers', 'leads', 'settings']) assert.ok(Array.isArray(dump.tables[table]), table);
    assert.ok(dump.tables.students.some((row) => row.first_name === 'נועה'));
    assert.ok(dump.tables.groups.some((row) => row.zoom_link === 'https://zoom.us/j/5550001111'));
    assert.ok(dump.tables.payments.some((row) => row.amount === 321));
    assert.equal(dump.tables.sessions, undefined, 'sign-in sessions stay out of the email');
    assert.ok(!JSON.stringify(dump).includes(admin.cookie.split('=')[1].split(';')[0]), 'no session id anywhere in the file');

    const again = await run({ now: '2026-11-30T20:30:00Z' });
    assert.equal(again.summary.reason, 'already_sent');
    assert.equal(stub.state.emails.length, 1);
  });

  it('sends again the next evening', async () => {
    const morning = await run({ now: '2026-12-01T08:00:00Z' });
    assert.equal(morning.summary.reason, 'not_yet');
    const evening = await run({ now: '2026-12-01T19:00:00Z' });
    assert.equal(evening.summary.sent, true);
    assert.equal(stub.state.emails.length, 2);
  });

  it('keeps the PayMe key out of the file', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(`${server.dataDir}/yalla-chess.db`);
    db.prepare("INSERT INTO meta (key, value) VALUES ('payme_seller_id', 'MPL-SECRET-KEY')").run();
    db.close();
    const { summary } = await run({ force: true });
    assert.equal(summary.sent, true);
    const body = stub.state.emails.at(-1).body;
    assert.ok(!Buffer.from(body.attachments[1].content, 'base64').toString('utf8').includes('MPL-SECRET-KEY'));
  });
});

describe('nightly backup email, not set up', () => {
  it('does nothing without a recipient', async () => {
    const server = await startServer({ ...devEnv });
    try {
      const { summary } = await (await server.fetch('/api/debug/backup-email', json('', { force: true }))).json();
      assert.deepEqual(summary, { sent: false, reason: 'no_recipient' });
    } finally {
      await server.stop();
    }
  });
});
