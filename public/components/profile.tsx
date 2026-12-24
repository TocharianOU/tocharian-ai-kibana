import React, { useEffect, useMemo, useState } from 'react';
import {
  EuiBadge,
  EuiBasicTableColumn,
  EuiButton,
  EuiButtonEmpty,
  EuiButtonIcon,
  EuiCallOut,
  EuiFieldText,
  EuiFlexGroup,
  EuiFlexItem,
  EuiIcon,
  EuiInMemoryTable,
  EuiLoadingSpinner,
  EuiPanel,
  EuiSelect,
  EuiSpacer,
  EuiStat,
  EuiSwitch,
  EuiText,
  EuiTextArea,
  EuiTitle,
  EuiToolTip,
} from '@elastic/eui';
import type { Confidence, DatasetProfile, FieldProfile, LicenseState, MaskAction } from '../../common';
import { Api, t } from '../services';
import { NotesSection } from './notes';
import { ICONS } from '../icons';

export const confColor = (c?: Confidence | string) =>
  c === 'confirmed' ? 'success' : c === 'learned' ? 'warning' : c === 'meta' || c === 'ecs' ? 'primary' : 'hollow';
export const confLabel = (c?: Confidence | string) => (c ? t(`conf.${c}` as any) : '');

let licenseCache: Promise<LicenseState> | undefined;

type SensChoice = 'none' | MaskAction;
const ACTION_LABEL: Record<MaskAction, 'mask.pseudonymize' | 'mask.partial' | 'mask.drop'> = {
  pseudonymize: 'mask.pseudonymize',
  partial: 'mask.partial',
  drop: 'mask.drop',
};

const SensitivityCell: React.FC<{ f: FieldProfile; editable: boolean; onSet: (c: SensChoice) => Promise<void> }> = ({ f, editable, onSet }) => {
  const [busy, setBusy] = useState(false);
  const s = f.sensitivity;
  const current: SensChoice = s?.level === 'sensitive' ? s.action : 'none';
  if (editable) {
    return (
      <EuiToolTip content={s ? t(s.source === 'manual' ? 'mask.manual' : 'mask.autoReason', { r: t(`mask.reason.${s.reason ?? 'name'}` as any) }) : undefined}>
        <EuiSelect
          compressed
          isLoading={busy}
          aria-label={t('mask.column')}
          value={current}
          options={[
            { value: 'none', text: t('mask.none') },
            { value: 'pseudonymize', text: t('mask.pseudonymize') },
            { value: 'partial', text: t('mask.partial') },
            { value: 'drop', text: t('mask.drop') },
          ]}
          onChange={async (e) => {
            setBusy(true);
            try {
              await onSet(e.target.value as SensChoice);
            } finally {
              setBusy(false);
            }
          }}
        />
      </EuiToolTip>
    );
  }
  if (!s || s.level !== 'sensitive') return <EuiText size="xs" color="subdued">—</EuiText>;
  return (
    <EuiToolTip content={t(s.source === 'manual' ? 'mask.manual' : 'mask.autoReason', { r: t(`mask.reason.${s.reason ?? 'name'}` as any) })}>
      <EuiBadge color={s.source === 'manual' ? 'accent' : 'warning'} iconType={ICONS.hidden} tabIndex={0}>
        {t(ACTION_LABEL[s.action])}
      </EuiBadge>
    </EuiToolTip>
  );
};

