import type {
  CoreSetup,
  CoreStart,
  ElasticsearchClient,
  KibanaRequest,
  Logger,
  Plugin,
  PluginInitializerContext,
} from '@kbn/core/server';
import { DEFAULT_APP_CATEGORIES } from '@kbn/core/server';
import type { EncryptedSavedObjectsPluginSetup, EncryptedSavedObjectsPluginStart } from '@kbn/encrypted-saved-objects-plugin/server';
import type { FeaturesPluginSetup } from '@kbn/features-plugin/server';
import {
  APP_ID,
  LEGACY,
  PLUGIN_ID,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  PRIV_MANAGE,
  PRIV_USE,
  SO_CONFIG,
  SO_CONVERSATION,
  SO_LICENSE,
  SO_SECRET,
} from '../common';
import type { TocharianAiConfig } from '.';
import { SettingsService } from './lib/settings';
import { ProfileService } from './lib/profiles';
import { AuditService } from './lib/audit';
import { ConversationService } from './lib/conversations';
import { LicenseService } from './lib/license';
import { RunManager } from './lib/runs';
import { LegacyMigration } from './lib/migrate';
import { registerRoutes } from './routes';
import { setKibanaEgress } from './lib/llm';
import { registerWorkflowStep } from './workflows';

interface SetupDeps {
  features: FeaturesPluginSetup;
  encryptedSavedObjects: EncryptedSavedObjectsPluginSetup;
  security?: any;
  actions?: any;
  /** Elastic Workflows, see workflows.ts */
  workflowsExtensions?: any;
}
interface StartDeps {
  encryptedSavedObjects: EncryptedSavedObjectsPluginStart;
  security?: any;
  cases?: any;
  alerting?: any;
  actions?: any;
  ruleRegistry?: any;
}

export interface Services {
  config: TocharianAiConfig;
  logger: Logger;
  settings: SettingsService;
  profiles: ProfileService;
  audit: AuditService;
  conversations: ConversationService;
  license: LicenseService;
  runs: RunManager;
  migration: LegacyMigration;
  core: CoreStart;
  security?: any;
  pluginVersion: string;
  encryptionKeyConfigured: boolean;
  /** Kibana's own identity (or the service API key): reads and writes the profile index and the activity data stream. */
  store: ElasticsearchClient;
  spaceOf: (req: KibanaRequest) => string;
  /** pin the space of a request that has no space in its path (Workflows' fake requests) */
  setSpace: (req: KibanaRequest, space: string) => void;
  esVersion: () => Promise<string | undefined>;
  clusterUuid: () => Promise<string | undefined>;
  rulesClient: (req: KibanaRequest) => Promise<any | undefined>;
  casesClient: (req: KibanaRequest) => Promise<any | undefined>;
  actionsClient: (req: KibanaRequest) => Promise<any | undefined>;
  racClient: (req: KibanaRequest) => Promise<any | undefined>;
}

const CONVERSATION_MAPPINGS = {
  dynamic: false as const,
  properties: {
    user: { type: 'keyword' as const },
    title: { type: 'text' as const },
    updatedAt: { type: 'date' as const },
    running: { type: 'boolean' as const },
  },
};

export class TocharianAiPlugin implements Plugin<void, void, SetupDeps, StartDeps> {
  private readonly logger: Logger;
  private readonly config: TocharianAiConfig;
  private services?: Services;
  private encryptionKeyConfigured = false;
  private purgeTimer?: NodeJS.Timeout;
  private basePath?: CoreSetup['http']['basePath'];

  constructor(ctx: PluginInitializerContext<TocharianAiConfig>) {
    this.logger = ctx.logger.get();
    this.config = ctx.config.get();
  }

