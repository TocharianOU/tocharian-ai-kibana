export const PLUGIN_ID = 'tocharianAi';
export const PLUGIN_NAME = 'Tocharian AI';
export const PLUGIN_VERSION = '1.0.0';
export const APP_ID = 'tocharianAi';
export const API_BASE = '/internal/tocharian_ai';

export const SO_CONFIG = 'tocharian-ai-config';
export const SO_SECRET = 'tocharian-ai-secret';
export const SO_CONVERSATION = 'tocharian-ai-conversation';
export const SO_LICENSE = 'tocharian-ai-license';
export const CONFIG_ID = 'default';

/** Storage names used before the product was renamed (plugin id "dataAi"); migrated on start. */
export const LEGACY = {
  SO_CONFIG: 'data-ai-config',
  SO_SECRET: 'data-ai-secret',
  SO_CONVERSATION: 'data-ai-conversation',
  PROFILE_INDEX: 'data-ai-profiles',
  AUDIT_DATA_STREAM: 'data-ai-audit',
  /** 0.2.0 kept them outside ".kibana-" and wrote with the user's identity */
  PROFILE_INDEX_V120: 'tocharian-ai-profiles',
  AUDIT_DATA_STREAM_V120: 'tocharian-ai-audit',
} as const;

export const PRIV_USE = 'tocharianAi-use';
export const PRIV_MANAGE = 'tocharianAi-manage';

export type Provider = 'openai' | 'anthropic';
export type Mode = 'ro' | 'rw';
export type Confidence = 'auto' | 'ecs' | 'meta' | 'learned' | 'confirmed';
export type Scope = 'global' | `space:${string}` | `user:${string}`;

/** One saved model: where it is, how to reach it, what it costs. Its API key is stored apart, encrypted. */
export interface ModelConnection {
  id: string;
  name: string;
  provider: Provider;
  baseUrl: string;
  model: string;
  proxyUrl: string;
  tlsVerify: boolean;
  extraHeaders: string;
  priceInputPerM: number;
  priceOutputPerM: number;
  /** users may pick it in chat; the default model is always available */
  shared: boolean;
}

export const NEW_MODEL: Omit<ModelConnection, 'id'> = {
  name: '',
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  model: '',
  proxyUrl: '',
  tlsVerify: true,
  extraHeaders: '',
  priceInputPerM: 0,
  priceOutputPerM: 0,
  shared: true,
};

/** The fields a model connection carries; in the settings they describe the model a run uses. */
export const MODEL_FIELDS = ['provider', 'baseUrl', 'model', 'proxyUrl', 'tlsVerify', 'extraHeaders', 'priceInputPerM', 'priceOutputPerM'] as const;

export interface ModelChoice {
  id: string;
  name: string;
  model: string;
  isDefault: boolean;
}

export interface TocharianAiSettings {
  /** saved models (since 0.5.0) */
  models: ModelConnection[];
  defaultModelId: string;
  /** used for the rest of a turn when the chosen model fails ('' = none) */
  fallbackModelId: string;
  // the model a run uses, filled from the chosen connection
  provider: Provider;
  baseUrl: string;
  model: string;
  proxyUrl: string;
  tlsVerify: boolean;
  extraHeaders: string; // "Header: value" per line, non-secret
  allowReadWrite: boolean;
  /** licensed: roles that may use read-write mode (empty = everyone with Tocharian AI access) */
  readWriteRoles: string[];
  /** licensed: what read-write mode may change */
  readWriteChanges: ChangeArea[];
  timeoutSec: number;
  maxRows: number;
  maxTimeRangeDays: number;
  syncDataViewDescriptions: boolean;
  syncMappingMeta: boolean;
  auditToDataStream: boolean;
  questionLogging: 'full' | 'hash' | 'none';
  retentionDays: number;
  /** enterprise: mask sensitive values before anything is sent to the model */
  maskingEnabled: boolean;
  /** enterprise: also scan every text value for e-mails, card numbers, keys, … */
  maskingContentScan: boolean;
  /** USD per million tokens, for cost figures (0 = not shown) */
  priceInputPerM: number;
  priceOutputPerM: number;
}

