// Persistence for the business-management side of the portal: students,
// lessons, payments, prospects, teaching content, expenses, one-off schedule
// events, message log, the teachers list and settings.
//
// Each table is described once (column name, type) and a small generic layer
// handles insert / update / get / list / delete, so adding a field is a one
// line change here plus its normaliser in lib/business.mjs. Columns stay flat
// so the database remains inspectable with the sqlite3 CLI; only lists and
// maps are JSON.
//
// Groups keep living in the `groups` table that the member portal owns
// (title, members, schedule, zoom link). The business profile of a group
// (age and level range, language, teacher, price) is a separate
// table keyed by group id, because the portal rewrites the whole `groups`
// table on every edit and would drop extra columns.

import { randomBytes } from 'node:crypto';

import { getDatabase, runInTransaction } from './db.mjs';

// ---------------------------------------------------------------- schema

const SCHEMA = `
CREATE TABLE IF NOT EXISTS students (
  id                   TEXT PRIMARY KEY,
  first_name           TEXT NOT NULL DEFAULT '',
  last_name            TEXT NOT NULL DEFAULT '',
  age                  INTEGER,
  birth_date           TEXT NOT NULL DEFAULT '',
  country              TEXT NOT NULL DEFAULT '',
  timezone             TEXT NOT NULL DEFAULT '',
  language             TEXT NOT NULL DEFAULT 'he',
  parent_name          TEXT NOT NULL DEFAULT '',
  parent_phone         TEXT NOT NULL DEFAULT '',
  parent_phone_2       TEXT NOT NULL DEFAULT '',
  parent_email         TEXT NOT NULL DEFAULT '',
  level                TEXT NOT NULL DEFAULT 'beginner',
  chesscom_username    TEXT NOT NULL DEFAULT '',
  chesscom_rating      INTEGER,
  group_id             TEXT NOT NULL DEFAULT '',
  teacher              TEXT NOT NULL DEFAULT '',
  lesson_type          TEXT NOT NULL DEFAULT 'group',
  private_schedule     TEXT NOT NULL DEFAULT '[]',
  private_zoom_link    TEXT NOT NULL DEFAULT '',
  joined_at            TEXT NOT NULL DEFAULT '',
  left_at              TEXT NOT NULL DEFAULT '',
  status               TEXT NOT NULL DEFAULT 'active',
  topics_learned       TEXT NOT NULL DEFAULT '[]',
  strengths            TEXT NOT NULL DEFAULT '',
  weaknesses           TEXT NOT NULL DEFAULT '',
  goals                TEXT NOT NULL DEFAULT '',
  notes                TEXT NOT NULL DEFAULT '',
  price                REAL,
  currency             TEXT NOT NULL DEFAULT 'ILS',
  billing_type         TEXT NOT NULL DEFAULT 'monthly',
  package_size         INTEGER,
  billing_day          INTEGER,
  payment_terms        TEXT NOT NULL DEFAULT '',
  next_payment_at      TEXT NOT NULL DEFAULT '',
  reminders_enabled    INTEGER NOT NULL DEFAULT 1,
  reminder_lead_hours  INTEGER,
  user_phone           TEXT NOT NULL DEFAULT '',
  source               TEXT NOT NULL DEFAULT '',
  lead_id              TEXT NOT NULL DEFAULT '',
  created_at           TEXT NOT NULL DEFAULT '',
  updated_at           TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS students_group_idx ON students(group_id);
CREATE INDEX IF NOT EXISTS students_status_idx ON students(status);

CREATE TABLE IF NOT EXISTS group_profiles (
  group_id      TEXT PRIMARY KEY,
  -- Unused: every group's capacity is the maxGroupSize setting.
  max_students  INTEGER NOT NULL DEFAULT 5,
  min_age       INTEGER,
  max_age       INTEGER,
  level         TEXT NOT NULL DEFAULT '',
  rating_min    INTEGER,
  rating_max    INTEGER,
  language      TEXT NOT NULL DEFAULT 'he',
  teacher       TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'active',
  price         REAL,
  currency      TEXT NOT NULL DEFAULT 'ILS',
  description   TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS lessons (
  id               TEXT PRIMARY KEY,
  date             TEXT NOT NULL DEFAULT '',
  start_time       TEXT NOT NULL DEFAULT '',
  duration_minutes INTEGER,
  kind             TEXT NOT NULL DEFAULT 'group',
  group_id         TEXT NOT NULL DEFAULT '',
  student_ids      TEXT NOT NULL DEFAULT '[]',
  teacher          TEXT NOT NULL DEFAULT '',
  topic            TEXT NOT NULL DEFAULT '',
  topics           TEXT NOT NULL DEFAULT '[]',
  exercises        TEXT NOT NULL DEFAULT '',
  games            TEXT NOT NULL DEFAULT '',
  successes        TEXT NOT NULL DEFAULT '',
  difficulties     TEXT NOT NULL DEFAULT '',
  homework         TEXT NOT NULL DEFAULT '',
  next_steps       TEXT NOT NULL DEFAULT '',
  notes            TEXT NOT NULL DEFAULT '',
  raw_summary      TEXT NOT NULL DEFAULT '',
  attendance       TEXT NOT NULL DEFAULT '{}',
  status           TEXT NOT NULL DEFAULT 'held',
  created_by       TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL DEFAULT '',
  updated_at       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS lessons_date_idx ON lessons(date DESC);
CREATE INDEX IF NOT EXISTS lessons_group_idx ON lessons(group_id);

CREATE TABLE IF NOT EXISTS payments (
  id              TEXT PRIMARY KEY,
  student_id      TEXT NOT NULL DEFAULT '',
  amount          REAL NOT NULL DEFAULT 0,
  currency        TEXT NOT NULL DEFAULT 'ILS',
  paid_at         TEXT NOT NULL DEFAULT '',
  method          TEXT NOT NULL DEFAULT '',
  method_note     TEXT NOT NULL DEFAULT '',
  period_label    TEXT NOT NULL DEFAULT '',
  lessons_count   INTEGER,
  receipt_issued  INTEGER NOT NULL DEFAULT 0,
  receipt_number  TEXT NOT NULL DEFAULT '',
  notes           TEXT NOT NULL DEFAULT '',
  created_by      TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS payments_student_idx ON payments(student_id);
CREATE INDEX IF NOT EXISTS payments_paid_idx ON payments(paid_at DESC);

CREATE TABLE IF NOT EXISTS leads (
  id                    TEXT PRIMARY KEY,
  parent_name           TEXT NOT NULL DEFAULT '',
  parent_phone          TEXT NOT NULL DEFAULT '',
  parent_email          TEXT NOT NULL DEFAULT '',
  child_name            TEXT NOT NULL DEFAULT '',
  child_age             INTEGER,
  level                 TEXT NOT NULL DEFAULT '',
  chesscom_rating       INTEGER,
  language              TEXT NOT NULL DEFAULT 'he',
  country               TEXT NOT NULL DEFAULT '',
  timezone              TEXT NOT NULL DEFAULT '',
  availability          TEXT NOT NULL DEFAULT '',
  preference            TEXT NOT NULL DEFAULT 'either',
  price_quoted          REAL,
  currency              TEXT NOT NULL DEFAULT 'ILS',
  source                TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL DEFAULT 'new',
  trial_at              TEXT NOT NULL DEFAULT '',
  trial_result          TEXT NOT NULL DEFAULT '',
  next_followup_at      TEXT NOT NULL DEFAULT '',
  last_contact_at       TEXT NOT NULL DEFAULT '',
  notes                 TEXT NOT NULL DEFAULT '',
  converted_student_id  TEXT NOT NULL DEFAULT '',
  created_at            TEXT NOT NULL DEFAULT '',
  updated_at            TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS leads_status_idx ON leads(status);

-- Conversations with the bot at /chat (lib/intake.mjs), kept so a reload or
-- a restart picks up where the family was. Dropped after a month: what
-- matters is in the lead by then.
CREATE TABLE IF NOT EXISTS intake_chats (
  id          TEXT PRIMARY KEY,
  state       TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL DEFAULT ''
);

-- One row per visit to /chat, for the numbers in the admin app: how far it
-- got and which campaign it came from, never who it was. Kept for good.
CREATE TABLE IF NOT EXISTS intake_visits (
  id          TEXT PRIMARY KEY,
  campaign    TEXT NOT NULL DEFAULT '',
  started     INTEGER NOT NULL DEFAULT 0,
  step        TEXT NOT NULL DEFAULT '',
  has_phone   INTEGER NOT NULL DEFAULT 0,
  outcome     TEXT NOT NULL DEFAULT '',
  lead_ids    TEXT NOT NULL DEFAULT '[]',
  created_at  TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS intake_visits_created_idx ON intake_visits(created_at);

CREATE TABLE IF NOT EXISTS content (
  id               TEXT PRIMARY KEY,
  kind             TEXT NOT NULL DEFAULT 'plan',
  title            TEXT NOT NULL DEFAULT '',
  topic            TEXT NOT NULL DEFAULT '',
  level            TEXT NOT NULL DEFAULT '',
  age_min          INTEGER,
  age_max          INTEGER,
  duration_minutes INTEGER,
  fen              TEXT NOT NULL DEFAULT '',
  pgn              TEXT NOT NULL DEFAULT '',
  solution         TEXT NOT NULL DEFAULT '',
  body             TEXT NOT NULL DEFAULT '',
  tags             TEXT NOT NULL DEFAULT '[]',
  verified         INTEGER NOT NULL DEFAULT 0,
  created_by       TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL DEFAULT '',
  updated_at       TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS expenses (
  id           TEXT PRIMARY KEY,
  date         TEXT NOT NULL DEFAULT '',
  category     TEXT NOT NULL DEFAULT 'other',
  amount       REAL NOT NULL DEFAULT 0,
  currency     TEXT NOT NULL DEFAULT 'ILS',
  description  TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS expenses_date_idx ON expenses(date DESC);

CREATE TABLE IF NOT EXISTS schedule_events (
  id               TEXT PRIMARY KEY,
  kind             TEXT NOT NULL DEFAULT 'other',
  date             TEXT NOT NULL DEFAULT '',
  start_time       TEXT NOT NULL DEFAULT '',
  duration_minutes INTEGER,
  group_id         TEXT NOT NULL DEFAULT '',
  student_id       TEXT NOT NULL DEFAULT '',
  lead_id          TEXT NOT NULL DEFAULT '',
  title            TEXT NOT NULL DEFAULT '',
  zoom_link        TEXT NOT NULL DEFAULT '',
  note             TEXT NOT NULL DEFAULT '',
  original_date    TEXT NOT NULL DEFAULT '',
  original_time    TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS schedule_events_date_idx ON schedule_events(date);

CREATE TABLE IF NOT EXISTS messages (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL DEFAULT 'other',
  channel         TEXT NOT NULL DEFAULT 'whatsapp',
  recipient_phone TEXT NOT NULL DEFAULT '',
  student_id      TEXT NOT NULL DEFAULT '',
  lead_id         TEXT NOT NULL DEFAULT '',
  reference       TEXT NOT NULL DEFAULT '',
  body            TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'drafted',
  sent_at         TEXT NOT NULL DEFAULT '',
  created_by      TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS messages_reference_idx ON messages(reference);

-- Tournaments played on Chess.com and run from here: who is in, in which
-- division, whether they paid, and how they finished. starts_at and
-- closes_at are UTC instants. status is draft, open, closed, active or
-- finished; results stay private until results_published_at is set.
CREATE TABLE IF NOT EXISTS tournaments (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL DEFAULT '',
  name_en               TEXT NOT NULL DEFAULT '',
  rules                 TEXT NOT NULL DEFAULT '',
  rules_en              TEXT NOT NULL DEFAULT '',
  time_control          TEXT NOT NULL DEFAULT '',
  rounds                INTEGER,
  starts_at             TEXT NOT NULL DEFAULT '',
  closes_at             TEXT NOT NULL DEFAULT '',
  capacity              INTEGER,
  fee_ils               REAL NOT NULL DEFAULT 20,
  fee_usd               REAL NOT NULL DEFAULT 10,
  chesscom_url          TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL DEFAULT 'draft',
  results_published_at  TEXT NOT NULL DEFAULT '',
  created_by            TEXT NOT NULL DEFAULT '',
  created_at            TEXT NOT NULL DEFAULT '',
  updated_at            TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS tournaments_starts_idx ON tournaments(starts_at);

CREATE TABLE IF NOT EXISTS tournament_divisions (
  id             TEXT PRIMARY KEY,
  tournament_id  TEXT NOT NULL DEFAULT '',
  name           TEXT NOT NULL DEFAULT '',
  name_en        TEXT NOT NULL DEFAULT '',
  min_age        INTEGER,
  max_age        INTEGER,
  min_rating     INTEGER,
  max_rating     INTEGER,
  chesscom_url   TEXT NOT NULL DEFAULT '',
  sort_order     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS tournament_divisions_idx ON tournament_divisions(tournament_id);

-- One row per student per tournament. status is pending (waiting for
-- payment), confirmed or cancelled. student_name outlives a deleted student,
-- so a past tournament keeps its table.
CREATE TABLE IF NOT EXISTS tournament_registrations (
  id                 TEXT PRIMARY KEY,
  tournament_id      TEXT NOT NULL DEFAULT '',
  student_id         TEXT NOT NULL DEFAULT '',
  student_name       TEXT NOT NULL DEFAULT '',
  division_id        TEXT NOT NULL DEFAULT '',
  chesscom_username  TEXT NOT NULL DEFAULT '',
  status             TEXT NOT NULL DEFAULT 'pending',
  fee_amount         REAL NOT NULL DEFAULT 0,
  currency           TEXT NOT NULL DEFAULT 'ILS',
  paid_at            TEXT NOT NULL DEFAULT '',
  payment_method     TEXT NOT NULL DEFAULT '',
  payment_method_note TEXT NOT NULL DEFAULT '',
  registered_by      TEXT NOT NULL DEFAULT '',
  created_at         TEXT NOT NULL DEFAULT '',
  updated_at         TEXT NOT NULL DEFAULT '',
  UNIQUE (tournament_id, student_id)
);
CREATE INDEX IF NOT EXISTS tournament_registrations_student_idx ON tournament_registrations(student_id);

CREATE TABLE IF NOT EXISTS tournament_results (
  id             TEXT PRIMARY KEY,
  tournament_id  TEXT NOT NULL DEFAULT '',
  student_id     TEXT NOT NULL DEFAULT '',
  student_name   TEXT NOT NULL DEFAULT '',
  division_id    TEXT NOT NULL DEFAULT '',
  rank           INTEGER,
  score          REAL,
  wins           INTEGER,
  draws          INTEGER,
  losses         INTEGER,
  games_url      TEXT NOT NULL DEFAULT '',
  updated_at     TEXT NOT NULL DEFAULT '',
  UNIQUE (tournament_id, student_id)
);
CREATE INDEX IF NOT EXISTS tournament_results_student_idx ON tournament_results(student_id);

-- The landing page's form, open to anyone: a parent's name and phone and the names of the
-- children who want to play. Nothing here is a registration yet; the school
-- reads each one, adds the children, and marks it handled. children is a JSON
-- array of names. status is new, handled or dismissed.
CREATE TABLE IF NOT EXISTS tournament_signups (
  id             TEXT PRIMARY KEY,
  tournament_id  TEXT NOT NULL DEFAULT '',
  parent_name    TEXT NOT NULL DEFAULT '',
  phone          TEXT NOT NULL DEFAULT '',
  children       TEXT NOT NULL DEFAULT '[]',
  status         TEXT NOT NULL DEFAULT 'new',
  created_at     TEXT NOT NULL DEFAULT '',
  updated_at     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS tournament_signups_idx ON tournament_signups(tournament_id);

-- The teachers a group or a student can be assigned to. Groups, students
-- and lessons keep the teacher's name as text, so renaming a teacher here
-- renames it there too (see the teachers routes in lib/business.mjs).
CREATE TABLE IF NOT EXISTS teachers (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL DEFAULT '',
  phone       TEXT NOT NULL DEFAULT '',
  email       TEXT NOT NULL DEFAULT '',
  notes       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

// Columns added after the first release. CREATE TABLE IF NOT EXISTS does not
// touch an existing table, so each is added with ALTER TABLE when missing.
const MIGRATIONS = [
  ['content', 'white', "TEXT NOT NULL DEFAULT ''"],
  ['content', 'black', "TEXT NOT NULL DEFAULT ''"],
  ['content', 'event', "TEXT NOT NULL DEFAULT ''"],
  ['content', 'game_date', "TEXT NOT NULL DEFAULT ''"],
  ['content', 'result', "TEXT NOT NULL DEFAULT ''"],
  ['content', 'source_file', "TEXT NOT NULL DEFAULT ''"],
  ['content', 'moves_count', 'INTEGER'],
  // Games shown in a lesson, as references into the content list:
  // [{ id, title }]. The title is a snapshot for when the game is deleted.
  ['lessons', 'game_refs', "TEXT NOT NULL DEFAULT '[]'"],
  // Automatic WhatsApp messages, per student: off until turned on, and when
  // the parent asked to stop them. Every student starts off, so turning
  // them on is a decision made after the families were told.
  ['students', 'auto_messages', 'INTEGER NOT NULL DEFAULT 0'],
  ['students', 'auto_messages_opted_out_at', "TEXT NOT NULL DEFAULT ''"],
  // Messages sent automatically: WhatsApp's id for the message, so its
  // delivery reports find it, and why it failed when it did.
  ['messages', 'provider_id', "TEXT NOT NULL DEFAULT ''"],
  ['messages', 'error', "TEXT NOT NULL DEFAULT ''"],
  // The parent's name split in two, so messages can greet by first name.
  // parent_name stays as the full name for lists and search.
  ['students', 'parent_first_name', "TEXT NOT NULL DEFAULT ''"],
  ['students', 'parent_last_name', "TEXT NOT NULL DEFAULT ''"],
  ['leads', 'parent_first_name', "TEXT NOT NULL DEFAULT ''"],
  ['leads', 'parent_last_name', "TEXT NOT NULL DEFAULT ''"],
  // What a teacher is paid per hour of lessons they taught, and in which
  // currency. No rate means no pay is computed.
  ['teachers', 'hourly_rate', 'REAL'],
  ['teachers', 'currency', "TEXT NOT NULL DEFAULT 'ILS'"],
  // Where the teacher is (their time zone, '' for the school's own) and when
  // they can teach, as weekly windows on their own clock:
  // [{ weekday, startTime, endTime }], the same shape a prospect's hours have.
  ['teachers', 'timezone', "TEXT NOT NULL DEFAULT ''"],
  ['teachers', 'availability_slots', "TEXT NOT NULL DEFAULT '[]'"],
  // When the student joined their current group (joined_at is when they
  // joined the school). A group lesson's roster only takes students who were
  // already in the group on its date.
  ['students', 'group_joined_at', "TEXT NOT NULL DEFAULT ''"],
  // A rating on Lichess alongside the one on Chess.com; either, both or none.
  ['students', 'lichess_username', "TEXT NOT NULL DEFAULT ''"],
  ['students', 'lichess_rating', 'INTEGER'],
  ['leads', 'lichess_rating', 'INTEGER'],
  // The username the bot at /chat asks for, to read the rating from Chess.com.
  ['leads', 'chesscom_username', "TEXT NOT NULL DEFAULT ''"],
  // Who recommended the school, when the source is a referral.
  ['students', 'referred_by', "TEXT NOT NULL DEFAULT ''"],
  ['leads', 'referred_by', "TEXT NOT NULL DEFAULT ''"],
  // Where in the country, for students in Canada or the USA.
  ['students', 'region', "TEXT NOT NULL DEFAULT ''"],
  ['leads', 'region', "TEXT NOT NULL DEFAULT ''"],
  // The language the parent reads, which picks the language of messages to
  // them. Empty on older records: the child's language stands in for it.
  ['students', 'parent_language', "TEXT NOT NULL DEFAULT ''"],
  // Per-lesson prices by lesson length: [{ durationMinutes, price }]. A
  // length not listed is charged the student's own price.
  ['students', 'lesson_prices', "TEXT NOT NULL DEFAULT '[]'"],
  // What a lesson cost each student priced by length, kept when their
  // prices change so past lessons are not repriced:
  // { studentId: { amount, currency } }.
  ['lessons', 'charges', "TEXT NOT NULL DEFAULT '{}'"],
  // Each student's own price list and account (see studentAccount in
  // business.mjs): the prices, the months already charged under earlier
  // prices, and the standing carried over from before price lists.
  ['students', 'prices', "TEXT NOT NULL DEFAULT '[]'"],
  ['students', 'charge_history', "TEXT NOT NULL DEFAULT '[]'"],
  ['students', 'ledger_from', "TEXT NOT NULL DEFAULT ''"],
  ['students', 'opening_balance', 'REAL'],
  // The price picked by hand for a student on a lesson: { studentId: priceId }.
  ['lessons', 'price_choices', "TEXT NOT NULL DEFAULT '{}'"],
  // The child's sex ('girl', 'boy' or unknown), and who a group is for:
  // 'mixed', 'girls' or 'boys'. Placement keeps single-sex groups to their
  // own children.
  ['students', 'sex', "TEXT NOT NULL DEFAULT ''"],
  ['leads', 'child_sex', "TEXT NOT NULL DEFAULT ''"],
  ['group_profiles', 'gender', "TEXT NOT NULL DEFAULT 'mixed'"],
  // How to address the parent in Hebrew: 'female', 'male' or unknown.
  ['students', 'parent_sex', "TEXT NOT NULL DEFAULT ''"],
  ['leads', 'parent_sex', "TEXT NOT NULL DEFAULT ''"],
  // The summary Claude wrote from the lesson's Zoom transcript, when it
  // wrote it, and which run of the meeting it came from.
  ['lessons', 'ai_summary', "TEXT NOT NULL DEFAULT ''"],
  ['lessons', 'ai_summary_at', "TEXT NOT NULL DEFAULT ''"],
  ['lessons', 'zoom_meeting_uuid', "TEXT NOT NULL DEFAULT ''"],
  // Every group the student is in, with when they joined it:
  // [{ groupId, joinedAt }]. group_id and group_joined_at mirror the first.
  ['students', 'group_memberships', "TEXT NOT NULL DEFAULT '[]'"],
  // When a prospect's family can learn, as weekly windows in their own time
  // zone: [{ weekday, startTime, endTime }]. It replaces the older
  // availability column, which held a note in words that nothing could
  // place a group by; that column is left behind and nothing reads it.
  ['leads', 'availability_slots', "TEXT NOT NULL DEFAULT '[]'"],
  // The same hours on a student, carried over when a prospect enrols. They
  // are there to read, not to place by: an enquiry is a short affair and its
  // hours are current, a student's can be a year old.
  ['students', 'availability_slots', "TEXT NOT NULL DEFAULT '[]'"],
  // Whether the family agreed to lessons being recorded: 'approved',
  // 'denied', or '' when nobody asked yet.
  ['students', 'recordings_consent', "TEXT NOT NULL DEFAULT ''"],
  // The same answer asked separately for video and for audio. They replace
  // recordings_consent, which is left behind and nothing reads it.
  ['students', 'video_consent', "TEXT NOT NULL DEFAULT ''"],
  ['students', 'audio_consent', "TEXT NOT NULL DEFAULT ''"],
  // The name the parent wrote on the tournament page's form.
  ['tournament_signups', 'parent_name', "TEXT NOT NULL DEFAULT ''"],
  // What a payment marked "other" was paid with.
  ['payments', 'method_note', "TEXT NOT NULL DEFAULT ''"],
  ['tournament_registrations', 'payment_method_note', "TEXT NOT NULL DEFAULT ''"],
  // When the school first opened a prospect, or '' while it is still new to
  // them.
  ['leads', 'seen_at', "TEXT NOT NULL DEFAULT ''"],
  // The ad campaign whose link brought them to the bot at /chat.
  ['leads', 'campaign', "TEXT NOT NULL DEFAULT ''"]
];

function ensureColumns() {
  const database = getDatabase();
  for (const [table, column, definition] of MIGRATIONS) {
    const existing = database.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
    if (!existing) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

// The teachers list arrived after groups and students already carried free
// text teacher names. Once, fill it with every name in use so existing
// assignments show up in the new dropdowns. A flag rather than "table is
// empty" keeps a deliberately emptied list empty.
function backfillTeachers() {
  const database = getDatabase();
  if (database.prepare("SELECT 1 FROM settings WHERE key = 'teachersBackfilled'").get()) return;
  const names = new Set();
  for (const table of ['group_profiles', 'students']) {
    for (const row of database.prepare(`SELECT DISTINCT teacher FROM ${table} WHERE teacher != ''`).all()) names.add(row.teacher.trim());
  }
  const now = new Date().toISOString();
  const insert = database.prepare('INSERT INTO teachers (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)');
  for (const name of names) if (name) insert.run(newId('tch'), name, now, now);
  database.prepare("INSERT INTO settings (key, value) VALUES ('teachersBackfilled', 'true')").run();
}

// Parent names used to be one free text field. Once, split the existing ones
// at the first space: the first word is the first name, the rest the last.
function backfillParentNames() {
  const database = getDatabase();
  if (database.prepare("SELECT 1 FROM settings WHERE key = 'parentNamesSplit'").get()) return;
  for (const table of ['students', 'leads']) {
    const update = database.prepare(`UPDATE ${table} SET parent_first_name = ?, parent_last_name = ? WHERE id = ?`);
    for (const row of database.prepare(`SELECT id, parent_name FROM ${table} WHERE parent_name != '' AND parent_first_name = '' AND parent_last_name = ''`).all()) {
      const [first, ...rest] = row.parent_name.trim().split(/\s+/);
      update.run(first || '', rest.join(' '), row.id);
    }
  }
  database.prepare("INSERT INTO settings (key, value) VALUES ('parentNamesSplit', 'true')").run();
}

// Students used to go through trial, active, waitlist and inactive, and
// prospects through seven stages. Now a student is simply a student (one who
// leaves is deleted) and a prospect is open until it becomes a student. Once,
// fold the old in-between states in. Inactive students and lost prospects
// keep their status and stay out of the lists.
function simplifyStatuses() {
  const database = getDatabase();
  if (database.prepare("SELECT 1 FROM settings WHERE key = 'statusesSimplified'").get()) return;
  database.prepare("UPDATE students SET status = 'active' WHERE status IN ('trial', 'waitlist')").run();
  database.prepare("UPDATE leads SET status = 'new' WHERE status NOT IN ('new', 'converted', 'lost')").run();
  database.prepare("INSERT INTO settings (key, value) VALUES ('statusesSimplified', 'true')").run();
}

// Prospects did not use to say whether the school had seen them. Once, count
// the existing ones as seen: the school typed them in itself. The exception
// is a request from the website that nobody has written back to, which may
// still be waiting.
function markSeenLeads() {
  const database = getDatabase();
  if (database.prepare("SELECT 1 FROM settings WHERE key = 'leadsSeenMarked'").get()) return;
  database.prepare("UPDATE leads SET seen_at = updated_at WHERE seen_at = '' AND NOT (source = 'website' AND status = 'new' AND last_contact_at = '')").run();
  database.prepare("INSERT INTO settings (key, value) VALUES ('leadsSeenMarked', 'true')").run();
}

// Levels used to be five steps: beginner, novice, intermediate, advanced and
// competitive. Now they are four: basic, beginner, intermediate and advanced.
// Once, fold novice into beginner and competitive into advanced, so every
// existing label keeps its meaning.
function foldLevels() {
  const database = getDatabase();
  if (database.prepare("SELECT 1 FROM settings WHERE key = 'levelsFolded'").get()) return;
  for (const table of ['students', 'leads', 'group_profiles', 'content']) {
    database.prepare(`UPDATE ${table} SET level = 'beginner' WHERE level = 'novice'`).run();
    database.prepare(`UPDATE ${table} SET level = 'advanced' WHERE level = 'competitive'`).run();
  }
  database.prepare("INSERT INTO settings (key, value) VALUES ('levelsFolded', 'true')").run();
}

// Group lessons used to be saved with the group only, so a student's history
// was "my current group's lessons" and moved with them when they changed
// groups. Now each lesson keeps its roster. Once, give the lessons logged
// before that the roster they would have had: the group's students who had
// joined by the lesson's date, plus anyone the attendance names.
function backfillLessonRosters() {
  const database = getDatabase();
  if (database.prepare("SELECT 1 FROM settings WHERE key = 'lessonRostersBackfilled'").get()) return;
  const members = database.prepare("SELECT id FROM students WHERE group_id = ? AND (joined_at = '' OR joined_at <= ?)");
  const update = database.prepare('UPDATE lessons SET student_ids = ? WHERE id = ?');
  for (const row of database.prepare("SELECT id, date, group_id, attendance FROM lessons WHERE group_id != '' AND student_ids = '[]'").all()) {
    let attendance = {};
    try { attendance = JSON.parse(row.attendance) || {}; } catch { /* keep empty */ }
    const ids = new Set([...members.all(row.group_id, row.date).map((student) => student.id), ...Object.keys(attendance)]);
    if (ids.size) update.run(JSON.stringify([...ids]), row.id);
  }
  database.prepare("INSERT INTO settings (key, value) VALUES ('lessonRostersBackfilled', 'true')").run();
}

// A student used to be in one group at most. Once, give each student in a
// group that group as their list of groups.
function backfillGroupMemberships() {
  const database = getDatabase();
  if (database.prepare("SELECT 1 FROM settings WHERE key = 'groupMembershipsBackfilled'").get()) return;
  const update = database.prepare('UPDATE students SET group_memberships = ? WHERE id = ?');
  for (const row of database.prepare("SELECT id, group_id, group_joined_at FROM students WHERE group_id != '' AND group_memberships = '[]'").all()) {
    update.run(JSON.stringify([{ groupId: row.group_id, joinedAt: row.group_joined_at || '' }]), row.id);
  }
  database.prepare("INSERT INTO settings (key, value) VALUES ('groupMembershipsBackfilled', 'true')").run();
}

// Families used to give one answer about recordings. Once, carry it over to
// both video and audio, since a recording of a lesson is both.
function splitRecordingsConsent() {
  const database = getDatabase();
  if (database.prepare("SELECT 1 FROM settings WHERE key = 'recordingsConsentSplit'").get()) return;
  database.prepare("UPDATE students SET video_consent = recordings_consent, audio_consent = recordings_consent WHERE recordings_consent != ''").run();
  database.prepare("INSERT INTO settings (key, value) VALUES ('recordingsConsentSplit', 'true')").run();
}

// The school once offered payment links through PayMe and dropped it. What
// it left in a database goes: the seller key, and the table of payment links
// when it is empty. A table with rows is left alone, and nothing reads it.
function removePaymeLeftovers() {
  const database = getDatabase();
  database.prepare("DELETE FROM meta WHERE key IN ('payme_seller_id', 'payme_verified_at')").run();
  const table = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'payme_sales'").get();
  if (table && !database.prepare('SELECT 1 FROM payme_sales LIMIT 1').get()) database.exec('DROP TABLE payme_sales');
}

// The first tournament was published with its rules in Hebrew only, so the
// English page showed them in Hebrew. Once, give it the same rules in
// English. Rules in English written since are left as they are.
const FIRST_TOURNAMENT_ID = 'trn_726a2e10a2e69207';
const FIRST_TOURNAMENT_RULES_EN = `**1. Play on your own**
Play entirely on your own. Chess engines, AI tools, analysis boards, books and any other outside help are not allowed during a game.

