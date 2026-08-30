/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Offline license verification. Licenses are signed by Tocharian OÜ with an
 * ed25519 key; the plugin only holds the public key. Nothing is ever sent to
 * Tocharian: the check runs entirely inside Kibana.
 *
 * Removing or bypassing this check is not permitted by the Elastic License 2.0.
 */

import crypto from 'crypto';
import type { ElasticsearchClient, ISavedObjectsRepository, Logger } from '@kbn/core/server';
import {
  ALL_FEATURES,
  TRIAL_DAYS,
  CONFIG_ID,
  GRACE_DAYS,
  PLUGIN_VERSION,
  SO_LICENSE,
  type Feature,
  type LicenseDoc,
  type LicenseState,
} from '../../common';
import { signedPayload } from '../../common/license_format';

const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAslnwyVdlCT7bNkLW2dYwTTfygfPwYaSAriDdcYoB19M=
-----END PUBLIC KEY-----`;

const DAY = 86400_000;

// ---------------- self-service trial ----------------
// One trial per Elasticsearch cluster (cluster_uuid). The record is kept twice, as a hidden saved
// object and as a document in the profile index, and carries a MAC. The MAC key is in the (public)
// source, so the record is tamper-evident only: it stops casual edits, not a determined administrator.
const TRIAL_ID = 'trial';
const TRIAL_DOC = '__license_trial__';
const TRIAL_MAC_KEY = Buffer.from('VG9jaGFyaWFuIEFJIHRyaWFsIHYxIC8gZWQyNTUxOQ==', 'base64');

export interface TrialRecord {
  clusterUuid: string;
  startedAt: string;
  mac: string;
}

export function trialMac(clusterUuid: string, startedAt: string): string {
  return crypto.createHmac('sha256', TRIAL_MAC_KEY).update(`trial|${clusterUuid}|${startedAt}`).digest('base64');
}

export function validTrial(r: any, clusterUuid: string): r is TrialRecord {
  if (!r || typeof r !== 'object' || r.clusterUuid !== clusterUuid || typeof r.startedAt !== 'string' || typeof r.mac !== 'string') return false;
  const started = Date.parse(r.startedAt);
  if (!Number.isFinite(started)) return false;
  // a trial cannot start in the future (5 minutes of clock skew allowed)
  if (started > Date.now() + 5 * 60_000) return false;
  const want = Buffer.from(trialMac(r.clusterUuid, r.startedAt));
  const got = Buffer.from(r.mac);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/** State of a trial at a point in time. No grace period: when it ends, masking is frozen like an expired license. */
export function evaluateTrial(r: TrialRecord, now = Date.now()): LicenseState {
  const exp = Date.parse(r.startedAt) + TRIAL_DAYS * DAY;
  const base = { issuedTo: 'Trial', type: 'trial' as const, licenseId: 'trial', expiresAt: new Date(exp).toISOString(), seats: null, trial: true };
  if (now <= exp) return { ...base, status: 'active', features: [...ALL_FEATURES], frozen: [], daysLeft: Math.ceil((exp - now) / DAY) };
  return { ...base, status: 'expired', features: [], frozen: ['masking'], daysLeft: 0, graceDaysLeft: 0 };
}

export function parseLicense(raw: unknown): LicenseDoc {
  const l = (typeof raw === 'string' ? JSON.parse(raw) : raw) as LicenseDoc;
  if (!l || typeof l !== 'object') throw new Error('Not a license file');
  for (const k of ['licenseId', 'issuedTo', 'type', 'issuedAt', 'signature'] as const) {
    if (typeof l[k] !== 'string' || !l[k]) throw new Error(`License field "${k}" is missing`);
  }
  if (!Array.isArray(l.features)) throw new Error('License field "features" is missing');
  return l;
}

export function verifySignature(l: LicenseDoc, publicKey = PUBLIC_KEY): boolean {
  try {
    return crypto.verify(null, Buffer.from(signedPayload(l)), publicKey, Buffer.from(l.signature, 'base64'));
  } catch {
    return false;
  }
}

/** Pure evaluation of a license at a point in time. */
export function evaluate(l: LicenseDoc | undefined, now = Date.now(), pluginVersion = PLUGIN_VERSION): LicenseState {
  if (!l) return { status: 'none', features: [], frozen: [] };
  const base = {
    issuedTo: l.issuedTo,
    type: l.type,
    licenseId: l.licenseId,
    expiresAt: l.expiresAt,
    seats: l.seats,
  };
  if (!verifySignature(l)) return { ...base, status: 'invalid', features: [], frozen: [], reason: 'signature' };
  const major = Number(String(pluginVersion).split('.')[0]);
  if (l.maxVersion !== null && l.maxVersion !== undefined && major > l.maxVersion) {
    return { ...base, status: 'invalid', features: [], frozen: [], reason: `version ${pluginVersion} > ${l.maxVersion}.x` };
  }
  const features = l.features.filter((f): f is Feature => (ALL_FEATURES as string[]).includes(f));
  if (!l.expiresAt) return { ...base, status: 'active', features, frozen: [] };
  const exp = Date.parse(l.expiresAt);
  if (!Number.isFinite(exp)) return { ...base, status: 'invalid', features: [], frozen: [], reason: 'expiresAt' };
  if (now <= exp) return { ...base, status: 'active', features, frozen: [], daysLeft: Math.ceil((exp - now) / DAY) };
  if (now <= exp + GRACE_DAYS * DAY) {
    return { ...base, status: 'grace', features, frozen: [], daysLeft: 0, graceDaysLeft: Math.ceil((exp + GRACE_DAYS * DAY - now) / DAY) };
  }
  // expired: protections stay on (masking keeps working with its current rules) but nothing can be changed
  return { ...base, status: 'expired', features: [], frozen: features.filter((f) => f === 'masking'), daysLeft: 0, graceDaysLeft: 0 };
}

/**
 * While the license or the trial record cannot be read (Elasticsearch restarting, a timeout),
 * masking stays in effect with its current rules instead of switching off.
 */
export function failClosed(st: LicenseState, unreadable: boolean): LicenseState {
  if (!unreadable || st.status === 'active' || st.status === 'grace' || st.frozen.includes('masking')) return st;
  return { ...st, frozen: [...st.frozen, 'masking'] };
}

export interface TrialStore {
  /** cluster_uuid of the Elasticsearch cluster */
  clusterUuid(): Promise<string | undefined>;
  /** the plugin's own index (profile index) and a way to make sure it exists */
  es?: ElasticsearchClient;
  index?: string;
  ensureIndex?(): Promise<void>;
}

export class LicenseService {
  private cache?: { at: number; doc?: LicenseDoc };
  private trialCache?: { at: number; uuid?: string; rec?: TrialRecord };

  constructor(
    private readonly repo: ISavedObjectsRepository,
    private readonly logger: Logger,
    private readonly trialStore?: TrialStore
  ) {}

  private async loadTrial(): Promise<{ uuid?: string; rec?: TrialRecord; failed?: boolean }> {
    if (this.trialCache && Date.now() - this.trialCache.at < 30_000) return this.trialCache;
    const uuid = await this.trialStore?.clusterUuid().catch(() => undefined);
    const found: TrialRecord[] = [];
    let soHas = false;
    let esHas = false;
    let soFailed = false;
    let esFailed = false;
    if (!uuid) soFailed = esFailed = true;
    if (uuid) {
      try {
        const so = await this.repo.get<{ trial: string }>(SO_LICENSE, TRIAL_ID);
        const r = JSON.parse(so.attributes.trial);
        if (validTrial(r, uuid)) {
          found.push(r);
          soHas = true;
        }
      } catch (e: any) {
        if (e?.output?.statusCode !== 404) {
          soFailed = true;
          this.logger.warn(`tocharian-ai: stored trial unreadable: ${e?.message}`);
        }
      }
      const { es, index } = this.trialStore ?? {};
      if (es && index) {
        try {
          const d: any = await es.get({ index, id: TRIAL_DOC });
          const r = d?._source?.trial;
          if (validTrial(r, uuid)) {
            found.push(r);
            esHas = true;
          }
        } catch (e: any) {
          if (e?.meta?.statusCode !== 404) {
            esFailed = true;
            this.logger.debug(`tocharian-ai: trial record in ${index} unreadable: ${e?.message}`);
          }
        }
      } else esFailed = true;
    }
    // the earliest start wins; a copy that went missing is written back
    const rec = found.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))[0];
    if (!rec && soFailed && esFailed) {
      // nothing readable: keep the last good result and do not cache the failure
      if (this.trialCache) return { ...this.trialCache, failed: !this.trialCache.rec && !this.trialCache.uuid };
      return { uuid, failed: true };
    }
    if (rec && (!soHas || !esHas) && !soFailed && !esFailed) await this.writeTrial(rec, !soHas, !esHas).catch(() => undefined);
    this.trialCache = { at: Date.now(), uuid, rec };
    return this.trialCache;
  }

  private async writeTrial(rec: TrialRecord, toSo: boolean, toEs: boolean) {
    if (toSo) await this.repo.create(SO_LICENSE, { trial: JSON.stringify(rec) }, { id: TRIAL_ID, overwrite: true });
    const { es, index, ensureIndex } = this.trialStore ?? {};
    if (toEs && es && index) {
      await ensureIndex?.();
      await es.index({ index, id: TRIAL_DOC, refresh: true, document: { kind: 'license_trial', trial: rec } } as any);
    }
  }

  /** Starts the one trial this cluster gets. */
  async startTrial(): Promise<LicenseState> {
    const cur = await this.state();
    if (!cur.trialAvailable) {
      throw new Error(cur.status === 'active' || cur.status === 'grace' ? 'A license is already active.' : 'The trial has already been used on this cluster.');
    }
    const { uuid } = await this.loadTrial();
    if (!uuid) throw new Error('Cannot read the Elasticsearch cluster id; the trial cannot be started.');
    const startedAt = new Date().toISOString();
    await this.writeTrial({ clusterUuid: uuid, startedAt, mac: trialMac(uuid, startedAt) }, true, true);
    this.trialCache = undefined;
    return this.state();
  }

  /** failed: the license could not be read (not: there is none) */
  private async load(): Promise<{ doc?: LicenseDoc; failed?: boolean }> {
    if (this.cache && Date.now() - this.cache.at < 30_000) return { doc: this.cache.doc };
    let doc: LicenseDoc | undefined;
    try {
      const so = await this.repo.get<{ license: string }>(SO_LICENSE, CONFIG_ID);
      doc = parseLicense(so.attributes.license);
    } catch (e: any) {
      if (e?.output?.statusCode !== 404) {
        this.logger.warn(`tocharian-ai: stored license unreadable: ${e?.message}`);
        // a read error is not "no license": keep the last good one and do not cache the failure
        if (this.cache) return { doc: this.cache.doc };
        return { failed: true };
      }
    }
    this.cache = { at: Date.now(), doc };
    return { doc };
  }

  /** Re-verified on every call: a stored document is never trusted on its own. */
  async state(): Promise<LicenseState> {
    const loaded = await this.load();
    const lic = evaluate(loaded.doc);
    if (!this.trialStore) return failClosed(lic, Boolean(loaded.failed));
    const { uuid, rec, failed } = await this.loadTrial();
    const unreadable = Boolean(loaded.failed || failed);
    const trial = rec ? evaluateTrial(rec) : undefined;
    let st: LicenseState;
    if (lic.status === 'active' || lic.status === 'grace') st = lic;
    else if (trial?.status === 'active') st = trial;
    else if (lic.status !== 'none') st = lic;
    else st = trial ?? lic;
    const licensed = st.status === 'active' || st.status === 'grace';
    return failClosed({ ...st, trialAvailable: Boolean(uuid) && !rec && !licensed && !unreadable, trialUsed: Boolean(rec) }, unreadable);
  }

  async has(f: Feature): Promise<boolean> {
    return (await this.state()).features.includes(f);
  }

  /** Feature in effect: usable, or frozen (enforced with its last configuration). */
  async enforced(f: Feature): Promise<boolean> {
    const s = await this.state();
    return s.features.includes(f) || s.frozen.includes(f);
  }

  async install(raw: unknown): Promise<LicenseState> {
    const doc = parseLicense(raw);
    const st = evaluate(doc);
    if (st.status === 'invalid') throw new Error(st.reason === 'signature' ? 'Invalid license signature' : `License not valid: ${st.reason}`);
    await this.repo.create(SO_LICENSE, { license: JSON.stringify(doc), installedAt: new Date().toISOString() }, { id: CONFIG_ID, overwrite: true });
    this.cache = undefined;
    return this.state();
  }

  /** Removes the installed license file; the trial record is kept. */
  async remove() {
    try {
      await this.repo.delete(SO_LICENSE, CONFIG_ID);
    } catch (e: any) {
      if (e?.output?.statusCode !== 404) throw e;
    }
    this.cache = undefined;
  }
}