export const DEFAULT_SETTINGS: TocharianAiSettings = {
  models: [],
  defaultModelId: '',
  fallbackModelId: '',
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  model: '',
  proxyUrl: '',
  tlsVerify: true,
  extraHeaders: '',
  allowReadWrite: false,
  readWriteRoles: [],
  readWriteChanges: ['documents', 'dashboards', 'cases', 'alerts', 'rules'],
  timeoutSec: 30,
  maxRows: 500,
  maxTimeRangeDays: 90,
  syncDataViewDescriptions: true,
  syncMappingMeta: false,
  auditToDataStream: true,
  questionLogging: 'hash',
  retentionDays: 90,
  maskingEnabled: true,
  maskingContentScan: true,
  priceInputPerM: 0,
  priceOutputPerM: 0,
};

export interface SecretStatus {
  isSet: boolean;
  boundToCurrentUrl: boolean;
  preconfigured: boolean;
}

export interface SettingsResponse {
  settings: TocharianAiSettings;
  /** API key state of the default model */
  secret: SecretStatus;
  /** API key state per model id */
  secrets: Record<string, SecretStatus>;
  /** models this user may pick in chat */
  choices: ModelChoice[];
  status: {
    encryptionKeyConfigured: boolean;
    serviceKeyConfigured: boolean;
    profileIndex: string;
    auditDataStream: string;
    esVersion?: string;
    pluginVersion: string;
  };
  canManage: boolean;
  license: LicenseState;
  /** read-write mode for this user */
  readWrite?: ReadWriteAccess;
}

// ---------------- license ----------------

/** Enterprise features a license can enable ('rw': who may use read-write mode and what it may change). */
export type Feature = 'masking' | 'rw' | 'dashboards';
export const ALL_FEATURES: Feature[] = ['masking', 'rw', 'dashboards'];

export interface LicenseDoc {
  licenseId: string;
  issuedTo: string;
  type: 'trial' | 'commercial' | 'perpetual' | 'internal';
  issuedAt: string;
  expiresAt: string | null;
  maxVersion: number | null;
  seats: number | null;
  features: Feature[];
  signature: string;
}

export type LicenseStatus = 'none' | 'active' | 'grace' | 'expired' | 'invalid';

export interface LicenseState {
  status: LicenseStatus;
  /** features usable right now */
  features: Feature[];
  /** features whose configuration is kept and enforced but can no longer be changed (expired license) */
  frozen: Feature[];
  issuedTo?: string;
  type?: LicenseDoc['type'];
  licenseId?: string;
  expiresAt?: string | null;
  daysLeft?: number;
  graceDaysLeft?: number;
  seats?: number | null;
  reason?: string;
  /** state comes from the built-in trial, not from a license file */
  trial?: boolean;
  /** the built-in trial can still be started on this cluster */
  trialAvailable?: boolean;
  /** the built-in trial was started on this cluster (it may have ended) */
  trialUsed?: boolean;
}

export const GRACE_DAYS = 14;
/** length of the self-service trial, like Elasticsearch's own trial */
export const TRIAL_DAYS = 30;

// ---------------- runs ----------------

export type RunKind = 'chat' | 'background' | 'api';
export type RunStatus = 'running' | 'done' | 'error' | 'cancelled' | 'interrupted';

export interface RunInfo {
  id: string;
  conversationId: string;
  kind: RunKind;
  status: RunStatus;
  question: string;
  startedAt: string;
  updatedAt: string;
  steps?: Step[];
  evidenceIds?: string[];
}

