// The tournament landing page. It reads the public facts of the next
// tournament (or of /tournament/<id>). Its Register button sends a family to
// sign in with their phone and register in the portal. The short form (the
// parent's name and phone, and the children's names) is still here behind
// #register, for when the school wants sign-ups without an account. Anyone may send one; the school reads it in
// the admin app and registers the children. Results and the way in on the day
// stay in the portal.
(function () {
  'use strict';

  const LANG_KEY = 'yallaChessLanguage';
  const PORTAL = '/?register=tournament';
  const BACKDROP_KEY = 'yallaChessTournamentBackdrop';
  const PIECES = ['pawn', 'knight', 'queen'];

  const COPY = {
    he: {
      langToggle: 'English',
      badge: { open: 'טורניר', closed: 'ההרשמה נסגרה', active: 'הטורניר התחיל', finished: 'הטורניר הסתיים' },
      lead: 'טורניר שחמט אונליין לחברי קהילת Yalla Chess.',
      online: 'אונליין ב-Chess.com',
      register: 'להרשמה',
      registerClosed: 'ההרשמה נסגרה',
      goToTournament: 'כניסה לטורניר',
      seeResults: 'לתוצאות',
      readRules: 'לכללי הטורניר',
      howItWorks: 'איך זה עובד',
      spots: (n) => (n === 0 ? 'כל המקומות נתפסו' : n === 1 ? 'נשאר מקום אחד בלבד' : `נשארו ${n} מקומות`),
      closes: (date) => `ההרשמה נסגרת ב-${date}`,
      divisionsTitle: (n) => ({ 2: 'שתי קטגוריות', 3: 'שלוש קטגוריות', 4: 'ארבע קטגוריות', 5: 'חמש קטגוריות' })[n] || `${n} קטגוריות`,
      divisionsSub: 'כל אחד משחק מול שחקנים ברמה שלו.',
      levels: { pawn: 'מתחילים', knight: 'בינוניים', queen: 'מתקדמים' },
      howTitle: 'איך זה עובד',
      steps: [
        ['נכנסים עם הטלפון', 'מזינים את מספר הטלפון של ההורה ומקבלים קוד אימות ב-SMS.'],
        ['רושמים את הילדים', 'באזור האישי בוחרים מי מהילדים משתתף.'],
        ['משחקים ב-Chess.com', 'לפני הטורניר נשלח לכם את הקישור להצטרפות.']
      ],
      detailsTitle: 'הפרטים',
      date: 'תאריך',
      time: 'שעת התחלה',
      where: 'איפה',
      whereValue: 'Chess.com (אונליין)',
      timeControl: 'קצב משחק',
      timeControlValue: (minutes, increment) => `${minutes} דקות לכל שחקן${increment ? `, ועוד ${increment} שניות על כל מסע` : ''}`,
      rounds: 'סיבובים',
      closesAt: 'ההרשמה נסגרת',
      spotsLeft: 'מקומות פנויים',
      rulesTitle: 'כללי הטורניר',
      ctaTitle: 'מוכנים לשחק?',
      ctaSub: 'ההרשמה לוקחת דקה.',
      form: {
        title: 'הרשמה לטורניר',
        sub: 'כתבו את השם והטלפון שלכם ואת שמות הילדים שמשתתפים. ניצור איתכם קשר כדי לאשר את ההרשמה.',
        name: 'שם ההורה',
        nameHint: 'שם מלא',
        phone: 'טלפון של ההורה',
        phoneHint: '050-123-4567',
        count: 'כמה ילדים נרשמים?',
        fewer: 'ילד אחד פחות',
        more: 'ילד נוסף',
        children: 'שמות הילדים המשתתפים',
        childHint: (n, of) => (of === 1 ? 'שם מלא' : `שם מלא של ילד ${n}`),
        submit: 'שליחה',
        sending: 'שולחים…',
        close: 'סגירה',
        doneTitle: 'קיבלנו, תודה!',
        doneBody: 'נחזור אליכם בקרוב כדי לאשר את ההרשמה.',
        errors: {
          name: 'צריך לכתוב את שם ההורה.',
          phone: 'מספר הטלפון לא נראה תקין.',
          children: 'צריך לכתוב את השם של כל ילד שנרשם.',
          too_many: 'אפשר לרשום עד 6 ילדים בטופס אחד.',
          closed: 'ההרשמה כבר נסגרה.',
          full: 'כל המקומות כבר נתפסו.',
          rate_limited: 'נשלחו כמה טפסים ברצף. נסו שוב בעוד שעה.',
          other: 'משהו השתבש. נסו שוב בעוד רגע.'
        }
      },
      noneTitle: 'אין כרגע טורניר פתוח',
      noneLead: 'הטורניר הבא יפורסם כאן בקרוב. בינתיים, ממשיכים להתאמן!',
      errorLead: 'לא הצלחנו לטעון את פרטי הטורניר. נסו שוב בעוד רגע.'
    },
    en: {
      langToggle: 'עברית',
      badge: { open: 'Tournament', closed: 'Registration closed', active: 'Happening now', finished: 'Finished' },
      lead: 'An online chess tournament for members of the Yalla Chess community.',
      online: 'Online on Chess.com',
      register: 'Register now',
      registerClosed: 'Registration closed',
      goToTournament: 'Go to the tournament',
      seeResults: 'See the results',
      readRules: 'Read the rules',
      howItWorks: 'How it works',
      spots: (n) => (n === 0 ? 'All spots are taken' : n === 1 ? 'Only one spot left' : `Only ${n} spots left`),
      closes: (date) => `Registration closes ${date}`,
      divisionsTitle: (n) => `${({ 2: 'Two', 3: 'Three', 4: 'Four', 5: 'Five' })[n] || n} divisions`,
      divisionsSub: 'Everyone plays against players at their own level.',
      levels: { pawn: 'Beginners', knight: 'Intermediate', queen: 'Advanced' },
      howTitle: 'How it works',
      steps: [
        ['Sign in with your phone', "Enter the parent's phone number and get a code by text message."],
        ['Register the children', 'In your personal area, choose which of your children are playing.'],
        ['Play on Chess.com', "Before the tournament we'll send you the link to join."]
      ],
      detailsTitle: 'The details',
      date: 'Date',
      time: 'Start time',
      where: 'Where',
      whereValue: 'Chess.com (online)',
      timeControl: 'Time control',
      timeControlValue: (minutes, increment) => `${minutes} minutes each${increment ? `, plus ${increment} seconds a move` : ''}`,
      rounds: 'Rounds',
      closesAt: 'Registration closes',
      spotsLeft: 'Spots left',
      rulesTitle: 'Rules',
      ctaTitle: 'Ready to play?',
      ctaSub: 'Registering takes a minute.',
      form: {
        title: 'Register for the tournament',
        sub: "Write your name and phone and the names of the children who are playing. We'll get in touch to confirm.",
        name: "Parent's name",
        nameHint: 'Full name',
        phone: "Parent's phone",
        phoneHint: '+1 202 555 0188',
        count: 'How many children are you registering?',
        fewer: 'One child fewer',
        more: 'One more child',
        children: 'Names of the children playing',
        childHint: (n, of) => (of === 1 ? 'Full name' : `Child ${n}'s full name`),
        submit: 'Send',
        sending: 'Sending…',
        close: 'Close',
        doneTitle: 'Got it, thank you!',
        doneBody: "We'll be in touch soon to confirm the registration.",
        errors: {
          name: "Please write the parent's name.",
          phone: "That phone number doesn't look right.",
          children: 'Please write the name of every child you are registering.',
          too_many: 'You can register up to 6 children in one form.',
          closed: 'Registration has already closed.',
          full: 'All the spots are taken.',
          rate_limited: 'Several forms were sent in a row. Please try again in an hour.',
          other: 'Something went wrong. Please try again in a moment.'
        }
      },
      noneTitle: 'No tournament open right now',
      noneLead: 'The next tournament will be announced here soon. Until then, keep practising!',
      errorLead: "We couldn't load the tournament. Please try again in a moment."
    }
  };

  const state = { lang: document.documentElement.lang === 'he' ? 'he' : 'en', data: null, failed: false };
  const $ = (id) => document.getElementById(id);
  const t = () => COPY[state.lang];
  const locale = () => (state.lang === 'he' ? 'he-IL' : 'en-US');

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else node.setAttribute(key, value);
    }
    for (const child of children.flat()) {
      if (child !== null && child !== undefined && child !== false) node.append(child);
    }
    return node;
  }

  // Dates and times are shown in the visitor's own time zone, with no other
  // zone beside them: 19:00 in Israel reads 12:00 in New York.
  function format(iso, options) {
    return new Intl.DateTimeFormat(locale(), options).format(new Date(iso));
  }

  const clockOf = (iso) => format(iso, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

  // "Winter Open 2026" sets the year in gold under the name. A name without a
  // year gets the day of the tournament there instead.
  function splitTitle(name, startsAt) {
    const match = /^(.*\S)\s+(\d{4})$/.exec(name);
    if (match) return [match[1], match[2]];
    return [name, format(startsAt, { day: 'numeric', month: 'long' })];
  }

  // Hebrew "ב-Chess.com" must not break after the hyphen.
  const keepPrefix = (value) => String(value).replace(/(^|[\s(])([בלמהוכש])-(?=[A-Za-z0-9])/g, '$1$2\u2011');

  // A pawn typed into a text shows as our own blue pawn, not the system's emoji.
  const withPawns = (text) => String(text).split(/♟️?/).flatMap((part, index) => (
    index ? [el('img', { class: 'tp-pawn', src: '/tournament/art/pawn.svg', alt: '♟' }), part] : [part]
  ));

  // The rules are written in a little Markdown: headings, bold, italics,
  // links, lists and a dividing line. It is all built as nodes, so nothing
  // typed into the rules can run as HTML.
  function inlineMarkdown(text) {
    const nodes = [];
    let last = 0;
    for (const match of text.matchAll(/\*\*(?!\s)(.+?)\*\*|\*(?!\s)(.+?)\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g)) {
      nodes.push(...withPawns(text.slice(last, match.index)));
      if (match[1] !== undefined) nodes.push(el('strong', {}, inlineMarkdown(match[1])));
      else if (match[2] !== undefined) nodes.push(el('em', {}, inlineMarkdown(match[2])));
      else nodes.push(el('a', { href: match[4], target: '_blank', rel: 'noopener' }, match[3]));
      last = match.index + match[0].length;
    }
    nodes.push(...withPawns(text.slice(last)));
    return nodes;
  }

  function markdown(source) {
    const blocks = [];
    let lines = [];
    let list = null;
    // A line break inside a paragraph is kept, as the rules were typed.
    const endParagraph = () => {
      if (lines.length) blocks.push(el('p', {}, lines.flatMap((line, index) => (index ? [el('br'), ...inlineMarkdown(line)] : inlineMarkdown(line)))));
      lines = [];
    };
    for (const raw of String(source).split(/\r?\n/)) {
      const line = raw.trim();
      const heading = /^(#{1,6})\s+(.+)$/.exec(line);
      const item = /^(?:[-*•]|(\d+)[.)])\s+(.+)$/.exec(line);
      if (!item) list = null;
      if (!line) endParagraph();
      else if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) { endParagraph(); blocks.push(el('hr')); }
      else if (heading) {
        // The section has its own h2, so the rules' headings start under it.
        endParagraph();
        blocks.push(el(`h${Math.min(heading[1].length + 2, 5)}`, {}, inlineMarkdown(heading[2].replace(/\s+#+$/, ''))));
      } else if (item) {
        endParagraph();
        const tag = item[1] ? 'ol' : 'ul';
        if (!list || list.localName !== tag) {
          // A numbered list broken by a blank line carries on from its number.
          list = el(tag, { start: item[1] && item[1] !== '1' ? item[1] : null });
          blocks.push(list);
        }
        list.append(el('li', {}, inlineMarkdown(item[2])));
      } else lines.push(line);
    }
    endParagraph();
    return blocks;
  }

  function setButton(node, label, href) {
    node.textContent = label;
    if (href) {
      node.href = href;
      node.removeAttribute('aria-disabled');
      node.removeAttribute('tabindex');
    } else {
      node.removeAttribute('href');
      node.setAttribute('aria-disabled', 'true');
      node.setAttribute('tabindex', '-1');
    }
  }

  function renderChrome() {
    const copy = t();
    document.documentElement.lang = state.lang;
    document.documentElement.dir = state.lang === 'he' ? 'rtl' : 'ltr';
    $('tpLang').textContent = copy.langToggle;
    $('tpLang').lang = state.lang === 'he' ? 'en' : 'he';
    $('tpFormClose').setAttribute('aria-label', copy.form.close);
    $('tpYear').textContent = String(new Date().getFullYear());
    $('tpHowTitle').textContent = copy.howTitle;
    $('tpSteps').replaceChildren(...copy.steps.map(([title, body]) => el('li', {}, el('strong', {}, title), el('span', {}, body))));
  }

  function renderEmpty() {
    const copy = t();
    document.title = 'Yalla-Chess';
    $('tpBadge').hidden = true;
    $('tpTitle').textContent = copy.noneTitle;
    $('tpTitleGold').textContent = '';
    $('tpLead').textContent = state.failed ? copy.errorLead : copy.noneLead;
    $('tpFacts').replaceChildren();
    $('tpNote').hidden = true;
    $('tpRegister').hidden = true;
    $('tpMore').hidden = true;
    for (const id of ['divisions', 'how', 'details', 'rules']) $(id).hidden = true;
    $('tpRegister2').closest('.tp-section').hidden = true;
  }

  function renderTournament(tour) {
    const copy = t();
    const name = (state.lang === 'en' && tour.nameEn) || tour.name || tour.nameEn;
    const [title, gold] = splitTitle(name, tour.startsAt);
    document.title = `${name} | Yalla-Chess`;

    const badge = $('tpBadge');
    badge.hidden = false;
    badge.textContent = tour.registrationOpen ? copy.badge.open : (copy.badge[tour.status] || copy.badge.closed);
    badge.classList.toggle('is-quiet', !tour.registrationOpen);
    $('tpTitle').replaceChildren(...withPawns(title));
    $('tpTitleGold').textContent = gold;
    $('tpLead').textContent = copy.lead;

    const facts = [
      `${format(tour.startsAt, { weekday: 'short', day: 'numeric', month: 'short' })} · ${clockOf(tour.startsAt)}`,
      copy.online
    ];
    $('tpFacts').replaceChildren(...facts.flatMap((fact, index) => [
      index ? el('span', { class: 'tp-dot', 'aria-hidden': 'true' }, '•') : null,
      el('bdi', {}, fact)
    ]).filter(Boolean));

    // The button follows the tournament: registering, then the way in, then
    // the results. All of it lives in the portal, behind the phone sign-in.
    const full = tour.spotsLeft === 0;
    $('tpRegister').hidden = false;
    if (tour.registrationOpen && !full) setButton($('tpRegister'), copy.register, PORTAL);
    else if (tour.status === 'finished') setButton($('tpRegister'), copy.seeResults, PORTAL);
    else if (tour.status === 'active') setButton($('tpRegister'), copy.goToTournament, PORTAL);
    else setButton($('tpRegister'), copy.registerClosed, '');

    const rules = (state.lang === 'en' ? tour.rulesEn || tour.rules : tour.rules || tour.rulesEn) || '';
    const more = $('tpMore');
    more.hidden = false;
    more.textContent = copy.readRules;
    more.href = '#rules';

    const note = $('tpNote');
    const closesSoon = tour.registrationOpen && tour.closesAt;
    if (tour.registrationOpen && tour.spotsLeft !== null && tour.spotsLeft <= 20) {
      note.textContent = copy.spots(tour.spotsLeft);
      note.hidden = false;
    } else if (closesSoon) {
      note.textContent = copy.closes(format(tour.closesAt, { day: 'numeric', month: 'long' }));
      note.hidden = false;
    } else {
      note.hidden = true;
    }

    // The tournament's own divisions, as the school set them in the admin
    // app, easiest first: a pawn, then up to a queen. With none set, the three
    // usual levels; with one, there is nothing to choose between.
    const names = (tour.divisions || []).map((division) => (state.lang === 'en' && division.nameEn) || division.name).filter(Boolean);
    const levels = names.length ? names : PIECES.map((piece) => copy.levels[piece]);
    $('divisions').hidden = levels.length < 2;
    $('tpDivisionsTitle').textContent = copy.divisionsTitle(levels.length);
    $('tpDivisionsSub').textContent = copy.divisionsSub;
    $('tpDivisions').replaceChildren(...levels.map((name, index) => {
      const piece = PIECES[Math.round(index * (PIECES.length - 1) / Math.max(levels.length - 1, 1))];
      return el('article', { class: 'tp-card tp-division' },
        el('img', { src: `/tournament/art/piece-${piece}.jpg`, alt: '', width: 440, height: 440, loading: 'lazy' }),
        el('h3', {}, name));
    }));

    $('how').hidden = false;

    const rows = [[copy.date, format(tour.startsAt, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })]];
    rows.push([copy.time, clockOf(tour.startsAt)]);
    rows.push([copy.where, copy.whereValue]);
    const control = /^(\d+)\s*\+\s*(\d+)$/.exec(tour.timeControl || '');
    if (tour.timeControl) rows.push([copy.timeControl, control ? `${tour.timeControl} · ${copy.timeControlValue(control[1], Number(control[2]))}` : tour.timeControl]);
    if (tour.rounds) rows.push([copy.rounds, String(tour.rounds)]);
    if (tour.closesAt && tour.registrationOpen) rows.push([copy.closesAt, format(tour.closesAt, { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })]);
    if (tour.spotsLeft !== null && tour.registrationOpen) rows.push([copy.spotsLeft, String(tour.spotsLeft)]);
    $('details').hidden = false;
    $('tpDetailsTitle').textContent = copy.detailsTitle;
    $('tpDetails').replaceChildren(...rows.map(([term, value]) => el('div', {}, el('dt', {}, term), el('dd', {}, el('bdi', {}, value)))));

    // The school's rules for this tournament, in its own words. With no
    // rules written the section stays off the page.
    $('rules').hidden = !rules;
    $('tpRulesTitle').textContent = copy.rulesTitle;
    $('tpRules').replaceChildren(...(rules ? [el('div', { class: 'tp-rules-text' }, markdown(keepPrefix(rules)))] : []));

    const cta = $('tpRegister2').closest('.tp-section');
    cta.hidden = !(tour.registrationOpen && !full);
    $('tpCtaTitle').textContent = copy.ctaTitle;
    $('tpCtaSub').textContent = copy.ctaSub;
    setButton($('tpRegister2'), copy.register, PORTAL);
  }

  function render() {
    renderChrome();
    const tour = state.data?.tournament;
    if (tour) renderTournament(tour);
    else renderEmpty();
    fitTitle();
  }

  // Beside the trophy the name stays on one line: the title shrinks until it
  // fits its column. A name too long for that at a readable size wraps, as it
  // does on a phone, where the title has the full width under the art.
  const besideArt = window.matchMedia('(min-width: 861px)');
  function fitTitle() {
    const name = $('tpTitle');
    const heading = name.parentNode;
    heading.style.fontSize = '';
    name.style.whiteSpace = '';
    if (!besideArt.matches) return;
    name.style.whiteSpace = 'nowrap';
    const scale = name.clientWidth / name.scrollWidth;
    if (scale >= 1) return;
    if (scale < 0.55) { name.style.whiteSpace = ''; return; }
    heading.style.fontSize = `${Math.floor(parseFloat(getComputedStyle(heading).fontSize) * scale)}px`;
  }
  window.addEventListener('resize', fitTitle);
  document.fonts?.ready.then(fitTitle);

  function show() {
    const main = $('tpMain');
    main.classList.add('ready');
    main.removeAttribute('aria-busy');
  }

  // ------------------------------------------------------------ the form

  const MAX_CHILDREN = 6;
  const form = { open: false, busy: false, done: false, name: '', phone: '', children: [''], error: '' };

  function childRow(index) {
    const f = t().form;
    const field = el('input', {
      type: 'text', class: 'tp-input', id: `tpChild${index}`, autocomplete: 'off', maxlength: 60,
      placeholder: f.childHint(index + 1, form.children.length), 'aria-label': `${f.children} ${index + 1}`
    });
    field.value = form.children[index];
    field.addEventListener('input', () => { form.children[index] = field.value; });
    return field;
  }

  // How many children, and a name field for each. Taking one away drops the
  // last field, so a name already typed above it stays.
  function countRow() {
    const f = t().form;
    const count = form.children.length;
    const step = (label, sign, by, off) => {
      const button = el('button', { type: 'button', class: 'tp-step', 'aria-label': label, title: label }, sign);
      button.disabled = off;
      button.addEventListener('click', () => {
        if (by > 0) form.children.push('');
        else form.children.pop();
        renderForm();
        $(by > 0 ? `tpChild${form.children.length - 1}` : 'tpCount')?.focus();
      });
      return button;
    };
    return el('div', { class: 'tp-count' },
      el('span', { class: 'tp-label', id: 'tpCountLabel' }, f.count),
      el('div', { class: 'tp-stepper', role: 'group', 'aria-labelledby': 'tpCountLabel' },
        step(f.fewer, '−', -1, count <= 1),
        el('output', { class: 'tp-count-value', id: 'tpCount', tabindex: '-1', 'aria-live': 'polite' }, String(count)),
        step(f.more, '+', 1, count >= MAX_CHILDREN)));
  }

  function renderForm() {
    const f = t().form;
    const body = $('tpFormBody');
    $('tpFormTitle').textContent = form.done ? f.doneTitle : f.title;
    if (form.done) {
      const close = el('button', { type: 'button', class: 'tp-btn tp-btn-gold tp-btn-wide' }, f.close);
      close.addEventListener('click', closeForm);
      body.replaceChildren(el('p', { class: 'tp-form-sub' }, f.doneBody), close);
      close.focus();
      return;
    }
    const name = el('input', {
      type: 'text', class: 'tp-input tp-field', id: 'tpName', name: 'name', autocomplete: 'name',
      required: 'required', maxlength: 60, placeholder: f.nameHint
    });
    name.value = form.name;
    name.addEventListener('input', () => { form.name = name.value; });
    const phone = el('input', {
      type: 'tel', class: 'tp-input tp-field', id: 'tpPhone', name: 'phone', dir: 'ltr', inputmode: 'tel', autocomplete: 'tel',
      required: 'required', maxlength: 30, placeholder: f.phoneHint
    });
    phone.value = form.phone;
    phone.addEventListener('input', () => { form.phone = phone.value; });
    const submit = el('button', { type: 'submit', class: 'tp-btn tp-btn-gold tp-btn-wide', 'aria-busy': form.busy ? 'true' : null }, form.busy ? f.sending : f.submit);
    submit.disabled = form.busy;
    body.replaceChildren(...[
      el('p', { class: 'tp-form-sub' }, f.sub),
      el('label', { class: 'tp-label', for: 'tpName' }, f.name), name,
      el('label', { class: 'tp-label', for: 'tpPhone' }, f.phone), phone,
      countRow(),
      el('p', { class: 'tp-label', id: 'tpChildrenLabel' }, f.children),
      el('div', { class: 'tp-children', role: 'group', 'aria-labelledby': 'tpChildrenLabel' }, form.children.map((_, index) => childRow(index))),
      // Not for people: a bot that fills every field fills this one too.
      el('input', { type: 'text', name: 'website', class: 'tp-trap', tabindex: '-1', autocomplete: 'off', 'aria-hidden': 'true' }),
      form.error ? el('p', { class: 'tp-error', role: 'alert' }, form.error) : null,
      submit
    ].filter(Boolean));
  }

  function openForm(event) {
    const tour = state.data?.tournament;
    if (!tour?.registrationOpen) return;
    event?.preventDefault();
    if (form.done) Object.assign(form, { done: false, name: '', phone: '', children: [''], error: '' });
    renderForm();
    const dialog = $('tpForm');
    if (!dialog.open) dialog.showModal();
    $('tpName')?.focus();
  }

  function closeForm() {
    const dialog = $('tpForm');
    if (dialog.open) dialog.close();
  }

  async function sendForm(event) {
    event.preventDefault();
    if (form.busy) return;
    const f = t().form;
    const children = form.children.map((name) => name.trim()).filter(Boolean);
    // Every child counted needs a name: three children and two names is a
    // family we would have to call to ask who the third one is.
    form.error = !form.name.trim() ? f.errors.name
      : !form.phone.trim() ? f.errors.phone
        : children.length < form.children.length ? f.errors.children : '';
    if (form.error) { renderForm(); return; }
    form.busy = true;
    renderForm();
    try {
      const response = await fetch(`/api/public/tournament/${encodeURIComponent(state.data.tournament.id)}/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ parentName: form.name.trim(), phone: form.phone, children, website: $('tpFormBody').querySelector('.tp-trap')?.value || '' })
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.ok) throw new Error(body.error || 'other');
      form.done = true;
      form.error = '';
    } catch (error) {
      form.error = f.errors[error.message] || f.errors.other;
    } finally {
      form.busy = false;
      renderForm();
    }
  }

  $('tpFormClose').addEventListener('click', closeForm);
  $('tpForm').addEventListener('click', (event) => { if (event.target === $('tpForm')) closeForm(); });
  $('tpFormBody').addEventListener('submit', sendForm);
  // On the way to sign in, the page leaves a still copy of itself for the
  // home page to show behind the sign-in window, so the family never seems to
  // have left the tournament.
  function leaveBackdrop() {
    try {
      sessionStorage.setItem(BACKDROP_KEY, JSON.stringify({
        path: window.location.pathname,
        lang: state.lang,
        y: Math.round(window.scrollY),
        html: document.querySelector('.tp-top').outerHTML + $('tpMain').outerHTML
      }));
    } catch (error) {}
  }

  for (const id of ['tpRegister', 'tpRegister2']) {
    $(id).addEventListener('click', (event) => {
      const href = $(id).getAttribute('href');
      if (href === '#register') openForm(event);
      else if (href === PORTAL) leaveBackdrop();
    });
  }

  $('tpLang').addEventListener('click', () => {
    state.lang = state.lang === 'he' ? 'en' : 'he';
    try { localStorage.setItem(LANG_KEY, state.lang); } catch (error) {}
    render();
    if ($('tpForm').open) renderForm();
  });

  async function load() {
    const id = (/^\/tournament\/(trn_[\w-]+)\/?$/.exec(window.location.pathname) || [])[1] || '';
    try {
      const response = await fetch(`/api/public/tournament${id ? `?id=${encodeURIComponent(id)}` : ''}`, { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(String(response.status));
      state.data = await response.json();
    } catch (error) {
      state.failed = true;
      state.data = null;
    }
    render();
    show();
    if (window.location.hash === '#register') openForm();
  }

  renderChrome();
  load();
})();
