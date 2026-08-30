import crypto from 'crypto';
import type { ElasticsearchClient, Logger } from '@kbn/core/server';
import {
  type Confidence,
  type FieldSensitivity,
  type MaskAction,
  type DatasetProfile,
  type DatasetSummary,
  type FieldProfile,
  type Note,
} from '../../common';
import { ECS_FIELDS } from './ecs_fields';
import { defaultAction, suggestSensitivity, type Masker, type MaskRule } from './masking';

const SENSITIVITY_MAPPING = {
  properties: {
    level: { type: 'keyword' },
    action: { type: 'keyword' },
    source: { type: 'keyword' },
    reason: { type: 'keyword' },
    updated_by: { type: 'keyword' },
    updated_at: { type: 'date' },
  },
};

const SKIP_TYPES = new Set(['object', 'nested', '_id', '_index', '_source', '_seq_no', '_ignored', '_version', '_routing', '_feature', '_data_stream_timestamp', '_doc_count', '_field_names', '_nested_path', '_tier']);
const PRESERVE: Confidence[] = ['learned', 'confirmed'];

interface ListedDataset extends DatasetSummary {
  memberNames: string[];
}

const DATE_PATTERNS: RegExp[] = [
  /^(.+?)([-_.])\d{4}[.\-_]\d{2}[.\-_]\d{2}(?:[-_.]\d+)?$/, // name-2024.01.01(-000001)
  /^(.+?)([-_.])\d{4}[.\-_]\d{2}(?:[-_.]\d+)?$/, // name-2024.01
  /^(.+?)([-_.])\d{8,14}$/, // name-20240101 / name-20240101123000
  /^(.+?)([-_.])\d{4}[.\-_]w\d{1,2}$/i, // weekly
  /^(.+?)([-_.])\d{6}$/, // rollover name-000001
];

export function baseOf(name: string): { base: string; sep: string } | undefined {
  for (const re of DATE_PATTERNS) {
    const m = name.match(re);
    if (m && m[1].length >= 2) return { base: m[1], sep: m[2] };
  }
  return undefined;
}

export function dataStreamOfBackingIndex(index: string): string | undefined {
  const m = index.match(/^\.(?:ds|fs)-(.+)-\d{4}\.\d{2}\.\d{2}-\d{6}$/);
  return m?.[1];
}

export class ProfileService {
  private listCache = new Map<string, { at: number; value: ListedDataset[] }>();
  private hiddenCache = new Map<string, { at: number; value: ListedDataset | undefined }>();
  private indexReady = false;

  /**
   * `store` reads and writes the profile index with Kibana's own identity
   * (or the configured service API key). Callers must only pass on what the
   * current user may see: datasets come from the user's own client.
   */
  constructor(
    private readonly indexName: string,
    private readonly logger: Logger,
    private readonly store: ElasticsearchClient
  ) {}

  // ---------- storage ----------

  async ensureIndex() {
    const writer = this.store;
    if (this.indexReady) return;
    const exists = await writer.indices.exists({ index: this.indexName });
    if (!exists) {
      try {
        await writer.indices.create({
          index: this.indexName,
          settings: { index: { hidden: true, number_of_shards: 1, auto_expand_replicas: '0-1' } },
          mappings: {
            dynamic: false,
            properties: {
              kind: { type: 'keyword' },
              dataset_id: { type: 'keyword' },
              type: { type: 'keyword' },
              pattern: { type: 'keyword' },
              description: { type: 'text' },
              description_source: { type: 'keyword' },
              field: { type: 'keyword' },
              field_type: { type: 'keyword' },
              meaning: { type: 'text' },
              confidence: { type: 'keyword' },
              source: { type: 'keyword' },
              scope: { type: 'keyword' },
              text: { type: 'text' },
              created_by: { type: 'keyword' },
              updated_by: { type: 'keyword' },
              session_id: { type: 'keyword' },
              created_at: { type: 'date' },
              updated_at: { type: 'date' },
              scanned_at: { type: 'date' },
              doc_count: { type: 'long' },
              mapping_hash: { type: 'keyword' },
              sensitivity: SENSITIVITY_MAPPING,
            },
          },
        } as any);
      } catch (e: any) {
        if (e?.meta?.body?.error?.type !== 'resource_already_exists_exception') throw e;
      }
    } else {
      // indices created by older versions lack the sensitivity mapping
      await writer.indices.putMapping({ index: this.indexName, properties: { sensitivity: SENSITIVITY_MAPPING } } as any).catch((e: any) =>
        this.logger.warn(`tocharian-ai: cannot extend profile mapping: ${e?.message}`)
      );
    }
    this.indexReady = true;
  }

  // ---------- dataset listing ----------