export interface PageContext {
  app?: string;
  appTitle?: string;
  url?: string;
  dataView?: { id?: string; title?: string; timeField?: string };
  esql?: string;
  query?: string;
  filtersCount?: number;
  timeRange?: { from: string; to: string };
  dashboard?: {
    id?: string;
    title?: string;
    /** index patterns the panels read from */
    dataSources?: string[];
    panels?: Array<{ id?: string; title?: string; type?: string; index?: string; detail?: string }>;
    /** data the panels currently show (only when read from a live dashboard) */
    liveData?: string;
  };
  panel?: { title?: string; type?: string; index?: string; detail?: string; data?: string };
  /** search bar filters (Kibana filter objects, without their state), plus dashboard control selections */
  filters?: unknown[];
  /** the time range resolved when the question was asked, and the user's time zone */
  timeBounds?: { from: string; to: string };
  timeZone?: string;
  /** Kibana's histogram:barTarget (auto interval of charts) */
  barTarget?: number;
  /** dashboard time slider selection */
  timeslice?: [number, number];
  /** ES|QL variables of the dashboard's ES|QL controls (Kibana 9): name, current value, kind */
  esqlVariables?: Array<{ key: string; value: unknown; type?: string }>;
  /** the visible content of the page, read from the screen */
  screen?: string;
  /** app route without base path / space, including the hash route (e.g. /app/ml/overview, /app/dev_tools#/console) */
  route?: string;
  /** home pages: recently viewed objects */
  recent?: Array<{ title: string; link: string }>;
  /** the charts on the page with the data they show now (authoritative numbers) */
  liveCharts?: string;
  liveChartCount?: number;
  /**
   * Objects identified on the page (from the URL): the server fetches their
   * details with the user's own privileges.
   */
  objects?: PageObject[];
  selection?: { index?: string; field?: string; value?: string; docId?: string; doc?: string; source?: 'discover_flyout' | 'doc_tab' | 'cell' };
  /** ranges brushed and points clicked on the charts of answers, kept until the user removes them */
  chartSelections?: ChartSelection[];
}

export interface ChartSelection {
  id: string;
  kind: 'range' | 'value';
  /** chart (card) title */
  chart: string;
  dashboard?: string;
  evidenceId?: string;
  /** range: the axis field; ISO times for a time axis, else numbers as text */
  field?: string;
  from?: string;
  to?: string;
  /** value: the clicked point's values (x, breakdown, …) */
  values?: Array<{ field: string; value: unknown }>;
}

export type PageObjectKind = 'ml_job' | 'apm_service' | 'alert' | 'rule' | 'case' | 'host';

export interface PageObject {
  kind: PageObjectKind;
  id: string;
  /** e.g. alert index, APM environment / transaction, ML detector and selected time */
  params?: Record<string, string | number | undefined>;
}

/** One noticeable change found by re-running a dashboard panel's query. */
export interface DashboardFinding {
  panel: string;
  kind: 'spike' | 'drop' | 'shift' | 'new' | 'gone' | 'change';
  /** one line, English; the UI shows it as is */
  text: string;
  series?: string;
  from?: string;
  to?: string;
  value?: number;
  baseline?: number;
  evidenceId?: string;
}

export interface DashboardInsights {
  dashboardId: string;
  title?: string;
  timeRange: { from: string; to: string };
  findings: DashboardFinding[];
  /** compact per-panel summary of what was re-queried */
  panels: Array<{ title: string; status: 'ok' | 'skipped' | 'error'; summary?: string; reason?: string }>;
  ms: number;
}

export interface Evidence {
  id: string;
  kind: 'esql' | 'dsl' | 'panel' | 'api';
  purpose?: string;
  dataset?: string;
  query: string;
  language: 'ES|QL' | 'Query DSL' | 'panel' | 'API';
  hits: number;
  columns?: string[];
  rows?: unknown[][];
  docs?: unknown[];
  aggregations?: unknown;
  validatedFields?: string[];
  fixes?: string[];
  timeFilter?: string;
  /** the automatic time filter, absolute (ES|QL evidence); a chart of this evidence uses it */
  timeRange?: { field: string; from: string; to: string };
  source: string;
  durationMs: number;
  truncated?: boolean;
  ts: string;
}

export interface Step {
  id: string;
  label: string;
  status: 'running' | 'done' | 'error';
  detail?: string;
  ms?: number;
}

/** An action the model proposed that changes something; nothing happens until the user confirms. */
export interface PendingWrite {
  id: string;
  /** index = write documents; the others are Kibana objects */
  kind?: WriteKind;
  index: string;
  documents: Array<Record<string, unknown>>;
  /** parameters of a Kibana action (case, comment, rule) */
  payload?: Record<string, unknown>;
  /** one line describing the action */
  summary?: string;
  reason?: string;
  status: 'pending' | 'done' | 'cancelled' | 'error';
  /** set while a request executes the confirmed change (server side) */
  claimedAt?: string;
  result?: string;
  /** link to the created object (case, rule) */
  link?: string;
  modelGrade?: string;
  /** what the card shows (Kibana actions other than the original case / comment / rule cards) */
  details?: Array<{ label: string; value: string }>;
  code?: { language: string; text: string };
  /** dashboards: every panel's query was run; first rows */
  preview?: Array<{ title: string; type: string; rows?: number; columns?: string[]; sample?: unknown[][]; summary?: string; warning?: string }>;
}

