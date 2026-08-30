/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */

import type { LicenseDoc } from '.';

/**
 * The exact bytes that are signed. The issuing tool and the plugin must build
 * this string the same way; the signature covers every field.
 */
export function signedPayload(l: Omit<LicenseDoc, 'signature'>): string {
  return JSON.stringify({
    licenseId: l.licenseId,
    issuedTo: l.issuedTo,
    type: l.type,
    issuedAt: l.issuedAt,
    expiresAt: l.expiresAt ?? null,
    maxVersion: l.maxVersion ?? null,
    seats: l.seats ?? null,
    features: [...(l.features ?? [])].sort(),
  });
}
