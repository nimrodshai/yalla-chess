// The nightly backup email: everything in the database, sent to the owner
// once every evening as two attachments.
//
//   - an Excel workbook he can open and read (students, groups with their
//     Zoom links, lessons, payments), and
//   - a JSON file with every row of every table, which is what a restore
//     would be made from.
//
// No dependency: an .xlsx is a zip of a few XML files, and node:zlib has the
// deflate and the CRC a zip needs.

import { crc32, deflateRawSync } from 'node:zlib';

import { getDatabase, getMeta, setMeta } from './db.mjs';
import * as store from './business-db.mjs';
import { getZonedParts } from './time.mjs';

const TIME_ZONE = 'Asia/Jerusalem';
const LAST_SENT_KEY = 'backup_email_last_date';

// ------------------------------------------------------------------- zip

function zip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const packed = deflateRawSync(raw);
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0); // version needed
    fields.writeUInt16LE(0x0800, 2); // names are UTF-8
    fields.writeUInt16LE(8, 4); // deflate
    fields.writeUInt16LE(0, 6); // time
    fields.writeUInt16LE(0x21, 8); // date: 1980-01-01
    fields.writeUInt32LE(crc32(raw), 10);
    fields.writeUInt32LE(packed.length, 14);
    fields.writeUInt32LE(raw.length, 18);
    fields.writeUInt16LE(nameBytes.length, 22);
    fields.writeUInt16LE(0, 24); // extra

    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), fields, nameBytes, packed]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10); // comment, disk, attributes are zero
    central.push(Buffer.concat([Buffer.from([0x50, 0x4b, 0x01, 0x02, 20, 0]), fields, tail, nameBytes]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// ------------------------------------------------------------------ xlsx

// Characters XML 1.0 cannot carry are dropped rather than breaking the file.
const xml = (value) => String(value)
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '')
  .replace(/[<>&"]/g, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[char]);

function columnName(index) {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

function cell(value, ref, style) {
  const s = style ? ` s="${style}"` : '';
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number' && Number.isFinite(value)) return `<c r="${ref}"${s}><v>${value}</v></c>`;
  // Excel's limit for one cell.
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${xml(String(value).slice(0, 32000))}</t></is></c>`;
}

function sheetXml({ headers, rows }) {
  const widths = headers.map((header, index) => {
    let longest = String(header).length;
    for (const row of rows) longest = Math.max(longest, Math.min(String(row[index] ?? '').length, 50));
    return Math.max(8, longest + 2);
  });
  const line = (values, r, style) => `<row r="${r}">${values.map((value, c) => cell(value, `${columnName(c)}${r}`, style)).join('')}</row>`;
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<sheetViews><sheetView rightToLeft="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    + `<cols>${widths.map((width, i) => `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`).join('')}</cols>`
    + `<sheetData>${line(headers, 1, 1)}${rows.map((row, i) => line(row, i + 2, 0)).join('')}</sheetData>`
    + '</worksheet>';
}

// sheets: [{ name, headers: [..], rows: [[..], ..] }]
export function buildWorkbook(sheets) {
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const pkg = 'http://schemas.openxmlformats.org/package/2006';
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  return zip([
    {
      name: '[Content_Types].xml',
      data: `${head}<Types xmlns="${pkg}/content-types">`
        + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        + '<Default Extension="xml" ContentType="application/xml"/>'
        + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
        + sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
        + '</Types>'
    },
    {
      name: '_rels/.rels',
      data: `${head}<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`
    },
    {
      name: 'xl/workbook.xml',
      data: `${head}<workbook xmlns="${main}" xmlns:r="${rel}"><sheets>`
        + sheets.map((sheet, i) => `<sheet name="${xml(sheet.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')
        + '</sheets></workbook>'
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: `${head}<Relationships xmlns="${pkg}/relationships">`
        + sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
        + `<Relationship Id="rId${sheets.length + 1}" Type="${rel}/styles" Target="styles.xml"/>`
        + '</Relationships>'
    },
    {
      // Style 1 is the bold header row.
      name: 'xl/styles.xml',
      data: `${head}<styleSheet xmlns="${main}">`
        + '<fonts count="2"><font><sz val="11"/><name val="Arial"/></font><font><b/><sz val="11"/><name val="Arial"/></font></fonts>'
        + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
        + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
        + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
        + '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>'
        + '</styleSheet>'
    },
    ...sheets.map((sheet, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(sheet) }))
  ]);
}

