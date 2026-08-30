import React, { useEffect, useState } from 'react';
import {
  EuiBadge,
  EuiBasicTableColumn,
  EuiButton,
  EuiButtonEmpty,
  EuiCallOut,
  EuiFlexGroup,
  EuiFlexItem,
  EuiFlyout,
  EuiFlyoutBody,
  EuiFlyoutHeader,
  EuiInMemoryTable,
  EuiSpacer,
  EuiText,
  EuiTitle,
} from '@elastic/eui';
import type { DatasetSummary, Note } from '../../common';
import { Api, t } from '../services';
import { ProfileView } from '../components/profile';
import { NotesSection } from '../components/notes';

export const CatalogPage: React.FC<{ api: Api; dataViews?: any; initialDataset?: string; onOpenConversation?: (id: string) => void }> = ({
  api,
  dataViews,
  initialDataset,
  onOpenConversation,
}) => {
  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(initialDataset ?? null);
  const [msg, setMsg] = useState<string | null>(null);
  const [user, setUser] = useState<string | undefined>();

  const load = async (refresh = false) => {
    setLoading(true);
    try {
      const r = await api.catalog(refresh);
      setDatasets(r.datasets);
      setNotes(r.notes);
      setCanManage(r.canManage);
      setUser(r.user);
      setError(null);
    } catch (e: any) {
      setError(e?.body?.message ?? e?.message);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => setOpen(initialDataset ?? null), [initialDataset]);

  const columns: Array<EuiBasicTableColumn<DatasetSummary>> = [
    {
      field: 'id',
      name: t('cat.colDataset'),
      sortable: true,
      width: '28%',
      render: (id: string) => (
        <EuiButtonEmpty size="xs" flush="left" onClick={() => setOpen(id)} style={{ fontFamily: 'monospace' }}>
          {id}
        </EuiButtonEmpty>
      ),
    },
    {
      field: 'type',
      name: t('cat.colType'),
      width: '12%',
      sortable: true,
      render: (v: string, d) => (
        <EuiText size="xs">
          {v === 'data_stream' ? 'data stream' : v === 'index_group' ? `index group (${d.members})` : 'index'}
        </EuiText>
      ),
    },
    { field: 'description', name: t('cat.colDesc'), render: (v?: string) => <EuiText size="xs">{v || '—'}</EuiText> },
    {
      field: 'docCount',
      name: t('cat.colDocs'),
      width: '10%',
      sortable: true,
      align: 'right',
      render: (v?: number) => (v === undefined ? '—' : v.toLocaleString()),
    },
    {
      field: 'confirmedRatio',
      name: t('cat.colConfirmed'),
      width: '11%',
      sortable: true,
      render: (v?: number, d?: DatasetSummary) => (d?.scannedAt ? `${Math.round((v ?? 0) * 100)}%` : '—'),
    },
    {
      name: t('cat.colStatus'),
      width: '16%',
      render: (d: DatasetSummary) =>
        !d.scannedAt ? (
          <EuiBadge color="hollow">{t('cat.notScanned')}</EuiBadge>
        ) : d.conflicts ? (
          <EuiBadge color="danger">{t('cat.conflicts', { n: d.conflicts })}</EuiBadge>
        ) : d.pendingFields ? (
          <EuiBadge color="warning">{t('cat.pending', { n: d.pendingFields })}</EuiBadge>
        ) : (
          <EuiBadge color="success">{t('cat.ok')}</EuiBadge>
        ),
    },
  ];

  return (
    <div className="tocharianAi__page">
      <EuiFlexGroup alignItems="center" responsive={false}>
        <EuiFlexItem>
          <EuiTitle size="m">
            <h2>{t('cat.title')}</h2>
          </EuiTitle>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiButtonEmpty iconType="refresh" onClick={() => load(true)}>
            {t('cat.refresh')}
          </EuiButtonEmpty>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiButton
            iconType="inspect"
            onClick={async () => {
              const r = await api.scanAll();
              setMsg(t('cat.scanStarted', { n: r.count ?? 0 }));
              setTimeout(() => load(), 8000);
            }}
          >
            {t('cat.scanAll')}
          </EuiButton>
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiText size="s" color="subdued">
        <p>{t('cat.lead')}</p>
      </EuiText>
      <EuiSpacer size="m" />
      {msg ? (
        <>
          <EuiCallOut size="s" iconType="clock" title={msg} />
          <EuiSpacer size="s" />
        </>
      ) : null}
      {error ? <EuiCallOut color="danger" size="s" title={error} /> : null}
      <EuiInMemoryTable
        items={datasets}
        columns={columns}
        loading={loading}
        search={{ box: { incremental: true, placeholder: t('cat.search') } }}
        pagination={{ initialPageSize: 25, pageSizeOptions: [25, 50, 100] }}
        sorting={{ sort: { field: 'id', direction: 'asc' } }}
        tableLayout="fixed"
      />
      <EuiSpacer size="xl" />
      <NotesSection
        api={api}
        notes={notes}
        canManage={canManage}
        currentUser={user}
        datasets={datasets.map((d) => d.id)}
        onChanged={() => load()}
        onOpenConversation={onOpenConversation}
      />

      {open ? (
        <EuiFlyout size="l" onClose={() => setOpen(null)} ownFocus>
          <EuiFlyoutHeader hasBorder>
            <EuiTitle size="s">
              <h2 style={{ fontFamily: 'monospace' }}>{open}</h2>
            </EuiTitle>
          </EuiFlyoutHeader>
          <EuiFlyoutBody>
            <ProfileView api={api} dataViews={dataViews} datasetId={open} onOpenConversation={onOpenConversation} onNotesChanged={() => load()} />
          </EuiFlyoutBody>
        </EuiFlyout>
      ) : null}
    </div>
  );
};
