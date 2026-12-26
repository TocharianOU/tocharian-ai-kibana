// Copyright 2026 Tocharian OÜ
// SPDX-License-Identifier: Elastic-2.0

// A line the model marks as not backed by evidence: "UNSUPPORTED: ...", also as a list item,
// after a warning sign, or in bold ("**UNSUPPORTED:** ...", "**UNSUPPORTED**: ...").
const UNSUPPORTED = /^\s*(?:[-*]\s+)?(?:⚠️?\s*)?(?:\*\*|__)?(?:UNSUPPORTED|无依据|无依據)(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?\s*/i;

/** the text of an "unsupported" line without its label, or null for any other line */
export function unsupportedText(line: string): string | null {
  return UNSUPPORTED.test(line) ? line.replace(UNSUPPORTED, '') : null;
}
