import type { ISavedObjectsRepository, Logger, SavedObjectsClientContract } from '@kbn/core/server';
import type { EncryptedSavedObjectsClient } from '@kbn/encrypted-saved-objects-plugin/server';
import {
  CHANGE_AREAS,
  CONFIG_ID,
  DEFAULT_SETTINGS,
  MODEL_FIELDS,
  NEW_MODEL,
  type ModelChoice,
  type ModelConnection,
  type SecretStatus,
  SO_CONFIG,
  SO_SECRET,
  type TocharianAiSettings,
} from '../../common';

export interface SecretAttrs {
  provider: string;
  baseUrl: string;
  apiKey: string;
}

export class SettingsService {
  private cache?: { at: number; value: TocharianAiSettings };

  constructor(
    private readonly repo: ISavedObjectsRepository,
    private readonly eso: EncryptedSavedObjectsClient,
    private readonly logger: Logger,
    private readonly preconfiguredKey?: string
  ) {}

  /** Stored settings; the run fields (provider, baseUrl, model, …) describe the default model. */
  async get(): Promise<TocharianAiSettings> {
    if (this.cache && Date.now() - this.cache.at < 5000) return this.cache.value;
    let value: TocharianAiSettings = { ...DEFAULT_SETTINGS };
    try {
      const so = await this.repo.get<Partial<TocharianAiSettings>>(SO_CONFIG, CONFIG_ID);
      value = { ...DEFAULT_SETTINGS, ...so.attributes };
      // replaced by Kibana's xpack.actions.allowedHosts in 0.4.6
      delete (value as any).allowedHosts;
    } catch (e: any) {
      if (e?.output?.statusCode !== 404) throw e;
    }
    value = withModels(value);
    this.cache = { at: Date.now(), value };
    return value;
  }

  async save(next: Partial<TocharianAiSettings>): Promise<TocharianAiSettings> {
    const current = await this.get();
    const clean = sanitize(next);
    // clients from before 0.5.0 send one model in the run fields: it updates the default model
    const flat = MODEL_FIELDS.filter((k) => k in next);
    if (flat.length && !('models' in next)) {
      const models = current.models.map((m) => ({ ...m }));
      let d = models.find((m) => m.id === current.defaultModelId);
      if (!d) {
        d = { ...NEW_MODEL, id: CONFIG_ID };
        models.push(d);
        clean.defaultModelId = d.id;
      }
      const upd = cleanModel({ ...d, ...Object.fromEntries(flat.map((k) => [k, (next as any)[k]])) })!;
      if (!d.name || d.name === d.model) upd.name = upd.model;
      Object.assign(d, upd);
      clean.models = models;
    }
    const merged = withModels({ ...current, ...clean });
    // keys of removed models go with them
    const kept = new Set(merged.models.map((m) => m.id));
    for (const m of current.models) if (!kept.has(m.id)) await this.clearSecret(m.id);
    await this.repo.create(SO_CONFIG, merged, { id: CONFIG_ID, overwrite: true });
    this.cache = undefined;
    return merged;
  }

  /** The settings a run uses with the given model (default model when not given or not found). */
  forModel(settings: TocharianAiSettings, id?: string): TocharianAiSettings {
    const m = settings.models.find((x) => x.id === id) ?? settings.models.find((x) => x.id === settings.defaultModelId);
    if (!m) return { ...settings, model: '' };
    const out: any = { ...settings };
    for (const k of MODEL_FIELDS) out[k] = (m as any)[k];
    return out;
  }

  /** Models a user may pick: the shared ones and always the default. */
  choices(settings: TocharianAiSettings): ModelChoice[] {
    return settings.models
      .filter((m) => m.shared || m.id === settings.defaultModelId)
      .map((m) => ({ id: m.id, name: m.name || m.model, model: m.model, isDefault: m.id === settings.defaultModelId }));
  }

  /** A kibana.yml key (tocharianAi.modelApiKey) belongs to the default model. */
  private preconfiguredFor(settings: TocharianAiSettings, id: string) {
    return this.preconfiguredKey && id === settings.defaultModelId ? this.preconfiguredKey : undefined;
  }

  async secretStatus(settings: TocharianAiSettings, id = settings.defaultModelId): Promise<SecretStatus> {
    if (this.preconfiguredFor(settings, id)) return { isSet: true, boundToCurrentUrl: true, preconfigured: true };
    const m = settings.models.find((x) => x.id === id);
    try {
      const so = await this.repo.get<SecretAttrs>(SO_SECRET, secretId(id));
      return {
        isSet: true,
        boundToCurrentUrl: Boolean(m) && so.attributes.baseUrl === m!.baseUrl && so.attributes.provider === m!.provider,
        preconfigured: false,
      };
    } catch (e: any) {
      if (e?.output?.statusCode === 404) return { isSet: false, boundToCurrentUrl: false, preconfigured: false };
      throw e;
    }
  }

  async secretStatuses(settings: TocharianAiSettings): Promise<Record<string, SecretStatus>> {
    const out: Record<string, SecretStatus> = {};
    for (const m of settings.models) out[m.id] = await this.secretStatus(settings, m.id);
    return out;
  }