  async listDatasets(es: ElasticsearchClient, cacheKey: string, force = false): Promise<ListedDataset[]> {
    const hit = this.listCache.get(cacheKey);
    if (!force && hit && Date.now() - hit.at < 60_000) return hit.value;
    const resolved: any = await es.indices.resolveIndex({ name: '*', expand_wildcards: ['open'] } as any);
    const out: ListedDataset[] = [];
    for (const ds of resolved.data_streams ?? []) {
      if (ds.name.startsWith('.')) continue;
      out.push({
        id: ds.name,
        type: 'data_stream',
        pattern: ds.name,
        timeField: ds.timestamp_field,
        memberNames: [...(ds.backing_indices ?? [])].sort(),
        members: ds.backing_indices?.length,
      });
    }
    const groups = new Map<string, string[]>();
    const singles: string[] = [];
    for (const idx of resolved.indices ?? []) {
      if (idx.name.startsWith('.') || idx.data_stream) continue;
      const b = baseOf(idx.name);
      if (b) {
        const pattern = `${b.base}${b.sep}*`;
        groups.set(pattern, [...(groups.get(pattern) ?? []), idx.name]);
      } else singles.push(idx.name);
    }
    for (const [pattern, names] of groups) {
      out.push({ id: pattern, type: 'index_group', pattern, memberNames: names.sort(), members: names.length });
    }
    for (const name of singles) out.push({ id: name, type: 'index', pattern: name, memberNames: [name], members: 1 });
    out.sort((a, b) => a.id.localeCompare(b.id));
    this.listCache.set(cacheKey, { at: Date.now(), value: out });
    return out;
  }

  async resolveDataset(es: ElasticsearchClient, cacheKey: string, name: string): Promise<ListedDataset | undefined> {
    const list = await this.listDatasets(es, cacheKey);
    const clean = name.trim();
    const direct = list.find((d) => d.id === clean || d.pattern === clean);
    if (direct) return direct;
    const ds = dataStreamOfBackingIndex(clean);
    if (ds) return list.find((d) => d.id === ds);
    const member = list.find((d) => d.memberNames.includes(clean));
    if (member) return member;
    // wildcard pattern like logs-auth-* → first dataset whose id matches
    if (clean.includes('*')) {
      const re = new RegExp('^' + clean.split('*').map(escapeRe).join('.*') + '$');
      const matches = list.filter((d) => re.test(d.id) || d.memberNames.some((m) => re.test(m)));
      if (matches.length === 1) return matches[0];
    }
    const b = baseOf(clean);
    const grouped = b ? list.find((d) => d.id === `${b.base}${b.sep}*`) : undefined;
    if (grouped) return grouped;
    return this.resolveHidden(es, clean);
  }

  /**
   * Hidden and system data (e.g. .kibana-event-log-*, .alerts-*) is left out of
   * the catalog, but a dashboard or the user may point at it explicitly.
   * Resolve such a name on demand; what the user may read is still decided by
   * Elasticsearch.
   */
  async resolveHidden(es: ElasticsearchClient, name: string): Promise<ListedDataset | undefined> {
    if (!name || name === '*' || /[\s,]/.test(name)) return undefined;
    // only hidden/system names (".…") or one concrete index; a broad user pattern like metric* spans many datasets
    if (!name.startsWith('.') && name.includes('*')) return undefined;
    const key = `hidden:${name}`;
    const hit = this.hiddenCache.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.value;
    let value: ListedDataset | undefined;
    try {
      const r: any = await es.indices.resolveIndex({ name, expand_wildcards: ['open', 'hidden'] } as any);
      const dss: any[] = r.data_streams ?? [];
      const idx: any[] = (r.indices ?? []).filter((i: any) => !i.data_stream);
      const aliases: any[] = r.aliases ?? [];
      if (dss.length === 1 && !idx.length) {
        const ds = dss[0];
        value = { id: ds.name, type: 'data_stream', pattern: ds.name, timeField: ds.timestamp_field, memberNames: [...(ds.backing_indices ?? [])].sort(), members: ds.backing_indices?.length };
      } else if (dss.length || idx.length || aliases.length) {
        const members = [...dss.flatMap((d) => d.backing_indices ?? []), ...idx.map((i) => i.name)].sort();
        const single = !dss.length && idx.length === 1 && !aliases.length;
        value = {
          id: single ? idx[0].name : name,
          type: single ? 'index' : 'index_group',
          pattern: single ? idx[0].name : name,
          timeField: dss[0]?.timestamp_field,
          memberNames: members.length ? members : [name],
          members: members.length || 1,
        };
      }
    } catch {
      value = undefined;
    }
    this.hiddenCache.set(key, { at: Date.now(), value });
    return value;
  }

