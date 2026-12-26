import React, { useCallback } from 'react';
import { EuiCallOut, EuiMarkdownFormat, EuiSpacer } from '@elastic/eui';
import { t } from '../services';
import { separateTables } from '../table_spacing';
import { unsupportedText } from '../unsupported';

// EUI markdown only accepts absolute http(s) links, so citations use a fake host that is intercepted on click
const EV_PREFIX = 'https://tocharian-ai.evidence/';

/** Renders an answer: markdown, clickable evidence ids, and "unsupported" lines as warnings. */
export const Answer: React.FC<{ text: string; onEvidence: (id: string) => void; known: Set<string> }> = ({ text, onEvidence, known }) => {
  const blocks: Array<{ kind: 'md' | 'warn'; text: string }> = [];
  for (const line of separateTables(text).split('\n')) {
    const warning = unsupportedText(line);
    if (warning !== null) blocks.push({ kind: 'warn', text: warning });
    else {
      const last = blocks[blocks.length - 1];
      if (last?.kind === 'md') last.text += `\n${line}`;
      else blocks.push({ kind: 'md', text: line });
    }
  }
  // images in an answer would load by themselves (a URL can carry data out): they become plain links
  const linkify = (s: string) =>
    s.replace(/!\[/g, '[').replace(/\[(E\d+)\](?!\()/g, (m, id) => (known.has(id) ? `[${id}](${EV_PREFIX}${id})` : m)).replace(/\[PANEL\](?!\()/g, '`PANEL`');

  const onClick = useCallback(
    (e: React.MouseEvent) => {
      const a = (e.target as HTMLElement).closest('a');
      const href = a?.getAttribute('href') ?? '';
      if (href.startsWith(EV_PREFIX)) {
        e.preventDefault();
        e.stopPropagation();
        onEvidence(href.slice(EV_PREFIX.length));
      }
    },
    [onEvidence]
  );

  return (
    <div onClick={onClick} className="tocharianAi__answer">
      {blocks.map((b, i) =>
        b.kind === 'warn' ? (
          <React.Fragment key={i}>
            <EuiSpacer size="s" />
            <EuiCallOut size="s" color="warning" iconType="warning" title={`${t('chat.unsupported')}: ${b.text}`} />
            <EuiSpacer size="s" />
          </React.Fragment>
        ) : b.text.trim() ? (
          <EuiMarkdownFormat key={i} textSize="s">
            {linkify(b.text)}
          </EuiMarkdownFormat>
        ) : null
      )}
    </div>
  );
};
