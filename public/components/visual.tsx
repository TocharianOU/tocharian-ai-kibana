/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * A chart shown with an answer. A dashboard panel is rendered by Kibana's own dashboard (see
 * dashboard_panel.tsx); a temporary chart (and a dashboard panel of a 0.8.0 answer) by the Lens
 * embeddable. Time ranges are the absolute ones fixed when the answer was written. If rendering
 * fails, the card falls back to a short note and links.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EuiBadge, EuiButtonEmpty, EuiFlexGroup, EuiFlexItem, EuiLink, EuiPanel, EuiText } from '@elastic/eui';
import type { CoreStart } from '@kbn/core/public';
import type { ChartSelection, Visual } from '../../common';
import { getLens } from '../lens';
import { DashboardPanel } from './dashboard_panel';
import { t } from '../services';
import { chartEvents, type ChartEvents } from '../chart_events';
import { ICONS } from '../icons';

class Boundary extends React.Component<{ fallback: React.ReactNode; children?: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {}
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/** Server links already carry the space ("/s/<space>/app/…"): add only the server base path. */
export const href = (core: CoreStart, link: string) => (/^\/s\//.test(link) ? `${core.http.basePath.serverBasePath}${link}` : core.http.basePath.prepend(link));

const when = (iso: string) => {
  const d = new Date(iso);
  return isNaN(d.valueOf()) ? iso : d.toLocaleString();
};

/** rison string value */
const rison = (v: string) => `'${v.replace(/!/g, '!!').replace(/'/g, "!'")}'`;

/** The dashboard link opening the dashboard on the window the card shows (and the query the user had). */
export function dashboardLink(link: string, range: { from: string; to: string }, query?: { query: string; language: string }): string {
  // the parameters sit in the URL hash: characters that would end or split them are escaped
  const enc = (s: string) => encodeURI(s).replace(/[#&+]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const g = `_g=${enc(`(time:(from:${rison(range.from)},to:${rison(range.to)}))`)}`;
  const a = query?.query ? `&_a=${enc(`(query:(language:${query.language || 'kuery'},query:${rison(query.query)}))`)}` : '';
  return `${link}${link.includes('?') ? '&' : '?'}${g}${a}`;
}

const cellValue = (table: any, column: number, row: number) => {
  const col = table?.columns?.[column];
  if (!col) return undefined;
  const raw = table.rows?.[row]?.[col.id];
  const v = col.meta?.type === 'date' && typeof raw === 'number' ? new Date(raw).toISOString() : raw;
  return { field: String(col.meta?.field ?? col.name ?? col.id), value: v };
};

/** Lens brush event → range selection (ISO times for a time axis). */
export function brushSelection(d: any): { field?: string; from: string; to: string; isTime: boolean } | undefined {
  const [a, b] = Array.isArray(d?.range) ? d.range : [];
  if (a === undefined || b === undefined) return undefined;
  const col = d.table?.columns?.[d.column];
  const isTime = col?.meta?.type === 'date' || Boolean(d.timeFieldName);
  const fmt = (x: any) => (isTime ? new Date(Number(x)).toISOString() : String(x));
  return { field: d.timeFieldName ?? col?.meta?.field ?? col?.name, from: fmt(Math.min(a, b)), to: fmt(Math.max(a, b)), isTime };
}

/** Lens click event (single or multi value) → the clicked values. */
export function clickValues(d: any): Array<{ field: string; value: unknown }> {
  const out: Array<{ field: string; value: unknown }> = [];
  for (const p of d?.data ?? []) {
    if (Array.isArray(p.cells)) for (const c of p.cells) { const v = cellValue(p.table, c.column, c.row); if (v) out.push(v); }
    else { const v = cellValue(p.table, p.column, p.row); if (v) out.push(v); }
  }
  return out.filter((v) => v.value !== undefined && v.value !== null).slice(0, 6);
}

export const VisualCard: React.FC<{ core: CoreStart; visual: Visual; onSelect?: (s: ChartSelection) => void }> = ({ core, visual, onSelect }) => {
  const lens = getLens();
  // the window shown: the answer's, or the one the user brushed on the chart
  const [range, setRange] = useState(visual.timeRange);
  const zoomed = range.from !== visual.timeRange.from || range.to !== visual.timeRange.to;
  const base = useMemo(() => ({ chart: visual.title, dashboard: visual.source === 'dashboard' ? visual.dashboard?.title : undefined, evidenceId: visual.evidenceId }), [visual]);
  const onBrushEnd = useCallback(
    (d: any) => {
      d?.preventDefault?.();
      const b = brushSelection(d);
      if (!b) return;
      if (b.isTime) setRange({ from: b.from, to: b.to });
      onSelect?.({ id: `${visual.id}:range`, kind: 'range', ...base, field: b.field, from: b.from, to: b.to });
    },
    [visual.id, base, onSelect]
  );
  const onFilter = useCallback(
    (d: any) => {
      d?.preventDefault?.();
      const values = clickValues(d);
      if (!values.length) return;
      onSelect?.({ id: `${visual.id}:${values.map((v) => `${v.field}=${String(v.value)}`).join('&')}`, kind: 'value', ...base, values, from: range.from, to: range.to });
    },
    [visual.id, base, onSelect, range]
  );
  const events: ChartEvents = useMemo(() => ({ onBrushEnd, onFilter }), [onBrushEnd, onFilter]);
  const eventsRef = useRef(events);
  eventsRef.current = events;
  // from 8.18 Lens keeps the callbacks of its first render: these never change and use the latest ones
  const lensEvents = useMemo(
    () => ({
      onBrushEnd: (d: any) => eventsRef.current.onBrushEnd?.(d),
      onFilter: (d: any) => eventsRef.current.onFilter?.(d),
      onTableRowClick: (d: any) => d?.preventDefault?.(),
    }),
    []
  );
  useEffect(() => {
    const get = () => eventsRef.current;
    chartEvents.addChart(visual.id, get);
    return () => {
      chartEvents.removeChart(visual.id, get);
    };
  }, [visual.id]);
  // dashboard panels of 0.8.1+ answers carry the panel id and are rendered by the dashboard itself
  const native = visual.source === 'dashboard' && !!visual.panelId && !!visual.dashboard?.id;
  const Embeddable = lens?.EmbeddableComponent;
  const input = useMemo(
    () => ({
      id: visual.id,
      timeRange: range,
      ...(visual.savedObjectId ? { savedObjectId: visual.savedObjectId } : { attributes: visual.attributes }),
      ...(visual.query ? { query: visual.query } : {}),
      ...(visual.filters ? { filters: visual.filters } : {}),
    }),
    [visual, range]
  );
  const openLens = () => {
    if (visual.savedObjectId) {
      window.open(core.http.basePath.prepend(dashboardLink(`/app/lens#/edit/${encodeURIComponent(visual.savedObjectId)}`, range)), '_blank');
    } else {
      lens?.navigateToPrefilledEditor?.({ id: visual.id, timeRange: range, attributes: visual.attributes }, { openInNewTab: true });
    }
  };
  const note = (
    <EuiText size="xs" color="subdued">
      {t('visual.unavailable')}
    </EuiText>
  );
  return (
    <EuiPanel hasBorder paddingSize="s" className="tocharianAi__visual" data-test-subj="tocharianAiVisual">
      <EuiFlexGroup gutterSize="s" alignItems="center" responsive={false} wrap>
        <EuiFlexItem grow={false}>
          <EuiText size="s">
            <strong>{visual.title}</strong>
          </EuiText>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          {visual.source === 'dashboard' ? (
            <EuiBadge color="hollow" iconType="dashboardApp">
              {t('visual.fromDashboard')}: {visual.dashboard?.title}
            </EuiBadge>
          ) : (
            <EuiBadge color="hollow" iconType="lensApp">
              {t('visual.temporary')}
            </EuiBadge>
          )}
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiText size="xs" color="subdued">
        {visual.source === 'chart' && visual.evidenceId && !visual.timeField ? t('visual.queryTime') : `${when(range.from)} → ${when(range.to)}`}
        {visual.evidenceId ? ` · ${t('visual.ofEvidence')} ${visual.evidenceId}` : ''}
        {visual.fittedToData && !zoomed ? ` · ${t('visual.fitted')}` : ''}
        {zoomed ? (
          <>
            {' · '}
            <EuiLink onClick={() => setRange(visual.timeRange)} data-test-subj="tocharianAiResetZoom">
              {t('visual.resetZoom')}
            </EuiLink>
          </>
        ) : null}
      </EuiText>
      {native ? (
        <div style={{ marginTop: 4 }}>
          <Boundary fallback={note}>
            <DashboardPanel visual={visual} timeRange={range} events={events} />
          </Boundary>
        </div>
      ) : (
      <div className="tocharianAi__lensBox" style={{ height: 260, marginTop: 4 }}>
        {Embeddable ? (
          <Boundary fallback={note}>
            <Embeddable {...input} style={{ height: '100%' }} withDefaultActions={false} viewMode="view" {...lensEvents} />
          </Boundary>
        ) : (
          note
        )}
      </div>
      )}
      {onSelect ? (
        <EuiText size="xs" color="subdued" style={{ marginTop: 2 }}>
          {t('visual.selectHint')}
        </EuiText>
      ) : null}
      <EuiFlexGroup gutterSize="xs" responsive={false} wrap>
        {!native && lens && (visual.savedObjectId || visual.attributes) ? (
          <EuiFlexItem grow={false}>
            <EuiButtonEmpty size="xs" iconType="lensApp" onClick={openLens}>
              {t('visual.openLens')}
            </EuiButtonEmpty>
          </EuiFlexItem>
        ) : null}
        {visual.dashboard ? (
          <EuiFlexItem grow={false}>
            <EuiButtonEmpty size="xs" iconType={ICONS.open} href={href(core, dashboardLink(visual.dashboard.link, range, visual.query))} target="_blank">
              {t('visual.openDashboard')}
            </EuiButtonEmpty>
          </EuiFlexItem>
        ) : null}
      </EuiFlexGroup>
    </EuiPanel>
  );
};