  /** Hidden/system datasets whose name contains the text (for list_datasets). */
  async searchHidden(es: ElasticsearchClient, text: string): Promise<ListedDataset[]> {
    const t = text.replace(/[^a-zA-Z0-9_.\-]/g, '');
    if (t.length < 3) return [];
    try {
      const r: any = await es.indices.resolveIndex({ name: `*${t}*`, expand_wildcards: ['open', 'hidden'] } as any);
      const out: ListedDataset[] = [];
      for (const ds of r.data_streams ?? []) {
        if (!ds.name.startsWith('.')) continue;
        out.push({ id: ds.name, type: 'data_stream', pattern: ds.name, timeField: ds.timestamp_field, memberNames: [...(ds.backing_indices ?? [])].sort(), members: ds.backing_indices?.length });
      }
      for (const a of r.aliases ?? []) {
        if (a.name.startsWith('.') && !a.name.startsWith('.kibana_') && out.length < 30) {
          out.push({ id: a.name, type: 'index_group', pattern: a.name, memberNames: [...(a.indices ?? [])].sort(), members: a.indices?.length });
        }
      }
      return out.slice(0, 30);
    } catch {
      return [];
    }
  }

  async filterReadable(es: ElasticsearchClient, ids: string[]): Promise<Set<string>> {
    if (!ids.length) return new Set();
    try {
      const res: any = await es.security.hasPrivileges({ index: [{ names: ids, privileges: ['read'] }] } as any);
      return new Set(ids.filter((id) => res.index?.[id]?.read));
    } catch (e: any) {
      // security disabled → everything the client can see is readable
      const reason = String(e?.meta?.body?.error?.reason ?? e?.message ?? '');
      if (/security.*(disabled|not enabled|must be (explicitly )?enabled)/i.test(reason)) return new Set(ids);
      // any other failure (timeout, cluster unavailable): nothing counts as readable
      this.logger.warn(`tocharian-ai: privilege check failed, no dataset treated as readable: ${reason}`);
      return new Set();
    }
  }

  // ---------- reading ----------

  async summaries(): Promise<Map<string, any>> {
    const reader = this.store;
    const map = new Map<string, any>();
    try {
      const res: any = await reader.search({
        index: this.indexName,
        size: 5000,
        query: { term: { kind: 'dataset' } },
        _source: { excludes: ['backing_indices'] },
      } as any);
      for (const h of res.hits.hits) map.set(h._source.dataset_id, h._source);
    } catch (e: any) {
      if (e?.meta?.statusCode !== 404) this.logger.debug(`tocharian-ai: cannot read profiles: ${e?.message}`);
    }
    return map;
  }

  async notes(scopes: string[], datasetId?: string): Promise<Note[]> {
    const reader = this.store;
    try {
      const filter: any[] = [{ term: { kind: 'note' } }, { terms: { scope: scopes } }];
      if (datasetId) filter.push({ bool: { should: [{ term: { dataset_id: datasetId } }, { bool: { must_not: { exists: { field: 'dataset_id' } } } }] } });
      const res: any = await reader.search({
        index: this.indexName,
        size: 200,
        query: { bool: { filter } },
        sort: [{ created_at: 'desc' }],
      } as any);
      return res.hits.hits.map((h: any) => ({
        id: h._id,
        text: h._source.text,
        dataset: h._source.dataset_id,
        scope: h._source.scope,
        confidence: h._source.confidence,
        createdBy: h._source.created_by,
        createdByKey: h._source.created_by_key,
        sessionId: h._source.session_id,
        createdAt: h._source.created_at,
      }));
    } catch (e: any) {
      if (e?.meta?.statusCode === 404) return [];
      throw e;
    }
  }

  async storedProfile(datasetId: string) {
    const reader = this.store;
    try {
      const res: any = await reader.search({
        index: this.indexName,
        size: 3000,
        query: { term: { dataset_id: datasetId } },
      } as any);
      let dataset: any;
      const fields: FieldProfile[] = [];
      for (const h of res.hits.hits) {
        const s = h._source;
        if (s.kind === 'dataset') dataset = s;
        else if (s.kind === 'field')
          fields.push({
            dataset: datasetId,
            field: s.field,
            type: s.field_type,
            meaning: s.meaning,
            confidence: s.confidence,
            source: s.source,
            topValues: s.top_values,
            conflictTypes: s.conflict_types,
            firstSeenIndex: s.first_seen_index,
            masked: s.masked,
            sensitivity: s.sensitivity
              ? {
                  level: s.sensitivity.level,
                  action: s.sensitivity.action,
                  source: s.sensitivity.source,
                  reason: s.sensitivity.reason,
                  updatedBy: s.sensitivity.updated_by,
                  updatedAt: s.sensitivity.updated_at,
                }
              : undefined,
            updatedBy: s.updated_by,
            updatedAt: s.updated_at,
          });
      }
      return dataset ? { dataset, fields } : undefined;
    } catch (e: any) {
      if (e?.meta?.statusCode === 404) return undefined;
      throw e;
    }
  }

  toSummary(listed: ListedDataset | undefined, stored: any): DatasetSummary {
    return {
      id: listed?.id ?? stored?.dataset_id,
      type: listed?.type ?? stored?.type,
      pattern: listed?.pattern ?? stored?.pattern,
      members: listed?.members ?? stored?.members,
      description: stored?.description,
      descriptionSource: stored?.description_source,
      docCount: stored?.doc_count,
      timeField: stored?.time_field ?? listed?.timeField,
      timeRange: stored ? { min: stored.time_min, max: stored.time_max } : undefined,
      fieldCount: stored?.field_count,
      confirmedRatio: stored?.confirmed_ratio,
      pendingFields: stored?.pending_fields,
      conflicts: stored?.conflicts,
      scannedAt: stored?.scanned_at,
    };
  }