**2. No help from parents**
Parents may help with joining the tournament before the game starts. During a game, no hints, move suggestions or help from anyone else are allowed.

**3. Use your own account**
Every participant must play from the account they registered with. Do not let anyone else play in your place.

**4. Play to the end**
We encourage you to keep playing even in difficult positions and not to resign early. If you do decide to resign, use the resign button. Do not abandon a game or stall on purpose.

**5. Respect your opponents**
Behave respectfully and in a sporting way. Swearing at, harassing or disturbing opponents is not allowed. If you suspect cheating, contact the tournament organizer privately.

**6. Being on time and technical problems**
We recommend joining about 15 minutes before the tournament starts. If you get disconnected, try to reconnect as soon as possible. If you are late, need to withdraw or have a technical problem, let the organizer know.

**7. Breaking the rules**
Breaking the rules may lead to disqualification from the tournament. The organizer will look into every report before making a decision.

**Remember – the goal is to have fun, learn, improve and compete in a sporting spirit!**

Good luck to all participants! 🏆`;

function translateFirstTournamentRules() {
  const database = getDatabase();
  if (database.prepare("SELECT 1 FROM settings WHERE key = 'firstTournamentRulesTranslated'").get()) return;
  database.prepare("UPDATE tournaments SET rules_en = ? WHERE id = ? AND rules_en = ''").run(FIRST_TOURNAMENT_RULES_EN, FIRST_TOURNAMENT_ID);
  database.prepare("INSERT INTO settings (key, value) VALUES ('firstTournamentRulesTranslated', 'true')").run();
}

let ready = false;

export function openBusinessStore() {
  if (ready) return;
  getDatabase().exec(SCHEMA);
  ensureColumns();
  backfillTeachers();
  backfillParentNames();
  simplifyStatuses();
  markSeenLeads();
  backfillLessonRosters();
  foldLevels();
  backfillGroupMemberships();
  splitRecordingsConsent();
  removePaymeLeftovers();
  translateFirstTournamentRules();
  ready = true;
}

// ----------------------------------------------------- generic row mapping

// type: text | int | real | bool | json
const TABLES = {
  students: {
    table: 'students',
    columns: {
      id: ['id', 'text'],
      firstName: ['first_name', 'text'],
      lastName: ['last_name', 'text'],
      age: ['age', 'int'],
      sex: ['sex', 'text'],
      videoConsent: ['video_consent', 'text'],
      audioConsent: ['audio_consent', 'text'],
      birthDate: ['birth_date', 'text'],
      country: ['country', 'text'],
      region: ['region', 'text'],
      timezone: ['timezone', 'text'],
      availability: ['availability_slots', 'json'],
      language: ['language', 'text'],
      parentLanguage: ['parent_language', 'text'],
      parentSex: ['parent_sex', 'text'],
      parentName: ['parent_name', 'text'],
      parentFirstName: ['parent_first_name', 'text'],
      parentLastName: ['parent_last_name', 'text'],
      parentPhone: ['parent_phone', 'text'],
      parentPhone2: ['parent_phone_2', 'text'],
      parentEmail: ['parent_email', 'text'],
      level: ['level', 'text'],
      chesscomUsername: ['chesscom_username', 'text'],
      chesscomRating: ['chesscom_rating', 'int'],
      lichessUsername: ['lichess_username', 'text'],
      lichessRating: ['lichess_rating', 'int'],
      groupId: ['group_id', 'text'],
      teacher: ['teacher', 'text'],
      lessonType: ['lesson_type', 'text'],
      privateSchedule: ['private_schedule', 'json'],
      privateZoomLink: ['private_zoom_link', 'text'],
      joinedAt: ['joined_at', 'text'],
      groupJoinedAt: ['group_joined_at', 'text'],
      groups: ['group_memberships', 'json'],
      leftAt: ['left_at', 'text'],
      status: ['status', 'text'],
      topicsLearned: ['topics_learned', 'json'],
      strengths: ['strengths', 'text'],
      weaknesses: ['weaknesses', 'text'],
      goals: ['goals', 'text'],
      notes: ['notes', 'text'],
      price: ['price', 'real'],
      currency: ['currency', 'text'],
      billingType: ['billing_type', 'text'],
      lessonPrices: ['lesson_prices', 'json'],
      prices: ['prices', 'json'],
      chargeHistory: ['charge_history', 'json'],
      ledgerFrom: ['ledger_from', 'text'],
      openingBalance: ['opening_balance', 'real'],
      packageSize: ['package_size', 'int'],
      billingDay: ['billing_day', 'int'],
      paymentTerms: ['payment_terms', 'text'],
      nextPaymentAt: ['next_payment_at', 'text'],
      remindersEnabled: ['reminders_enabled', 'bool'],
      reminderLeadHours: ['reminder_lead_hours', 'int'],
      autoMessages: ['auto_messages', 'bool'],
      autoMessagesOptedOutAt: ['auto_messages_opted_out_at', 'text'],
      userPhone: ['user_phone', 'text'],
      source: ['source', 'text'],
      referredBy: ['referred_by', 'text'],
      leadId: ['lead_id', 'text'],
      createdAt: ['created_at', 'text'],
      updatedAt: ['updated_at', 'text']
    },
    order: 'first_name, last_name'
  },
  groupProfiles: {
    table: 'group_profiles',
    key: 'group_id',
    columns: {
      groupId: ['group_id', 'text'],
      minAge: ['min_age', 'int'],
      maxAge: ['max_age', 'int'],
      gender: ['gender', 'text'],
      level: ['level', 'text'],
      ratingMin: ['rating_min', 'int'],
      ratingMax: ['rating_max', 'int'],
      language: ['language', 'text'],
      teacher: ['teacher', 'text'],
      status: ['status', 'text'],
      price: ['price', 'real'],
      currency: ['currency', 'text'],
      description: ['description', 'text'],
      updatedAt: ['updated_at', 'text']
    },
    order: 'group_id'
  },
  lessons: {
    table: 'lessons',
    columns: {
      id: ['id', 'text'],
      date: ['date', 'text'],
      startTime: ['start_time', 'text'],
      durationMinutes: ['duration_minutes', 'int'],
      kind: ['kind', 'text'],
      groupId: ['group_id', 'text'],
      studentIds: ['student_ids', 'json'],
      teacher: ['teacher', 'text'],
      topic: ['topic', 'text'],
      topics: ['topics', 'json'],
      exercises: ['exercises', 'text'],
      games: ['games', 'text'],
      gameRefs: ['game_refs', 'json'],
      charges: ['charges', 'json'],
      priceChoices: ['price_choices', 'json'],
      successes: ['successes', 'text'],
      difficulties: ['difficulties', 'text'],
      homework: ['homework', 'text'],
      nextSteps: ['next_steps', 'text'],
      notes: ['notes', 'text'],
      rawSummary: ['raw_summary', 'text'],
      aiSummary: ['ai_summary', 'text'],
      aiSummaryAt: ['ai_summary_at', 'text'],
      zoomMeetingUuid: ['zoom_meeting_uuid', 'text'],
      attendance: ['attendance', 'json'],
      status: ['status', 'text'],
      createdBy: ['created_by', 'text'],
      createdAt: ['created_at', 'text'],
      updatedAt: ['updated_at', 'text']
    },
    order: 'date DESC, start_time DESC, created_at DESC'
  },
  payments: {
    table: 'payments',
    columns: {
      id: ['id', 'text'],
      studentId: ['student_id', 'text'],
      amount: ['amount', 'real'],
      currency: ['currency', 'text'],
      paidAt: ['paid_at', 'text'],
      method: ['method', 'text'],
      methodNote: ['method_note', 'text'],
      periodLabel: ['period_label', 'text'],
      lessonsCount: ['lessons_count', 'int'],
      receiptIssued: ['receipt_issued', 'bool'],
      receiptNumber: ['receipt_number', 'text'],
      notes: ['notes', 'text'],
      createdBy: ['created_by', 'text'],
      createdAt: ['created_at', 'text']
    },
    order: 'paid_at DESC, created_at DESC'
  },
  leads: {
    table: 'leads',
    columns: {
      id: ['id', 'text'],
      parentName: ['parent_name', 'text'],
      parentFirstName: ['parent_first_name', 'text'],
      parentLastName: ['parent_last_name', 'text'],
      parentSex: ['parent_sex', 'text'],
      parentPhone: ['parent_phone', 'text'],
      parentEmail: ['parent_email', 'text'],
      childName: ['child_name', 'text'],
      childSex: ['child_sex', 'text'],
      childAge: ['child_age', 'int'],
      level: ['level', 'text'],
      chesscomUsername: ['chesscom_username', 'text'],
      chesscomRating: ['chesscom_rating', 'int'],
      lichessRating: ['lichess_rating', 'int'],
      language: ['language', 'text'],
      country: ['country', 'text'],
      region: ['region', 'text'],
      timezone: ['timezone', 'text'],
      availability: ['availability_slots', 'json'],
      preference: ['preference', 'text'],
      priceQuoted: ['price_quoted', 'real'],
      currency: ['currency', 'text'],
      source: ['source', 'text'],
      referredBy: ['referred_by', 'text'],
      status: ['status', 'text'],
      trialAt: ['trial_at', 'text'],
      trialResult: ['trial_result', 'text'],
      nextFollowupAt: ['next_followup_at', 'text'],
      lastContactAt: ['last_contact_at', 'text'],
      notes: ['notes', 'text'],
      convertedStudentId: ['converted_student_id', 'text'],
      seenAt: ['seen_at', 'text'],
      campaign: ['campaign', 'text'],
      createdAt: ['created_at', 'text'],
      updatedAt: ['updated_at', 'text']
    },
    order: 'created_at DESC'
  },
  content: {
    table: 'content',
    columns: {
      id: ['id', 'text'],
      kind: ['kind', 'text'],
      title: ['title', 'text'],
      topic: ['topic', 'text'],
      level: ['level', 'text'],
      ageMin: ['age_min', 'int'],
      ageMax: ['age_max', 'int'],
      durationMinutes: ['duration_minutes', 'int'],
      fen: ['fen', 'text'],
      pgn: ['pgn', 'text'],
      solution: ['solution', 'text'],
      body: ['body', 'text'],
      tags: ['tags', 'json'],
      verified: ['verified', 'bool'],
      white: ['white', 'text'],
      black: ['black', 'text'],
      event: ['event', 'text'],
      gameDate: ['game_date', 'text'],
      result: ['result', 'text'],
      sourceFile: ['source_file', 'text'],
      movesCount: ['moves_count', 'int'],
      createdBy: ['created_by', 'text'],
      createdAt: ['created_at', 'text'],
      updatedAt: ['updated_at', 'text']
    },
    order: 'updated_at DESC'
  },
  expenses: {
    table: 'expenses',
    columns: {
      id: ['id', 'text'],
      date: ['date', 'text'],
      category: ['category', 'text'],
      amount: ['amount', 'real'],
      currency: ['currency', 'text'],
      description: ['description', 'text'],
      createdAt: ['created_at', 'text']
    },
    order: 'date DESC'
  },
  scheduleEvents: {
    table: 'schedule_events',
    columns: {
      id: ['id', 'text'],
      kind: ['kind', 'text'],
      date: ['date', 'text'],
      startTime: ['start_time', 'text'],
      durationMinutes: ['duration_minutes', 'int'],
      groupId: ['group_id', 'text'],
      studentId: ['student_id', 'text'],
      leadId: ['lead_id', 'text'],
      title: ['title', 'text'],
      zoomLink: ['zoom_link', 'text'],
      note: ['note', 'text'],
      originalDate: ['original_date', 'text'],
      originalTime: ['original_time', 'text'],
      createdAt: ['created_at', 'text']
    },
    order: 'date, start_time'
  },
  teachers: {
    table: 'teachers',
    columns: {
      id: ['id', 'text'],
      name: ['name', 'text'],
      phone: ['phone', 'text'],
      email: ['email', 'text'],
      notes: ['notes', 'text'],
      hourlyRate: ['hourly_rate', 'real'],
      currency: ['currency', 'text'],
      timezone: ['timezone', 'text'],
      availability: ['availability_slots', 'json'],
      createdAt: ['created_at', 'text'],
      updatedAt: ['updated_at', 'text']
    },
    order: 'name COLLATE NOCASE'
  },
  tournaments: {
    table: 'tournaments',
    columns: {
      id: ['id', 'text'],
      name: ['name', 'text'],
      nameEn: ['name_en', 'text'],
      rules: ['rules', 'text'],
      rulesEn: ['rules_en', 'text'],
      timeControl: ['time_control', 'text'],
      rounds: ['rounds', 'int'],
      startsAt: ['starts_at', 'text'],
      closesAt: ['closes_at', 'text'],
      capacity: ['capacity', 'int'],
      feeIls: ['fee_ils', 'real'],
      feeUsd: ['fee_usd', 'real'],
      chesscomUrl: ['chesscom_url', 'text'],
      status: ['status', 'text'],
      resultsPublishedAt: ['results_published_at', 'text'],
      createdBy: ['created_by', 'text'],
      createdAt: ['created_at', 'text'],
      updatedAt: ['updated_at', 'text']
    },
    order: 'starts_at DESC'
  },
  tournamentDivisions: {
    table: 'tournament_divisions',
    columns: {
      id: ['id', 'text'],
      tournamentId: ['tournament_id', 'text'],
      name: ['name', 'text'],
      nameEn: ['name_en', 'text'],
      minAge: ['min_age', 'int'],
      maxAge: ['max_age', 'int'],
      minRating: ['min_rating', 'int'],
      maxRating: ['max_rating', 'int'],
      chesscomUrl: ['chesscom_url', 'text'],
      sortOrder: ['sort_order', 'int']
    },
    order: 'sort_order, name COLLATE NOCASE'
  },
  tournamentRegistrations: {
    table: 'tournament_registrations',
    columns: {
      id: ['id', 'text'],
      tournamentId: ['tournament_id', 'text'],
      studentId: ['student_id', 'text'],
      studentName: ['student_name', 'text'],
      divisionId: ['division_id', 'text'],
      chesscomUsername: ['chesscom_username', 'text'],
      status: ['status', 'text'],
      feeAmount: ['fee_amount', 'real'],
      currency: ['currency', 'text'],
      paidAt: ['paid_at', 'text'],
      paymentMethod: ['payment_method', 'text'],
      paymentMethodNote: ['payment_method_note', 'text'],
      registeredBy: ['registered_by', 'text'],
      createdAt: ['created_at', 'text'],
      updatedAt: ['updated_at', 'text']
    },
    order: 'created_at'
  },
  tournamentResults: {
    table: 'tournament_results',
    columns: {
      id: ['id', 'text'],
      tournamentId: ['tournament_id', 'text'],
      studentId: ['student_id', 'text'],
      studentName: ['student_name', 'text'],
      divisionId: ['division_id', 'text'],
      rank: ['rank', 'int'],
      score: ['score', 'real'],
      wins: ['wins', 'int'],
      draws: ['draws', 'int'],
      losses: ['losses', 'int'],
      gamesUrl: ['games_url', 'text'],
      updatedAt: ['updated_at', 'text']
    },
    order: 'rank IS NULL, rank, score DESC'
  },
  intakeChats: {
    table: 'intake_chats',
    columns: {
      id: ['id', 'text'],
      state: ['state', 'json'],
      createdAt: ['created_at', 'text'],
      updatedAt: ['updated_at', 'text']
    },
    order: 'updated_at DESC'
  },
  intakeVisits: {
    table: 'intake_visits',
    columns: {
      id: ['id', 'text'],
      campaign: ['campaign', 'text'],
      started: ['started', 'bool'],
      step: ['step', 'text'],
      hasPhone: ['has_phone', 'bool'],
      outcome: ['outcome', 'text'],
      leadIds: ['lead_ids', 'json'],
      createdAt: ['created_at', 'text'],
      updatedAt: ['updated_at', 'text']
    },
    order: 'created_at DESC'
  },
  tournamentSignups: {
    table: 'tournament_signups',
    columns: {
      id: ['id', 'text'],
      tournamentId: ['tournament_id', 'text'],
      parentName: ['parent_name', 'text'],
      phone: ['phone', 'text'],
      children: ['children', 'json'],
      status: ['status', 'text'],
      createdAt: ['created_at', 'text'],
      updatedAt: ['updated_at', 'text']
    },
    order: 'created_at DESC'
  },
  messages: {
    table: 'messages',
    columns: {
      id: ['id', 'text'],
      kind: ['kind', 'text'],
      channel: ['channel', 'text'],
      recipientPhone: ['recipient_phone', 'text'],
      studentId: ['student_id', 'text'],
      leadId: ['lead_id', 'text'],
      reference: ['reference', 'text'],
      body: ['body', 'text'],
      status: ['status', 'text'],
      sentAt: ['sent_at', 'text'],
      createdBy: ['created_by', 'text'],
      createdAt: ['created_at', 'text'],
      providerId: ['provider_id', 'text'],
      error: ['error', 'text']
    },
    order: 'created_at DESC'
  }
};

function toColumn(type, value) {
  switch (type) {
    case 'int': {
      if (value === null || value === undefined || value === '') return null;
      const parsed = Number.parseInt(value, 10);
      return Number.isFinite(parsed) ? parsed : null;
    }
    case 'real': {
      if (value === null || value === undefined || value === '') return null;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    case 'bool':
      return value ? 1 : 0;
    case 'json':
      return JSON.stringify(value ?? null);
    default:
      return value === null || value === undefined ? '' : String(value);
  }
}

function fromColumn(type, value) {
  switch (type) {
    case 'int':
    case 'real':
      return value === null || value === undefined ? null : Number(value);
    case 'bool':
      return value === 1 || value === true;
    case 'json': {
      try {
        return JSON.parse(value);
      } catch {
        return null;
      }
    }
    default:
      return value ?? '';
  }
}

function rowToRecord(spec, row) {
  if (!row) return null;
  const record = {};
  for (const [field, [column, type]] of Object.entries(spec.columns)) {
    record[field] = fromColumn(type, row[column]);
  }
  return record;
}

function keyColumn(spec) {
  return spec.key || 'id';
}

export function newId(prefix = '') {
  const id = randomBytes(8).toString('hex');
  return prefix ? `${prefix}_${id}` : id;
}

function listRows(spec, { where = '', params = [], order = spec.order, limit = 0 } = {}) {
  const sql = `SELECT * FROM ${spec.table}${where ? ` WHERE ${where}` : ''}${order ? ` ORDER BY ${order}` : ''}${limit ? ` LIMIT ${Number(limit)}` : ''}`;
  return getDatabase().prepare(sql).all(...params).map((row) => rowToRecord(spec, row));
}

function getRow(spec, id) {
  const row = getDatabase().prepare(`SELECT * FROM ${spec.table} WHERE ${keyColumn(spec)} = ?`).get(String(id));
  return rowToRecord(spec, row);
}

// Insert or replace a whole record. Callers pass a fully normalised record,
// so every column is written and no stale value lingers.
function putRow(spec, record) {
  const columns = [];
  const placeholders = [];
  const values = [];
  for (const [field, [column, type]] of Object.entries(spec.columns)) {
    columns.push(column);
    placeholders.push('?');
    values.push(toColumn(type, record[field]));
  }
  getDatabase()
    .prepare(`INSERT OR REPLACE INTO ${spec.table} (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`)
    .run(...values);
  return record;
}

function deleteRow(spec, id) {
  return getDatabase().prepare(`DELETE FROM ${spec.table} WHERE ${keyColumn(spec)} = ?`).run(String(id)).changes > 0;
}

function countRows(spec, where = '', params = []) {
  return getDatabase().prepare(`SELECT COUNT(*) AS count FROM ${spec.table}${where ? ` WHERE ${where}` : ''}`).get(...params).count;
}

// --------------------------------------------------------------- students

export const students = {
  list: (options) => listRows(TABLES.students, options),
  get: (id) => getRow(TABLES.students, id),
  put: (record) => putRow(TABLES.students, record),
  remove: (id) => deleteRow(TABLES.students, id),
  count: (where, params) => countRows(TABLES.students, where, params)
};

export const groupProfiles = {
  list: (options) => listRows(TABLES.groupProfiles, options),
  get: (groupId) => getRow(TABLES.groupProfiles, groupId),
  put: (record) => putRow(TABLES.groupProfiles, record),
  remove: (groupId) => deleteRow(TABLES.groupProfiles, groupId)
};

export const lessons = {
  list: (options) => listRows(TABLES.lessons, options),
  get: (id) => getRow(TABLES.lessons, id),
  put: (record) => putRow(TABLES.lessons, record),
  remove: (id) => deleteRow(TABLES.lessons, id)
};

export const payments = {
  list: (options) => listRows(TABLES.payments, options),
  get: (id) => getRow(TABLES.payments, id),
  put: (record) => putRow(TABLES.payments, record),
  remove: (id) => deleteRow(TABLES.payments, id)
};

export const leads = {
  list: (options) => listRows(TABLES.leads, options),
  get: (id) => getRow(TABLES.leads, id),
  put: (record) => putRow(TABLES.leads, record),
  remove: (id) => deleteRow(TABLES.leads, id)
};

export const content = {
  list: (options) => listRows(TABLES.content, options),
  get: (id) => getRow(TABLES.content, id),
  put: (record) => putRow(TABLES.content, record),
  remove: (id) => deleteRow(TABLES.content, id)
};

export const expenses = {
  list: (options) => listRows(TABLES.expenses, options),
  get: (id) => getRow(TABLES.expenses, id),
  put: (record) => putRow(TABLES.expenses, record),
  remove: (id) => deleteRow(TABLES.expenses, id)
};

export const scheduleEvents = {
  list: (options) => listRows(TABLES.scheduleEvents, options),
  get: (id) => getRow(TABLES.scheduleEvents, id),
  put: (record) => putRow(TABLES.scheduleEvents, record),
  remove: (id) => deleteRow(TABLES.scheduleEvents, id)
};

export const teachers = {
  list: (options) => listRows(TABLES.teachers, options),
  get: (id) => getRow(TABLES.teachers, id),
  put: (record) => putRow(TABLES.teachers, record),
  remove: (id) => deleteRow(TABLES.teachers, id)
};

export const messages = {
  list: (options) => listRows(TABLES.messages, options),
  get: (id) => getRow(TABLES.messages, id),
  put: (record) => putRow(TABLES.messages, record),
  remove: (id) => deleteRow(TABLES.messages, id)
};

export const tournaments = {
  list: (options) => listRows(TABLES.tournaments, options),
  get: (id) => getRow(TABLES.tournaments, id),
  put: (record) => putRow(TABLES.tournaments, record),
  remove: (id) => deleteRow(TABLES.tournaments, id)
};

export const tournamentDivisions = {
  list: (options) => listRows(TABLES.tournamentDivisions, options),
  get: (id) => getRow(TABLES.tournamentDivisions, id),
  put: (record) => putRow(TABLES.tournamentDivisions, record),
  remove: (id) => deleteRow(TABLES.tournamentDivisions, id)
};

export const tournamentRegistrations = {
  list: (options) => listRows(TABLES.tournamentRegistrations, options),
  get: (id) => getRow(TABLES.tournamentRegistrations, id),
  put: (record) => putRow(TABLES.tournamentRegistrations, record),
  remove: (id) => deleteRow(TABLES.tournamentRegistrations, id)
};

export const tournamentResults = {
  list: (options) => listRows(TABLES.tournamentResults, options),
  get: (id) => getRow(TABLES.tournamentResults, id),
  put: (record) => putRow(TABLES.tournamentResults, record),
  remove: (id) => deleteRow(TABLES.tournamentResults, id)
};

export const intakeChats = {
  list: (options) => listRows(TABLES.intakeChats, options),
  get: (id) => getRow(TABLES.intakeChats, id),
  put: (record) => putRow(TABLES.intakeChats, record),
  removeBefore: (iso) => getDatabase().prepare('DELETE FROM intake_chats WHERE updated_at < ?').run(iso)
};

export const intakeVisits = {
  list: (options) => listRows(TABLES.intakeVisits, options),
  get: (id) => getRow(TABLES.intakeVisits, id),
  put: (record) => putRow(TABLES.intakeVisits, record)
};

export const tournamentSignups = {
  list: (options) => listRows(TABLES.tournamentSignups, options),
  get: (id) => getRow(TABLES.tournamentSignups, id),
  put: (record) => putRow(TABLES.tournamentSignups, record),
  remove: (id) => deleteRow(TABLES.tournamentSignups, id)
};

// --------------------------------------------------------------- settings

export function getSetting(key, fallback = null) {
  const row = getDatabase().prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return fallback;
  }
}

export function setSetting(key, value) {
  getDatabase()
    .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value ?? null));
}

export function listSettings() {
  const out = {};
  for (const row of getDatabase().prepare('SELECT key, value FROM settings').all()) {
    try {
      out[row.key] = JSON.parse(row.value);
    } catch {
      // Skip a corrupt value rather than failing every settings read.
    }
  }
  return out;
}

export const transaction = runInTransaction;

export function isBusinessStoreEmpty() {
  return countRows(TABLES.students) === 0 && countRows(TABLES.leads) === 0 && countRows(TABLES.lessons) === 0;
}