export type WriteKind =
  | 'index'
  | 'case'
  | 'case_comment'
  | 'rule'
  | 'dashboard'
  | 'case_update'
  | 'case_alerts'
  | 'case_push'
  | 'alerts_update'
  | 'detection_rule'
  | 'rule_manage';

/**
 * A Lens chart shown with an answer: a panel of an existing dashboard, or a temporary chart the
 * model described (built like a dashboard panel, never saved unless the user saves it in Lens).
 */
/** working modes (server/lib/skills.ts) */
export type SkillId = 'security' | 'observability' | 'analysis' | 'platform';
export const SKILL_TITLES: Record<SkillId, string> = {
  security: 'Security investigation',
  observability: 'Observability',
  analysis: 'Data analysis',
  platform: 'Platform operations',
};

/** The page's kind of work (route without base path / space): the default working mode. */
export function skillForRoute(route?: string, app?: string): SkillId {
  const r = route ?? (app ? `/app/${app}` : '');
  if (/^\/app\/(security|siem)\b/.test(r)) return 'security';
  if (/^\/app\/(observability|observability-logs-explorer|apm|metrics|logs|slos|synthetics|uptime|ux|inventory|streams|profiling)\b/.test(r)) return 'observability';
  if (/^\/app\/(management|dev_tools|fleet|integrations|monitoring|ml|enterprise_search|elasticsearch)\b/.test(r) && !/^\/app\/management\/insightsAndAlerting\/(cases|triggersActions)/.test(r)) return 'platform';
  return 'analysis';
}

export interface Visual {
  id: string;
  source: 'dashboard' | 'chart';
  title: string;
  /** dashboard panels: the panel id inside the dashboard (rendered by Kibana's dashboard itself) */
  panelId?: string;
  panelType?: string;
  /** temporary charts: the evidence whose query and time window the chart shows */
  evidenceId?: string;
  /** temporary charts: the date field the time range filters (none: the query sets its own time) */
  timeField?: string;
  /** Lens by-value attributes (temporary charts; dashboard panels of 0.8.0 answers) */
  attributes?: Record<string, unknown>;
  /** a Lens saved object (dashboard panels of 0.8.0 answers) */
  savedObjectId?: string;
  /** absolute, fixed when the answer was written */
  timeRange: { from: string; to: string };
  /** dashboard panels: what the user had on screen on that dashboard (else the dashboard's own) */
  query?: { query: string; language: string };
  filters?: unknown[];
  dashboard?: { id: string; title: string; link: string };
  /** chart type (temporary charts) */
  chart?: string;
  /** dashboard panels: the default window held no data, so the window was moved to where the data is */
  fittedToData?: boolean;
}

export interface MemoryProposal {
  id: string;
  dataset?: string;
  field?: string;
  text: string;
  status: 'pending' | 'saved_shared' | 'saved_personal' | 'dismissed';
}

export interface DisplayMessage {
  role: 'user' | 'assistant';
  text: string;
  ts: string;
  /** user messages: number of evidence items before this turn (edit / regenerate drops later ones) */
  evAt?: number;
  evidenceIds?: string[];
  steps?: Step[];
  pendingWrites?: PendingWrite[];
  proposals?: MemoryProposal[];
  /** Lens charts shown with the answer */
  visuals?: Visual[];
  meta?: {
    model?: string;
    /** the fallback model finished this answer */
    fallback?: boolean;
    llmCalls?: number;
    queries?: number;
    ms?: number;
    mode?: Mode;
    error?: string;
    tokensIn?: number;
    tokensOut?: number;
    costUsd?: number;
    /** number of values replaced before they were sent to the model */
    masked?: number;
    runId?: string;
    kind?: RunKind;
    /** working modes used for this answer: the page's (or the user's pick) first, then any the model loaded */
    skills?: SkillId[];
  };
  context?: PageContext;
}

export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: string;
  running?: boolean;
}

export interface Conversation extends ConversationSummary {
  messages: DisplayMessage[];
  evidence: Evidence[];
  activeRun?: RunInfo;
}