  private readonly sampleCache = new Map<string, { at: number; values: Map<string, Set<string>> }>();

  /** Of the stored samples, the values this user's own search finds (in the newest member, like the scan). */
  async visibleSamples(viewer: { es: ElasticsearchClient; owner: string }, datasetId: string, index: string, fields: FieldProfile[]): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    const sampled = fields.filter((f) => f.topValues?.length);
    if (!sampled.length) return out;
    const key = `${viewer.owner}\u0000${datasetId}\u0000${sampled.map((f) => `${f.field}=${f.topValues!.join('\u0001')}`).join('\u0002')}`;
    const hit = this.sampleCache.get(key);
    if (hit && Date.now() - hit.at < 300_000) return hit.values;
    try {
      const aggs = Object.fromEntries(
        sampled.map((f, i) => [
          `v${i}`,
          f.type === 'boolean'
            ? { terms: { field: f.field, size: 2 } }
            : { terms: { field: f.field, size: f.topValues!.length, include: f.topValues } },
        ])
      );
      const r: any = await viewer.es.search(
        { index, size: 0, ignore_unavailable: true, allow_no_indices: true, expand_wildcards: ['open', 'hidden'], timeout: '10s', aggs } as any,
        { requestTimeout: 20_000 }
      );
      sampled.forEach((f, i) => {
        const keys = (r?.aggregations?.[`v${i}`]?.buckets ?? []).map((b: any) => String(b.key_as_string ?? b.key).slice(0, 80));
        out.set(f.field, new Set(keys));
      });
    } catch (e: any) {
      // not checkable (no read access, timeout): no samples for this user
      this.logger.debug(`tocharian-ai: sample check of ${datasetId} failed, no samples shown: ${e?.message}`);
      return new Map();
    }
    if (this.sampleCache.size > 500) this.sampleCache.clear();
    this.sampleCache.set(key, { at: Date.now(), values: out });
    return out;
  }

  /**
   * A profile as one user sees it. The value samples were taken by whoever scanned the dataset;
   * each user gets only those that their own search returns (document and field level security),
   * and none when that cannot be checked.
   */
  async getProfile(
    datasetId: string,
    listed: ListedDataset | undefined,
    scopes: string[],
    viewer: { es: ElasticsearchClient; owner: string }
  ): Promise<DatasetProfile | undefined> {
    const stored = await this.storedProfile(datasetId);
    if (!stored) return undefined;
    const notes = await this.notes(scopes, datasetId);
    const pattern = listed?.pattern ?? stored.dataset.pattern ?? datasetId;
    const members: string[] = stored.dataset.backing_indices ?? listed?.members ?? [];
    const visible = await this.visibleSamples(viewer, datasetId, members[members.length - 1] ?? pattern, stored.fields);
    const fields = stored.fields.map((f) => (f.topValues?.length ? { ...f, topValues: f.topValues.filter((v) => visible.get(f.field)?.has(v)) } : f));
    for (const f of fields) if (f.topValues && !f.topValues.length) delete f.topValues;
    return {
      ...this.toSummary(listed, stored.dataset),
      fields: sortFields(fields),
      notes,
      backingIndices: stored.dataset.backing_indices,
    };
  }

  // ---------- scanning ----------

  async scan(
    es: ElasticsearchClient,
    ds: ListedDataset,
    opts: { dataViewNames?: Map<string, { name?: string; timeField?: string }>; user?: string } = {}
  ): Promise<void> {
    const writer = this.store;
    await this.ensureIndex();
    const started = Date.now();
    const caps: any = await es.fieldCaps({
      index: ds.pattern,
      fields: '*',
      include_unmapped: true,
      ignore_unavailable: true,
      allow_no_indices: true,
      expand_wildcards: ['open', 'hidden'],
    } as any);
    const members: string[] = ds.memberNames;
    const fields: FieldProfile[] = [];
    const typeList: string[] = [];
    for (const [name, byType] of Object.entries<any>(caps.fields ?? {})) {
      if (name.startsWith('_')) continue;
      const types = Object.keys(byType).filter((t) => t !== 'unmapped');
      if (!types.length || types.every((t) => SKIP_TYPES.has(t))) continue;
      const mainTypes = types.filter((t) => !SKIP_TYPES.has(t));
      let firstSeen: string | undefined;
      const unmappedIn: string[] | undefined = byType.unmapped?.indices;
      if (unmappedIn?.length && members.length > 1) {
        const missing = new Set(unmappedIn);
        firstSeen = members.find((m) => !missing.has(m));
      }
      const ecs = ECS_FIELDS[name];
      fields.push({
        dataset: ds.id,
        field: name,
        type: mainTypes.join(' / '),
        meaning: ecs ? ecs[1] : undefined,
        confidence: ecs ? 'ecs' : 'auto',
        source: ecs ? 'ECS' : undefined,
        conflictTypes: mainTypes.length > 1 ? mainTypes : undefined,
        firstSeenIndex: firstSeen && firstSeen !== members[0] ? firstSeen : undefined,
        sensitivity: autoSensitivity(name),
      });
      typeList.push(`${name}:${mainTypes.join('|')}`);
    }

    const tCaps = Date.now() - started;
    const prevP = this.storedProfile(ds.id).catch(() => undefined);
    // mapping _meta descriptions from the newest member
    let datasetMeta: string | undefined;
    const latest = members[members.length - 1];
    const mappingP = latest ? es.indices.getMapping({ index: latest, expand_wildcards: ['open', 'hidden'] } as any).catch(() => undefined) : Promise.resolve(undefined);
    if (latest) {
      try {
        const m: any = await mappingP;
        const mapping = m?.[latest]?.mappings ?? Object.values<any>(m ?? {})[0]?.mappings;
        datasetMeta = mapping?._meta?.description;
        const metaByField = new Map<string, string>();
        walkProps(mapping?.properties, '', (path, prop) => {
          if (prop?.meta?.description) metaByField.set(path, prop.meta.description);
        });
        for (const f of fields) {
          const d = metaByField.get(f.field);
          if (d && f.confidence !== 'ecs') {
            f.meaning = d;
            f.confidence = 'meta';
            f.source = '_meta';
          }
        }
      } catch (e: any) {
        this.logger.debug(`tocharian-ai: getMapping failed for ${latest}: ${e?.message}`);
      }
    }

    const dvInfo = opts.dataViewNames?.get(ds.pattern) ?? opts.dataViewNames?.get(ds.id);
    const timeField = pickTimeField(fields, [ds.timeField, dvInfo?.timeField]);

    // stats: doc count from index stats (cheap), time range from the oldest and newest
    // member only, value samples from the newest member only — never a full scan.
    // fields marked sensitive in any dataset (the rules are global by field name) are not sampled;
    // if the rules cannot be read, no values are sampled at all
    const rules = await this.sensitiveFields().catch(() => undefined);
    const valueFields = rules ? pickValueFields(fields).filter((f) => !rules.has(f) && !rules.has(f.replace(/\.keyword$/, ''))) : [];
    let docCount: number | undefined;
    const first = members[0] ?? ds.pattern;
    const last = members[members.length - 1] ?? ds.pattern;
    const reqOpts = { requestTimeout: 20_000 };
    const common = { size: 0, ignore_unavailable: true, allow_no_indices: true, expand_wildcards: ['open', 'hidden'], timeout: '10s' };
    const [statsR, minR, maxR] = await Promise.all([
      es.indices.stats({ index: ds.pattern, metric: 'docs', expand_wildcards: ['open', 'hidden'] } as any).catch(() => undefined),
      timeField ? es.search({ index: first, ...common, aggs: { tmin: { min: { field: timeField } } } } as any, reqOpts).catch(() => undefined) : undefined,
      es
        .search(
          {
            index: last,
            ...common,
            aggs: {
              ...(timeField ? { tmax: { max: { field: timeField } } } : {}),
              ...(valueFields.length
                ? { sample: { sampler: { shard_size: 1000 }, aggs: Object.fromEntries(valueFields.map((f, i) => [`v${i}`, { terms: { field: f, size: 6 } }])) } }
                : {}),
            },
          } as any,
          reqOpts
        )
        .catch(() => undefined),
    ]);
    docCount = (statsR as any)?._all?.primaries?.docs?.count;
    (ds as any)._tmin = (minR as any)?.aggregations?.tmin?.value_as_string;
    (ds as any)._tmax = (maxR as any)?.aggregations?.tmax?.value_as_string;
    valueFields.forEach((f, i) => {
      const buckets = (maxR as any)?.aggregations?.sample?.[`v${i}`]?.buckets ?? [];
      const fp = fields.find((x) => x.field === f);
      if (fp && buckets.length) fp.topValues = buckets.map((x: any) => String(x.key_as_string ?? x.key).slice(0, 80));
      if (fp && !fp.sensitivity && fp.topValues?.length) fp.sensitivity = autoSensitivity(fp.field, fp.topValues);
    });

    const tStats = Date.now() - started;
    // keep what people taught us
    const prev = await prevP;
    const prevFields = new Map((prev?.fields ?? []).map((f) => [f.field, f]));
    for (const f of fields) {
      const p = prevFields.get(f.field);
      if (p && PRESERVE.includes(p.confidence)) {
        f.meaning = p.meaning;
        f.confidence = p.confidence;
        f.source = p.source;
        f.updatedBy = p.updatedBy;
        f.updatedAt = p.updatedAt;
      }
      // an administrator's decision always wins over the rules
      if (p?.sensitivity?.source === 'manual') f.sensitivity = p.sensitivity;
      f.masked = f.sensitivity?.level === 'sensitive' || undefined;
    }
    let description = prev?.dataset?.description;
    let descriptionSource: Confidence | undefined = prev?.dataset?.description_source;
    if (!description || !PRESERVE.includes(descriptionSource as Confidence)) {
      if (datasetMeta) {
        description = datasetMeta;
        descriptionSource = 'meta';
      } else {
        description = dvInfo?.name ?? describeByName(ds);
        descriptionSource = 'auto';
      }
    }

    const confirmed = fields.filter((f) => f.confidence !== 'auto').length;
    const now = new Date().toISOString();
    const datasetDoc = {
      kind: 'dataset',
      dataset_id: ds.id,
      type: ds.type,
      pattern: ds.pattern,
      members: ds.members,
      backing_indices: members.slice(-50),
      description,
      description_source: descriptionSource,
      doc_count: docCount,
      time_field: timeField,
      time_min: (ds as any)._tmin,
      time_max: (ds as any)._tmax,
      field_count: fields.length,
      confirmed_ratio: fields.length ? Math.round((confirmed / fields.length) * 100) / 100 : 0,
      pending_fields: fields.filter((f) => f.confidence === 'auto').length,
      conflicts: fields.filter((f) => f.conflictTypes).length,
      mapping_hash: crypto.createHash('sha1').update(typeList.sort().join(',')).digest('hex'),
      scanned_at: now,
      scan_ms: Date.now() - started,
      scan_caps_ms: tCaps,
      scan_stats_ms: tStats,
    };
    const body: any[] = [{ index: { _id: `ds::${ds.id}` } }, datasetDoc];
    for (const f of fields.slice(0, 2500)) {
      body.push({ index: { _id: `f::${ds.id}::${f.field}` } });
      body.push({
        kind: 'field',
        dataset_id: ds.id,
        field: f.field,
        field_type: f.type,
        meaning: f.meaning,
        confidence: f.confidence,
        source: f.source,
        top_values: f.masked ? undefined : f.topValues,
        conflict_types: f.conflictTypes,
        first_seen_index: f.firstSeenIndex,
        masked: f.masked,
        sensitivity: f.sensitivity ? sensitivityDoc(f.sensitivity) : undefined,
        updated_by: f.updatedBy,
        updated_at: f.updatedAt ?? now,
      });
    }
    // drop fields that disappeared (only needed on rescans)
    if (prev) await writer.deleteByQuery({
      index: this.indexName,
      refresh: false,
      conflicts: 'proceed',
      query: { bool: { filter: [{ term: { kind: 'field' } }, { term: { dataset_id: ds.id } }], must_not: { terms: { field: fields.map((f) => f.field).slice(0, 60000) } } } },
    } as any).catch(() => undefined);
    const bulk: any = await writer.bulk({ index: this.indexName, refresh: true, operations: body } as any);
    this.logger.debug(`scan ${ds.id}: caps ${tCaps}ms, stats ${tStats}ms, total ${Date.now() - started}ms, ${fields.length} fields`);
    if (bulk.errors) {
      const first = bulk.items.find((i: any) => i.index?.error)?.index?.error;
      throw new Error(`Profile write failed: ${first?.type}: ${first?.reason}`);
    }
  }

  // ---------- writing knowledge ----------

  async setField(datasetId: string, field: string, meaning: string, confidence: Confidence, user: string) {
    const writer = this.store;
    await this.ensureIndex();
    await writer.update({
      index: this.indexName,
      id: `f::${datasetId}::${field}`,
      refresh: 'wait_for',
      doc: { meaning, confidence, source: confidence === 'confirmed' ? 'confirmed' : 'conversation', updated_by: user, updated_at: new Date().toISOString() },
      upsert: { kind: 'field', dataset_id: datasetId, field, field_type: 'unknown', meaning, confidence, source: 'conversation', updated_by: user, updated_at: new Date().toISOString() },
    } as any);
    await this.recount(datasetId);
  }

  /** Administrator decision: sensitive (with how to mask) or explicitly not sensitive. */
  async setSensitivity(datasetId: string, field: string, level: 'sensitive' | 'none', action: MaskAction, user: string) {
    const writer = this.store;
    await this.ensureIndex();
    const sensitivity = sensitivityDoc({ level, action, source: 'manual', updatedBy: user, updatedAt: new Date().toISOString() });
    await writer.update({
      index: this.indexName,
      id: `f::${datasetId}::${field}`,
      refresh: 'wait_for',
      doc: { sensitivity, masked: level === 'sensitive', ...(level === 'sensitive' ? { top_values: null } : {}) },
      upsert: { kind: 'field', dataset_id: datasetId, field, field_type: 'unknown', confidence: 'auto', sensitivity, masked: level === 'sensitive' },
    } as any);
    this.sensitiveCache = undefined;
  }

  private sensitiveCache?: { at: number; value: Map<string, MaskRule> };

  /**
   * Every field marked sensitive in any dataset, by field name. Applied to all
   * results regardless of the dataset they come from (safer than per dataset:
   * a field name sensitive somewhere is treated as sensitive everywhere).
   */
  async sensitiveFields(): Promise<Map<string, MaskRule>> {
    const reader = this.store;
    if (this.sensitiveCache && Date.now() - this.sensitiveCache.at < 30_000) return this.sensitiveCache.value;
    const map = new Map<string, MaskRule>();
    try {
      const res: any = await reader.search({
        index: this.indexName,
        size: 0,
        query: { bool: { filter: [{ term: { kind: 'field' } }, { term: { 'sensitivity.level': 'sensitive' } }] } },
        aggs: { f: { terms: { field: 'field', size: 5000 }, aggs: { a: { terms: { field: 'sensitivity.action', size: 3 } } } } },
      } as any);
      const rank: Record<string, number> = { drop: 3, pseudonymize: 2, partial: 1 };
      for (const b of res.aggregations?.f?.buckets ?? []) {
        // the strictest action wins when datasets disagree
        const actions: string[] = (b.a?.buckets ?? []).map((x: any) => x.key);
        const action = (actions.sort((x, y) => (rank[y] ?? 0) - (rank[x] ?? 0))[0] ?? 'pseudonymize') as MaskAction;
        map.set(b.key, { action });
      }
    } catch (e: any) {
      if (e?.meta?.statusCode !== 404) {
        // never mask with an empty rule set because the rules could not be read: keep the last
        // rules read, or refuse to run (the caller fails the turn)
        this.logger.warn(`tocharian-ai: cannot read sensitive fields: ${e?.message}`);
        if (this.sensitiveCache) return this.sensitiveCache.value;
        throw new Error('The masking rules cannot be read right now; try again in a moment.');
      }
    }
    this.sensitiveCache = { at: Date.now(), value: map };
    return map;
  }

  async setDescription(datasetId: string, description: string, user: string) {
    const writer = this.store;
    await this.ensureIndex();
    await writer.update({
      index: this.indexName,
      id: `ds::${datasetId}`,
      refresh: 'wait_for',
      doc: { description, description_source: 'confirmed', updated_by: user },
      upsert: { kind: 'dataset', dataset_id: datasetId, description, description_source: 'confirmed', updated_by: user },
    } as any);
  }

  async addNote(note: Omit<Note, 'id'>): Promise<string> {
    const writer = this.store;
    await this.ensureIndex();
    const id = `n::${crypto.randomUUID()}`;
    await writer.index({
      index: this.indexName,
      id,
      refresh: 'wait_for',
      document: {
        kind: 'note',
        text: note.text,
        dataset_id: note.dataset,
        scope: note.scope,
        confidence: note.confidence,
        created_by: note.createdBy,
        created_by_key: note.createdByKey,
        session_id: note.sessionId,
        created_at: new Date().toISOString(),
      },
    } as any);
    return id;
  }

  async updateNote(id: string, doc: Partial<{ text: string; confidence: Confidence; scope: string }>) {
    await this.store.update({ index: this.indexName, id, refresh: 'wait_for', doc } as any);
  }

  async deleteNote(id: string) {
    await this.store.delete({ index: this.indexName, id, refresh: 'wait_for' } as any);
  }

  private async recount(datasetId: string) {
    const writer = this.store;
    try {
      const res: any = await writer.search({
        index: this.indexName,
        size: 0,
        query: { bool: { filter: [{ term: { kind: 'field' } }, { term: { dataset_id: datasetId } }] } },
        aggs: { c: { terms: { field: 'confidence', size: 10 } } },
        track_total_hits: true,
      } as any);
      const total = res.hits.total.value || 0;
      const auto = res.aggregations.c.buckets.find((b: any) => b.key === 'auto')?.doc_count ?? 0;
      await writer.update({
        index: this.indexName,
        id: `ds::${datasetId}`,
        refresh: 'wait_for',
        doc: { confirmed_ratio: total ? Math.round(((total - auto) / total) * 100) / 100 : 0, pending_fields: auto },
      } as any);
    } catch {
      /* dataset doc may not exist yet */
    }
  }

  // ---------- model formatting ----------

  /**
   * The profile as text for the model. With the conversation's masker, the global masking rules
   * apply too (a field sensitive in another dataset shows no sample values here) and descriptions,
   * meanings and notes written by people go through the masker.
   */
  formatForModel(p: DatasetProfile, maxFields = 120, mask?: Pick<Masker, 'ruleFor' | 'maskText'>): string {
    const text = (s: string) => (mask ? mask.maskText(s) : s);
    const lines: string[] = [];
    lines.push(`Dataset: ${p.id} (${p.type}, query it as ${p.pattern})`);
    if (p.description) lines.push(`Purpose: ${text(p.description)} [${p.descriptionSource}]`);
    if (p.docCount !== undefined) lines.push(`Documents: ${p.docCount}`);
    if (p.timeField) lines.push(`Time field: ${p.timeField}${p.timeRange?.min ? `, data from ${p.timeRange.min} to ${p.timeRange.max}` : ''}`);
    lines.push(`Fields (${p.fields.length} total, showing ${Math.min(maxFields, p.fields.length)}; confidence: confirmed > learned > meta > ecs > auto):`);
    for (const f of p.fields.slice(0, maxFields)) {
      const parts = [`- ${f.field} (${f.type})`];
      if (f.meaning) parts.push(`: ${text(f.meaning.slice(0, 140))} [${f.confidence}]`);
      else parts.push(' [meaning unknown]');
      const rule = mask?.ruleFor(f.field);
      const action = f.sensitivity?.level === 'sensitive' ? f.sensitivity.action : rule?.action;
      if (action) parts.push(action === 'drop' ? ' SENSITIVE: not available' : ' SENSITIVE: values appear as code names like EMAIL_1a2b3c4d; use the code name as-is in queries');
      else if (f.topValues?.length) parts.push(` values e.g. ${f.topValues.slice(0, 5).map((v) => JSON.stringify(v)).join(', ')}`);
      if (f.conflictTypes) parts.push(` TYPE CONFLICT across indices: ${f.conflictTypes.join(' vs ')}`);
      if (f.firstSeenIndex) parts.push(` (only present since ${f.firstSeenIndex})`);
      lines.push(parts.join(''));
    }
    if (p.notes.length) {
      lines.push('Notes:');
      for (const n of p.notes.slice(0, 20)) lines.push(`- ${text(n.text)} [${n.confidence}]`);
    }
    return lines.join('\n');
  }
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function walkProps(props: any, prefix: string, fn: (path: string, prop: any) => void) {
  if (!props) return;
  for (const [k, v] of Object.entries<any>(props)) {
    const path = prefix ? `${prefix}.${k}` : k;
    fn(path, v);
    if (v?.properties) walkProps(v.properties, path, fn);
    if (v?.fields) walkProps(v.fields, path, fn);
  }
}