export const ProfileView: React.FC<{
  api: Api;
  dataViews?: any;
  datasetId: string;
  backingIndex?: string;
  onOpenCatalog?: () => void;
  onOpenConversation?: (id: string) => void;
  onNotesChanged?: () => void;
  compact?: boolean;
}> = ({ api, dataViews, datasetId, backingIndex, onOpenCatalog, onOpenConversation, onNotesChanged, compact }) => {
  const [profile, setProfile] = useState<DatasetProfile | undefined>();
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [onlyPending, setOnlyPending] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [descEdit, setDescEdit] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [user, setUser] = useState<string | undefined>();
  const [license, setLicense] = useState<LicenseState | undefined>();
  const [onlySensitive, setOnlySensitive] = useState(false);
  useEffect(() => {
    licenseCache = licenseCache ?? api.license();
    licenseCache.then(setLicense).catch(() => (licenseCache = undefined));
  }, [api]);
  const maskingEditable = canManage && Boolean(license?.features.includes('masking'));
  const showSensitivity = Boolean(license && (license.features.includes('masking') || license.frozen.includes('masking')));

  const setSensitivity = async (f: FieldProfile, c: SensChoice) => {
    const level = c === 'none' ? 'none' : 'sensitive';
    const action: MaskAction = c === 'none' ? f.sensitivity?.action ?? 'pseudonymize' : c;
    await api.setSensitivity(profile!.id, f.field, level, action);
    setProfile((p) =>
      p
        ? {
            ...p,
            fields: p.fields.map((x) =>
              x.field === f.field ? { ...x, masked: level === 'sensitive', topValues: level === 'sensitive' ? undefined : x.topValues, sensitivity: { level, action, source: 'manual' } } : x
            ),
          }
        : p
    );
  };

  const load = async (scan = false, quiet = false) => {
    if (!quiet) setLoading(true);
    setError(null);
    try {
      const r = await api.dataset(datasetId, scan);
      setProfile(r.profile);
      setCanManage(r.canManage);
      setUser(r.user);
    } catch (e: any) {
      setError(e?.body?.message ?? e?.message);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [datasetId]);

  const saveField = async (f: FieldProfile, confirm: boolean) => {
    const meaning = (editing === f.field ? draft : f.meaning ?? '').trim();
    if (!meaning) return;
    const r = await api.setField(profile!.id, f.field, meaning, confirm);
    if (r.syncDataView && dataViews) {
      const n = await api.syncDataViewDescription(dataViews, profile!.pattern, f.field, meaning);
      if (n) setNotice(`${f.field} → ${n} data view(s)`);
    }
    setEditing(null);
    setProfile((p) => (p ? { ...p, fields: p.fields.map((x) => (x.field === f.field ? { ...x, meaning, confidence: r.confidence as Confidence } : x)) } : p));
  };

  const columns: Array<EuiBasicTableColumn<FieldProfile>> = useMemo(
    () => [
      {
        field: 'field',
        name: t('cat.field'),
        width: '24%',
        sortable: true,
        render: (v: string, f) => (
          <span style={{ fontFamily: 'monospace', fontSize: 12, wordBreak: 'break-all' }}>
            {v}
            {f.sensitivity?.level === 'sensitive' || f.masked ? (
              <>
                {' '}
                <EuiIcon type="lock" size="s" color="subdued" aria-label={t('mask.column')} />
              </>
            ) : null}
          </span>
        ),
      },
      {
        field: 'type',
        name: t('cat.typeCol'),
        width: '13%',
        render: (v: string, f) =>
          f.conflictTypes ? (
            <EuiToolTip content={t('cat.conflictTip', { types: f.conflictTypes.join(', ') })}>
              <span className="tocharianAi__conflictType" tabIndex={0}>
                <EuiIcon type="warning" color="warning" size="s" aria-label={t('cat.conflict')} />
                <EuiText size="xs" component="span">
                  {f.conflictTypes.join(' / ')}
                </EuiText>
              </span>
            </EuiToolTip>
          ) : (
            <EuiText size="xs">{v}</EuiText>
          ),
      },
      {
        field: 'meaning',
        name: t('cat.meaning'),
        render: (v: string | undefined, f) =>
          editing === f.field ? (
            <EuiFlexGroup gutterSize="xs" responsive={false}>
              <EuiFlexItem>
                <EuiFieldText compressed value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus />
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiButtonIcon iconType="check" aria-label={t('cat.save')} onClick={() => saveField(f, canManage)} />
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiButtonIcon iconType="cross" aria-label={t('common.close')} onClick={() => setEditing(null)} />
              </EuiFlexItem>
            </EuiFlexGroup>
          ) : (
            <EuiText size="xs">
              {v ?? <span style={{ opacity: 0.6 }}>{t('cat.unknown')}</span>}
              {f.topValues?.length ? (
                <div style={{ opacity: 0.75, marginTop: 2 }}>
                  {t('cat.values')}: {f.topValues.slice(0, 5).map((x) => `"${x}"`).join(', ')}
                </div>
              ) : null}
            </EuiText>
          ),
      },
      ...(showSensitivity
        ? [
            {
              name: t('mask.column'),
              width: maskingEditable ? '150px' : '110px',
              render: (f: FieldProfile) => <SensitivityCell f={f} editable={maskingEditable} onSet={(c) => setSensitivity(f, c)} />,
            } as EuiBasicTableColumn<FieldProfile>,
          ]
        : []),
      {
        field: 'confidence',
        name: t('cat.source'),
        width: '12%',
        render: (c: Confidence, f) => (
          <span>
            <EuiBadge color={confColor(c)}>{confLabel(c)}</EuiBadge>
            {f.firstSeenIndex && !compact ? (
              <EuiText size="xs" color="subdued">
                {t('cat.firstSeen')}: {f.firstSeenIndex.replace(/^.*-(\d{6})$/, '-$1')}
              </EuiText>
            ) : null}
          </span>
        ),
      },
      {
        name: '',
        width: '80px',
        render: (f: FieldProfile) =>
          editing === f.field ? null : (
            <EuiFlexGroup gutterSize="none" responsive={false}>
              <EuiFlexItem grow={false}>
                <EuiButtonIcon
                  iconType="pencil"
                  aria-label={t('cat.edit')}
                  onClick={() => {
                    setEditing(f.field);
                    setDraft(f.meaning ?? '');
                  }}
                />
              </EuiFlexItem>
              {canManage && f.meaning && f.confidence !== 'confirmed' ? (
                <EuiFlexItem grow={false}>
                  <EuiToolTip content={t('cat.confirm')}>
                    <EuiButtonIcon iconType={ICONS.ok} aria-label={t('cat.confirm')} onClick={() => saveField(f, true)} />
                  </EuiToolTip>
                </EuiFlexItem>
              ) : null}
            </EuiFlexGroup>
          ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editing, draft, canManage, profile, showSensitivity, maskingEditable]
  );

  if (loading) return <EuiLoadingSpinner size="l" />;
  if (error) return <EuiCallOut color="danger" size="s" title={error} />;
  if (!profile)
    return (
      <EuiPanel hasBorder paddingSize="m">
        <EuiText size="s">{t('cat.noProfile')}</EuiText>
        <EuiSpacer size="s" />
        <EuiButton size="s" onClick={() => load(true)}>
          {t('cat.generate')}
        </EuiButton>
      </EuiPanel>
    );

  const fields = profile.fields
    .filter((f) => !onlyPending || f.confidence === 'auto' || f.confidence === 'learned')
    .filter((f) => !onlySensitive || f.sensitivity?.level === 'sensitive');
  const sensitiveCount = profile.fields.filter((f) => f.sensitivity?.level === 'sensitive').length;
  const understood = Math.round((profile.confirmedRatio ?? 0) * 100);
  return (
    <div>
      {backingIndex && profile.type === 'data_stream' ? (
        <>
          <EuiCallOut size="s" iconType="help" title={t('cat.dsNote', { ds: profile.id })} />
          <EuiSpacer size="m" />
        </>
      ) : null}
      <EuiFlexGroup gutterSize="m" wrap>
        <EuiFlexItem style={{ minWidth: 220 }}>
          <EuiPanel hasBorder paddingSize="s">
            <EuiText size="xs" color="subdued">
              {t('cat.purpose')}
            </EuiText>
            {descEdit !== null ? (
              <>
                <EuiTextArea compressed rows={2} fullWidth value={descEdit} onChange={(e) => setDescEdit(e.target.value)} />
                <EuiButtonEmpty
                  size="xs"
                  onClick={async () => {
                    await api.setDescription(profile.id, descEdit);
                    setProfile({ ...profile, description: descEdit, descriptionSource: 'confirmed' });
                    setDescEdit(null);
                  }}
                >
                  {t('cat.save')}
                </EuiButtonEmpty>
              </>
            ) : (
              <EuiText size="s">
                <strong>{profile.description || '—'}</strong>{' '}
                {profile.descriptionSource ? <EuiBadge color={confColor(profile.descriptionSource)}>{confLabel(profile.descriptionSource)}</EuiBadge> : null}
                {canManage ? <EuiButtonIcon size="xs" iconType="pencil" aria-label={t('cat.edit')} onClick={() => setDescEdit(profile.description ?? '')} /> : null}
              </EuiText>
            )}
          </EuiPanel>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiPanel hasBorder paddingSize="s">
            <EuiStat titleSize="xs" title={profile.docCount?.toLocaleString() ?? '—'} description={t('cat.colDocs')} />
          </EuiPanel>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiPanel hasBorder paddingSize="s">
            <EuiStat titleSize="xs" title={`${understood}%`} description={t('cat.confirmRate')} />
          </EuiPanel>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiPanel hasBorder paddingSize="s">
            <EuiStat
              titleSize="xxs"
              title={profile.timeRange?.min ? `${profile.timeRange.min.slice(0, 10)} → ${profile.timeRange.max?.slice(0, 10)}` : '—'}
              description={`${t('cat.timeRange')}${profile.timeField ? ` (${profile.timeField})` : ''}`}
            />
          </EuiPanel>
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiSpacer size="m" />
      {profile.conflicts ? (
        <>
          <EuiCallOut size="s" color="warning" iconType="warning" title={t('cat.conflicts', { n: profile.conflicts })} />
          <EuiSpacer size="s" />
        </>
      ) : null}
      {notice ? (
        <>
          <EuiCallOut size="s" color="success" iconType="check" title={notice} />
          <EuiSpacer size="s" />
        </>
      ) : null}
      <EuiFlexGroup alignItems="center" gutterSize="s" responsive={false}>
        <EuiFlexItem>
          <EuiTitle size="xxs">
            <h4>
              {t('cat.fields')} ({profile.fields.length})
            </h4>
          </EuiTitle>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiSwitch compressed label={t('cat.onlyUnconfirmed')} checked={onlyPending} onChange={(e) => setOnlyPending(e.target.checked)} />
        </EuiFlexItem>
        {showSensitivity ? (
          <EuiFlexItem grow={false}>
            <EuiSwitch compressed label={t('mask.onlySensitive', { n: sensitiveCount })} checked={onlySensitive} onChange={(e) => setOnlySensitive(e.target.checked)} />
          </EuiFlexItem>
        ) : null}
        <EuiFlexItem grow={false}>
          <EuiButtonEmpty size="xs" iconType="refresh" onClick={() => load(true)}>
            {t('cat.rescan')}
          </EuiButtonEmpty>
        </EuiFlexItem>
        {onOpenCatalog ? (
          <EuiFlexItem grow={false}>
            <EuiButtonEmpty size="xs" iconType={ICONS.open} onClick={onOpenCatalog}>
              {t('cat.openCatalog')}
            </EuiButtonEmpty>
          </EuiFlexItem>
        ) : null}
      </EuiFlexGroup>
      <EuiInMemoryTable
        items={fields}
        columns={columns}
        search={{ box: { incremental: true, placeholder: t('cat.field') } }}
        pagination={{ initialPageSize: compact ? 15 : 25, pageSizeOptions: [15, 25, 50, 100] }}
        sorting
        tableLayout="fixed"
        compressed
      />
      <EuiSpacer size="l" />
      <NotesSection
        api={api}
        notes={profile.notes.filter((n) => n.dataset === profile.id)}
        dataset={profile.id}
        canManage={canManage}
        currentUser={user}
        headingSize="xxs"
        onOpenConversation={onOpenConversation}
        onChanged={() => {
          load(false, true);
          onNotesChanged?.();
        }}
      />
    </div>
  );
};
