import React, { useEffect, useState } from 'react';
import {
  EuiBadge,
  EuiButton,
  EuiButtonEmpty,
  EuiCallOut,
  EuiCheckboxGroup,
  EuiComboBox,
  EuiDescribedFormGroup,
  EuiFieldNumber,
  EuiFlexGroup,
  EuiFlexItem,
  EuiForm,
  EuiFormRow,
  EuiLoadingSpinner,
  EuiPanel,
  EuiSelect,
  EuiSpacer,
  EuiSwitch,
  EuiText,
  EuiTitle,
} from '@elastic/eui';
import type { CoreStart } from '@kbn/core/public';
import { CHANGE_AREAS, type ChangeArea, type LicenseState, type TocharianAiSettings, type SettingsResponse } from '../../common';
import { DashboardsPanel, LicenseBanner, LicensePanel, LockedNote } from './license';
import { ModelsSection } from './models';
import { Api, t } from '../services';

export const SettingsPage: React.FC<{ api: Api; core: CoreStart }> = ({ api, core }) => {
  const [data, setData] = useState<SettingsResponse | null>(null);
  const [form, setForm] = useState<TocharianAiSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    const r = await api.config();
    setData(r);
    setForm(r.settings);
  };
  useEffect(() => {
    load().catch((e) => setError(e?.body?.message ?? e?.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!saved) return;
    const h = setTimeout(() => setSaved(false), 3000);
    return () => clearTimeout(h);
  }, [saved]);

  if (!data || !form) return error ? <EuiCallOut color="danger" title={error} /> : <EuiLoadingSpinner size="xl" />;
  const ro = !data.canManage;
  const set = <K extends keyof TocharianAiSettings>(k: K, v: TocharianAiSettings[K]) => {
    setSaved(false);
    // functional update: several calls in one handler (add / remove a model) must all apply
    setForm((f) => (f ? { ...f, [k]: v } : f));
  };
  const dirty = JSON.stringify(form) !== JSON.stringify(data.settings);

  const save = async (): Promise<boolean> => {
    setSaving(true);
    setError(null);
    try {
      const r = await api.saveConfig(form as any);
      setData({ ...data, settings: r.settings, secret: r.secret, secrets: r.secrets, choices: r.choices });
      setForm(r.settings);
      setSaved(true);
      return true;
    } catch (e: any) {
      setError(e?.body?.message ?? e?.message);
      return false;
    } finally {
      setSaving(false);
    }
  };
  const lic = data.license;
  const setLicense = (l: LicenseState) => setData({ ...data, license: l });
  const has = (f: 'masking' | 'rw' | 'dashboards') => lic.features.includes(f);
  const maskingFrozen = lic.frozen.includes('masking');
  return (
    <div style={{ maxWidth: 1000 }}>
      <EuiTitle size="l">
        <h1>{t('set.title')}</h1>
      </EuiTitle>
      <EuiSpacer size="m" />
      {ro ? (
        <>
          <EuiCallOut size="s" iconType="lock" title={t('set.readOnlyUser')} />
          <EuiSpacer />
        </>
      ) : null}
      {error ? (
        <>
          <EuiCallOut size="s" color="danger" iconType="error" title={error} />
          <EuiSpacer />
        </>
      ) : null}
      <LicenseBanner license={lic} />
      <EuiPanel hasBorder>
        <EuiForm component="form" onSubmit={(e) => e.preventDefault()}>
          <EuiDescribedFormGroup title={<h3>{t('set.models')}</h3>} description={<p>{t('set.modelsHelp')}</p>}>
            <ModelsSection
              api={api}
              form={form}
              ro={ro}
              saved={data.settings}
              secrets={data.secrets ?? {}}
              encryptionKeyConfigured={data.status.encryptionKeyConfigured}
              set={set}
              saveFirst={async () => (dirty ? save() : true)}
              onSecrets={(secrets) => setData((d) => (d ? { ...d, secrets } : d))}
              onError={setError}
            />
          </EuiDescribedFormGroup>

          <EuiDescribedFormGroup title={<h3>{t('set.write')}</h3>} description={<p>{t('set.allowRwHelp')}</p>}>
            <EuiFormRow>
              <EuiSwitch disabled={ro} label={t('set.allowRw')} checked={form.allowReadWrite} onChange={(e) => set('allowReadWrite', e.target.checked)} />
            </EuiFormRow>
            <ReadWriteControls core={core} form={form} set={set} disabled={ro || !has('rw') || !form.allowReadWrite} />
            {!ro && !has('rw') && ((form.readWriteRoles ?? []).length > 0 || (form.readWriteChanges ?? CHANGE_AREAS).length < CHANGE_AREAS.length) ? (
              <EuiFormRow helpText={t('set.rwLiftHelp')}>
                <EuiButtonEmpty
                  size="s"
                  iconType="lockOpen"
                  onClick={() => {
                    set('readWriteRoles', []);
                    set('readWriteChanges', [...CHANGE_AREAS]);
                  }}
                >
                  {t('set.rwLift')}
                </EuiButtonEmpty>
              </EuiFormRow>
            ) : null}
            {!has('rw') ? <LockedNote feature="rw" license={lic} /> : null}
          </EuiDescribedFormGroup>

          <EuiDescribedFormGroup
            title={<h3>{t('set.masking')}</h3>}
            description={
              <p>
                {t('set.maskingHelp')}
                {maskingFrozen ? <> <EuiBadge color="warning">{t('lic.frozen')}</EuiBadge></> : null}
              </p>
            }
          >
            <EuiFormRow helpText={t('set.maskingEnabledHelp')}>
              <EuiSwitch disabled={ro || !has('masking')} label={t('set.maskingEnabled')} checked={form.maskingEnabled} onChange={(e) => set('maskingEnabled', e.target.checked)} />
            </EuiFormRow>
            <EuiFormRow helpText={t('set.contentScanHelp')}>
              <EuiSwitch
                disabled={ro || !has('masking') || !form.maskingEnabled}
                label={t('set.contentScan')}
                checked={form.maskingContentScan}
                onChange={(e) => set('maskingContentScan', e.target.checked)}
              />
            </EuiFormRow>
            {!has('masking') && !maskingFrozen ? <LockedNote feature="masking" license={lic} /> : null}
          </EuiDescribedFormGroup>

          <EuiDescribedFormGroup title={<h3>{t('set.limits')}</h3>} description={<p />}>
            <EuiFormRow label={t('set.timeout')}>
              <EuiFieldNumber disabled={ro} min={5} max={600} value={form.timeoutSec} onChange={(e) => set('timeoutSec', Number(e.target.value))} />
            </EuiFormRow>
            <EuiFormRow label={t('set.maxRows')}>
              <EuiFieldNumber disabled={ro} min={10} max={10000} value={form.maxRows} onChange={(e) => set('maxRows', Number(e.target.value))} />
            </EuiFormRow>
            <EuiFormRow label={t('set.maxDays')}>
              <EuiFieldNumber disabled={ro} min={1} max={3650} value={form.maxTimeRangeDays} onChange={(e) => set('maxTimeRangeDays', Number(e.target.value))} />
            </EuiFormRow>
            <EuiFormRow label={t('set.egress')}>
              <EuiText size="s" color="subdued">
                <p>{t('set.egressHelp')}</p>
              </EuiText>
            </EuiFormRow>
          </EuiDescribedFormGroup>

          <EuiDescribedFormGroup title={<h3>{t('set.sync')}</h3>} description={<p />}>
            <EuiFormRow helpText={t('set.syncDvHelp')}>
              <EuiSwitch disabled={ro} label={t('set.syncDv')} checked={form.syncDataViewDescriptions} onChange={(e) => set('syncDataViewDescriptions', e.target.checked)} />
            </EuiFormRow>
            <EuiFormRow helpText={t('set.syncMetaHelp')}>
              <EuiSwitch disabled={ro} label={t('set.syncMeta')} checked={form.syncMappingMeta} onChange={(e) => set('syncMappingMeta', e.target.checked)} />
            </EuiFormRow>
          </EuiDescribedFormGroup>

          <EuiDescribedFormGroup title={<h3>{t('set.audit')}</h3>} description={<p>{t('set.auditLogHelp')}</p>}>
            <EuiFormRow helpText={t('set.auditDsHelp')}>
              <EuiSwitch disabled={ro} label={t('set.auditDs')} checked={form.auditToDataStream} onChange={(e) => set('auditToDataStream', e.target.checked)} />
            </EuiFormRow>
            <EuiFormRow label={t('set.question')}>
              <EuiSelect
                disabled={ro}
                value={form.questionLogging}
                options={[
                  { value: 'full', text: t('set.qFull') },
                  { value: 'hash', text: t('set.qHash') },
                  { value: 'none', text: t('set.qNone') },
                ]}
                onChange={(e) => set('questionLogging', e.target.value as any)}
              />
            </EuiFormRow>
            <EuiFormRow label={t('set.retention')}>
              <EuiFieldNumber disabled={ro} min={0} max={3650} value={form.retentionDays} onChange={(e) => set('retentionDays', Number(e.target.value))} />
            </EuiFormRow>
          </EuiDescribedFormGroup>

        </EuiForm>
      </EuiPanel>
      {!ro && (dirty || saved) ? (
        <div style={{ position: 'sticky', bottom: 0, zIndex: 10, paddingTop: 8 }}>
          <EuiPanel hasShadow paddingSize="s" color={dirty ? 'warning' : 'success'}>
            <EuiFlexGroup gutterSize="s" alignItems="center" responsive={false}>
              <EuiFlexItem>
                <EuiText size="s">{dirty ? t('set.unsaved') : t('set.saved')}</EuiText>
              </EuiFlexItem>
              {dirty ? (
                <>
                  <EuiFlexItem grow={false}>
                    <EuiButtonEmpty size="s" onClick={() => setForm(data.settings)} isDisabled={saving}>
                      {t('set.discard')}
                    </EuiButtonEmpty>
                  </EuiFlexItem>
                  <EuiFlexItem grow={false}>
                    <EuiButton size="s" fill onClick={save} isLoading={saving}>
                      {t('set.save')}
                    </EuiButton>
                  </EuiFlexItem>
                </>
              ) : null}
            </EuiFlexGroup>
          </EuiPanel>
        </div>
      ) : null}
      <EuiSpacer />
      <DashboardsPanel api={api} core={core} licensed={has('dashboards')} canManage={!ro} auditOn={form.auditToDataStream} />
      <EuiSpacer />
      <LicensePanel api={api} license={lic} canManage={!ro} onChange={setLicense}>
        <EuiForm component="div">
          <EuiDescribedFormGroup title={<h3>{t('set.status')}</h3>} description={<p />} fullWidth>
            <EuiFormRow label={t('set.encKey')}>
              <EuiBadge color={data.status.encryptionKeyConfigured ? 'success' : 'danger'}>
                {data.status.encryptionKeyConfigured ? t('set.encKeyOk') : t('set.encKeyMissing')}
              </EuiBadge>
            </EuiFormRow>
            <EuiFormRow label={t('set.storage')} helpText={data.status.serviceKeyConfigured ? t('set.storageKey') : t('set.storageKibana')}>
              <EuiText size="s">
                <div>
                  <code>{data.status.profileIndex}</code>
                </div>
                <div>
                  <code>{data.status.auditDataStream}</code>
                </div>
              </EuiText>
            </EuiFormRow>
            <EuiFormRow label={t('set.version')}>
              <EuiText size="s">
                Tocharian AI {data.status.pluginVersion} · Elasticsearch {data.status.esVersion}
              </EuiText>
            </EuiFormRow>
          </EuiDescribedFormGroup>
        </EuiForm>
      </LicensePanel>
    </div>
  );
};

