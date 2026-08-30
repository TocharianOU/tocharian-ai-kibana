import React from 'react';
import ReactDOM from 'react-dom';
import type { AppMountParameters, CoreSetup, CoreStart, Plugin } from '@kbn/core/public';
import { DEFAULT_APP_CATEGORIES } from '@kbn/core/public';
import { KibanaRenderContextProvider } from '@kbn/react-kibana-context-render';
import { toMountPoint } from '@kbn/react-kibana-mount';
import { EuiButton } from '@elastic/eui';
import { APP_ID, PLUGIN_NAME } from '../common';
import { Api, flyoutBus, RunWatcher, runWatcher, t } from './services';
import { App } from './app/app';
import { SettingsPage } from './management/settings';
import { HeaderButton, onDarkBar } from './integrations/header';
import { setQueryService } from './context';
import { setLens } from './lens';
import { registerChartEventAction } from './chart_events';
import { attachUiAction, registerUiAction } from './compat';
import { registerPanelWatcher, setFieldFormats } from './live_panels';
import { DocProfile, IndexProfileTab, dashboardLiveData, panelData, panelTitle } from './integrations/entries';
import { registerWorkflowStep } from './workflows';
import './index.scss';
import { TOCHARIAN_TILE_URI } from './components/logo';

interface SetupDeps {
  management: any;
  workflowsExtensions?: any;
  indexManagement?: any;
  unifiedDocViewer?: any;
  uiActions: any;
  dataViews: any;
}
interface StartDeps {
  uiActions: any;
  dataViews: any;
  data?: any;
  lens?: any;
}

export class TocharianAiPublicPlugin implements Plugin<void, void, SetupDeps, StartDeps> {
  public setup(core: CoreSetup<StartDeps>, deps: SetupDeps) {
    const api = new Api(core.http);
    const start = core.getStartServices();
    registerWorkflowStep(deps.workflowsExtensions);

    core.application.register({
      id: APP_ID,
      title: PLUGIN_NAME,
      category: DEFAULT_APP_CATEGORIES.kibana,
      icon: TOCHARIAN_TILE_URI,
      order: 8500,
      async mount(params: AppMountParameters) {
        const [coreStart, startDeps] = await start;
        ReactDOM.render(
          <KibanaRenderContextProvider {...coreStart}>
            <App core={coreStart} api={api} dataViews={startDeps.dataViews} history={params.history} />
          </KibanaRenderContextProvider>,
          params.element
        );
        return () => ReactDOM.unmountComponentAtNode(params.element);
      },
    });

    deps.management?.sections?.section?.kibana?.registerApp({
      id: APP_ID,
      title: PLUGIN_NAME,
      order: 90,
      async mount(params: any) {
        const [coreStart] = await start;
        params.setBreadcrumbs([{ text: PLUGIN_NAME }]);
        ReactDOM.render(
          <KibanaRenderContextProvider {...coreStart}>
            <SettingsPage api={api} core={coreStart} />
          </KibanaRenderContextProvider>,
          params.element
        );
        return () => ReactDOM.unmountComponentAtNode(params.element);
      },
    });

    // Index Management → index details → "Tocharian AI" tab
    try {
      deps.indexManagement?.extensionsService?.addIndexDetailsTab({
        id: 'tocharian_ai_profile',
        name: PLUGIN_NAME,
        order: 60,
        renderTabContent: ({ index }: any) => <IndexTabLoader start={start} api={api} indexName={index.name} />,
      });
    } catch (e) {
      // older/newer index management without this extension point
    }

    // Discover document flyout → "Tocharian AI" tab. The registry differs by version: 8.19 and 9.1 take
    // only `component`; 8.17 and 9.0 prefer `render(element, props)` that mounts into the element and
    // returns its unmount; 9.2 and later take only `render(props)` that returns the React element.
    try {
      const docView = (props: any) => <DocProfile api={api} hit={props.hit} dataView={props.dataView} />;
      const render = (target: any, props?: any) => {
        if (!(target instanceof HTMLElement)) return docView(target);
        let gone = false;
        start.then(([coreStart]) => {
          if (gone) return;
          ReactDOM.render(<KibanaRenderContextProvider {...coreStart}>{docView(props)}</KibanaRenderContextProvider>, target);
        });
        return () => {
          gone = true;
          ReactDOM.unmountComponentAtNode(target);
        };
      };
      deps.unifiedDocViewer?.registry?.add({
        id: 'doc_view_tocharian_ai',
        title: PLUGIN_NAME,
        order: 60,
        component: docView,
        render,
      } as any);
    } catch (e) {
      // ignore
    }
  }