  /**
   * Must be written through a client that has the encryption extension (the internal
   * repository has none), otherwise the key would be stored in plain text.
   */
  async setSecret(id: string, apiKey: string, encryptingClient: SavedObjectsClientContract) {
    const settings = await this.get();
    const m = settings.models.find((x) => x.id === id);
    if (!m) throw new Error(`Unknown model ${id}`);
    // replace instead of overwrite, so an unreadable old value never blocks the update
    await this.clearSecret(id);
    await encryptingClient.create<SecretAttrs>(SO_SECRET, { provider: m.provider, baseUrl: m.baseUrl, apiKey }, { id: secretId(id), overwrite: true });
  }

  async clearSecret(id: string) {
    try {
      await this.repo.delete(SO_SECRET, secretId(id));
    } catch (e: any) {
      if (e?.output?.statusCode !== 404) throw e;
    }
  }

  /**
   * Decrypts the API key server side only, for run settings from forModel(). The key is bound to the
   * provider and base URL it was saved with: if the admin changes the URL, the old key is not used.
   */
  async getApiKey(settings: TocharianAiSettings, id = settings.defaultModelId): Promise<string | undefined> {
    const pre = this.preconfiguredFor(settings, id);
    if (pre) return pre;
    try {
      const so = await this.eso.getDecryptedAsInternalUser<SecretAttrs>(SO_SECRET, secretId(id));
      if (so.attributes.baseUrl !== settings.baseUrl || so.attributes.provider !== settings.provider) {
        this.logger.warn('tocharian-ai: stored API key is bound to a different model URL; ignoring it');
        return undefined;
      }
      return so.attributes.apiKey;
    } catch (e: any) {
      if (e?.output?.statusCode === 404) return undefined;
      this.logger.error(`tocharian-ai: cannot decrypt model API key (${e?.message ?? 'error'})`);
      return undefined;
    }
  }
}

/** The first model keeps the single key document of earlier versions. */
export function secretId(modelId: string) {
  return modelId === CONFIG_ID ? CONFIG_ID : `model-${modelId}`;
}

/**
 * Settings from before 0.5.0 hold one model in the run fields: it becomes the model "default".
 * The default and fallback ids always point at existing models, and the run fields describe the default.
 */
function withModels(v: TocharianAiSettings): TocharianAiSettings {
  let models = Array.isArray(v.models) ? v.models : [];
  if (!models.length && v.model) {
    const m: any = { ...NEW_MODEL, id: CONFIG_ID, name: v.model, shared: true };
    for (const k of MODEL_FIELDS) m[k] = (v as any)[k];
    models = [m];
  }
  const ids = new Set(models.map((m) => m.id));
  const defaultModelId = ids.has(v.defaultModelId) ? v.defaultModelId : models[0]?.id ?? '';
  const fallbackModelId = ids.has(v.fallbackModelId) ? v.fallbackModelId : '';
  const out: any = { ...v, models, defaultModelId, fallbackModelId };
  const d = models.find((m) => m.id === defaultModelId);
  for (const k of MODEL_FIELDS) out[k] = d ? (d as any)[k] : k === 'model' ? '' : (v as any)[k];
  return out;
}

function cleanModel(x: any): ModelConnection | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const id = String(x.id ?? '').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return undefined;
  const m: any = { id };
  for (const [k, def] of Object.entries(NEW_MODEL)) {
    const v = x[k];
    if (v === undefined || v === null) m[k] = def;
    else if (typeof def === 'number') m[k] = Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : def;
    else if (typeof def === 'boolean') m[k] = Boolean(v);
    else m[k] = String(v).trim();
  }
  if (m.provider !== 'openai' && m.provider !== 'anthropic') m.provider = 'openai';
  m.baseUrl = m.baseUrl.replace(/\/+$/, '');
  return m;
}

function sanitize(next: Partial<TocharianAiSettings>): Partial<TocharianAiSettings> {
  const out: Partial<TocharianAiSettings> = {};
  const d = DEFAULT_SETTINGS as any;
  for (const [k, v] of Object.entries(next)) {
    if (!(k in d) || v === undefined || v === null) continue;
    // the run fields are filled from the models, never saved on their own
    if ((MODEL_FIELDS as readonly string[]).includes(k)) continue;
    if (k === 'models') {
      if (!Array.isArray(v)) continue;
      const seen = new Set<string>();
      out.models = v.map(cleanModel).filter((m): m is ModelConnection => Boolean(m) && !seen.has(m!.id) && Boolean(seen.add(m!.id)));
      continue;
    }
    if (k === 'readWriteRoles') {
      if (Array.isArray(v)) out.readWriteRoles = [...new Set(v.map((r) => String(r).trim()).filter(Boolean))].slice(0, 200);
      continue;
    }
    if (k === 'readWriteChanges') {
      if (Array.isArray(v)) out.readWriteChanges = CHANGE_AREAS.filter((a) => (v as unknown[]).includes(a));
      continue;
    }
    const t = typeof d[k];
    if (t === 'number') {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) (out as any)[k] = n;
    } else if (t === 'boolean') (out as any)[k] = Boolean(v);
    else (out as any)[k] = String(v).trim();
  }
  if (out.questionLogging && !['full', 'hash', 'none'].includes(out.questionLogging)) delete out.questionLogging;
  return out;
}