const AREA_LABEL: Record<ChangeArea, 'set.rwDocuments' | 'set.rwDashboards' | 'set.rwCases' | 'set.rwAlerts' | 'set.rwRules'> = {
  documents: 'set.rwDocuments',
  dashboards: 'set.rwDashboards',
  cases: 'set.rwCases',
  alerts: 'set.rwAlerts',
  rules: 'set.rwRules',
};

/** Licensed: the roles that may use read-write mode and what it may change. */
const ReadWriteControls: React.FC<{
  core: CoreStart;
  form: TocharianAiSettings;
  set: <K extends keyof TocharianAiSettings>(k: K, v: TocharianAiSettings[K]) => void;
  disabled: boolean;
}> = ({ core, form, set, disabled }) => {
  const [known, setKnown] = useState<string[]>([]);
  useEffect(() => {
    // role names to pick from; reading them needs the manage_security privilege, otherwise type them
    core.http
      .get<Array<{ name: string }>>('/api/security/role')
      .then((r) => setKnown((Array.isArray(r) ? r : []).map((x) => x.name).sort()))
      .catch(() => setKnown([]));
  }, [core]);
  const roles = form.readWriteRoles ?? [];
  const changes = form.readWriteChanges ?? CHANGE_AREAS;
  return (
    <>
      <EuiFormRow label={t('set.rwRoles')} helpText={t('set.rwRolesHelp')}>
        <EuiComboBox
          data-test-subj="tocharianAiRwRoles"
          isDisabled={disabled}
          placeholder={t('set.rwRolesAll')}
          options={known.map((label) => ({ label }))}
          selectedOptions={roles.map((label) => ({ label }))}
          onChange={(o) => set('readWriteRoles', o.map((x) => x.label))}
          onCreateOption={(v) => {
            const r = v.trim();
            if (r && !roles.includes(r)) set('readWriteRoles', [...roles, r]);
          }}
        />
      </EuiFormRow>
      <EuiFormRow label={t('set.rwChanges')} helpText={t('set.rwChangesHelp')}>
        <EuiCheckboxGroup
          data-test-subj="tocharianAiRwChanges"
          disabled={disabled}
          options={CHANGE_AREAS.map((id) => ({ id: `tocharianAiRw-${id}`, label: t(AREA_LABEL[id]) }))}
          idToSelectedMap={Object.fromEntries(CHANGE_AREAS.map((id) => [`tocharianAiRw-${id}`, changes.includes(id)]))}
          onChange={(id) => {
            const a = id.replace('tocharianAiRw-', '') as ChangeArea;
            set('readWriteChanges', CHANGE_AREAS.filter((x) => (x === a ? !changes.includes(x) : changes.includes(x))));
          }}
        />
      </EuiFormRow>
    </>
  );
};
