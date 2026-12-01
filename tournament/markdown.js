// The little Markdown a tournament's rules are written in: headings, bold,
// italics, links, lists and a dividing line. The tournament page and the
// portal both draw rules with it. Everything is built as nodes, so nothing
// typed into the rules can run as HTML.
(function () {
  'use strict';

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value !== null && value !== undefined && value !== false) node.setAttribute(key, value);
    }
    node.append(...(children || []));
    return node;
  }

  // options.text turns a run of plain text into nodes (the tournament page
  // draws its own pawn there); options.firstHeading is the level a "#" gets,
  // under whatever heading the page already has above the rules.
  function render(source, options) {
    const plain = options?.text || ((text) => [text]);
    const first = Math.min(Math.max(options?.firstHeading || 3, 1), 6);

    function inline(text) {
      const nodes = [];
      let last = 0;
      for (const match of text.matchAll(/\*\*(?!\s)(.+?)\*\*|\*(?!\s)(.+?)\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g)) {
        nodes.push(...plain(text.slice(last, match.index)));
        if (match[1] !== undefined) nodes.push(el('strong', {}, inline(match[1])));
        else if (match[2] !== undefined) nodes.push(el('em', {}, inline(match[2])));
        else nodes.push(el('a', { href: match[4], target: '_blank', rel: 'noopener' }, [match[3]]));
        last = match.index + match[0].length;
      }
      nodes.push(...plain(text.slice(last)));
      return nodes;
    }

    const blocks = [];
    let lines = [];
    let list = null;
    // A line break inside a paragraph is kept, as the rules were typed.
    const endParagraph = () => {
      if (lines.length) blocks.push(el('p', {}, lines.flatMap((line, index) => (index ? [el('br'), ...inline(line)] : inline(line)))));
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
        endParagraph();
        const level = Math.min(heading[1].length - 1 + first, Math.min(first + 2, 6));
        blocks.push(el(`h${level}`, {}, inline(heading[2].replace(/\s+#+$/, ''))));
      } else if (item) {
        endParagraph();
        const tag = item[1] ? 'ol' : 'ul';
        if (!list || list.localName !== tag) {
          // A numbered list broken by a blank line carries on from its number.
          list = el(tag, { start: item[1] && item[1] !== '1' ? item[1] : null });
          blocks.push(list);
        }
        list.append(el('li', {}, inline(item[2])));
      } else lines.push(line);
    }
    endParagraph();
    return blocks;
  }

  window.YallaMarkdown = { render };
})();
