import React, { useEffect, useRef, useState } from 'react';
import {
  EuiFlyout,
  EuiFlyoutBody,
  EuiFlyoutHeader,
  EuiFlexGroup,
  EuiFlexItem,
  EuiIcon,
  EuiTitle,
  EuiToolTip,
  EuiButtonEmpty,
  EuiThemeProvider,
} from '@elastic/eui';
import type { CoreStart } from '@kbn/core/public';
import { PLUGIN_NAME, type PageContext } from '../../common';
import { Api, flyoutBus, t } from '../services';
import { mergeContext, readPageContext } from '../context';
import { Chat } from '../components/chat';
import { TocharianMark } from '../components/logo';
import { ConversationPicker } from '../components/conversation_picker';
import { ICONS } from '../icons';

/**
 * True when the element sits on a dark header bar. Kibana's classic layout draws its top bar dark in
 * both light and dark mode, while the solution layout follows the theme; the button is mounted with
 * the page's theme, so it is told which bar it is on.
 */
export function onDarkBar(el: HTMLElement): boolean {
  const bar = el.closest('.euiHeader') as HTMLElement | null;
  if (!bar) return false;
  if (/dark/i.test(bar.className)) return true;
  const m = getComputedStyle(bar).backgroundColor.match(/\d+(\.\d+)?/g);
  if (!m || m.length < 3 || (m.length > 3 && Number(m[3]) === 0)) return false;
  const [r, g, b] = m.slice(0, 3).map(Number);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
}

export const HeaderButton: React.FC<{ core: CoreStart; api: Api; dataViews?: any; darkBar?: boolean }> = ({ core, api, dataViews, darkBar }) => {
  const [open, setOpen] = useState(false);
  const [ctx, setCtx] = useState<PageContext | undefined>();
  const [prompt, setPrompt] = useState<string | undefined>();
  const [convId, setConvId] = useState<string | undefined>();
  const [session, setSession] = useState(0);
  const appId = useRef<string | undefined>();
  // context passed explicitly by an entry point (panel, cell, document tab) wins over what the page shows
  const explicit = useRef<PageContext | undefined>();

  useEffect(() => {
    const sub = core.application.currentAppId$.subscribe((id) => (appId.current = id));
    return () => sub.unsubscribe();
  }, [core]);

  useEffect(
    () =>
      flyoutBus.subscribe(async (r) => {
        explicit.current = r.context;
        const base = mergeContext(await readPageContext(core, dataViews, appId.current), r.context);
        setCtx(base);
        setPrompt(r.prompt);
        setConvId(r.conversationId);
        setSession((s) => s + 1);
        setOpen(true);
      }),
    [core, dataViews]
  );

  const toggle = async () => {
    if (open) {
      setOpen(false);
      return;
    }
    if (appId.current === 'tocharianAi') return;
    explicit.current = undefined;
    setCtx(await readPageContext(core, dataViews, appId.current));
    setPrompt(undefined);
    // opens empty; the latest conversations are one click away (and in the Conversations menu)
    setConvId(undefined);
    setSession((s) => s + 1);
    setOpen(true);
  };

  return (
    <>
      <BarTheme dark={darkBar}>
        <EuiToolTip content={t('header.tooltip')} position="bottom">
          <EuiButtonEmpty
            size="s"
            color={darkBar ? 'text' : 'primary'}
            iconType={TocharianMark}
            onClick={toggle}
            isSelected={open}
            aria-pressed={open}
            aria-label={t('header.button')}
            className="tocharianAi__headerButton"
            data-test-subj="tocharianAiHeaderButton"
          >
            <span className="tocharianAi__headerLabel">{t('header.button')}</span>
          </EuiButtonEmpty>
        </EuiToolTip>
      </BarTheme>
      {open ? (
        <EuiFlyout size="m" ownFocus={false} onClose={() => setOpen(false)} paddingSize="m" className="tocharianAi__flyout" maxWidth={720}>
          <EuiFlyoutHeader hasBorder>
            {/* leave room for the flyout's own close button in the top-right corner */}
            <EuiFlexGroup alignItems="center" responsive={false} gutterSize="s" style={{ paddingRight: 28 }}>
              <EuiFlexItem grow={false}>
                <EuiIcon type={TocharianMark} size="l" />
              </EuiFlexItem>
              <EuiFlexItem>
                <EuiTitle size="s">
                  <h2>{PLUGIN_NAME}</h2>
                </EuiTitle>
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <ConversationPicker
                  api={api}
                  current={convId}
                  onSelect={(id) => {
                    setConvId(id);
                    setPrompt(undefined);
                    setSession((s) => s + 1);
                  }}
                />
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiButtonEmpty
                  size="xs"
                  iconType={ICONS.add}
                  onClick={() => {
                    setConvId(undefined);
                    setPrompt(undefined);
                    setSession((s) => s + 1);
                  }}
                >
                  {t('nav.new')}
                </EuiButtonEmpty>
              </EuiFlexItem>
            </EuiFlexGroup>
          </EuiFlyoutHeader>
          <EuiFlyoutBody className="tocharianAi__flyoutBody">
            <Chat
              key={session}
              api={api}
              core={core}
              compact
              context={ctx}
              conversationId={convId}
              initialPrompt={prompt}
              refreshContext={async () => {
                const page = await readPageContext(core, dataViews, appId.current);
                return mergeContext(page, explicit.current);
              }}
              onConversation={(id) => setConvId(id)}
              onSelectConversation={(id) => {
                setConvId(id);
                setPrompt(undefined);
                setSession((s) => s + 1);
              }}
              onOpenFull={(id) => {
                setOpen(false);
                core.application.navigateToApp('tocharianAi', { path: id ? `/c/${encodeURIComponent(id)}` : '/' });
              }}
            />
          </EuiFlyoutBody>
        </EuiFlyout>
      ) : null}
    </>
  );
};

/** The button takes the dark theme on a dark bar, so the mark and name stay readable; the flyout keeps the page theme. */
const BarTheme: React.FC<{ dark?: boolean; children: React.ReactNode }> = ({ dark, children }) =>
  dark ? <EuiThemeProvider colorMode="dark">{children}</EuiThemeProvider> : <>{children}</>;
