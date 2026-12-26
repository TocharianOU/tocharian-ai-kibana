import React, { useState } from 'react';
import {
  EuiBadge,
  EuiButtonEmpty,
  EuiButtonIcon,
  EuiCallOut,
  EuiCodeBlock,
  EuiFlexGroup,
  EuiFlexItem,
  EuiPanel,
  EuiSpacer,
  EuiStat,
  EuiText,
  EuiTitle,
} from '@elastic/eui';
import rison from '@kbn/rison';
import type { CoreStart } from '@kbn/core/public';
import type { Evidence } from '../../common';
import { t } from '../services';
import { ICONS } from '../icons';

export const EvidenceView: React.FC<{ evidence: Evidence; core: CoreStart; onClose: () => void }> = ({ evidence: e, core, onClose }) => {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(e.kind === 'esql' ? e.query : e.query);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* ignore */
    }
  };
  const openDiscover = () => {
    if (e.kind !== 'esql') return;
    const a = rison.encode({ query: { esql: e.query.replace(/\n\| LIMIT \d+$/, '') }, dataSource: { type: 'esql' } });
    // Discover's time picker also filters an ES|QL query: give it the time range the query ran
    // with (the automatic one), or a range wide enough for the query's own conditions to decide
    const g = rison.encode({ time: e.timeRange ? { from: e.timeRange.from, to: e.timeRange.to } : { from: 'now-10y', to: 'now' } });
    core.application.navigateToApp('discover', { path: `#/?_g=${g}&_a=${a}` });
  };
  const rows = e.rows ?? [];
  return (
    <div className="tocharianAi__evidence">
      <EuiFlexGroup alignItems="center" responsive={false} gutterSize="s">
        <EuiFlexItem>
          <EuiTitle size="xs">
            <h3>{t('ev.title', { id: e.id })}</h3>
          </EuiTitle>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiButtonIcon iconType="cross" aria-label={t('common.close')} onClick={onClose} />
        </EuiFlexItem>
      </EuiFlexGroup>
      {e.purpose ? (
        <EuiText size="xs" color="subdued">
          <p>{e.purpose}</p>
        </EuiText>
      ) : null}
      <EuiSpacer size="s" />
      <EuiFlexGroup gutterSize="s" responsive={false}>
        <EuiFlexItem>
          <EuiPanel hasBorder paddingSize="s">
            <EuiStat title={e.hits.toLocaleString()} description={t('ev.hits')} titleSize="xs" />
          </EuiPanel>
        </EuiFlexItem>
        <EuiFlexItem>
          <EuiPanel hasBorder paddingSize="s">
            <EuiStat title={<span style={{ fontSize: 13, wordBreak: 'break-all' }}>{e.dataset}</span>} description={t('ev.dataset')} titleSize="xxs" />
          </EuiPanel>
        </EuiFlexItem>
        <EuiFlexItem>
          <EuiPanel hasBorder paddingSize="s">
            <EuiStat title={`${e.durationMs} ms`} description={t('ev.time')} titleSize="xxs" />
          </EuiPanel>
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiSpacer size="m" />
      <EuiText size="xs">
        <strong>{t('ev.query', { lang: e.language })}</strong>
      </EuiText>
      <EuiSpacer size="xs" />
      <EuiCodeBlock language={e.kind === 'esql' ? 'sql' : 'json'} fontSize="s" paddingSize="s" isCopyable={false} overflowHeight={280}>
        {e.query}
      </EuiCodeBlock>
      {e.timeFilter || e.fixes?.length || e.validatedFields?.length ? <EuiSpacer size="s" /> : null}
      {e.timeFilter ? (
        <EuiText size="xs" color="subdued">
          <p>
            {t('ev.timeFilter')}: <code>{e.timeFilter}</code>
          </p>
        </EuiText>
      ) : null}
      {e.fixes?.length ? (
        <EuiCallOut size="s" color="primary" iconType="wrench" title={`${t('ev.fixes')}: ${e.fixes.join('; ')}`} />
      ) : null}
      {e.validatedFields?.length ? (
        <EuiText size="xs" color="success">
          <p>{t('ev.validated', { f: e.validatedFields.slice(0, 12).join(', ') })}</p>
        </EuiText>
      ) : null}
      <EuiSpacer size="m" />
      {e.kind === 'esql' && e.columns ? (
        <>
          <EuiText size="xs">
            <strong>{t('ev.rows', { n: e.hits })}</strong>
          </EuiText>
          <EuiSpacer size="xs" />
          <div className="tocharianAi__tableWrap">
            <table className="tocharianAi__table">
              <thead>
                <tr>
                  {e.columns.map((c) => (
                    <th key={c}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 200).map((r, i) => (
                  <tr key={i}>
                    {r.map((v, j) => (
                      <td key={j}>{fmt(v)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {e.truncated ? (
            <EuiText size="xs" color="subdued">
              <p>{t('ev.truncated')}</p>
            </EuiText>
          ) : null}
        </>
      ) : null}
      {e.kind === 'dsl' ? (
        <>
          {e.aggregations ? (
            <>
              <EuiText size="xs">
                <strong>{t('ev.aggs')}</strong>
              </EuiText>
              <EuiSpacer size="xs" />
              <EuiCodeBlock language="json" fontSize="s" paddingSize="s" overflowHeight={260}>
                {JSON.stringify(e.aggregations, null, 2)}
              </EuiCodeBlock>
              <EuiSpacer size="s" />
            </>
          ) : null}
          {e.docs?.length ? (
            <>
              <EuiText size="xs">
                <strong>{t('ev.docs', { n: e.docs.length })}</strong>
              </EuiText>
              <EuiSpacer size="xs" />
              <EuiCodeBlock language="json" fontSize="s" paddingSize="s" overflowHeight={320}>
                {JSON.stringify(e.docs.slice(0, 20), null, 2)}
              </EuiCodeBlock>
            </>
          ) : null}
        </>
      ) : null}
      <EuiSpacer size="m" />
      <EuiFlexGroup gutterSize="s" responsive={false} wrap>
        <EuiFlexItem grow={false}>
          <EuiButtonEmpty size="xs" iconType={ICONS.copy} onClick={copy}>
            {copied ? t('ev.copied') : t('ev.copy')}
          </EuiButtonEmpty>
        </EuiFlexItem>
        {e.kind === 'esql' ? (
          <EuiFlexItem grow={false}>
            <EuiButtonEmpty size="xs" iconType="discoverApp" onClick={openDiscover}>
              {t('ev.rerun')}
            </EuiButtonEmpty>
          </EuiFlexItem>
        ) : null}
        <EuiFlexItem grow={false}>
          <EuiBadge color="hollow">{e.source === 'local' ? t('ev.local') : e.source}</EuiBadge>
        </EuiFlexItem>
      </EuiFlexGroup>
    </div>
  );
};

function fmt(v: unknown) {
  if (v === null || v === undefined) return <span style={{ opacity: 0.5 }}>—</span>;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 160 ? `${s.slice(0, 160)}…` : s;
}
