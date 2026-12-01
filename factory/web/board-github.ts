// board-github.js, a dashboard script loaded before board.js (DASHBOARD_SCRIPTS in src/dashboard.ts),
// built from web/board-github.ts into dist/web/: the GitHub parts of the board and of the factory
// pill's popover. A Queue card of a GitHub ticket (a row with source) gets the link to its issue in
// place of the Task button and no ⋯ menu (Check, Archive and Delete apply to Task files); any card
// gets its hold line (queue_hold: blockers, a claim, a failed read, its workspace's own limit), which
// Start anyway never answers. The popover's run queue part gets one line per GitHub workspace's last
// discovery round and the ready-labelled issues it ignored. Every text from GitHub is set as text,
// never as HTML, and a URL becomes a link only when it starts with https://github.com/. A classic
// script, loaded in order with defer, sharing the page's globals with the others. This file has no
// import or export on purpose: the compiler keeps it a script, so its top-level names stay the
// page's globals.
'use strict';

// The tickets payload's discovery, as the last tickets event sent it (main.js).
let discoveryEntries: DiscoveryEntry[] = [];

// Keeps a tickets payload's discovery entries for the popover.
function takeDiscovery(data: TicketsPayload): void {
  discoveryEntries = Array.isArray(data.discovery) ? data.discovery : [];
}

// A link to a GitHub page that opens in a new tab; null unless url starts with https://github.com/.
function githubLink(className: string, text: string, url: unknown): HTMLAnchorElement | null {
  if (typeof url !== 'string' || !url.startsWith('https://github.com/')) {
    return null;
  }
  const link = el('a', className, text);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

// A Queue card's hold line: what else holds the queued ticket, with no Start anyway; none without one.
function holdLines(row: TicketRow): HTMLElement[] {
  if (typeof row.queue_hold !== 'string' || row.queue_hold === '') {
    return [];
  }
  const line = el('div', 'waits qhold', row.queue_hold);
  line.title = 'The queue starts it once this no longer holds it';
  return [line];
}

// A Queue card's ticket actions: for a GitHub ticket the link to its issue ("Issue #<n>", none when
// its page is not known); for a Task file the Task button and the ⋯ menu (board.js's cardMenu).
function ticketActions(row: TicketRow, key: string, busy: boolean): HTMLElement[] {
  if (row.source !== undefined && row.source !== null && typeof row.source === 'object') {
    const link = githubLink('btn small', `Issue #${row.source.number}`, row.source.url);
    if (link !== null) {
      link.title = 'The GitHub issue this ticket is read from';
    }
    return link === null ? [] : [link];
  }
  const task = button('btn small', 'Task', { ticket: key });
  task.setAttribute('title', 'The Task file and its check');
  return [task, ...cardMenu(row, busy)];
}

// The popover's discovery lines, one per GitHub workspace: its ready issues and when discovery last
// looked, or its failure and its next try; then the ready-labelled issues it ignored, linked.
function discoveryLines(): HTMLElement[] {
  const hhmm = (iso: string | null): string => (iso === null ? '--:--' : localTime(iso).slice(11, 16));
  const lines: HTMLElement[] = [];
  for (const entry of discoveryEntries) {
    const error = entry.error !== null && typeof entry.error === 'object' ? entry.error : null;
    const line = el('div', error === null ? 'qdisc' : 'qdisc held', error === null
      ? `${entry.workspace}: ${entry.ready} ready issue${entry.ready === 1 ? '' : 's'}, looked at ${hhmm(entry.last_at)}`
      : `${entry.workspace}: discovery failed (${error.message}), next try ${hhmm(entry.next_at)}`);
    lines.push(line);
    const ignored = Array.isArray(entry.ignored) ? entry.ignored : [];
    if (ignored.length > 0) {
      const note = el('div', 'qdisc qignored', `${entry.workspace}: issue${ignored.length === 1 ? '' : 's'} `);
      ignored.forEach((issue, index) => {
        note.append(...(index > 0 ? [document.createTextNode(', ')] : []), githubLink('', `#${issue.number}`, issue.url) ?? el('span', '', `#${issue.number}`));
      });
      note.append(document.createTextNode(` ${ignored.length === 1 ? 'is' : 'are'} labelled ready but their author has no write access`));
      lines.push(note);
    }
  }
  return lines;
}

// Fills the popover's discovery part, under the run queue's status line (created there once).
function renderDiscovery(): void {
  let box = document.getElementById('qdiscovery');
  if (box === null) {
    box = el('div', 'qdiscovery');
    box.id = 'qdiscovery';
    byId('qstatus').after(box);
  }
  box.replaceChildren(...discoveryLines());
}
