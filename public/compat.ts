/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * What differs between the Kibana versions the plugin supports (8.17 to 9.6), in one place. One
 * code base is built for every version: differences are detected from what Kibana offers, never
 * from a version number. No Kibana imports here, so all of it is unit tested (compat.test.ts).
 */

// ---------------------------------------------------------------- header and icons

/**
 * The button in the header: `navControls.registerRight` up to 9.5; from 9.6 only
 * `controls.aiButton.register`, which takes the same mount function.
 */
export function registerHeaderButton(chrome: any, mount: (el: HTMLElement) => () => void): void {
  if (typeof chrome.navControls?.registerRight === 'function') chrome.navControls.registerRight({ order: 1010, mount });
  else chrome.controls.aiButton.register({ content: mount });
}

/**
 * Icons that were renamed: EUI 114 (9.4) added the new names beside the old ones, EUI 123 (9.6)
 * dropped the old ones. A name EUI does not know draws an empty icon without an error, so the
 * first name this Kibana's EUI knows is used; the old name first keeps older versions unchanged.
 */
export const ICON_CHOICES = {
  add: ['plusInCircle', 'plusCircle'],
  open: ['popout', 'external'],
  copy: ['copyClipboard', 'copy'],
  hidden: ['eyeClosed', 'eyeSlash'],
  ok: ['checkInCircleFilled', 'checkCircleFill'],
  failed: ['errorFilled', 'errorFill'],
  download: ['exportAction', 'export'],
  go: ['arrowRight', 'chevronSingleRight'],
  conversation: ['discuss', 'comment'],
} as const;
export type IconName = keyof typeof ICON_CHOICES;

/** Each icon's name in an EUI that knows the names in `known` (EUI's `ICON_TYPES`). */
export function pickIcons(known: readonly string[]): Record<IconName, string> {
  const has = new Set(known);
  const out = {} as Record<IconName, string>;
  for (const [name, choices] of Object.entries(ICON_CHOICES) as Array<[IconName, readonly string[]]>) {
    out[name] = choices.find((c) => has.has(c)) ?? choices[choices.length - 1];
  }
  return out;
}

// ---------------------------------------------------------------- UI actions

/** `registerAction` up to 9.4; only `registerActionAsync` from 9.5. */
export function registerUiAction(ui: any, definition: { id: string; [key: string]: any }): void {
  if (typeof ui.registerAction === 'function') ui.registerAction(definition);
  else ui.registerActionAsync(definition.id, async () => definition);
}

/** The triggers the plugin uses, with the ids they have up to 9.3 and from 9.4. */
export const TRIGGERS = {
  valueClick: ['VALUE_CLICK_TRIGGER', 'on_click_value'],
  multiValueClick: ['MULTI_VALUE_CLICK_TRIGGER'],
  selectRange: ['SELECT_RANGE_TRIGGER', 'on_select_range'],
  rowClick: ['ROW_CLICK_TRIGGER', 'on_click_row'],
  applyFilter: ['FILTER_TRIGGER', 'on_apply_filter'],
  panelMenu: ['CONTEXT_MENU_TRIGGER', 'on_open_panel_menu'],
  panelNotification: ['PANEL_NOTIFICATION_TRIGGER'], // gone in 9.6
  panelBadge: ['PANEL_BADGE_TRIGGER'],
  discoverCell: ['DISCOVER_CELL_ACTIONS_TRIGGER_ID'],
} as const;
export type TriggerName = keyof typeof TRIGGERS;

/** The trigger's ids this Kibana has, with what getTrigger returns for them. */
function known(ui: any, name: TriggerName): Array<{ id: string; trigger: any }> {
  const out: Array<{ id: string; trigger: any }> = [];
  for (const id of TRIGGERS[name]) {
    try {
      const trigger = ui.getTrigger(id);
      if (trigger) out.push({ id, trigger });
    } catch {
      // not in this Kibana
    }
  }
  return out;
}

/** Attaches a registered action to a trigger; false when this Kibana does not have the trigger. */
export function attachUiAction(ui: any, name: TriggerName, actionId: string): boolean {
  const ids = known(ui, name);
  for (const { id } of ids) ui.attachAction(id, actionId);
  return ids.length > 0;
}

/**
 * Takes over the given triggers when `take` returns true for the context. Up to 9.3 a trigger is
 * run through its own contract (`getTrigger(id).exec`); from 9.4 through `executeTriggerActions`.
 */
