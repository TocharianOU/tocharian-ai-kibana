/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */
import { evaluate, evaluateTrial, failClosed, LicenseService, parseLicense, trialMac, validTrial } from './license';
import { TRIAL_DAYS } from '../../common';

const DAY = 86400_000;
const uuid = 'cluster-1';
const startedAt = '2026-08-01T00:00:00.000Z';
const rec = { clusterUuid: uuid, startedAt, mac: trialMac(uuid, startedAt) };

describe('trial record', () => {
  it('is valid for its own cluster only', () => {
    expect(validTrial(rec, uuid)).toBe(true);
    expect(validTrial(rec, 'other')).toBe(false);
  });
  it('rejects a moved start date and a forged mac', () => {
    expect(validTrial({ ...rec, startedAt: '2026-08-20T00:00:00.000Z' }, uuid)).toBe(false);
    expect(validTrial({ ...rec, mac: 'x' + rec.mac.slice(1) }, uuid)).toBe(false);
    expect(validTrial({ ...rec, mac: '' }, uuid)).toBe(false);
    expect(validTrial(null, uuid)).toBe(false);
  });
  it('rejects a start in the future', () => {
    const future = new Date(Date.now() + 3600_000).toISOString();
    expect(validTrial({ clusterUuid: uuid, startedAt: future, mac: trialMac(uuid, future) }, uuid)).toBe(false);
  });
  it(`gives every feature for ${TRIAL_DAYS} days, then nothing and frozen masking (no grace)`, () => {
    const t0 = Date.parse(startedAt);
    const on = evaluateTrial(rec, t0 + DAY);
    expect(on.status).toBe('active');
    expect(on.features.length).toBeGreaterThan(0);
    expect(on.daysLeft).toBe(TRIAL_DAYS - 1);
    const off = evaluateTrial(rec, t0 + TRIAL_DAYS * DAY + 1000);
    expect(off).toMatchObject({ status: 'expired', features: [], frozen: ['masking'], trial: true });
  });
});

describe('license file', () => {
  it('needs the required fields', () => {
    expect(() => parseLicense('{}')).toThrow(/licenseId/);
    expect(() => parseLicense('not json')).toThrow();
  });
  it('a license with a wrong signature is invalid', () => {
    const l = parseLicense({ licenseId: 'l', issuedTo: 'x', type: 'enterprise', issuedAt: startedAt, signature: Buffer.from('bad').toString('base64'), features: ['masking'], expiresAt: null, seats: null });
    expect(evaluate(l)).toMatchObject({ status: 'invalid', reason: 'signature', features: [] });
  });
  it('no license → none', () => {
    expect(evaluate(undefined)).toMatchObject({ status: 'none', features: [] });
  });
});

describe('unreadable license (fail closed)', () => {
  const logger: any = { warn: () => {}, debug: () => {} };
  const repoThrowing = (statusCode: number): any => ({
    get: async () => {
      throw { output: { statusCode }, message: `status ${statusCode}` };
    },
  });
  it('keeps masking in effect when the license cannot be read', async () => {
    const st = await new LicenseService(repoThrowing(503), logger).state();
    expect(st.status).toBe('none');
    expect(st.frozen).toContain('masking');
  });
  it('no license (404) is not a read error', async () => {
    const st = await new LicenseService(repoThrowing(404), logger).state();
    expect(st.frozen).toEqual([]);
  });
  it('trial store unreadable: masking stays, no trial offered', async () => {
    const st = await new LicenseService(repoThrowing(404), logger, { clusterUuid: async () => undefined }).state();
    expect(st.frozen).toContain('masking');
    expect(st.trialAvailable).toBe(false);
  });
  it('an active license is not changed', () => {
    const active: any = { status: 'active', features: ['masking'], frozen: [] };
    expect(failClosed(active, true)).toBe(active);
  });
});
