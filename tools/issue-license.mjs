#!/usr/bin/env node
/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Vendor tool: issues a signed Tocharian AI license. Needs the private key,
 * which is never part of this repository.
 *
 *   node tools/issue-license.mjs \
 *     --to "Acme GmbH" --type commercial --expires 2027-12-31 \
 *     --features masking,rw,dashboards \
 *     --key ~/secure/tocharian-license/private.pem --out acme.json
 *
 * Options: --to (company, required) --type trial|commercial|perpetual|internal
 *          --expires YYYY-MM-DD (omit only for perpetual/internal)
 *          --max-version N (major versions covered; recommended for perpetual)
 *          --seats N (informational) --features list (default: all)
 *          --id licenseId (default: random) --key private.pem --out file
 */
import crypto from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const ALL = ['masking', 'rw', 'dashboards'];

const { values: a } = parseArgs({
  options: {
    to: { type: 'string' },
    type: { type: 'string', default: 'commercial' },
    expires: { type: 'string' },
    'max-version': { type: 'string' },
    seats: { type: 'string' },
    features: { type: 'string' },
    id: { type: 'string' },
    key: { type: 'string' },
    out: { type: 'string' },
  },
});

const fail = (m) => {
  console.error(`error: ${m}`);
  process.exit(1);
};
if (!a.to) fail('--to is required');
if (!a.key) fail('--key (private key) is required');
if (!['trial', 'commercial', 'perpetual', 'internal'].includes(a.type)) fail('--type must be trial, commercial, perpetual or internal');
if (!a.expires && !['perpetual', 'internal'].includes(a.type)) fail('--expires is required for trial and commercial licenses');
if (a.type === 'perpetual' && !a['max-version']) console.warn('warning: perpetual license without --max-version covers all future major versions');
if (a['max-version'] !== undefined) {
  // the plugin rejects a license whose maxVersion is below its own major version
  const major = Number(JSON.parse(readFileSync(new URL('../kibana.json', import.meta.url), 'utf8')).version.split('.')[0]);
  const max = Number(a['max-version']);
  if (!Number.isInteger(max) || max < major) fail(`--max-version must be a whole number of at least ${major} (the current major version); ${a['max-version']} would be rejected by this release`);
}
const features = a.features ? a.features.split(',').map((s) => s.trim()).filter(Boolean) : ALL;
const unknown = features.filter((f) => !ALL.includes(f));
if (unknown.length) fail(`unknown feature(s): ${unknown.join(', ')}`);

const doc = {
  licenseId: a.id ?? crypto.randomUUID(),
  issuedTo: a.to,
  type: a.type,
  issuedAt: new Date().toISOString(),
  expiresAt: a.expires ? new Date(`${a.expires}T23:59:59.000Z`).toISOString() : null,
  maxVersion: a['max-version'] ? Number(a['max-version']) : null,
  seats: a.seats ? Number(a.seats) : null,
  features,
};

// must match common/license_format.ts signedPayload()
const payload = JSON.stringify({
  licenseId: doc.licenseId,
  issuedTo: doc.issuedTo,
  type: doc.type,
  issuedAt: doc.issuedAt,
  expiresAt: doc.expiresAt,
  maxVersion: doc.maxVersion,
  seats: doc.seats,
  features: [...doc.features].sort(),
});
const signature = crypto.sign(null, Buffer.from(payload), readFileSync(a.key)).toString('base64');
const out = JSON.stringify({ ...doc, signature }, null, 2);
if (a.out) {
  writeFileSync(a.out, `${out}\n`);
  console.log(`written ${a.out}`);
} else console.log(out);
