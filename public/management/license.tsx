import React, { useEffect, useRef, useState } from 'react';
import {
  EuiBadge,
  EuiButton,
  EuiButtonEmpty,
  EuiCallOut,
  EuiDescriptionList,
  EuiFilePicker,
  EuiFlexGroup,
  EuiFlexItem,
  EuiHorizontalRule,
  EuiLink,
  EuiPanel,
  EuiSpacer,
  EuiText,
  EuiTextArea,
  EuiTitle,
} from '@elastic/eui';
import type { CoreStart } from '@kbn/core/public';
import { TRIAL_DAYS, type Feature, type LicenseState } from '../../common';
import { Api, t } from '../services';
import { ICONS } from '../icons';

export const FEATURE_KEY: Record<Feature, 'lic.fMasking' | 'lic.fRw' | 'lic.fDashboards'> = {
  masking: 'lic.fMasking',
  rw: 'lic.fRw',
  dashboards: 'lic.fDashboards',
};

export const LICENSE_ANCHOR = 'tocharian-ai-license';

export function goToLicense() {
  document.getElementById(LICENSE_ANCHOR)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** Shown next to an enterprise feature that is not licensed: what it needs and where to get it. */
export const LockedNote: React.FC<{ feature: Feature; license: LicenseState }> = ({ feature, license }) => (
  <EuiText size="xs" color="subdued">
    <EuiBadge iconType="lock" onClick={goToLicense} onClickAriaLabel={t('lic.goTo')}>
      {t('lic.needed')}
    </EuiBadge>{' '}
    {t('lic.locked', { feature: t(FEATURE_KEY[feature]) })}{' '}
    {license.trialAvailable ? t('lic.lockedTrial', { n: TRIAL_DAYS }) : t('lic.lockedBuy')}{' '}
    <EuiLink onClick={goToLicense}>{t('lic.goTo')}</EuiLink>
  </EuiText>
);

/** One line at the top of the settings page when the license needs attention. */
export const LicenseBanner: React.FC<{ license: LicenseState }> = ({ license: l }) => {
  let color: 'primary' | 'warning' | 'danger' | undefined;
  let title = '';
  if (l.trial && l.status === 'active') {
    color = (l.daysLeft ?? 0) <= 7 ? 'warning' : 'primary';
    title = t('lic.bannerTrial', { n: l.daysLeft ?? 0 });
  } else if (l.status === 'grace') {
    color = 'warning';
    title = t('lic.graceCallout', { n: l.graceDaysLeft ?? 0 });
  } else if (l.status === 'expired') {
    color = 'danger';
    title = l.trial ? t('lic.trialEndedCallout') : t('lic.expiredCallout');
  } else if (l.status === 'invalid') {
    color = 'danger';
    title = t('lic.invalidHelp');
  } else if (l.status === 'active' && l.daysLeft !== undefined && l.daysLeft <= 14) {
    color = 'warning';
    title = `${t('lic.title')}: ${t('lic.daysLeft', { n: l.daysLeft })}`;
  }
  if (!color) return null;
  return (
    <>
      <EuiCallOut size="s" color={color} iconType={color === 'primary' ? 'clock' : 'warning'} title={title}>
        <EuiLink onClick={goToLicense}>{t('lic.goTo')}</EuiLink>
      </EuiCallOut>
      <EuiSpacer />
    </>
  );
};

export function statusBadge(st: LicenseState) {
  if (st.trial && st.status === 'active') return <EuiBadge color="primary">{t('lic.status.trial')}</EuiBadge>;
  const color = st.status === 'active' ? 'success' : st.status === 'grace' ? 'warning' : st.status === 'none' ? 'hollow' : 'danger';
  return <EuiBadge color={color}>{t(`lic.status.${st.status}` as any)}</EuiBadge>;
}

export const LicensePanel: React.FC<{ api: Api; license: LicenseState; canManage: boolean; onChange: (l: LicenseState) => void; children?: React.ReactNode }> = ({
  api,
  license,
  canManage,
  onChange,
  children,
}) => {
  const [paste, setPaste] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pickerRef = useRef<any>(null);

  const install = async (text: string) => {
    setBusy(true);
    setError(null);
    try {
      const st = await api.installLicense(JSON.parse(text));
      onChange(st);
      setPaste(null);
      pickerRef.current?.removeFiles?.();
    } catch (e: any) {
      setError(e?.body?.message ?? (e instanceof SyntaxError ? t('lic.notJson') : e?.message));
    } finally {
      setBusy(false);
    }
  };

  const startTrial = async () => {
    if (!window.confirm(t('lic.trialConfirm', { n: TRIAL_DAYS }))) return;
    setBusy(true);
    setError(null);
    try {
      onChange(await api.startTrial());
    } catch (e: any) {
      setError(e?.body?.message ?? e?.message);
    } finally {
      setBusy(false);
    }
  };

  const exportReport = async () => {
    const r = await api.usageReport();
    const blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `tocharian-ai-usage-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const exp = license.expiresAt ? new Date(license.expiresAt).toLocaleDateString() : t('lic.noExpiry');
  return (
    <EuiPanel hasBorder id={LICENSE_ANCHOR}>
      <EuiFlexGroup alignItems="center" gutterSize="s" responsive={false}>
        <EuiFlexItem grow={false}>
          <EuiTitle size="s">
            <h2>{t('lic.title')}</h2>
          </EuiTitle>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>{statusBadge(license)}</EuiFlexItem>
      </EuiFlexGroup>
      <EuiSpacer size="s" />
      {license.status === 'none' || license.status === 'invalid' ? (
        <EuiText size="s" color="subdued">
          <p>{license.status === 'invalid' ? t('lic.invalidHelp') : t('lic.noneHelp')}</p>
        </EuiText>
      ) : (
        <>
          <EuiDescriptionList
            compressed
            type="column"
            columnWidths={[1, 3]}
            listItems={[
              { title: t('lic.issuedTo'), description: license.issuedTo ?? '-' },
              { title: t('lic.type'), description: t(`lic.type.${license.type}` as any) },
              {
                title: t('lic.expires'),
                description:
                  license.status === 'grace'
                    ? `${exp} · ${t('lic.graceLeft', { n: license.graceDaysLeft ?? 0 })}`
                    : license.daysLeft !== undefined && license.status === 'active'
                    ? `${exp} · ${t('lic.daysLeft', { n: license.daysLeft })}`
                    : exp,
              },
              ...(license.seats ? [{ title: t('lic.seats'), description: String(license.seats) }] : []),
              {
                title: t('lic.features'),
                description: (
                  <EuiFlexGroup gutterSize="xs" wrap responsive={false}>
                    {(license.features.length ? license.features : license.frozen).map((f) => (
                      <EuiFlexItem grow={false} key={f}>
                        <EuiBadge color={license.features.includes(f) ? 'hollow' : 'default'}>
                          {t(FEATURE_KEY[f])}
                          {license.frozen.includes(f) ? ` · ${t('lic.frozen')}` : ''}
                        </EuiBadge>
                      </EuiFlexItem>
                    ))}
                  </EuiFlexGroup>
                ),
              },
              ...(license.trial ? [] : [{ title: t('lic.id'), description: <code>{license.licenseId}</code> }]),
            ]}
          />
          {license.status === 'grace' ? (
            <>
              <EuiSpacer size="s" />
              <EuiCallOut size="s" color="warning" iconType="clock" title={t('lic.graceCallout', { n: license.graceDaysLeft ?? 0 })} />
            </>
          ) : license.status === 'expired' ? (
            <>
              <EuiSpacer size="s" />
              <EuiCallOut size="s" color="danger" iconType="lock" title={license.trial ? t('lic.trialEndedCallout') : t('lic.expiredCallout')} />
            </>
          ) : null}
        </>
      )}
      {error ? (
        <>
          <EuiSpacer size="s" />
          <EuiCallOut size="s" color="danger" iconType="error" title={error} />
        </>
      ) : null}
      {canManage && license.trialAvailable ? (
        <>
          <EuiSpacer size="m" />
          <EuiCallOut size="s" color="primary" iconType="starEmpty" title={t('lic.trialTitle', { n: TRIAL_DAYS })}>
            <p>{t('lic.trialHelp', { n: TRIAL_DAYS })}</p>
            <EuiButton size="s" fill onClick={startTrial} isLoading={busy}>
              {t('lic.trialStart', { n: TRIAL_DAYS })}
            </EuiButton>
          </EuiCallOut>
        </>
      ) : null}
      {canManage ? (
        <>
          <EuiSpacer size="m" />
          {paste !== null ? (
            <>
              <EuiTextArea fullWidth rows={5} placeholder='{"licenseId": … "signature": "…"}' value={paste} onChange={(e) => setPaste(e.target.value)} />
              <EuiSpacer size="s" />
              <EuiFlexGroup gutterSize="s" responsive={false}>
                <EuiFlexItem grow={false}>
                  <EuiButton size="s" fill isLoading={busy} isDisabled={!paste.trim()} onClick={() => install(paste)}>
                    {t('lic.install')}
                  </EuiButton>
                </EuiFlexItem>
                <EuiFlexItem grow={false}>
                  <EuiButtonEmpty size="s" onClick={() => setPaste(null)}>
                    {t('write.cancel')}
                  </EuiButtonEmpty>
                </EuiFlexItem>
              </EuiFlexGroup>
            </>
          ) : (
            <EuiFlexGroup gutterSize="s" alignItems="center" responsive={false} wrap>
              <EuiFlexItem grow={false} style={{ minWidth: 260 }}>
                <EuiFilePicker
                  ref={pickerRef}
                  compressed
                  display="default"
                  accept=".json,application/json"
                  initialPromptText={t('lic.upload')}
                  isLoading={busy}
                  onChange={async (files) => {
                    const f = files?.[0];
                    if (f) await install(await f.text());
                  }}
                />
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiButtonEmpty size="s" iconType={ICONS.copy} onClick={() => setPaste('')}>
                  {t('lic.paste')}
                </EuiButtonEmpty>
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiButtonEmpty size="s" iconType={ICONS.download} onClick={exportReport}>
                  {t('lic.report')}
                </EuiButtonEmpty>
              </EuiFlexItem>
              {license.status !== 'none' && !license.trial ? (
                <EuiFlexItem grow={false}>
                  <EuiButtonEmpty
                    size="s"
                    color="danger"
                    iconType="trash"
                    onClick={async () => {
                      if (!window.confirm(t('lic.removeConfirm'))) return;
                      onChange(await api.removeLicense());
                    }}
                  >
                    {t('lic.remove')}
                  </EuiButtonEmpty>
                </EuiFlexItem>
              ) : null}
            </EuiFlexGroup>
          )}
          <EuiSpacer size="xs" />
          <EuiText size="xs" color="subdued">
            {t('lic.offline')}
          </EuiText>
        </>
      ) : null}
      {children ? (
        <>
          <EuiHorizontalRule margin="m" />
          {children}
        </>
      ) : null}
    </EuiPanel>
  );
};

export const DashboardsPanel: React.FC<{ api: Api; core: CoreStart; licensed: boolean; canManage: boolean; auditOn: boolean }> = ({ api, core, licensed, canManage, auditOn }) => {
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
        {!licensed ? (
          <EuiFlexItem grow={false}>
            <EuiBadge iconType="lock" onClick={goToLicense} onClickAriaLabel={t('lic.goTo')}>
              {t('lic.needed')}
            </EuiBadge>
          </EuiFlexItem>
        ) : null}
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
        {canManage && licensed ? (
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