  public start(core: CoreStart, deps: StartDeps) {
    const api = new Api(core.http);
    const show = (core.application.capabilities as any)?.tocharianAi?.show;
    if (!show) return;
    setQueryService(deps.data?.query);
    setLens(deps.lens);
    setFieldFormats((deps as any).fieldFormats ?? (deps as any).data?.fieldFormats);
    let currentApp: string | undefined;
    core.application.currentAppId$.subscribe((id) => (currentApp = id));

    // a run that finishes while the user is elsewhere in Kibana: tell them
    runWatcher.set(
      new RunWatcher(api, (conversationId, title) => {
        const toast = core.notifications.toasts.addSuccess(
          {
            title: t('run.finished'),
            text: toMountPoint(
              <>
                <p style={{ marginBottom: 8 }}>{title}</p>
                <EuiButton
                  size="s"
                  onClick={() => {
                    core.notifications.toasts.remove(toast);
                    // elsewhere in Kibana the result opens in the flyout, on the page the user is on
                    if (currentApp && currentApp !== APP_ID) flyoutBus.open({ conversationId });
                    else core.application.navigateToApp(APP_ID, { path: `/c/${encodeURIComponent(conversationId)}` });
                  }}
                >
                  {t('run.open')}
                </EuiButton>
              </>,
              core
            ),
          },
          { toastLifeTimeMs: 30000 }
        );
      })
    );

    core.chrome.navControls.registerRight({
      order: 1010,
      mount: (el: HTMLElement) => {
        ReactDOM.render(
          <KibanaRenderContextProvider {...core}>
            <HeaderButton core={core} api={api} dataViews={deps.dataViews} darkBar={onDarkBar(el)} />
          </KibanaRenderContextProvider>,
          el
        );
        return () => ReactDOM.unmountComponentAtNode(el);
      },
    });

    const ui = deps.uiActions;
    registerPanelWatcher(ui);
    registerChartEventAction(ui);
    try {
      registerUiAction(ui, {
        id: 'DATA_AI_ASK_PANEL',
        type: 'DATA_AI_ASK_PANEL',
        order: 5,
        getIconType: () => 'sparkles',
        getDisplayName: () => t('panel.ask'),
        isCompatible: async ({ embeddable }: any) => Boolean(embeddable),
        execute: async ({ embeddable }: any) => {
          const title = panelTitle(embeddable);
          const live = dashboardLiveData(embeddable);
          flyoutBus.open({
            context: {
              panel: { title, type: embeddable?.type, data: panelData(embeddable) },
              ...(live ? { dashboardLive: live } : {}),
            } as any,
            prompt: title ? `“${title}”` : undefined,
          });
        },
      });
      attachUiAction(ui, 'panelMenu', 'DATA_AI_ASK_PANEL');
    } catch (e) {
      // ignore
    }
    try {
      registerUiAction(ui, {
        id: 'DATA_AI_ASK_CELL',
        type: 'DATA_AI_ASK_CELL',
        order: 1,
        getIconType: () => 'sparkles',
        getDisplayName: () => t('cell.ask'),
        isCompatible: async () => true,
        execute: async (c: any) => {
          const d = c?.data?.[0] ?? c;
          const field = d?.field?.name ?? c?.field?.name;
          const value = d?.value ?? c?.value;
          flyoutBus.open({
            context: { selection: { field, value: Array.isArray(value) ? value.join(', ') : String(value ?? ''), source: 'cell' } },
            prompt: `${field} = ${Array.isArray(value) ? value.join(', ') : value}`,
          });
        },
      });
      attachUiAction(ui, 'discoverCell', 'DATA_AI_ASK_CELL');
    } catch (e) {
      // Discover not available
    }
  }

  public stop() {}
}

const IndexTabLoader: React.FC<{ start: Promise<[CoreStart, StartDeps, unknown]>; api: Api; indexName: string }> = ({ start, api, indexName }) => {
  const [s, setS] = React.useState<[CoreStart, StartDeps] | null>(null);
  React.useEffect(() => {
    start.then(([c, d]) => setS([c, d]));
  }, [start]);
  if (!s) return null;
  return <IndexProfileTab api={api} core={s[0]} dataViews={s[1].dataViews} indexName={indexName} />;
};