export interface DatasetSummary {
  id: string;
  type: 'data_stream' | 'index_group' | 'index';
  pattern: string;
  description?: string;
  descriptionSource?: Confidence;
  docCount?: number;
  timeField?: string;
  timeRange?: { min?: string; max?: string };
  fieldCount?: number;
  confirmedRatio?: number;
  pendingFields?: number;
  conflicts?: number;
  scannedAt?: string;
  members?: number;
}

export interface FieldProfile {
  dataset: string;
  field: string;
  type: string;
  meaning?: string;
  confidence: Confidence;
  source?: string;
  topValues?: string[];
  conflictTypes?: string[];
  firstSeenIndex?: string;
  masked?: boolean;
  sensitivity?: FieldSensitivity;
  updatedBy?: string;
  updatedAt?: string;
}

/** How a field's values are treated before they reach the model. */
export type MaskAction = 'pseudonymize' | 'partial' | 'drop';
export interface FieldSensitivity {
  /** sensitive = masked; none = explicitly not sensitive */
  level: 'sensitive' | 'none';
  action: MaskAction;
  /** auto = suggested by the rules (name / ECS / value format); manual = set by an administrator */
  source: 'auto' | 'manual';
  reason?: string;
  updatedBy?: string;
  updatedAt?: string;
}

export interface Note {
  id: string;
  text: string;
  dataset?: string;
  scope: string;
  confidence: Confidence;
  createdBy?: string;
  /** owner key of the author (see server/lib/owner.ts); missing in notes of earlier versions */
  createdByKey?: string;
  sessionId?: string;
  createdAt?: string;
}

export interface DatasetProfile extends DatasetSummary {
  fields: FieldProfile[];
  notes: Note[];
  backingIndices?: string[];
}

export const SENSITIVE_FIELD_RE = /(pass(word)?|secret|token|api[_.-]?key|credential|session[_.-]?id|cookie|email|phone|mobile|ssn|card|iban|address)/i;

// ---------------- read-write mode ----------------

/** What read-write mode may change (settings.readWriteChanges). */
export type ChangeArea = 'documents' | 'dashboards' | 'cases' | 'alerts' | 'rules';
export const CHANGE_AREAS: ChangeArea[] = ['documents', 'dashboards', 'cases', 'alerts', 'rules'];

export const changeAreaOf = (kind: WriteKind | undefined): ChangeArea => {
  switch (kind ?? 'index') {
    case 'index':
      return 'documents';
    case 'dashboard':
      return 'dashboards';
    case 'case':
    case 'case_comment':
    case 'case_update':
    case 'case_alerts':
    case 'case_push':
      return 'cases';
    case 'alerts_update':
      return 'alerts';
    default:
      return 'rules';
  }
};

/** The model's tools that propose a change, and what each changes. */
export const WRITE_TOOL_AREAS: Record<string, ChangeArea> = {
  index_documents: 'documents',
  create_dashboard: 'dashboards',
  modify_dashboard: 'dashboards',
  create_case: 'cases',
  add_case_comment: 'cases',
  update_case: 'cases',
  attach_alerts_to_case: 'cases',
  push_case: 'cases',
  update_alerts: 'alerts',
  create_rule: 'rules',
  create_detection_rule: 'rules',
  manage_rule: 'rules',
};

export interface ReadWriteAccess {
  allowed: boolean;
  /** why not: switched off, not one of the allowed roles, or nothing may be changed */
  reason?: 'disabled' | 'role' | 'changes';
  changes: ChangeArea[];
}

/** Whether a user with these roles may use read-write mode, and what it may change. */
export function readWriteAccess(
  settings: Pick<TocharianAiSettings, 'allowReadWrite' | 'readWriteRoles' | 'readWriteChanges'>,
  roles: string[] | undefined
): ReadWriteAccess {
  if (!settings.allowReadWrite) return { allowed: false, reason: 'disabled', changes: [] };
  const allowedRoles = settings.readWriteRoles ?? [];
  if (allowedRoles.length && !(roles ?? []).some((r) => allowedRoles.includes(r))) return { allowed: false, reason: 'role', changes: [] };
  const changes = CHANGE_AREAS.filter((a) => (settings.readWriteChanges ?? CHANGE_AREAS).includes(a));
  if (!changes.length) return { allowed: false, reason: 'changes', changes };
  return { allowed: true, changes };
}
