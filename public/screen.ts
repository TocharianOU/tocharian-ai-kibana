/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * What the page shows, read from the screen: so every Kibana page is readable
 * for the AI, also pages without a dedicated provider. Only visible text of the
 * app area is read (not our flyout, not the navigation), structured into
 * sections, each with a size limit; password fields are never read. Sensitive
 * values are masked on the server like everything else sent to the model.
 */

const MAX_CELL = 80;

const visible = (el: Element) => {
  const h = el as HTMLElement;
  if (!h.isConnected) return false;
  if (h.closest('.tocharianAi__flyout, .euiHeader, [data-test-subj="headerGlobalNav"], .kbnSolutionNav, nav.euiCollapsibleNav, [aria-hidden="true"]')) return false;
  const st = window.getComputedStyle(h);
  if (st.display === 'none' || st.visibility === 'hidden') return false;
  const r = h.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};

const text = (el: Element | null | undefined, max = 300) => {
  // EUI adds arrow glyphs for screen readers / keyboard navigation in tables
  const s = ((el as HTMLElement | null)?.innerText ?? el?.textContent ?? '').replace(/[\u21a6\u21b5\u2192]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

function appRoot(): Element {
  return (
    document.querySelector('#app-fixed-viewport ~ .kbnAppWrapper, .kbnAppWrapper, [data-test-subj="kibanaChrome"] main, main') ?? document.body
  );
}

function tables(root: Element, maxTables = 6, maxRows = 25, maxCols = 12): string[] {
  const out: string[] = [];
  // EUI tables
  for (const t of Array.from(root.querySelectorAll('table')).filter(visible).slice(0, maxTables)) {
    const head = Array.from(t.querySelectorAll('thead th')).slice(0, maxCols).map((th) => text(th, 40));
    const rows = Array.from(t.querySelectorAll('tbody tr'))
      .slice(0, maxRows)
      .map((tr) =>
        // row header cells (e.g. the name column of EUI tables) are <th>
        Array.from(tr.querySelectorAll('td, th'))
          .slice(0, maxCols)
          .map((td) => text(td, MAX_CELL))
          .join(' | ')
      )
      .filter((r) => r.replace(/[|\s]/g, ''));
    const total = t.querySelectorAll('tbody tr').length;
    if (!rows.length) continue;
    const caption = text(t.closest('.euiPanel, section, [data-test-subj]')?.querySelector('h2, h3, .euiTitle'), 80);
    out.push(`${caption ? `${caption}\n` : ''}${head.join(' | ')}\n${rows.join('\n')}${total > maxRows ? `\n… ${total - maxRows} more row(s) on the page` : ''}`);
  }
  // data grids (only the rendered, visible rows exist in the DOM)
  for (const g of Array.from(root.querySelectorAll('[role="grid"]')).filter(visible).slice(0, 3)) {
    const head = Array.from(g.querySelectorAll('[role="columnheader"]')).slice(0, maxCols).map((h) => text(h, 40));
    const rows = Array.from(g.querySelectorAll('[role="row"]'))
      .map((r) => Array.from(r.querySelectorAll('[role="gridcell"]')).slice(0, maxCols).map((c) => text(c, MAX_CELL)).join(' | '))
      .filter((r) => r.replace(/[|\s]/g, ''))
      .slice(0, maxRows);
    if (rows.length) out.push(`${head.join(' | ')}\n${rows.join('\n')}`);
  }
  return out;
}

function stats(root: Element): string[] {
  const out: string[] = [];
  for (const s of Array.from(root.querySelectorAll('.euiStat, [data-test-subj*="Stat"], [class*="metricValue"]')).filter(visible).slice(0, 30)) {
    const t = text(s, 120);
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

function callouts(root: Element): string[] {
  return Array.from(root.querySelectorAll('.euiCallOut, [role="alert"], .euiToast'))
    .filter(visible)
    .slice(0, 10)
    .map((c) => text(c, 400))
    .filter(Boolean);
}

function descriptionLists(root: Element, max = 40): string[] {
  const out: string[] = [];
  for (const dl of Array.from(root.querySelectorAll('dl')).filter(visible).slice(0, 8)) {
    const dts = Array.from(dl.querySelectorAll('dt'));
    for (const dt of dts) {
      const dd = dt.nextElementSibling;
      const line = `${text(dt, 60)}: ${text(dd, 200)}`;
      if (line.length > 3) out.push(line);
      if (out.length >= max) return out;
    }
  }
  return out;
}

function formValues(root: Element, max = 30): string[] {
  const out: string[] = [];
  for (const el of Array.from(root.querySelectorAll('input, select, textarea')).filter(visible)) {
    const i = el as HTMLInputElement;
    if (i.type === 'password' || i.type === 'hidden' || i.type === 'file' || i.autocomplete === 'current-password' || i.autocomplete === 'new-password') continue;
    if (/password|secret|token|api[_-]?key/i.test(`${i.name} ${i.id} ${i.getAttribute('aria-label') ?? ''}`)) continue;
    const value = i.type === 'checkbox' || i.type === 'radio' ? (i.checked ? 'on' : 'off') : String(i.value ?? '').slice(0, 200);
    if (!value) continue;
    const label = text(i.labels?.[0], 60) || i.getAttribute('aria-label') || i.placeholder || i.name || '';
    if (/search|filter/i.test(label) && !value) continue;
    out.push(`${label || '(field)'}: ${value}`);
    if (out.length >= max) break;
  }
  return out;
}

function editors(root: Element): string[] {
  const out: string[] = [];
  for (const ed of Array.from(root.querySelectorAll('.monaco-editor, .ace_editor')).filter(visible).slice(0, 4)) {
    const lines = Array.from(ed.querySelectorAll('.view-line, .ace_line')).map((l) => (l as HTMLElement).innerText.replace(/ /g, ' '));
    const s = lines.join('\n').trim();
    if (s) out.push(s.length > 3000 ? `${s.slice(0, 3000)}\n…` : s);
  }
  return out;
}

function flyouts(): string[] {
  return Array.from(document.querySelectorAll('.euiFlyout:not(.tocharianAi__flyout)'))
    .filter((f) => (f as HTMLElement).getBoundingClientRect().width > 0)
    .slice(0, 2)
    .map((f) => {
      const title = text(f.querySelector('.euiFlyoutHeader, h1, h2'), 150);
      const dl = descriptionLists(f, 40);
      const tb = tables(f, 3, 20, 8);
      const body = dl.length || tb.length ? '' : text(f.querySelector('.euiFlyoutBody') ?? f, 3000);
      return [`Flyout: ${title}`, ...dl, ...tb, body].filter(Boolean).join('\n');
    });
}

/** The visible content of the page as labelled sections, within `budget` characters. */
export function readScreen(budget = 12000): string | undefined {
  try {
    const root = appRoot();
    const sections: Array<[string, string[]]> = [
      ['Page', [document.title]],
      ['Breadcrumbs', [Array.from(document.querySelectorAll('.euiBreadcrumb')).map((b) => text(b, 60)).filter((x, i, a) => x && x !== a[i - 1]).join(' › ')]],
      ['Selected tabs', Array.from(root.querySelectorAll('[role="tab"][aria-selected="true"]')).filter(visible).map((t) => text(t, 60))],
      ['Headings', Array.from(root.querySelectorAll('h1, h2, h3')).filter(visible).slice(0, 25).map((h) => text(h, 120))],
      ['Messages', callouts(root)],
      ['Open flyout', flyouts()],
      ['Values', stats(root)],
      ['Details', descriptionLists(root)],
      ['Tables', tables(root)],
      ['Editor', editors(root)],
      ['Form fields', formValues(root)],
    ];
    const out: string[] = [];
    let used = 0;
    const seen = new Set<string>();
    for (const [label, items] of sections) {
      const uniq = items.filter((x) => x && !seen.has(x) && (seen.add(x), true));
      if (!uniq.length) continue;
      const block = `${label}:\n${uniq.join('\n')}`;
      if (used + block.length > budget) {
        const room = budget - used - label.length - 20;
        if (room > 200) out.push(`${label}:\n${block.slice(label.length + 2, label.length + 2 + room)}\n… (cut)`);
        out.push('(more content on the page was left out: size limit)');
        break;
      }
      out.push(block);
      used += block.length;
    }
    // little structure (custom pages): the visible text of the app area
    if (used < 400) {
      const t = text(root, Math.min(4000, budget - used));
      if (t) out.push(`Visible text:\n${t}`);
    }
    return out.length ? out.join('\n\n') : undefined;
  } catch {
    return undefined;
  }
}