// ---------------------------------------------------------------- sheets

const LABELS = {
  status: { active: 'פעיל', inactive: 'לא פעיל', paused: 'בהפסקה', left: 'עזב', trial: 'ניסיון', held: 'התקיים', cancelled: 'בוטל', canceled: 'בוטל', planned: 'מתוכנן' },
  attendance: { present: 'נכח', absent: 'נעדר', late: 'איחר' },
  lessonType: { group: 'קבוצתי', private: 'פרטי', both: 'קבוצתי ופרטי' },
  language: { he: 'עברית', en: 'אנגלית', ru: 'רוסית' },
  billing: { monthly: 'חודשי', per_lesson: 'לפי שיעור', perLesson: 'לפי שיעור', package: 'חבילה' }
};
const label = (kind, value) => LABELS[kind][value] || value || '';
const WEEKDAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];

const fullName = (student) => [student.firstName, student.lastName].filter(Boolean).join(' ');
const groupTitle = (group) => group?.title?.he || group?.title?.en || group?.id || '';
const yesNo = (value) => (value ? 'כן' : 'לא');

function scheduleText(schedule) {
  if (!schedule) return '';
  const rows = Array.isArray(schedule) ? schedule : (Array.isArray(schedule.rows) && schedule.rows.length ? schedule.rows : [schedule]);
  return rows
    .filter((row) => row && row.startTime)
    .map((row) => `יום ${WEEKDAYS[row.weekday] ?? ''} ${row.startTime}${row.endTime ? `-${row.endTime}` : ''}`.replace(/\s+/g, ' '))
    .join(', ');
}

function studentGroupIds(student) {
  const ids = (Array.isArray(student.groups) ? student.groups : []).map((entry) => entry?.groupId).filter(Boolean);
  if (student.groupId && !ids.includes(student.groupId)) ids.unshift(student.groupId);
  return ids;
}

