/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Conversations inside the flyout: a dropdown in the header, and the most
 * recent ones in the empty state, so an earlier conversation continues on any
 * page without opening the app.
 */

import React, { useEffect, useState } from 'react';
import { EuiButtonEmpty, EuiIcon, EuiListGroup, EuiListGroupItem, EuiLoadingSpinner, EuiPopover, EuiSelectable, EuiSpacer, EuiText } from '@elastic/eui';
import type { ConversationSummary } from '../../common';
import { Api, t } from '../services';
import { ICONS } from '../icons';

const ago = (iso: string) => {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 90) return `${Math.max(1, Math.round(s))} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 129600) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
};

export const ConversationPicker: React.FC<{ api: Api; current?: string; onSelect: (id: string) => void }> = ({ api, current, onSelect }) => {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<ConversationSummary[] | null>(null);
  useEffect(() => {
    if (!open) return;
    setItems(null);
    api
      .conversations()
      .then((r) => setItems(r.conversations))
      .catch(() => setItems([]));
  }, [api, open]);
  return (
    <EuiPopover
      isOpen={open}
      closePopover={() => setOpen(false)}
      anchorPosition="downRight"
      panelPaddingSize="none"
      button={
        <EuiButtonEmpty size="xs" iconType="list" onClick={() => setOpen((o) => !o)} data-test-subj="tocharianAiConversations">
          {t('chat.history')}
        </EuiButtonEmpty>
      }
    >
      <div style={{ width: 340 }}>
        {items === null ? (
          <div style={{ padding: 12 }}>
            <EuiLoadingSpinner size="m" />
          </div>
        ) : (
          <EuiSelectable
            searchable
            singleSelection
            searchProps={{ placeholder: t('chat.historySearch'), compressed: true }}
            emptyMessage={t('chat.historyEmpty')}
            options={items.map((c) => ({
              key: c.id,
              label: c.title || '…',
              checked: c.id === current ? 'on' : undefined,
              append: (
                <EuiText size="xs" color="subdued">
                  {c.running ? <EuiIcon type="clock" size="s" title={t('chat.running')} /> : null} {ago(c.updatedAt)}
                </EuiText>
              ),
            }))}
            listProps={{ rowHeight: 32, showIcons: false }}
            height={Math.min(360, Math.max(64, items.length * 32))}
            onChange={(opts) => {
              const sel = opts.find((o) => o.checked === 'on' && o.key !== current);
              if (sel?.key) {
                setOpen(false);
                onSelect(sel.key);
              }
            }}
          >
            {(list, search) => (
              <>
                <div style={{ padding: 8 }}>{search}</div>
                {list}
              </>
            )}
          </EuiSelectable>
        )}
      </div>
    </EuiPopover>
  );
};

/** The latest conversations, shown in an empty flyout: one click continues one. */
export const RecentConversations: React.FC<{ api: Api; onSelect: (id: string) => void }> = ({ api, onSelect }) => {
  const [items, setItems] = useState<ConversationSummary[]>([]);
  useEffect(() => {
    api
      .conversations()
      .then((r) => setItems(r.conversations.slice(0, 3)))
      .catch(() => setItems([]));
  }, [api]);
  if (!items.length) return null;
  return (
    <div data-test-subj="tocharianAiRecent">
      <EuiSpacer size="s" />
      <EuiText size="xs" color="subdued">
        {t('chat.recent')}
      </EuiText>
      <EuiListGroup className="tocharianAi__list" maxWidth={false}>
        {items.map((c) => (
          <EuiListGroupItem
            key={c.id}
            iconType={c.running ? 'clock' : ICONS.conversation}
            label={c.title || '…'}
            extraAction={{ iconType: ICONS.go, alwaysShow: true, 'aria-label': c.title, onClick: () => onSelect(c.id) }}
            onClick={() => onSelect(c.id)}
            wrapText={false}
          />
        ))}
      </EuiListGroup>
    </div>
  );
};