  public setup(core: CoreSetup<StartDeps>, deps: SetupDeps) {
    this.encryptionKeyConfigured = Boolean((deps.encryptedSavedObjects as any).canEncrypt);
    // the model URL follows the same outbound rules (xpack.actions.allowedHosts, proxy) as Kibana's connectors
    setKibanaEgress(deps.actions?.getActionsConfigurationUtilities?.());
    registerWorkflowStep(deps.workflowsExtensions, () => {
      if (!this.services) throw new Error('Tocharian AI is not started yet');
      return this.services;
    });

    const hidden = (name: string, namespaceType: 'agnostic' | 'single', mappings: any = { dynamic: false, properties: {} }) =>
      core.savedObjects.registerType({ name, hidden: true, namespaceType, mappings, management: { importableAndExportable: false } });

    hidden(SO_CONFIG, 'agnostic');
    hidden(SO_SECRET, 'agnostic');
    hidden(SO_LICENSE, 'agnostic');
    hidden(SO_CONVERSATION, 'single', CONVERSATION_MAPPINGS);
    // types of the previous version, kept registered so existing documents can be read and moved
    hidden(LEGACY.SO_CONFIG, 'agnostic');
    hidden(LEGACY.SO_SECRET, 'agnostic');
    hidden(LEGACY.SO_CONVERSATION, 'single', {
      dynamic: false,
      properties: { user: { type: 'keyword' }, title: { type: 'text' }, updatedAt: { type: 'date' } },
    });

    for (const type of [SO_SECRET, LEGACY.SO_SECRET]) {
      deps.encryptedSavedObjects.registerType({
        type,
        attributesToEncrypt: new Set(['apiKey']),
        attributesToIncludeInAAD: new Set(['provider', 'baseUrl']),
        // single well-known document per cluster
        enforceRandomId: false,
      } as any);
    }

    deps.features.registerKibanaFeature({
      id: PLUGIN_ID,
      name: PLUGIN_NAME,
      order: 2000,
      category: DEFAULT_APP_CATEGORIES.kibana,
      app: [APP_ID, 'kibana'],
      management: { kibana: [APP_ID] },
      privileges: {
        all: {
          app: [APP_ID, 'kibana'],
          api: [PRIV_USE, PRIV_MANAGE],
          management: { kibana: [APP_ID] },
          savedObject: { all: [], read: [] },
          ui: ['show', 'manage'],
        },
        read: {
          app: [APP_ID, 'kibana'],
          api: [PRIV_USE],
          savedObject: { all: [], read: [] },
          ui: ['show'],
        },
      },
    } as any);

    this.basePath = core.http.basePath;
    registerRoutes(core.http.createRouter(), () => {
      if (!this.services) throw new Error('Tocharian AI is not started yet');
      return this.services;
    });
  }