const VALUE_HINT = /(^|\.)(type|kind|category|action|outcome|status|state|level|name|dataset|module|code|provider|method|result|severity|protocol)$/;

function pickValueFields(fields: FieldProfile[]): string[] {
  const kw = fields.filter((f) => (f.type === 'keyword' || f.type === 'constant_keyword' || f.type === 'boolean') && !f.masked && f.sensitivity?.level !== 'sensitive' && !f.conflictTypes);
  const score = (f: FieldProfile) => (f.confidence === 'auto' ? 2 : 0) + (VALUE_HINT.test(f.field) ? 3 : 0) - f.field.split('.').length * 0.1;
  return kw
    .sort((a, b) => score(b) - score(a))
    .slice(0, 14)
    .map((f) => f.field);
}

function sortFields(fields: FieldProfile[]): FieldProfile[] {
  const rank: Record<string, number> = { confirmed: 0, learned: 1, meta: 2, auto: 3, ecs: 4 };
  return [...fields].sort((a, b) => (rank[a.confidence] ?? 9) - (rank[b.confidence] ?? 9) || a.field.localeCompare(b.field));
}

function pickTimeField(fields: FieldProfile[], preferred: Array<string | undefined>): string | undefined {
  const dates = fields.filter((f) => /^date(_nanos)?$/.test(f.type));
  for (const p of preferred) if (p && dates.some((f) => f.field === p)) return p;
  const score = (n: string) =>
    (n === '@timestamp' ? 100 : 0) +
    (/timestamp/i.test(n) ? 40 : 0) +
    (/(^|[._])(event|log|created|ingested|order|request|occurred|start)/i.test(n) ? 20 : 0) +
    (/(time|date|_at)$/i.test(n) ? 10 : 0) -
    (/(birth|expir|valid|deleted|updated|modified|install|first_seen|last_seen)/i.test(n) ? 80 : 0) -
    n.split('.').length;
  return dates.sort((a, b) => score(b.field) - score(a.field))[0]?.field;
}

function describeByName(ds: { id: string; type: string }): string {
  if (ds.type === 'data_stream') {
    const m = ds.id.match(/^(logs|metrics|traces|synthetics|profiling)-(.+)-([^-]+)$/);
    if (m) return `${m[1]} data, dataset ${m[2]}, namespace ${m[3]}`;
  }
  return '';
}

function autoSensitivity(field: string, samples?: string[]): FieldSensitivity | undefined {
  const reason = suggestSensitivity(field, samples);
  return reason ? { level: 'sensitive', action: defaultAction(field), source: 'auto', reason } : undefined;
}

function sensitivityDoc(x: FieldSensitivity) {
  return { level: x.level, action: x.action, source: x.source, reason: x.reason, updated_by: x.updatedBy, updated_at: x.updatedAt };
}