function buildSheets({ groups }) {
  const students = store.students.list();
  const lessons = store.lessons.list();
  const payments = store.payments.list();
  const profiles = new Map(store.groupProfiles.list().map((profile) => [profile.groupId, profile]));
  const groupById = new Map(groups.map((group) => [group.id, group]));
  const studentById = new Map(students.map((student) => [student.id, student]));
  const nameOf = (id) => (studentById.has(id) ? fullName(studentById.get(id)) : id);

  const studentSheet = {
    name: 'תלמידים',
    headers: ['שם פרטי', 'שם משפחה', 'גיל', 'תאריך לידה', 'סטטוס', 'קבוצות', 'קישור זום', 'סוג שיעור', 'מועדי שיעור פרטי', 'מורה', 'רמה', 'שם ההורה', 'טלפון הורה', 'טלפון נוסף', 'מייל הורה', 'טלפון לכניסה לאתר', 'מדינה', 'אזור זמן', 'שפה', 'Chess.com', 'דירוג Chess.com', 'Lichess', 'דירוג Lichess', 'תאריך הצטרפות', 'תאריך עזיבה', 'מחיר', 'מטבע', 'סוג חיוב', 'תשלום הבא', 'נושאים שנלמדו', 'חוזקות', 'נקודות לשיפור', 'מטרות', 'הערות', 'מזהה'],
    rows: students.map((student) => {
      const ids = studentGroupIds(student);
      const links = [
        ...ids.map((id) => groupById.get(id)?.zoomLink).filter(Boolean),
        student.privateZoomLink
      ].filter(Boolean);
      const price = student.price ?? (Array.isArray(student.prices) ? student.prices.map((entry) => entry?.amount).filter((amount) => amount != null).join(' / ') : '');
      return [
        student.firstName, student.lastName, student.age, student.birthDate, label('status', student.status),
        ids.map((id) => groupTitle(groupById.get(id) || { id })).join(', '),
        [...new Set(links)].join('\n'),
        label('lessonType', student.lessonType), scheduleText(student.privateSchedule), student.teacher, student.level,
        student.parentName || [student.parentFirstName, student.parentLastName].filter(Boolean).join(' '),
        student.parentPhone, student.parentPhone2, student.parentEmail, student.userPhone,
        student.country, student.timezone, label('language', student.language),
        student.chesscomUsername, student.chesscomRating, student.lichessUsername, student.lichessRating,
        student.joinedAt, student.leftAt, price, student.currency, label('billing', student.billingType), student.nextPaymentAt,
        (Array.isArray(student.topicsLearned) ? student.topicsLearned : []).map((topic) => (typeof topic === 'string' ? topic : topic?.title || topic?.name || '')).filter(Boolean).join(', '),
        student.strengths, student.weaknesses, student.goals, student.notes, student.id
      ];
    })
  };

  const groupSheet = {
    name: 'קבוצות',
    headers: ['שם הקבוצה', 'שם באנגלית', 'קישור זום', 'מועדים', 'אזור זמן', 'מורה', 'רמה', 'שפה', 'סטטוס', 'מחיר', 'מטבע', 'מספר תלמידים', 'תלמידים', 'תיאור', 'מזהה'],
    rows: groups.map((group) => {
      const profile = profiles.get(group.id) || {};
      const members = students.filter((student) => !student.leftAt && student.status !== 'left' && studentGroupIds(student).includes(group.id));
      return [
        group.title?.he || group.title?.en || group.id, group.title?.en || '', group.zoomLink,
        scheduleText(group.schedule), group.schedule?.timezone || '', profile.teacher, profile.level, label('language', profile.language),
        label('status', profile.status), profile.price, profile.currency, members.length, members.map(fullName).join(', '), profile.description, group.id
      ];
    })
  };

  const lessonSheet = {
    name: 'שיעורים',
    headers: ['תאריך', 'שעה', 'משך (דקות)', 'סוג', 'קבוצה', 'מורה', 'סטטוס', 'נושא', 'תלמידים', 'נוכחות', 'תרגילים', 'משחקים', 'הצלחות', 'קשיים', 'שיעורי בית', 'להמשך', 'הערות', 'סיכום', 'סיכום אוטומטי', 'מזהה'],
    rows: lessons.map((lesson) => {
      const ids = Array.isArray(lesson.studentIds) ? lesson.studentIds : [];
      const topics = [lesson.topic, ...(Array.isArray(lesson.topics) ? lesson.topics : []).map((topic) => (typeof topic === 'string' ? topic : topic?.title || topic?.name || ''))].filter(Boolean);
      return [
        lesson.date, lesson.startTime, lesson.durationMinutes, label('lessonType', lesson.kind),
        lesson.groupId ? groupTitle(groupById.get(lesson.groupId) || { id: lesson.groupId }) : '', lesson.teacher, label('status', lesson.status),
        [...new Set(topics)].join(', '), ids.map(nameOf).join(', '),
        Object.entries(lesson.attendance || {}).map(([id, value]) => `${nameOf(id)}: ${label('attendance', value)}`).join(', '),
        lesson.exercises, lesson.games, lesson.successes, lesson.difficulties, lesson.homework, lesson.nextSteps, lesson.notes,
        lesson.rawSummary, lesson.aiSummary, lesson.id
      ];
    })
  };

  const paymentSheet = {
    name: 'תשלומים',
    headers: ['תאריך', 'תלמיד', 'סכום', 'מטבע', 'אמצעי תשלום', 'עבור תקופה', 'מספר שיעורים', 'הופקה קבלה', 'מספר קבלה', 'הערות', 'נרשם על ידי', 'מזהה'],
    rows: payments.map((payment) => [
      payment.paidAt, nameOf(payment.studentId), payment.amount, payment.currency, payment.method, payment.periodLabel,
      payment.lessonsCount, yesNo(payment.receiptIssued), payment.receiptNumber, payment.notes, payment.createdBy, payment.id
    ])
  };

  return {
    sheets: [studentSheet, groupSheet, lessonSheet, paymentSheet],
    counts: { students: students.length, groups: groups.length, lessons: lessons.length, payments: payments.length }
  };
}

