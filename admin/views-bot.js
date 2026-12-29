// The bot at /chat in numbers: how many came, how far they got, where they
// stopped and which campaign brought them. Also the download of the
// conversations that stopped halfway, and links for new campaigns.
(function () {
  'use strict';
  window.VIEWS = window.VIEWS || {};
  const { h, api, t, card, empty, field, input, select, stat, toast, todayIso } = window.UI;

  const PERIODS = ['7', '30', '90', 'all'];
  const percent = (part, whole) => (whole ? `${Math.round((part / whole) * 100)}%` : '—');
  const campaignName = (name) => name || t('campaignNone');

  // The conversations with the bot that stopped halfway, one per row with the
  // whole conversation in the last column, to read or to give to an AI.
  async function downloadUnfinished() {
    const { chats, withheld } = await api('/unfinished-chats');
    if (!chats.length) return toast(t(withheld ? 'chatsOnlyWithheld' : 'chatsNone', { n: withheld }));
    // Year first, so the column sorts and reads the same everywhere.
    const when = (iso) => new Date(iso).toLocaleString('sv-SE', { dateStyle: 'short', timeStyle: 'short' });
    const each = (chat, value) => chat.children.map(value).filter(Boolean).join(' | ');
    const columns = [
      ['chatsStarted', (chat) => when(chat.startedAt)],
      ['chatsLast', (chat) => when(chat.lastMessageAt)],
      ['chatsStoppedAt', (chat) => (chat.stoppedAt ? t(`chatsStep.${chat.stoppedAt}`) : '')],
      ['chatsGavePhone', (chat) => t(chat.gavePhone ? 'yes' : 'no')],
      ['campaign', (chat) => chat.campaign],
      ['chatsAnswers', (chat) => chat.messages.filter((message) => message.role === 'user').length],
      ['language', (chat) => chat.language],
      ['timezone', (chat) => chat.timezone],
      ['chatsChildren', (chat) => chat.children.length],
      ['age', (chat) => each(chat, (child) => child.age)],
      ['level', (chat) => each(chat, (child) => child.level && t(`level.${child.level}`))],
      ['chatsExperience', (chat) => each(chat, (child) => child.experience)],
      ['chatsTimes', (chat) => chat.availability],
      ['notes', (chat) => chat.notes],
      ['chatsConversation', (chat) => chat.messages.map(({ role, text }) => `${t(role === 'bot' ? 'chatsBot' : 'chatsVisitor')}: ${text}`).join('\n')]
    ];
    window.UI.downloadCsv(`unfinished-chats-${todayIso()}.csv`, [columns.map(([key]) => t(key)), ...chats.map((chat) => columns.map(([, value]) => value(chat)))]);
    toast(t(withheld ? 'chatsSavedWithheld' : 'chatsSaved', { n: chats.length, withheld }), 'success');
  }

  // One row per item: its name, a bar against the largest, and the numbers.
  const bars = (rows, whole) => h('div', { class: 'hbars bot-bars' }, rows.map(({ label, count }) => h('div', { class: 'hbar-row', title: `${label}: ${count} (${percent(count, whole)})` },
    h('div', { class: 'hbar-label' }, label),
    h('div', { class: 'hbar-track' }, count ? h('div', { class: 'hbar', style: { width: `${(count / Math.max(1, whole)) * 100}%` } }) : null),
    h('div', { class: 'hbar-value' }, h('span', null, count), h('span', { class: 'bot-percent' }, percent(count, whole)))
  )));

  function campaignTable(campaigns) {
    const columns = ['entered', 'started', 'leads', 'completed', 'students'];
    return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', null, h('tr', null, h('th', null, t('campaign')), columns.map((key) => h('th', { class: 'num' }, t(`bot.${key}`))), h('th', { class: 'num' }, t('botLeadRate')))),
      h('tbody', null, campaigns.map((row) => h('tr', null,
        h('td', { class: 'strong' }, h('bdi', null, campaignName(row.campaign))),
        columns.map((key) => h('td', { class: 'num' }, row[key])),
        h('td', { class: 'num strong' }, percent(row.leads, row.entered))
      )))
    ));
  }

  // A link for each ad, so its visits and leads are counted under its name.
  function linkCard() {
    const source = select('source', [['facebook', 'Facebook'], ['instagram', 'Instagram'], ['google', 'Google'], ['other', t('source.other')]], 'facebook');
    const lang = select('lang', [['he', t('lang.he')], ['en', t('lang.en')]], 'he');
    const name = input('campaign', '', { maxlength: 80, placeholder: t('campaignExample') });
    const output = h('input', { type: 'text', readonly: true, dir: 'ltr', 'aria-label': t('campaignLink'), onfocus: (event) => event.target.select() });
    const copy = h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
      try { await navigator.clipboard.writeText(output.value); toast(t('copied'), 'success'); } catch (error) { output.select(); }
    } }, t('copy'));
    const update = () => {
      const params = new URLSearchParams({ lang: lang.value, utm_source: source.value });
      if (name.value.trim()) params.set('utm_campaign', name.value.trim());
      output.value = `${location.origin}/chat?${params}`;
      copy.disabled = !name.value.trim();
    };
    for (const control of [source, lang, name]) control.addEventListener('input', update);
    update();
    return card(t('campaignLinkTitle'), h('div', null,
      h('div', { class: 'bot-link-form' }, field(t('campaignName'), name), field(t('campaignSource'), source), field(t('language'), lang)),
      h('div', { class: 'bot-link' }, field(t('campaignLink'), output), copy)
    ), { sub: t('campaignLinkSub') });
  }

  window.VIEWS.bot = async ({ query }) => {
    const period = PERIODS.includes(query.days) ? query.days : '30';
    const chosen = 'campaign' in query ? query.campaign : null;
    const go = (days, campaign) => {
      const params = new URLSearchParams({ days });
      if (campaign !== null) params.set('campaign', campaign);
      location.hash = `#/bot?${params}`;
    };
    const params = new URLSearchParams();
    if (period !== 'all') params.set('days', period);
    if (chosen !== null) params.set('campaign', chosen);
    const { totals, stops, campaigns } = await api(`/chat-stats?${params}`);

    const periodSelect = select('days', PERIODS.map((key) => [key, t(`botPeriod.${key}`)]), period, { 'aria-label': t('botPeriod') });
    periodSelect.addEventListener('change', () => go(periodSelect.value, chosen));
    // A name can be empty (no campaign), so the choices go by their place.
    const names = campaigns.map((row) => row.campaign);
    if (chosen !== null && !names.includes(chosen)) names.push(chosen);
    const campaignSelect = select('campaign', [['all', t('campaignAll')], ...names.map((name, index) => [String(index), campaignName(name)])], chosen === null ? 'all' : String(names.indexOf(chosen)), { 'aria-label': t('campaign') });
    campaignSelect.addEventListener('change', () => go(period, campaignSelect.value === 'all' ? null : names[Number(campaignSelect.value)]));

    const lost = totals.lostSilent + totals.lostMidway;
    const stopped = stops.reduce((sum, row) => sum + row.count, 0);
    return h('div', null,
      window.UI.pageHead(t('navBot'), t('botSub'), [h('button', { class: 'btn btn-primary', type: 'button', title: t('chatsExportHint'), onclick: downloadUnfinished }, t('chatsExport'))]),
      h('div', { class: 'filters' }, periodSelect, campaignSelect),
      h('div', { class: 'stats' },
        stat(t('bot.entered'), totals.entered),
        stat(t('bot.leads'), totals.leads, { tone: 'sage', sub: t('botOfEntered', { p: percent(totals.leads, totals.entered) }) }),
        stat(t('botLost'), lost, { tone: lost ? 'danger' : '', sub: t('botLostSub', { silent: totals.lostSilent, midway: totals.lostMidway }) }),
        stat(t('bot.students'), totals.students, { tone: 'gold', sub: t('botOfLeads', { p: percent(totals.students, totals.leads) }) })
      ),
      totals.entered ? h('div', { class: 'grid grid-2 bot-cards' },
        card(t('botFunnel'), bars(['entered', 'started', 'leads', 'completed'].map((key) => ({ label: t(`bot.${key}`), count: totals[key] })), totals.entered), { sub: t('botFunnelSub') }),
        card(t('botStops'), stopped ? bars(stops.map(({ step, count }) => ({ label: t(`chatsStep.${step}`), count })), stopped) : empty(t('botStopsNone')), { count: stopped, sub: t('botStopsSub') })
      ) : h('div', { class: 'card' }, empty(t('botEmpty'))),
      campaigns.length ? card(t('botByCampaign'), campaignTable(campaigns)) : null,
      linkCard()
    );
  };
})();
