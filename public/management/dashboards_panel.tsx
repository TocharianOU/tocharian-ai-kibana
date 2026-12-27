import React, { useEffect, useState } from 'react';
import { EuiButton, EuiButtonEmpty, EuiCallOut, EuiFlexGroup, EuiFlexItem, EuiPanel, EuiSpacer, EuiText, EuiTitle } from '@elastic/eui';
import type { CoreStart } from '@kbn/core/public';
import { Api, t } from '../services';
import { ICONS } from '../icons';

export const DashboardsPanel: React.FC<{ api: Api; core: CoreStart; canManage: boolean; auditOn: boolean }> = ({ api, core, canManage, auditOn }) => {
  const [state, setState] = useState<{ installed: boolean; audit: string; usage: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.dashboards().then(setState).catch(() => setState(null));
  }, [api]);
  const install = async () => {
    setBusy(true);
    setError(null);
    try {
      setState(await api.installDashboards());
    } catch (e: any) {
      setError(e?.body?.message ?? e?.message);
    } finally {
      setBusy(false);
    }
  };
  // the server's links already carry the space ("/s/<space>/app/…"): add only the server base path
  const href = (p: string) => (/^\/s\//.test(p) ? `${core.http.basePath.serverBasePath}${p}` : core.http.basePath.prepend(p));
  return (
    <EuiPanel hasBorder>
      <EuiFlexGroup alignItems="center" gutterSize="s" responsive={false}>
        <EuiFlexItem grow={false}>
          <EuiTitle size="s">
            <h2>{t('dash.title')}</h2>
          </EuiTitle>
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiSpacer size="s" />
      <EuiText size="s" color="subdued">
        <p>{t('dash.help')}</p>
      </EuiText>
      {!auditOn ? (
        <>
          <EuiCallOut size="s" color="warning" iconType="warning" title={t('dash.auditOff')} />
          <EuiSpacer size="s" />
        </>
      ) : null}
      {error ? (
        <>
          <EuiCallOut size="s" color="danger" iconType="error" title={error} />
          <EuiSpacer size="s" />
        </>
      ) : null}
      <EuiFlexGroup gutterSize="s" alignItems="center" responsive={false} wrap>
        {canManage ? (
          <EuiFlexItem grow={false}>
            <EuiButton size="s" iconType="dashboardApp" onClick={install} isLoading={busy}>
              {state?.installed ? t('dash.update') : t('dash.install')}
            </EuiButton>
          </EuiFlexItem>
        ) : null}
        {state?.installed ? (
          <>
            <EuiFlexItem grow={false}>
              <EuiButtonEmpty size="s" iconType={ICONS.open} href={href(state.audit)} target="_blank">
                {t('dash.openAudit')}
              </EuiButtonEmpty>
            </EuiFlexItem>
            <EuiFlexItem grow={false}>
              <EuiButtonEmpty size="s" iconType={ICONS.open} href={href(state.usage)} target="_blank">
                {t('dash.openUsage')}
              </EuiButtonEmpty>
            </EuiFlexItem>
          </>
        ) : null}
      </EuiFlexGroup>
    </EuiPanel>
  );
};