// ------------------------------------------------------------- full dump

// Left out on purpose: sign-in sessions (whoever reads the file could use
// them to sign in), the PayMe seller key, and Litestream's own bookkeeping.
const SKIPPED_TABLES = new Set(['sessions']);
const SECRET_META_KEYS = new Set(['payme_seller_id']);

function dumpTables() {
  const db = getDatabase();
  const names = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name)
    .filter((name) => !SKIPPED_TABLES.has(name) && !name.startsWith('sqlite_') && !name.startsWith('_litestream'));
  const tables = {};
  for (const name of names) {
    let rows = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all();
    if (name === 'meta') rows = rows.filter((row) => !SECRET_META_KEYS.has(row.key));
    tables[name] = rows;
  }
  return tables;
}

// ---------------------------------------------------------------- backup

const pad = (value) => String(value).padStart(2, '0');

export function backupDate(now = new Date()) {
  const parts = getZonedParts(now, TIME_ZONE);
  return { date: `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`, hour: parts.hour, display: `${pad(parts.day)}.${pad(parts.month)}.${parts.year}` };
}

// Everything is read in one synchronous pass, so the two files describe the
// same moment.
export function buildBackup({ groups = [], now = new Date() } = {}) {
  const { date, display } = backupDate(now);
  const { sheets, counts } = buildSheets({ groups });
  const tables = dumpTables();
  const dump = { app: 'yalla-chess', createdAt: now.toISOString(), date, tables };
  return {
    date,
    display,
    counts,
    files: [
      { filename: `yalla-chess-${date}.xlsx`, content: buildWorkbook(sheets) },
      { filename: `yalla-chess-${date}-full.json`, content: Buffer.from(JSON.stringify(dump, null, 1), 'utf8') }
    ]
  };
}

function emailText({ display, counts }) {
  return [
    'שלום דולב,',
    '',
    `מצורף הגיבוי היומי של Yalla Chess, נכון ל-${display}.`,
    '',
    `תלמידים: ${counts.students}`,
    `קבוצות: ${counts.groups}`,
    `שיעורים: ${counts.lessons}`,
    `תשלומים: ${counts.payments}`,
    '',
    'מה בקבצים:',
    '• קובץ האקסל (xlsx) נפתח באקסל או ב-Google Sheets, ויש בו גיליון לתלמידים, לקבוצות (כולל קישור הזום של כל קבוצה), לשיעורים ולתשלומים.',
    '• קובץ ה-json הוא עותק מלא של כל הנתונים במערכת, לשחזור במקרה הצורך. אין צורך לפתוח אותו, רק לשמור.',
    '',
    'ההודעה נשלחת אוטומטית כל ערב. כדאי לשמור את המיילים האלה.'
  ].join('\n');
}

// Sends tonight's backup if it is due: at or after `hour` in Israel, once per
// calendar day. The day is only marked as done after the mail service took
// the message, so a failure is tried again on the next tick.
export async function runBackupEmail({ groups, now = new Date(), to, hour = 21, send, write = (change) => change(), force = false }) {
  if (!to) return { sent: false, reason: 'no_recipient' };
  const today = backupDate(now);
  if (!force) {
    if (today.hour < hour) return { sent: false, reason: 'not_yet' };
    if (getMeta(LAST_SENT_KEY) === today.date) return { sent: false, reason: 'already_sent' };
  }

  const backup = buildBackup({ groups, now });
  const result = await send({
    to,
    subject: `גיבוי Yalla Chess · ${backup.display}`,
    text: emailText(backup),
    attachments: backup.files.map((file) => ({ filename: file.filename, content: file.content.toString('base64') }))
  });
  if (!result?.configured) return { sent: false, reason: 'mail_not_configured' };

  await write(() => setMeta(LAST_SENT_KEY, today.date));
  return { sent: true, date: today.date, counts: backup.counts, files: backup.files.map((file) => ({ filename: file.filename, bytes: file.content.length })) };
}
