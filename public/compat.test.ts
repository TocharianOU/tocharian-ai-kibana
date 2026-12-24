/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */
import { ICON_CHOICES, attachUiAction, interceptTriggers, onlyPanel, pickIcons, registerHeaderButton, registerUiAction, singlePanelOptions } from './compat';

const freeze = (o: any): any => {
  if (o && typeof o === 'object') Object.values(o).forEach(freeze);
  return Object.freeze(o);
};
const timeRange = { from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' };

describe('registerHeaderButton', () => {
  const mount = () => () => {};
  it('uses navControls up to 9.5', () => {
    const chrome = { navControls: { registerRight: jest.fn() }, controls: { aiButton: { register: jest.fn() } } };
    registerHeaderButton(chrome, mount);
    expect(chrome.navControls.registerRight).toHaveBeenCalledWith({ order: 1010, mount });
    expect(chrome.controls.aiButton.register).not.toHaveBeenCalled();
  });
  it('uses controls.aiButton from 9.6', () => {
    const chrome = { controls: { aiButton: { register: jest.fn() } } };
    registerHeaderButton(chrome, mount);
    expect(chrome.controls.aiButton.register).toHaveBeenCalledWith({ content: mount });
  });
});

describe('pickIcons', () => {
  it('keeps the old names where they exist (up to 9.5)', () => {
    const icons = pickIcons(Object.values(ICON_CHOICES).flat());
    expect(icons.add).toBe('plusInCircle');
    expect(icons.open).toBe('popout');
  });
  it('takes the new names when the old ones are gone (9.6)', () => {
    const icons = pickIcons(['plusCircle', 'external', 'copy', 'eyeSlash', 'checkCircleFill', 'errorFill', 'export', 'chevronSingleRight', 'comment']);
    expect(icons).toEqual({ add: 'plusCircle', open: 'external', copy: 'copy', hidden: 'eyeSlash', ok: 'checkCircleFill', failed: 'errorFill', download: 'export', go: 'chevronSingleRight', conversation: 'comment' });
  });
  it('falls back to the newest name', () => {
    expect(pickIcons([]).add).toBe('plusCircle');
  });
});

describe('registerUiAction', () => {
  const def = { id: 'A', execute: async () => {} };
  it('uses registerAction where it exists', () => {
    const ui = { registerAction: jest.fn(), registerActionAsync: jest.fn() };
    registerUiAction(ui, def);
    expect(ui.registerAction).toHaveBeenCalledWith(def);
    expect(ui.registerActionAsync).not.toHaveBeenCalled();
  });
  it('uses registerActionAsync where it is the only one (9.5)', async () => {
    const ui = { registerActionAsync: jest.fn() };
    registerUiAction(ui, def);
    expect(ui.registerActionAsync).toHaveBeenCalledWith('A', expect.any(Function));
    expect(await ui.registerActionAsync.mock.calls[0][1]()).toBe(def);
  });
});

/** a Kibana with these triggers; `contracts` (id → exec) up to 9.3, none from 9.4 */
const uiWith = (ids: string[], contracts?: Record<string, jest.Mock>) => {
  const triggers = new Map(ids.map((id) => [id, contracts ? { id, exec: contracts[id] } : { id }]));
  return {
    getTrigger: (id: string): any => {
      if (!triggers.has(id)) throw new Error('no such trigger');
      return triggers.get(id);
    },
    attachAction: jest.fn(),
    executeTriggerActions: jest.fn(),
  };
};

describe('attachUiAction', () => {
  it('uses the id this Kibana has', () => {
    const old = uiWith(['CONTEXT_MENU_TRIGGER']);
    expect(attachUiAction(old, 'panelMenu', 'A')).toBe(true);
    expect(old.attachAction.mock.calls).toEqual([['CONTEXT_MENU_TRIGGER', 'A']]);
    const now = uiWith(['on_open_panel_menu']);
    expect(attachUiAction(now, 'panelMenu', 'A')).toBe(true);
    expect(now.attachAction.mock.calls).toEqual([['on_open_panel_menu', 'A']]);
  });
  it('tells when the trigger does not exist', () => {
    const ui = uiWith([]);
    expect(attachUiAction(ui, 'panelMenu', 'A')).toBe(false);
    expect(ui.attachAction).not.toHaveBeenCalled();
  });
});

describe('interceptTriggers', () => {
  const take = jest.fn((_name: string, c: any) => Boolean(c.ours));
  beforeEach(() => take.mockClear());
  it('up to 9.3: takes over the trigger contract, others still run', async () => {
    const exec = jest.fn();
    const ui = uiWith(['FILTER_TRIGGER'], { FILTER_TRIGGER: exec });
    interceptTriggers(ui, ['rowClick', 'applyFilter'], take);
    await ui.getTrigger('FILTER_TRIGGER').exec({ ours: true });
    expect(take).toHaveBeenCalledWith('applyFilter', { ours: true });
    expect(exec).not.toHaveBeenCalled();
    await ui.getTrigger('FILTER_TRIGGER').exec({ ours: false }, true);
    expect(exec).toHaveBeenCalledWith({ ours: false }, true);
  });
  it('from 9.4: takes over executeTriggerActions for the given triggers only', async () => {
    const ui = uiWith(['on_click_value', 'OTHER']);
    const execute = ui.executeTriggerActions;
    interceptTriggers(ui, ['valueClick'], take);
    await ui.executeTriggerActions('on_click_value', { ours: true });
    expect(take).toHaveBeenCalledWith('valueClick', { ours: true });
    expect(execute).not.toHaveBeenCalled();
    await ui.executeTriggerActions('OTHER', { ours: true });
    await ui.executeTriggerActions('on_click_value', { ours: false }, true);
    expect(execute.mock.calls).toEqual([['OTHER', { ours: true }], ['on_click_value', { ours: false }, true]]);
  });
});

describe('onlyPanel', () => {
  it('map of panels (up to 9.0)', () => {
    const panels = freeze({
      a: { type: 'lens', gridData: { x: 5, y: 9, w: 10, h: 4, i: 'a' }, explicitInput: { id: 'a' } },
      b: { type: 'map', gridData: { x: 0, y: 0, w: 48, h: 60, i: 'b' }, explicitInput: { id: 'b' } },
    });
    expect(onlyPanel(panels, 'a')).toEqual({ found: true, panels: { a: { type: 'lens', gridData: { x: 0, y: 0, w: 48, h: 10, i: 'a' }, explicitInput: { id: 'a' } } } });
    expect(onlyPanel(panels, 'b').panels.b).toMatchObject({ gridData: { h: 20 }, explicitInput: { id: 'b', disableTriggers: true } });
    expect(onlyPanel(panels, 'gone')).toEqual({ found: false, panels: {} });
    expect(onlyPanel(undefined, 'a')).toEqual({ found: false, panels: {} });
  });
  it.each([
    ['8.19 / 9.1', { panelIndex: 'a', gridData: { x: 1, y: 1, w: 2, h: 12, i: 'a' } }, 'gridData'],
    ['9.2 / 9.3', { uid: 'a', grid: { x: 1, y: 1, w: 2, h: 12 } }, 'grid'],
    ['9.4 on', { id: 'a', grid: { x: 1, y: 1, w: 2, h: 12 } }, 'grid'],
  ])('list of panels, also inside a section (%s)', (_v, panel, key) => {
    const other = { ...panel, panelIndex: 'x', uid: 'x', id: 'x' };
    for (const panels of [[other, panel], [other, { title: 'Section', collapsed: true, panels: [panel] }]]) {
      const r = onlyPanel(freeze(panels), 'a');
      expect(r.found).toBe(true);
      expect(r.panels).toHaveLength(1);
      expect(r.panels[0][key]).toMatchObject({ x: 0, y: 0, w: 48, h: 12 });
      expect(r.panels[0].panels).toBeUndefined();
    }
    expect(onlyPanel([other], 'a')).toEqual({ found: false, panels: [] });
    expect(onlyPanel([panel], undefined)).toEqual({ found: false, panels: [] });
  });
});

describe('singlePanelOptions', () => {
  const view = () => ({ panelId: 'a', timeRange, query: { query: 'x: 1', language: 'kuery' }, filters: [{ meta: {} }] });
  it('up to 9.2: replaces the input of the fresh result, not its content', () => {
    const dashboardInput = freeze({ title: 'T', panels: [{ uid: 'a', grid: { h: 12 } }, { uid: 'b', grid: { h: 12 } }] });
    const result: any = { dashboardInput };
    const found = jest.fn();
    const o = singlePanelOptions(view, found);
    expect(o.validateLoadedSavedObject(result)).toBe('valid');
    expect(found).toHaveBeenCalledWith(true);
    expect(result.dashboardInput.title).toBe('T');
    expect(result.dashboardInput.panels.map((p: any) => p.uid)).toEqual(['a']);
    expect(dashboardInput.panels).toHaveLength(2);
    expect(o.getInitialInput()).toMatchObject({ timeRange, query: { query: 'x: 1' }, filters: [{ meta: {} }] });
    expect(o.getInitialInput()).not.toHaveProperty('panels');
    const api = { setQuery: jest.fn(), setFilters: jest.fn() };
    o.applyView(api);
    expect(api.setQuery).not.toHaveBeenCalled();
  });
  it('from 9.3: leaves the cached result alone and overrides the state', () => {
    const result = freeze({ data: { panels: [{ id: 'a', grid: { h: 12 } }, { id: 'b', grid: { h: 12 } }] } });
    const found = jest.fn();
    const o = singlePanelOptions(view, found);
    expect(o.validateLoadedSavedObject(result)).toBe('valid');
    expect(found).toHaveBeenCalledWith(true);
    const input: any = o.getInitialInput();
    expect(input).toMatchObject({ time_range: timeRange, refresh_interval: { pause: true } });
    expect(input.panels.map((p: any) => p.id)).toEqual(['a']);
    expect(input).not.toHaveProperty('query');
    expect(input).not.toHaveProperty('timeRange');
    const api = { setQuery: jest.fn(), setFilters: jest.fn() };
    o.applyView(api);
    expect(api.setQuery).toHaveBeenCalledWith({ query: 'x: 1', language: 'kuery' });
    expect(api.setFilters).toHaveBeenCalledWith([{ meta: {} }]);
  });
  it('tells when the panel is gone, and then shows no other panel', () => {
    const found = jest.fn();
    const o = singlePanelOptions(() => ({ panelId: 'gone', timeRange }), found);
    o.validateLoadedSavedObject({ data: { panels: [{ id: 'a', grid: { h: 12 } }] } });
    expect(found).toHaveBeenCalledWith(false);
    expect((o.getInitialInput() as any).panels).toEqual([]);
  });
});
