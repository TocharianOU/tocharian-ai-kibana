import React, { useState } from 'react';
import {
  EuiBadge,
  EuiBasicTable,
  EuiBasicTableColumn,
  EuiButton,
  EuiButtonEmpty,
  EuiButtonIcon,
  EuiCallOut,
  EuiComboBox,
  EuiFlexGroup,
  EuiFlexItem,
  EuiFormRow,
  EuiLink,
  EuiPanel,
  EuiSelect,
  EuiSpacer,
  EuiText,
  EuiTextArea,
  EuiTitle,
  EuiToolTip,
} from '@elastic/eui';
import type { Note } from '../../common';
import { Api, t } from '../services';
import { ICONS } from '../icons';

type Visibility = 'global' | 'space' | 'personal';

const visibilityLabel = (scope: string) =>
  scope === 'global' ? t('note.visGlobal') : scope.startsWith('space:') ? t('note.visSpace', { space: scope.slice(6) }) : t('note.visPersonal');

const day = (iso?: string) => (iso ? iso.slice(0, 10) : '');

/**
 * Knowledge that people (or a conversation) added about the data. Used on the catalog page (all notes)
 * and in a dataset profile (notes for that dataset; new notes are attached to it).
 */
export const NotesSection: React.FC<{
  api: Api;
  notes: Note[];
  canManage: boolean;
  onChanged: () => void;
  /** dataset ids offered in the "applies to" picker (catalog page) */
  datasets?: string[];
  /** profile view: notes belong to this dataset, no picker */
  dataset?: string;
  currentUser?: string;
  onOpenConversation?: (id: string) => void;
  headingSize?: 's' | 'xxs';
}> = ({ api, notes, canManage, onChanged, datasets, dataset, currentUser, onOpenConversation, headingSize = 's' }) => {
  const [text, setText] = useState('');
  const [target, setTarget] = useState<string | undefined>(undefined);
  const [visibility, setVisibility] = useState<Visibility>('global');
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onChanged();
    } catch (e: any) {
      setError(e?.body?.message ?? e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };

  const add = () =>
    run(async () => {
      if (!text.trim()) return;
      await api.addNote(text.trim(), visibility, dataset ?? target);
      setText('');
    });

  const pending = notes.filter((n) => n.confidence !== 'confirmed');

  const columns: Array<EuiBasicTableColumn<Note>> = [
    {
      field: 'text',
      name: t('note.colText'),
      render: (v: string, n: Note) =>
        editing === n.id ? (
          <div style={{ width: '100%' }}>
            <EuiTextArea compressed fullWidth rows={2} value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus />
            <EuiFlexGroup gutterSize="xs" responsive={false}>
              <EuiFlexItem grow={false}>
                <EuiButtonEmpty size="xs" iconType="check" isDisabled={!draft.trim()} onClick={() => run(async () => { await api.updateNote(n.id, draft.trim()); setEditing(null); })}>
                  {t('cat.save')}
                </EuiButtonEmpty>
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiButtonEmpty size="xs" color="text" onClick={() => setEditing(null)}>
                  {t('note.cancel')}
                </EuiButtonEmpty>
              </EuiFlexItem>
            </EuiFlexGroup>
          </div>
        ) : (
          <div>
            <EuiText size="s">{v}</EuiText>
            {dataset ? null : (
              <EuiText size="xs" color="subdued">
                {t('note.appliesTo')}: {n.dataset ? <code>{n.dataset}</code> : t('note.allDatasets')}
              </EuiText>
            )}
          </div>
        ),
    },
    {
      field: 'scope',
      name: t('note.colVisibility'),
      width: '14%',
      render: (scope: string) => <EuiText size="xs">{visibilityLabel(scope)}</EuiText>,
    },
    {
      field: 'confidence',
      name: t('note.colStatus'),
      width: '12%',
      render: (c: string) =>
        c === 'confirmed' ? (
          <EuiBadge color="success">{t('note.confirmed')}</EuiBadge>
        ) : (
          <EuiToolTip content={t('note.pendingTip')}>
            <EuiBadge color="warning" tabIndex={0}>
              {t('note.pending')}
            </EuiBadge>
          </EuiToolTip>
        ),
    },
    {
      name: t('note.colSource'),
      width: '20%',
      render: (n: Note) => (
        <div>
          <EuiText size="xs">
            {n.sessionId ? (
              onOpenConversation && n.createdBy === currentUser ? (
                <EuiLink onClick={() => onOpenConversation(n.sessionId!)}>{t('note.fromChat')}</EuiLink>
              ) : (
                t('note.fromChat')
              )
            ) : (
              t('note.manual')
            )}
          </EuiText>
          <EuiText size="xs" color="subdued">
            {[n.createdBy, day(n.createdAt)].filter(Boolean).join(' · ')}
          </EuiText>
        </div>
      ),
    },
    {
      name: '',
      width: '96px',
      align: 'right',
      render: (n: Note) =>
        editing === n.id ? null : (
          <EuiFlexGroup gutterSize="none" justifyContent="flexEnd" responsive={false}>
            {canManage && n.confidence !== 'confirmed' ? (
              <EuiFlexItem grow={false}>
                <EuiToolTip content={t('note.confirm')}>
                  <EuiButtonIcon iconType={ICONS.ok} color="success" aria-label={t('note.confirm')} isDisabled={busy} onClick={() => run(() => api.confirmNote(n.id))} />
                </EuiToolTip>
              </EuiFlexItem>
            ) : null}
            {canManage ? (
              <EuiFlexItem grow={false}>
                <EuiToolTip content={t('cat.edit')}>
                  <EuiButtonIcon
                    iconType="pencil"
                    aria-label={t('cat.edit')}
                    onClick={() => {
                      setEditing(n.id);
                      setDraft(n.text);
                    }}
                  />
                </EuiToolTip>
              </EuiFlexItem>
            ) : null}
            {canManage || n.createdBy === currentUser ? (
              <EuiFlexItem grow={false}>
                <EuiToolTip content={t('cat.delete')}>
                  <EuiButtonIcon iconType="trash" color="danger" aria-label={t('cat.delete')} isDisabled={busy} onClick={() => run(() => api.deleteNote(n.id))} />
                </EuiToolTip>
              </EuiFlexItem>
            ) : null}
          </EuiFlexGroup>
        ),
    },
  ];

  const datasetOptions = (datasets ?? []).map((d) => ({ label: d }));

  return (
    <div className="tocharianAi__notes">
      <EuiTitle size={headingSize}>
        <h3>
          {t('note.title')} ({notes.length})
        </h3>
      </EuiTitle>
      <EuiText size="s" color="subdued">
        <p>{dataset ? t('note.leadDataset') : t('note.lead')}</p>
      </EuiText>
      <EuiSpacer size="s" />
      {canManage && pending.length ? (
        <>
          <EuiCallOut size="s" color="warning" iconType="clock" title={t('note.pendingCount', { n: pending.length })} />
          <EuiSpacer size="s" />
        </>
      ) : null}
      {error ? (
        <>
          <EuiCallOut size="s" color="danger" iconType="error" title={error} />
          <EuiSpacer size="s" />
        </>
      ) : null}
      <EuiBasicTable items={notes} columns={columns} tableLayout="fixed" noItemsMessage={t('note.empty')} compressed />
      <EuiSpacer size="m" />
      <EuiPanel hasBorder paddingSize="m" color="subdued">
        <EuiTitle size="xxs">
          <h4>{t('note.addTitle')}</h4>
        </EuiTitle>
        <EuiSpacer size="s" />
        <EuiFormRow label={t('note.colText')} fullWidth helpText={t('note.textHelp')}>
          <EuiTextArea compressed fullWidth rows={2} value={text} placeholder={t('note.placeholder')} onChange={(e) => setText(e.target.value)} maxLength={500} />
        </EuiFormRow>
        <EuiFlexGroup gutterSize="m" alignItems="flexEnd" wrap>
          {dataset ? null : (
            <EuiFlexItem style={{ minWidth: 240 }}>
              <EuiFormRow label={t('note.appliesTo')} fullWidth>
                <EuiComboBox
                  compressed
                  fullWidth
                  singleSelection={{ asPlainText: true }}
                  placeholder={t('note.allDatasets')}
                  options={datasetOptions}
                  selectedOptions={target ? [{ label: target }] : []}
                  onChange={(sel) => setTarget(sel[0]?.label)}
                  isClearable
                />
              </EuiFormRow>
            </EuiFlexItem>
          )}
          <EuiFlexItem grow={false} style={{ minWidth: 180 }}>
            <EuiFormRow label={t('note.colVisibility')}>
              <EuiSelect
                compressed
                value={visibility}
                onChange={(e) => setVisibility(e.target.value as Visibility)}
                options={[
                  { value: 'global', text: t('note.visGlobal') },
                  { value: 'space', text: t('note.visSpaceCurrent') },
                  { value: 'personal', text: t('note.visPersonal') },
                ]}
              />
            </EuiFormRow>
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <EuiButton size="s" fill iconType={ICONS.add} onClick={add} isLoading={busy} isDisabled={!text.trim()}>
              {t('note.add')}
            </EuiButton>
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer size="xs" />
        <EuiText size="xs" color="subdued">
          {visibility === 'personal' ? t('note.addHelpPersonal') : canManage ? t('note.addHelpManager') : t('note.addHelpUser')}
        </EuiText>
      </EuiPanel>
    </div>
  );
};
