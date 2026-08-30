import React, { useEffect, useState } from 'react';
import { EuiBadge, EuiButton, EuiCallOut, EuiLoadingSpinner, EuiSpacer, EuiText, EuiBasicTable } from '@elastic/eui';
import type { CoreStart } from '@kbn/core/public';
import type { DatasetProfile } from '../../common';
import { Api, flyoutBus, t } from '../services';
import { ProfileView, confColor, confLabel } from '../components/profile';
import { TocharianMark } from '../components/logo';
import { panelTable } from '../live_panels';

/** Index Management → index details → "tocharian-ai" tab. */
export const IndexProfileTab: React.FC<{ api: Api; core: CoreStart; dataViews?: any; indexName: string }> = ({ api, core, dataViews, indexName }) => (
  <div style={{ paddingTop: 8 }}>
    <ProfileView
      api={api}
      dataViews={dataViews}
      datasetId={indexName}
      backingIndex={indexName.startsWith('.ds-') ? indexName : undefined}
      onOpenCatalog={() => core.application.navigateToApp('tocharianAi', { path: `/catalog/${encodeURIComponent(indexName)}` })}
    />
  </div>
);

/** Discover document flyout → "tocharian-ai" tab: meanings of the fields present in this document. */
export const DocProfile: React.FC<{ api: Api; hit: any; dataView: any }> = ({ api, hit, dataView }) => {
  const index: string | undefined = hit?.raw?._index ?? hit?._index;
  const [profile, setProfile] = useState<DatasetProfile | undefined>();
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!index) {
      setLoading(false);
      return;
    }
    api
      .dataset(index)
      .then((r) => setProfile(r.profile))
      .catch((e) => setErr(e?.body?.message ?? e?.message))
      .finally(() => setLoading(false));
  }, [api, index]);
  if (loading) return <EuiLoadingSpinner />;
  if (err) return <EuiCallOut size="s" color="danger" title={err} />;
  const flat = hit?.flattened ?? {};
  const present = new Set(Object.keys(flat));
  const rows = (profile?.fields ?? []).filter((f) => present.has(f.field) && f.meaning).slice(0, 60);
  return (
    <div style={{ padding: 8 }} data-test-subj="tocharianAiDocTab">
      <EuiText size="s">
        <strong>{profile?.id ?? index}</strong> {profile?.description ? <span style={{ opacity: 0.75 }}>— {profile.description}</span> : null}
      </EuiText>
      <EuiSpacer size="s" />
      <EuiButton
        size="s"
        iconType={TocharianMark}
        onClick={() =>
          flyoutBus.open({
            context: {
              selection: { index, docId: hit?.raw?._id, doc: JSON.stringify(hit?.raw?._source ?? flat).slice(0, 4000), source: 'doc_tab' },
              dataView: dataView ? { id: dataView.id, title: dataView.getIndexPattern?.() ?? dataView.title } : undefined,
            },
            prompt: t('doc.ask'),
          })
        }
      >
        {t('doc.ask')}
      </EuiButton>
      <EuiSpacer size="m" />
      <EuiText size="xs">
        <strong>{t('doc.fieldsHere')}</strong>
      </EuiText>
      <EuiBasicTable
        compressed
        tableLayout="auto"
        items={rows}
        columns={[
          { field: 'field', name: t('cat.field'), render: (v: string) => <code>{v}</code> },
          { field: 'meaning', name: t('cat.meaning') },
          { field: 'confidence', name: t('cat.source'), render: (c: string) => <EuiBadge color={confColor(c)}>{confLabel(c)}</EuiBadge> },
          { name: 'value', render: (f: any) => <span style={{ fontFamily: 'monospace', fontSize: 12 }}>{String(JSON.stringify(flat[f.field]) ?? '').slice(0, 80)}</span> },
        ]}
      />
    </div>
  );
};

/** The data a panel shows (the table the chart draws), with facts computed from every row. */
export function panelData(embeddable: any): string | undefined {
  const d = panelTable(embeddable, 200, 8000);
  if (!d) return undefined;
  return [d.facts ? `Facts (computed from every row this chart draws):\n${d.facts}` : '', d.rows ? `Rows:\n${d.rows}` : ''].filter(Boolean).join('\n');
}

export function panelTitle(embeddable: any): string | undefined {
  return (
    embeddable?.panelTitle?.value ??
    embeddable?.title$?.value ??
    embeddable?.defaultPanelTitle?.value ??
    embeddable?.getTitle?.() ??
    embeddable?.getOutput?.()?.title
  );
}

/** Data currently shown by the other panels of the same dashboard (live, from their inspector adapters). */
export function dashboardLiveData(embeddable: any, max = 9000): string | undefined {
  try {
    const parent = embeddable?.parentApi;
    const children = parent?.children$?.value ?? parent?.children$?.getValue?.();
    if (!children) return undefined;
    const parts: string[] = [];
    let total = 0;
    for (const child of Object.values<any>(children)) {
      if (!child || child === embeddable) continue;
      const d = panelTable(child, 60, 1500);
      if (!d) continue;
      const head = `[${panelTitle(child) || child.type || 'panel'}]`;
      const full = [head, d.facts ? `Facts:\n${d.facts}` : '', d.rows ? `Rows:\n${d.rows}` : ''].filter(Boolean).join('\n');
      // over the limit: the facts alone
      const line = total + full.length <= max ? full : d.facts ? `${head}\nFacts:\n${d.facts}` : '';
      if (!line || total + line.length > max + 4000) continue;
      total += line.length;
      parts.push(line);
    }
    return parts.length ? parts.join('\n\n') : undefined;
  } catch {
    return undefined;
  }
}
