/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Clicks and brushes on the charts of answers become selections in the chat, never Kibana filters
 * or time changes. Kibana sends them through the click / range triggers; for a chart of one of our
 * cards (a temporary chart, or a panel of a dashboard rendered in a card) the trigger is taken over
 * here and handed to the card: no action menu, nothing applied. An action compatible with our
 * charts only is registered too, because Lens makes points clickable only when some action is
 * compatible (for ES|QL charts Kibana's own filter action is not); it is never shown.
 */
import { attachUiAction, interceptTriggers, registerUiAction, type TriggerName } from './compat';

export interface ChartEvents {
  onBrushEnd?: (data: any) => void;
  onFilter?: (data: any) => void;
}

const charts = new Map<string, () => ChartEvents | undefined>();
const dashboards = new WeakMap<object, () => ChartEvents | undefined>();

export const chartEvents = {
  addChart: (id: string, get: () => ChartEvents | undefined) => charts.set(id, get),
  removeChart: (id: string, get?: () => ChartEvents | undefined) => {
    if (!get || charts.get(id) === get) charts.delete(id);
  },
  // panels may get a copy of the dashboard API as their parent (8.18 to 9.3): the copy shares its subjects
  addDashboard: (api: object, get: () => ChartEvents | undefined) => {
    dashboards.set(api, get);
    const children = (api as any).children$;
    if (children) dashboards.set(children, get);
  },
};

function handlerOf(e: any): (() => ChartEvents | undefined) | undefined {
  if (!e) return undefined;
  const own = charts.get(String(e.id ?? e.uuid ?? ''));
  if (own) return own;
  for (const p of [e.parent, e.parentApi]) for (const key of [p, p?.children$]) if (key && typeof key === 'object' && dashboards.has(key)) return dashboards.get(key);
  return undefined;
}

const SELECTING: Partial<Record<TriggerName, keyof ChartEvents>> = {
  selectRange: 'onBrushEnd',
  valueClick: 'onFilter',
  multiValueClick: 'onFilter',
};
/** filters some charts apply directly (e.g. TSVB) and the row menu of tables: dropped for our charts */
const DROPPED: TriggerName[] = ['applyFilter', 'rowClick'];

export function registerChartEventAction(ui: any) {
  try {
    registerUiAction(ui, {
      id: 'TOCHARIAN_AI_CHART_SELECT',
      type: 'TOCHARIAN_AI_CHART_SELECT',
      order: 1,
      getDisplayName: () => 'Add to question',
      getIconType: () => 'sparkles',
      isCompatible: async ({ embeddable }: any) => Boolean(handlerOf(embeddable)),
      execute: async () => {},
    });
    const selecting = Object.keys(SELECTING) as TriggerName[];
    for (const trigger of selecting) attachUiAction(ui, trigger, 'TOCHARIAN_AI_CHART_SELECT');
    interceptTriggers(ui, [...selecting, ...DROPPED], (trigger, ctx) => {
      const get = handlerOf(ctx?.embeddable);
      if (!get) return false;
      const key = SELECTING[trigger];
      if (key) get()?.[key]?.(ctx?.data);
      return true;
    });
  } catch {
    // ignore
  }
}