  public start(core: CoreStart, deps: StartDeps) {
    const types = [SO_CONFIG, SO_SECRET, SO_LICENSE, SO_CONVERSATION, LEGACY.SO_CONFIG, LEGACY.SO_SECRET, LEGACY.SO_CONVERSATION];
    const repo = core.savedObjects.createInternalRepository(types);
    const eso = deps.encryptedSavedObjects.getClient({ includedHiddenTypes: [SO_SECRET, LEGACY.SO_SECRET] });
    const settings = new SettingsService(repo, eso, this.logger, this.config.modelApiKey);
    const store: ElasticsearchClient = this.config.serviceApiKey
      ? core.elasticsearch.client.asScoped({ headers: { authorization: `ApiKey ${this.config.serviceApiKey}` } } as any).asCurrentUser
      : core.elasticsearch.client.asInternalUser;
    const profiles = new ProfileService(this.config.profileIndex, this.logger.get('profiles'), store);
    const audit = new AuditService(this.logger.get('audit'), this.config.auditDataStream, store);
    const conversations = new ConversationService(repo);
    const runs = new RunManager(conversations, this.logger);
    const migration = new LegacyMigration({
      repo,
      eso,
      profiles,
      audit,
      profileIndex: this.config.profileIndex,
      auditDataStream: this.config.auditDataStream,
      store,
      logger: this.logger,
    });
    const basePath = this.basePath!;
    // requests made by Workflows carry their space in the workflow context, not in the path
    const spaceOverride = new WeakMap<object, string>();
    let esInfo: { version?: string; uuid?: string } | undefined;
    const info = async () => {
      if (esInfo) return esInfo;
      try {
        const r: any = await core.elasticsearch.client.asInternalUser.info();
        esInfo = { version: r.version?.number, uuid: r.cluster_uuid };
      } catch {
        /* ignore */
      }
      return esInfo ?? {};
    };
    const license = new LicenseService(repo, this.logger, {
      clusterUuid: async () => (await info()).uuid,
      es: store,
      index: this.config.profileIndex,
      ensureIndex: () => profiles.ensureIndex(),
    });

    this.services = {
      config: this.config,
      logger: this.logger,
      settings,
      profiles,
      audit,
      conversations,
      license,
      runs,
      migration,
      core,
      security: deps.security,
      pluginVersion: PLUGIN_VERSION,
      encryptionKeyConfigured: this.encryptionKeyConfigured,
      store,
      spaceOf: (req) => {
        const forced = spaceOverride.get(req);
        if (forced) return forced;
        const p: string = basePath.get(req) || '';
        const m = p.match(/\/s\/([^/]+)/);
        return m ? decodeURIComponent(m[1]) : 'default';
      },
      setSpace: (req, space) => {
        spaceOverride.set(req, space);
        // Kibana's own clients (saved objects, rules, cases, alerts) take the space from the request's
        // base path; a fake request (Workflows) has none, so it would read the default space
        if (space !== 'default' && !/\/s\/[^/]+/.test(basePath.get(req) || '')) {
          try {
            // declared on IBasePath up to 9.4, still there at run time in 9.5 (Spaces sets it this way)
            const bp: any = basePath;
            if (typeof bp.set !== 'function') throw new Error('basePath.set is not available');
            bp.set(req, `/s/${encodeURIComponent(space)}`);
          } catch (e: any) {
            this.logger.warn(`tocharian-ai: cannot set the space ${space} on a request: ${e?.message}`);
          }
        }
      },
      esVersion: async () => (await info()).version,
      clusterUuid: async () => (await info()).uuid,
      rulesClient: async (req) => {
        try {
          return await deps.alerting?.getRulesClientWithRequest?.(req);
        } catch (e: any) {
          this.logger.debug(`tocharian-ai: rules client unavailable: ${e?.message}`);
          return undefined;
        }
      },
      casesClient: async (req) => {
        try {
          return await deps.cases?.getCasesClientWithRequest?.(req);
        } catch (e: any) {
          this.logger.debug(`tocharian-ai: cases client unavailable: ${e?.message}`);
          return undefined;
        }
      },
      actionsClient: async (req) => {
        try {
          return await deps.actions?.getActionsClientWithRequest?.(req);
        } catch (e: any) {
          this.logger.debug(`tocharian-ai: actions client unavailable: ${e?.message}`);
          return undefined;
        }
      },
      racClient: async (req) => {
        try {
          return await deps.ruleRegistry?.getRacClientWithRequest?.(req);
        } catch (e: any) {
          this.logger.debug(`tocharian-ai: alerts client unavailable: ${e?.message}`);
          return undefined;
        }
      },
    };

    const purge = async () => {
      try {
        const s = await settings.get();
        const n = await conversations.purgeOlderThan(s.retentionDays);
        if (n) this.logger.info(`tocharian-ai: deleted ${n} conversation(s) older than ${s.retentionDays} days`);
      } catch (e: any) {
        this.logger.debug(`tocharian-ai: purge failed: ${e?.message}`);
      }
    };
    setTimeout(purge, 60_000).unref?.();
    this.purgeTimer = setInterval(purge, 24 * 3600_000);
    this.purgeTimer.unref?.();
  }

  public stop() {
    if (this.purgeTimer) clearInterval(this.purgeTimer);
  }
}
