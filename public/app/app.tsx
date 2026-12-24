import React, { useCallback, useEffect, useState } from 'react';
import {
  EuiButton,
  EuiButtonIcon,
  EuiFlexGroup,
  EuiFlexItem,
  EuiHorizontalRule,
  EuiListGroup,
  EuiListGroupItem,
  EuiText,
} from '@elastic/eui';
import type { AppMountParameters, CoreStart } from '@kbn/core/public';
import { PLUGIN_NAME, type ConversationSummary } from '../../common';
import { useAvailableHeight } from '../available_height';
import { Api, t } from '../services';
import { Chat } from '../components/chat';
import { CatalogPage } from './catalog';
import { ICONS } from '../icons';

type Route = { page: 'chat'; id?: string } | { page: 'catalog'; dataset?: string };

function parse(pathname: string): Route {
  const m = pathname.match(/^\/c\/([^/]+)/);
  if (m) return { page: 'chat', id: decodeURIComponent(m[1]) };
  const c = pathname.match(/^\/catalog(?:\/(.+))?/);
  if (c) return { page: 'catalog', dataset: c[1] ? decodeURIComponent(c[1]) : undefined };
  return { page: 'chat' };
}

export const App: React.FC<{ core: CoreStart; api: Api; dataViews?: any; history: AppMountParameters['history'] }> = ({ core, api, dataViews, history }) => {
  const [route, setRoute] = useState<Route>(parse(history.location.pathname));
  const [list, setList] = useState<ConversationSummary[]>([]);
  const [chatKey, setChatKey] = useState(0);
  const appRef = useAvailableHeight<HTMLDivElement>();

  useEffect(() => history.listen((loc) => setRoute(parse(loc.pathname))), [history]);
  const loadList = useCallback(() => {
    api
      .conversations()
      .then((r) => setList(r.conversations))
      .catch(() => undefined);
  }, [api]);
  useEffect(() => {
    loadList();
  }, [loadList]);

  useEffect(() => {
    core.chrome.setBreadcrumbs([
      { text: PLUGIN_NAME, href: core.application.getUrlForApp('tocharianAi') },
      ...(route.page === 'catalog' ? [{ text: t('nav.catalog') }] : []),
    ]);
  }, [core, route]);

  const go = (path: string) => history.push(path);

  return (
    <div className="tocharianAi__app" ref={appRef}>
      <nav className="tocharianAi__nav">
        <EuiButton
          fill
          fullWidth
          size="s"
          iconType={ICONS.add}
          onClick={() => {
            go('/');
            setChatKey((k) => k + 1);
          }}
        >
          {t('nav.new')}
        </EuiButton>
        <EuiHorizontalRule margin="s" />
        <EuiText size="xs" color="subdued">
          <strong>{t('nav.history')}</strong>
        </EuiText>
        <div className="tocharianAi__navList">
          {list.length ? (
            <EuiListGroup className="tocharianAi__list" maxWidth={false}>
              {list.map((c) => (
                <EuiFlexGroup key={c.id} gutterSize="none" alignItems="center" responsive={false} className="tocharianAi__navRow">
                  <EuiFlexItem style={{ minWidth: 0 }}>
                    <EuiListGroupItem
                      label={c.title}
                      iconType={c.running ? 'clock' : undefined}
                      title={c.running ? t('nav.running') : undefined}
                      isActive={route.page === 'chat' && route.id === c.id}
                      onClick={() => {
                        go(`/c/${encodeURIComponent(c.id)}`);
                        setChatKey((k) => k + 1);
                      }}
                      wrapText={false}
                    />
                  </EuiFlexItem>
                  <EuiFlexItem grow={false}>
                    <EuiButtonIcon
                      size="xs"
                      iconType="trash"
                      color="text"
                      aria-label="delete"
                      onClick={async () => {
                        await api.deleteConversation(c.id);
                        if (route.page === 'chat' && route.id === c.id) go('/');
                        loadList();
                      }}
                    />
                  </EuiFlexItem>
                </EuiFlexGroup>
              ))}
            </EuiListGroup>
          ) : (
            <EuiText size="xs" color="subdued">
              <p>{t('nav.empty')}</p>
            </EuiText>
          )}
        </div>
        <EuiHorizontalRule margin="s" />
        <EuiListGroup className="tocharianAi__list">
          <EuiListGroupItem iconType="database" label={t('nav.catalog')} isActive={route.page === 'catalog'} onClick={() => go('/catalog')} />
        </EuiListGroup>
      </nav>
      <main className="tocharianAi__content">
        {route.page === 'catalog' ? (
          <CatalogPage api={api} dataViews={dataViews} initialDataset={route.dataset} onOpenConversation={(id) => go(`/c/${encodeURIComponent(id)}`)} />
        ) : (
          <Chat
            key={chatKey}
            api={api}
            core={core}
            conversationId={route.id}
            onConversation={(id, title) => {
              if (route.id !== id) history.replace(`/c/${encodeURIComponent(id)}`);
              // show it at once (the saved object becomes searchable a moment later), then refresh
              setList((l) => (l.some((c) => c.id === id) ? l : [{ id, title, updatedAt: new Date().toISOString(), running: true }, ...l]));
              setTimeout(loadList, 1500);
            }}
            onRunEnd={loadList}
          />
        )}
      </main>
    </div>
  );
};
