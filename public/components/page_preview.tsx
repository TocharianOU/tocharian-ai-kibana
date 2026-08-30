/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * "What Tocharian AI sees": the sections about the current page that a
 * question would send to the model (masked, after the size budget).
 */

import React, { useState } from 'react';
import {
  EuiAccordion,
  EuiButtonIcon,
  EuiCodeBlock,
  EuiLoadingSpinner,
  EuiModal,
  EuiModalBody,
  EuiModalHeader,
  EuiModalHeaderTitle,
  EuiSpacer,
  EuiText,
  EuiToolTip,
} from '@elastic/eui';
import type { PageContext } from '../../common';
import { Api, t } from '../services';

type Preview = { sections: Array<{ title: string; text: string }>; chars: number; charsBeforeBudget: number; provider?: string; ms: number };

export const PagePreviewButton: React.FC<{ api: Api; getContext: () => Promise<PageContext | undefined> }> = ({ api, getContext }) => {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const show = async () => {
    setOpen(true);
    setData(null);
    setError(null);
    try {
      const ctx = await getContext();
      if (!ctx) throw new Error(t('see.noPage'));
      setData(await api.pagePreview(ctx));
    } catch (e: any) {
      setError(e?.body?.message ?? e?.message ?? String(e));
    }
  };
  return (
    <>
      <EuiToolTip content={t('see.button')}>
        <EuiButtonIcon size="xs" iconType="inspect" aria-label={t('see.button')} onClick={show} data-test-subj="tocharianAiSeeButton" />
      </EuiToolTip>
      {open ? (
        <EuiModal onClose={() => setOpen(false)} style={{ width: 860, maxWidth: '95vw' }} data-test-subj="tocharianAiSeeModal">
          <EuiModalHeader>
            <EuiModalHeaderTitle size="s">{t('see.title')}</EuiModalHeaderTitle>
          </EuiModalHeader>
          <EuiModalBody>
            {error ? (
              <EuiText color="danger" size="s">
                {error}
              </EuiText>
            ) : !data ? (
              <EuiLoadingSpinner size="l" />
            ) : (
              <>
                <EuiText size="xs" color="subdued">
                  {t('see.summary', { n: data.sections.length, chars: data.chars.toLocaleString(), before: data.charsBeforeBudget.toLocaleString(), ms: data.ms })}
                  {data.provider ? ` · ${data.provider}` : ''}
                </EuiText>
                <EuiSpacer size="s" />
                {data.sections.map((s, i) => (
                  <EuiAccordion key={i} id={`see-${i}`} initialIsOpen={i < 2} buttonContent={<strong>{s.title}</strong>} paddingSize="s" data-test-subj="tocharianAiSeeSection">
                    <EuiCodeBlock fontSize="s" paddingSize="s" overflowHeight={360} whiteSpace="pre-wrap" isCopyable>
                      {s.text}
                    </EuiCodeBlock>
                  </EuiAccordion>
                ))}
              </>
            )}
          </EuiModalBody>
        </EuiModal>
      ) : null}
    </>
  );
};
