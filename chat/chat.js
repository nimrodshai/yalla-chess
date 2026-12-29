// The bot's page. The conversation lives on the server (lib/intake.mjs);
// this shows it, and remembers its id in the tab so a reload continues it.
(function () {
  'use strict';

  const TEXTS = {
    he: {
      title: 'מוצאים לך קבוצה',
      sub: 'הבוט של יאללה צ׳ס',
      other: 'English',
      placeholder: 'אפשר לכתוב כאן כל תשובה…',
      send: 'שליחה',
      typing: 'הבוט מקליד',
      note: 'נשמור את הפרטים כדי לחזור אליך.',
      failed: 'ההודעה לא נשלחה. אפשר לנסות שוב.',
      limited: 'נשלחו יותר מדי הודעות. אפשר לנסות שוב מאוחר יותר.',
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
  }

  function bubble(role, text) {
    const element = document.createElement('div');
    element.className = `ch-msg ${role === 'user' ? 'ch-user' : 'ch-bot'}`;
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

  function toEnd() {
    const scroll = $('chScroll');
    scroll.scrollTop = scroll.scrollHeight;
  }

  function showError(key) {
    $('chError').textContent = key ? TEXTS[lang][key] : '';
    $('chError').hidden = !key;
  }

  function show(chat) {
    // Messages already on the page stay, so only new ones animate and are
    // read out.
    const shown = log.querySelectorAll('.ch-msg').length;
    chat.messages.slice(shown).forEach((message) => bubble(message.role, message.text));
    // The page follows the language the family writes in.
    if (chat.lang !== lang) { lang = chat.lang; applyLanguage(); }
    // Once they have written, the language follows what they write.
    const started = chat.messages.some(({ role }) => role === 'user');
    $('chLang').hidden = started;
    input.inputMode = chat.asking === 'phone' ? 'tel' : chat.asking === 'childAge' ? 'numeric' : 'text';
    // The opening is long for a small phone, and is read from its start.
    if (started) toEnd(); else $('chScroll').scrollTop = 0;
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

  async function send(text) {
    if (busy || !text) return;
    busy = true;
    showError('');
    $('chSend').disabled = true;
    input.value = '';
    const mine = bubble('user', text);
    const dots = typing();
    toEnd();
    try {
      const chat = await call({ id, text });
      dots.remove();
      remember(chat.id);
      show(chat);
    } catch (error) {
      dots.remove();
      mine.remove();
      input.value = text;
      if (error.message === 'chat_full') remember('');
      showError(error.message === 'chat_full' ? 'full' : error.status === 429 ? 'limited' : 'failed');
    } finally {
      busy = false;
      $('chSend').disabled = false;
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
