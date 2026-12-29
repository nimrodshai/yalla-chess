// The bot's page. The conversation lives on the server (lib/intake.mjs);
// this shows it, and remembers its id in the tab so a reload continues it.
(function () {
  'use strict';

  const TEXTS = {
    he: {
      title: 'מוצאים לילד קבוצה',
      sub: 'הבוט של יאללה צ׳ס',
      other: 'English',
      placeholder: 'אפשר לכתוב כאן כל תשובה…',
      send: 'שליחה',
      typing: 'הבוט מקליד',
      note: 'נשמור את הפרטים כדי לחזור אליך.',
      failed: 'ההודעה לא נשלחה. אפשר לנסות שוב.',
      limited: 'נשלחו יותר מדי הודעות. אפשר לנסות שוב מאוחר יותר.',
      days: ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'],
      shortDays: ['א׳', 'ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳'],
      weekHint: 'אפשר לסמן כמה שעות, בלחיצה או בגרירה',
      weekSend: 'שליחת השעות',
      weekAny: 'כל שעה מתאימה',
      weekWrite: 'אפשר גם לכתוב במילים',
      weekBack: 'חזרה ללוח השעות',
      full: 'השיחה ארוכה מדי. רענון של העמוד יתחיל שיחה חדשה.'
    },
    en: {
      title: 'Let\'s find your group',
      sub: 'The Yalla Chess bot',
      other: 'עברית',
      placeholder: 'Write any answer here…',
      send: 'Send',
      typing: 'The bot is typing',
      note: 'We\'ll keep your details so we can get back to you.',
      failed: 'Your message wasn\'t sent. Please try again.',
      limited: 'Too many messages. Please try again later.',
      days: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
      shortDays: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
      weekHint: 'Mark as many hours as you like: tap or drag',
      weekSend: 'Send these hours',
      weekAny: 'Any time works',
      weekWrite: 'Or write it in words',
      weekBack: 'Back to the hours',
      full: 'This chat is too long. Reload the page to start a new one.'
    }
  };
  const KEY = 'yallaChessChat';
  const VISIT_KEY = 'yallaChessVisit';
  const $ = (id) => document.getElementById(id);
  const log = $('chLog');
  const input = $('chInput');

  let lang = document.documentElement.lang === 'en' ? 'en' : 'he';
  let id = '';
  let busy = false;
  // Counts this visit once, however often the page is reloaded.
  let visit = '';
  let timezone = '';
  try { timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* the server assumes Israel */ }
  try { id = sessionStorage.getItem(KEY) || ''; } catch (e) { /* a reload starts over */ }

  try { visit = sessionStorage.getItem(VISIT_KEY) || ''; } catch (e) { /* a reload counts again */ }

  // The campaign, from the link in the ad. Without a name in the link, the
  // mark Facebook and Google add themselves still tells which of them it was.
  const params = new URLSearchParams(location.search);
  const campaign = [(params.get('utm_source') || '').trim().toLowerCase(), (params.get('utm_campaign') || '').trim()].filter(Boolean).join(' · ')
    || (params.has('fbclid') ? 'facebook' : ['gclid', 'gbraid', 'wbraid'].some((key) => params.has(key)) ? 'google' : '');

  function remember(value) {
    id = value;
    try { if (value) sessionStorage.setItem(KEY, value); else sessionStorage.removeItem(KEY); } catch (e) { /* ignore */ }
  }

  function applyLanguage() {
    const t = TEXTS[lang];
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'he' ? 'rtl' : 'ltr';
    document.title = `${t.title} | Yalla-Chess`;
    $('chTitle').textContent = t.title;
    $('chSub').textContent = t.sub;
    $('chLang').textContent = t.other;
    $('chNote').textContent = t.note;
    input.placeholder = t.placeholder;
    input.setAttribute('aria-label', t.placeholder);
    $('chSend').setAttribute('aria-label', t.send);
    $('chWeekHint').textContent = t.weekHint;
    $('chWeekSend').textContent = t.weekSend;
    $('chWeekAny').textContent = t.weekAny;
    $('chWeekWrite').textContent = writing ? t.weekBack : t.weekWrite;
    drawWeek();
  }

  // ------------------------------------------------------- the week board
  // Stands in for the text field while the bot asks when they are free: an
  // hour a cell, marked by tapping, dragging or the keyboard.

  // The last lesson starts at 20:00.
  const FIRST_HOUR = 16;
  const LAST_HOUR = 21;
  const marked = new Set();
  let asksTimes = false;
  // They chose to answer that question in words.
  let writing = false;
  let drag = null;
  let pointed = false;
  const cellKey = (day, hour) => `${day}-${hour}`;
  const cellAt = (day, hour) => $('chGrid').querySelector(`[data-cell="${cellKey(day, hour)}"]`);
  const clock = (hour) => `${String(hour).padStart(2, '0')}:00`;

  function drawWeek() {
    const t = TEXTS[lang];
    const make = (tag, className, text) => Object.assign(document.createElement(tag), { className, textContent: text });
    const nodes = [make('span', '', '')];
    t.shortDays.forEach((name, day) => {
      const head = make('button', 'ch-day', name);
      head.type = 'button';
      head.dataset.day = day;
      head.setAttribute('aria-label', t.days[day]);
      nodes.push(head);
    });
    for (let hour = FIRST_HOUR; hour < LAST_HOUR; hour += 1) {
      nodes.push(make('span', 'ch-hour', clock(hour)));
      t.days.forEach((name, day) => {
        const cell = make('button', 'ch-cell', '');
        cell.type = 'button';
        cell.dataset.cell = cellKey(day, hour);
        cell.tabIndex = day === 0 && hour === FIRST_HOUR ? 0 : -1;
        cell.setAttribute('aria-label', `${name} ${clock(hour)}-${clock(hour + 1)}`);
        nodes.push(cell);
      });
    }
    $('chGrid').replaceChildren(...nodes);
    paintWeek();
  }

  function paintWeek() {
    $('chGrid').querySelectorAll('.ch-cell').forEach((cell) => cell.setAttribute('aria-pressed', String(marked.has(cell.dataset.cell))));
    $('chWeekSend').disabled = busy || !marked.size;
    $('chWeekAny').disabled = busy;
  }

  function mark(keys, on) {
    keys.forEach((key) => (on ? marked.add(key) : marked.delete(key)));
    paintWeek();
  }

  function windows() {
    const rows = [];
    for (let day = 0; day < 7; day += 1) {
      for (let hour = FIRST_HOUR; hour < LAST_HOUR; hour += 1) {
        if (!marked.has(cellKey(day, hour))) continue;
        const last = rows[rows.length - 1];
        if (last && last.weekday === day && last.endTime === clock(hour)) last.endTime = clock(hour + 1);
        else rows.push({ weekday: day, startTime: clock(hour), endTime: clock(hour + 1) });
      }
    }
    return rows;
  }

  // The text field or the board, by what the bot is asking.
  function showFields() {
    $('chWeek').hidden = !asksTimes;
    $('chWeek').classList.toggle('ch-week-closed', writing);
    $('chForm').hidden = asksTimes && !writing;
    $('chNote').hidden = asksTimes && !writing;
    $('chWeekWrite').textContent = TEXTS[lang][writing ? 'weekBack' : 'weekWrite'];
  }

  const position = (cell) => cell.dataset.cell.split('-').map(Number);

  $('chGrid').addEventListener('pointerdown', (event) => {
    const cell = event.target.closest('.ch-cell');
    pointed = Boolean(cell);
    if (!cell || busy || event.button) return;
    drag = { id: event.pointerId, from: position(cell), on: !marked.has(cell.dataset.cell), before: new Set(marked) };
    mark([cell.dataset.cell], drag.on);
  });
  // A drag marks, or clears, the whole block between its two ends.
  window.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const cell = document.elementFromPoint(event.clientX, event.clientY)?.closest('.ch-cell');
    if (!cell) return;
    const [day, hour] = position(cell);
    const keys = [];
    for (let d = Math.min(day, drag.from[0]); d <= Math.max(day, drag.from[0]); d += 1) {
      for (let h = Math.min(hour, drag.from[1]); h <= Math.max(hour, drag.from[1]); h += 1) keys.push(cellKey(d, h));
    }
    marked.clear();
    drag.before.forEach((key) => marked.add(key));
    mark(keys, drag.on);
  });
  ['pointerup', 'pointercancel'].forEach((name) => window.addEventListener(name, () => { drag = null; }));

  $('chGrid').addEventListener('click', (event) => {
    const viaPointer = pointed;
    pointed = false;
    if (busy) return;
    const head = event.target.closest('.ch-day');
    if (head) {
      const keys = Array.from({ length: LAST_HOUR - FIRST_HOUR }, (_, index) => cellKey(head.dataset.day, FIRST_HOUR + index));
      return mark(keys, !keys.every((key) => marked.has(key)));
    }
    // A press has already marked the cell; this is the keyboard.
    const cell = event.target.closest('.ch-cell');
    if (cell && !viaPointer) mark([cell.dataset.cell], !marked.has(cell.dataset.cell));
  });

  $('chGrid').addEventListener('keydown', (event) => {
    const cell = event.target.closest('.ch-cell');
    const forward = lang === 'he' ? 'ArrowLeft' : 'ArrowRight';
    const step = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [forward === 'ArrowLeft' ? 1 : -1, 0], ArrowRight: [forward === 'ArrowRight' ? 1 : -1, 0] }[event.key];
    if (!cell || !step) return;
    event.preventDefault();
    const [day, hour] = position(cell);
    const next = cellAt(day + step[0], hour + step[1]);
    if (!next) return;
    cell.tabIndex = -1;
    next.tabIndex = 0;
    next.focus();
  });

  $('chWeekSend').addEventListener('click', () => { if (marked.size) send('', windows()); });
  $('chWeekAny').addEventListener('click', () => send(TEXTS[lang].weekAny));
  $('chWeekWrite').addEventListener('click', () => {
    writing = !writing;
    resize(showFields);
    toEnd();
    if (writing) input.focus({ preventScroll: true });
  });

  // A new message comes in from its own corner, after `wait` ms.
  function bubble(role, text, wait = 0) {
    const element = document.createElement('div');
    element.className = `ch-msg ${role === 'user' ? 'ch-user' : 'ch-bot'}${wait === null ? '' : ' ch-new'}`;
    if (wait) element.style.animationDelay = `${wait}ms`;
    element.dir = 'auto';
    element.textContent = text;
    log.append(element);
    return element;
  }

  function typing() {
    const element = bubble('bot', '');
    element.classList.add('ch-typing');
    element.setAttribute('aria-label', TEXTS[lang].typing);
    element.append(...[0, 1, 2].map(() => document.createElement('i')));
    return element;
  }

  // ------------------------------------------------------------- movement
  const scroll = $('chScroll');
  const foot = document.querySelector('.ch-foot');
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
  const MOVE = 340;
  const still = () => calm.matches || document.hidden;
  let gliding = 0;
  let resizing = null;

  // Glides to the last message, following it while the fields or the
  // keyboard are still changing height. A touch or the wheel stops it.
  function toEnd(smooth = true) {
    cancelAnimationFrame(gliding);
    const end = () => scroll.scrollHeight - scroll.clientHeight;
    if (!smooth || still()) { scroll.scrollTop = end(); return; }
    // Closes the distance to the end, wherever the end moves meanwhile.
    const gap = end() - scroll.scrollTop;
    const began = performance.now();
    const step = (now) => {
      const part = Math.min(1, Math.max(0, (now - began) / (MOVE + 80)));
      scroll.scrollTop = end() - gap * (1 - part) ** 3;
      if (part < 1) gliding = requestAnimationFrame(step);
    };
    gliding = requestAnimationFrame(step);
  }
  ['wheel', 'touchstart'].forEach((name) => scroll.addEventListener(name, () => cancelAnimationFrame(gliding), { passive: true }));

  // Makes a change at the foot of the page and moves it to its new height,
  // so the board rises and the text field comes down.
  function resize(change) {
    const from = foot.getBoundingClientRect().height;
    resizing?.cancel();
    foot.classList.remove('ch-moving');
    change();
    const to = foot.getBoundingClientRect().height;
    if (still() || !log.childElementCount || Math.abs(to - from) < 1) return;
    foot.classList.add('ch-moving');
    const move = foot.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: MOVE, easing: 'cubic-bezier(.22, .8, .3, 1)' });
    resizing = move;
    move.onfinish = () => { if (resizing === move) foot.classList.remove('ch-moving'); };
  }

  // On a phone the page takes the height the keyboard leaves, and moves to
  // it (see body in chat.css). Not while they are zoomed in.
  const view = window.visualViewport;
  if (view && window.matchMedia('(pointer: coarse)').matches) {
    let last = view.height;
    view.addEventListener('resize', () => {
      if (Math.abs(view.scale - 1) > 0.01) return;
      const opened = view.height < last - 80;
      last = view.height;
      document.body.style.height = `${view.height}px`;
      window.scrollTo(0, 0);
      if (opened && document.activeElement === input) toEnd();
    });
  }

  function showError(key) {
    if (!key && $('chError').hidden) return;
    resize(() => {
      $('chError').textContent = key ? TEXTS[lang][key] : '';
      $('chError').hidden = !key;
    });
  }

  function show(chat) {
    // Messages already on the page stay, so only new ones animate and are
    // read out.
    const shown = log.querySelectorAll('.ch-msg').length;
    // A conversation continued after a reload is simply there.
    const started = chat.messages.some(({ role }) => role === 'user');
    const back = !shown && started;
    chat.messages.slice(shown).forEach((message, index) => bubble(message.role, message.text, back ? null : index * 260));
    // The page follows the language the family writes in.
    if (chat.lang !== lang) { lang = chat.lang; applyLanguage(); }
    // Once they have written, the language follows what they write.
    $('chLang').hidden = started;
    input.inputMode = chat.asking === 'phone' ? 'tel' : chat.asking === 'childAge' ? 'numeric' : 'text';
    asksTimes = chat.asking === 'availability' && !chat.done;
    writing = false;
    if (shown) resize(showFields); else showFields();
    // The opening is long for a small phone, and is read from its start.
    if (started) toEnd(!back); else scroll.scrollTop = 0;
  }

  async function call(body) {
    const response = await fetch('/api/public/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang, timezone, campaign, visit, ...body })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(data.error || 'failed'), { status: response.status });
    return data;
  }

  async function open() {
    try {
      const chat = await call(id || visit ? { id } : { visit: 'new' });
      if (chat.visit) {
        visit = chat.visit;
        try { sessionStorage.setItem(VISIT_KEY, visit); } catch (e) { /* ignore */ }
      }
      log.replaceChildren();
      showError('');
      show(chat);
    } catch (error) {
      if (error.message === 'unknown_chat') {
        remember('');
        return open();
      }
      showError(error.status === 429 ? 'limited' : 'failed');
    }
  }

  // A text, or the hours marked on the board, which the server puts in words.
  async function send(text, availability) {
    if (busy || !(text || availability)) return;
    busy = true;
    paintWeek();
    showError('');
    $('chSend').disabled = true;
    const typed = input.value;
    input.value = '';
    const mine = text ? bubble('user', text) : null;
    const before = log.querySelectorAll('.ch-msg').length;
    const dots = typing();
    toEnd();
    try {
      const chat = await call(availability ? { id, availability } : { id, text });
      // A server that did not take the hours adds nothing: never pass in silence.
      if (availability && !chat.messages.slice(before).length) throw new Error('failed');
      dots.remove();
      remember(chat.id);
      show(chat);
    } catch (error) {
      dots.remove();
      mine?.remove();
      input.value = typed;
      if (error.message === 'chat_full') remember('');
      showError(error.message === 'chat_full' ? 'full' : error.status === 429 ? 'limited' : 'failed');
    } finally {
      busy = false;
      $('chSend').disabled = false;
      paintWeek();
    }
  }

  $('chForm').addEventListener('submit', (event) => {
    event.preventDefault();
    send(input.value.trim());
  });

  $('chLang').addEventListener('click', () => {
    if (busy) return;
    lang = lang === 'he' ? 'en' : 'he';
    try { localStorage.setItem('yallaChessLanguage', lang); } catch (e) { /* ignore */ }
    applyLanguage();
    open();
  });

  applyLanguage();
  open().then(() => {
    // On a phone, focusing opens the keyboard over the greeting.
    if (window.matchMedia('(hover: hover)').matches) input.focus();
  });
})();