export function interceptTriggers(ui: any, names: TriggerName[], take: (name: TriggerName, context: any) => boolean): void {
  const viaService = new Map<string, TriggerName>();
  for (const name of names) {
    for (const { id, trigger } of known(ui, name)) {
      if (typeof trigger.exec === 'function') {
        const exec = trigger.exec;
        trigger.exec = async (context: any, ...rest: any[]) => (take(name, context) ? undefined : exec.call(trigger, context, ...rest));
      } else {
        viaService.set(id, name);
      }
    }
  }
  if (viaService.size && typeof ui.executeTriggerActions === 'function') {
    const execute = ui.executeTriggerActions;
    ui.executeTriggerActions = async (id: string, context: any, ...rest: any[]) => {
      const name = viaService.get(id);
      return name && take(name, context) ? undefined : execute.call(ui, id, context, ...rest);
    };
  }
}

// ---------------------------------------------------------------- dashboards

const GRID_COLUMNS = 48;

const panelIdOf = (p: any): string => String(p?.id ?? p?.uid ?? p?.panelIndex ?? '');

const fullWidth = (grid: any) => ({ ...grid, x: 0, y: 0, w: GRID_COLUMNS, h: Math.min(Math.max(Number(grid?.h) || 15, 10), 20) });

/**
 * A dashboard's panels with only the asked one left, full width (empty when it is not there).
 * Up to 9.0 the panels are a map (`gridData`, `explicitInput`); then a list with sections, whose
 * panels are named by `panelIndex` (8.19, 9.1), `uid` (9.2, 9.3) or `id` (9.4 on). The input is
 * not changed.
 */
export function onlyPanel(panels: any, id: string | undefined): { panels: any; found: boolean } {
  if (Array.isArray(panels)) {
    const all = panels.flatMap((p) => (Array.isArray(p?.panels) ? p.panels : [p]));
    const p = id ? all.find((x) => panelIdOf(x) === id) : undefined;
    if (!p) return { panels: [], found: false };
    const grid = p.grid ? { grid: fullWidth(p.grid) } : { gridData: fullWidth(p.gridData) };
    return { panels: [{ ...p, ...grid }], found: true };
  }
  const p = id ? panels?.[id] : undefined;
  if (!p) return { panels: {}, found: false };
  // only Lens and the classic visualizations report clicks to the card; the others must not act
  const input = p.type === 'lens' || p.type === 'visualization' ? {} : { disableTriggers: true };
  return { panels: { [id!]: { ...p, gridData: fullWidth(p.gridData), explicitInput: { ...p.explicitInput, ...input } } }, found: true };
}

interface PanelView {
  panelId?: string;
  timeRange: { from: string; to: string };
  query?: any;
  filters?: any[];
}

/**
 * Creation options for Kibana's dashboard renderer that load the real dashboard but keep one
 * panel. Kibana calls validateLoadedSavedObject with the loaded dashboard and getInitialInput
 * right after it, before any panel exists: the other panels are never created and never query.
 */
export function singlePanelOptions(view: () => PanelView, onFound: (found: boolean) => void) {
  let loaded: { panels: any } | undefined;
  return {
    validateLoadedSavedObject: (result: any) => {
      loaded = undefined;
      if (result?.dashboardInput) {
        // up to 9.2: the result is made for this call, so its input can be replaced (an override
        // of the panels would be treated as unsaved edits, or transformed a second time)
        const only = onlyPanel(result.dashboardInput.panels, view().panelId);
        result.dashboardInput = { ...result.dashboardInput, panels: only.panels };
        onFound(only.found);
      } else if (result?.data) {
        // from 9.3: the result is shared with Kibana's dashboard cache and must not be changed
        const only = onlyPanel(result.data.panels ?? [], view().panelId);
        loaded = { panels: only.panels };
        onFound(only.found);
      }
      return 'valid' as const;
    },
    getInitialInput: () => {
      const { timeRange, query, filters } = view();
      const refresh = { pause: true, value: 0 };
      // from 9.3 the state has other names; query and filters (another format from 9.4) are then
      // set on the dashboard API, see applyView
      if (loaded) return { viewMode: 'view', time_range: timeRange, refresh_interval: refresh, ...loaded };
      return { viewMode: 'view', timeRange, refreshInterval: refresh, ...(query ? { query } : {}), ...(filters ? { filters } : {}) };
    },
    /** to be called with the dashboard API as soon as there is one */
    applyView: (api: any) => {
      if (!loaded) return;
      const { query, filters } = view();
      if (query) api.setQuery?.(query);
      if (filters) api.setFilters?.(filters);
    },
  };
}
