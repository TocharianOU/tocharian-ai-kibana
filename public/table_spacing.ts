// Copyright 2026 Tocharian OÜ
// SPDX-License-Identifier: Elastic-2.0

const ROW = /^\s*\|/;
const SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

/**
 * Puts a blank line before a markdown table that follows a line of text. Models often write a
 * title and the table right under it; EUI's markdown parser then reads the table as part of the
 * paragraph and shows the raw `| a | b |` text.
 */
export function separateTables(md: string): string {
  const lines = md.split('\n');
  const out: string[] = [];
  lines.forEach((line, i) => {
    const prev = out[out.length - 1];
    if (line.includes('|') && SEPARATOR.test(lines[i + 1] ?? '') && prev !== undefined && prev.trim() && !ROW.test(prev)) {
      out.push('');
    }
    out.push(line);
  });
  return out.join('\n');
}
