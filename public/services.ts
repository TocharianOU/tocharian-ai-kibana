import type { CoreStart, HttpSetup } from '@kbn/core/public';
import {
  API_BASE,
  type Conversation,
  type ConversationSummary,
  type DashboardInsights,
  type DatasetProfile,
  type DatasetSummary,
  type LicenseState,
  type MaskAction,
  type Mode,
  type Note,
  type PageContext,
  type RunInfo,
  type SettingsResponse,
} from '../common';
import { translate, type Lang, type MsgKey } from '../common/i18n';

/** The app is English only. */
export const lang: Lang = 'en';

export const t = (k: MsgKey, v?: Record<string, string | number>) => translate(lang, k, v);

export interface Services {
  core: CoreStart;
  dataViews?: any;
}

export class Api {
  constructor(private readonly http: HttpSetup) {}

  config = () => this.http.get<SettingsResponse>(`${API_BASE}/config`);
  saveConfig = (s: Record<string, unknown>) => this.http.put<any>(`${API_BASE}/config`, { body: JSON.stringify(s) });
  saveSecret = (modelId: string, apiKey: string) => this.http.put<any>(`${API_BASE}/secret`, { body: JSON.stringify({ apiKey, modelId }) });
  deleteSecret = (modelId: string) => this.http.delete<any>(`${API_BASE}/secret`, { query: { modelId } });
  testConnection = (modelId: string) => this.http.post<{ ok: boolean; ms?: number; message?: string }>(`${API_BASE}/test_connection`, { query: { modelId } });

  license = () => this.http.get<LicenseState>(`${API_BASE}/license`);
  installLicense = (license: unknown) => this.http.put<LicenseState>(`${API_BASE}/license`, { body: JSON.stringify({ license }) });
  startTrial = () => this.http.post<LicenseState>(`${API_BASE}/license/trial`);
  removeLicense = () => this.http.delete<LicenseState>(`${API_BASE}/license`);
  usageReport = () => this.http.get<any>(`${API_BASE}/license/report`);
  dashboards = () => this.http.get<{ installed: boolean; audit: string; usage: string }>(`${API_BASE}/dashboards`);
  installDashboards = () => this.http.post<{ installed: boolean; audit: string; usage: string }>(`${API_BASE}/dashboards/install`, { body: JSON.stringify({ lang }) });
  setSensitivity = (dataset: string, field: string, level: 'sensitive' | 'none', action: MaskAction) =>
    this.http.put<any>(`${API_BASE}/catalog/field_sensitivity`, { body: JSON.stringify({ dataset, field, level, action }) });
  activeRuns = () => this.http.get<{ runs: Array<{ conversationId: string; title: string; run?: RunInfo }> }>(`${API_BASE}/runs/active`);
  cancelRun = (runId: string, conversationId: string) =>
    this.http.post<{ cancelled: boolean }>(`${API_BASE}/runs/${encodeURIComponent(runId)}/cancel`, { body: JSON.stringify({ conversationId }) });

  conversations = () => this.http.get<{ conversations: ConversationSummary[] }>(`${API_BASE}/conversations`);
  conversation = (id: string) => this.http.get<Conversation>(`${API_BASE}/conversations/${encodeURIComponent(id)}`);
  deleteConversation = (id: string) => this.http.delete(`${API_BASE}/conversations/${encodeURIComponent(id)}`);

  confirmWrite = (conversationId: string, writeId: string, decision: 'confirm' | 'cancel') =>
    this.http.post<any>(`${API_BASE}/confirm_write`, { body: JSON.stringify({ conversationId, writeId, decision }) });
  memory = (conversationId: string, proposalId: string, decision: 'shared' | 'personal' | 'dismiss', text?: string) =>
    this.http.post<any>(`${API_BASE}/memory`, { body: JSON.stringify({ conversationId, proposalId, decision, text }) });

  catalog = (refresh = false) =>
    this.http.get<{ datasets: DatasetSummary[]; notes: Note[]; canManage: boolean; user?: string }>(`${API_BASE}/catalog`, { query: { refresh } });
  dataset = (id: string, scan = false) =>
    this.http.get<{ profile?: DatasetProfile; canManage: boolean; user?: string }>(`${API_BASE}/catalog/dataset`, { query: { id, scan } });
  scanAll = () => this.http.post<{ started: boolean; count?: number }>(`${API_BASE}/catalog/scan_all`, { body: JSON.stringify({ onlyMissing: true }) });
  setField = (dataset: string, field: string, meaning: string, confirm: boolean) =>
    this.http.put<{ confidence: string; syncDataView: boolean }>(`${API_BASE}/catalog/field`, { body: JSON.stringify({ dataset, field, meaning, confirm }) });
  setDescription = (dataset: string, description: string) =>
    this.http.put<any>(`${API_BASE}/catalog/description`, { body: JSON.stringify({ dataset, description }) });
  addNote = (text: string, scope: 'global' | 'space' | 'personal', dataset?: string) =>
    this.http.post<any>(`${API_BASE}/notes`, { body: JSON.stringify({ text, scope, dataset }) });
  confirmNote = (id: string) => this.http.put<any>(`${API_BASE}/notes/${encodeURIComponent(id)}`, { body: JSON.stringify({ confirm: true }) });
  updateNote = (id: string, text: string) => this.http.put<any>(`${API_BASE}/notes/${encodeURIComponent(id)}`, { body: JSON.stringify({ text }) });
  deleteNote = (id: string) => this.http.delete<any>(`${API_BASE}/notes/${encodeURIComponent(id)}`);
  pagePreview = (context: PageContext) => this.http.post<any>(`${API_BASE}/page_context/preview`, { body: JSON.stringify({ context }) });
  dashboardInsights = (body: {
    dashboardId: string;
    timeRange?: { from: string; to: string };
    timeBounds?: { from: string; to: string };
    timeZone?: string;
    barTarget?: number;
    query?: string;
    filters?: unknown[];
    esqlVariables?: Array<{ key: string; value: unknown; type?: string }>;
  }) =>
    this.http.post<DashboardInsights>(`${API_BASE}/dashboard/insights`, { body: JSON.stringify(body) });

  /**
   * Starts a question (a server-side run) and streams its events. Aborting the
   * signal only stops listening: the run continues on the server.
   */
  async chat(
    body: { conversationId?: string; message: string; mode: Mode; context?: PageContext; background?: boolean; editAt?: number; modelId?: string },
    onEvent: (e: any) => void,
    signal?: AbortSignal
  ) {
    const res: any = await this.http.post(`${API_BASE}/chat`, {
      body: JSON.stringify({ ...body, lang }),
      asResponse: true,
      rawResponse: true,
      signal,
    } as any);
    await readNdjson(res.response, onEvent);
  }

  /** Re-attaches to a run (replay from `from`, then live). Emits {type:'detached'} if it runs elsewhere. */
  async followRun(runId: string, conversationId: string, from: number, onEvent: (e: any) => void, signal?: AbortSignal) {
    const res: any = await this.http.get(`${API_BASE}/runs/${encodeURIComponent(runId)}/events`, {
      query: { conversationId, from },
      asResponse: true,
      rawResponse: true,
      signal,
    } as any);
    await readNdjson(res.response, onEvent);
  }

  /** Writes confirmed field meanings into matching data views (Discover shows them). */

  async syncDataViewDescription(dataViews: any, pattern: string, field: string, description: string) {
    if (!dataViews) return 0;
    const all: Array<{ id: string; title: string }> = await dataViews.getIdsWithTitle();
    const matches = all.filter((dv) => dv.title.split(',').some((p) => matchesPattern(p.trim(), pattern)));
    let n = 0;
    for (const dv of matches) {
      try {
        await this.http.post(`/api/data_views/data_view/${encodeURIComponent(dv.id)}/fields`, {
          body: JSON.stringify({ fields: { [field]: { customDescription: description.slice(0, 300) } } }),
        });
        n++;
      } catch {
        /* field may not exist in that view */
      }
    }
    return n;
  }
}

async function readNdjson(raw: Response, onEvent: (e: any) => void) {
  if (!raw?.body) throw new Error('No response body');
  const reader = raw.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onEvent(JSON.parse(line));
    }
  }
  if (buf.trim()) onEvent(JSON.parse(buf.trim()));
}

/**
 * Watches runs the user started from this browser and shows a toast when one
 * finishes while the user is elsewhere in Kibana.
 */
export class RunWatcher {
  private watched = new Map<string, { conversationId: string; title: string }>();
  private timer?: ReturnType<typeof setInterval>;
  /** conversations currently shown in a chat view (no toast needed there) */
  readonly visible = new Set<string>();

  constructor(
    private readonly api: Api,
    private readonly onFinished: (conversationId: string, title: string) => void
  ) {
    try {
      const saved = JSON.parse(sessionStorage.getItem('tocharianAi.watch') ?? '[]');
      for (const w of saved) this.watched.set(w.runId, { conversationId: w.conversationId, title: w.title });
    } catch {
      /* ignore */
    }
    if (this.watched.size) this.start();
  }

  watch(runId: string, conversationId: string, title: string) {
    this.watched.set(runId, { conversationId, title });
    this.persist();
    this.start();
  }

  /** the user saw the end of the runs of this conversation in a chat view: no toast for them */
  seen(conversationId: string) {
    let changed = false;
    for (const [runId, w] of [...this.watched]) {
      if (w.conversationId === conversationId) {
        this.watched.delete(runId);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  private persist() {
    try {
      sessionStorage.setItem('tocharianAi.watch', JSON.stringify([...this.watched].map(([runId, w]) => ({ runId, ...w }))));
    } catch {
      /* ignore */
    }
  }

  private start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.check(), 8000);
  }

  private async check() {
    if (!this.watched.size) {
      clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    try {
      const { runs } = await this.api.activeRuns();
      const running = new Set(runs.filter((r) => r.run?.status === 'running').map((r) => r.run!.id));
      for (const [runId, w] of [...this.watched]) {
        if (running.has(runId)) continue;
        this.watched.delete(runId);
        if (!this.visible.has(w.conversationId)) this.onFinished(w.conversationId, w.title);
      }
      this.persist();
    } catch {
      /* try again later */
    }
  }
}

let watcher: RunWatcher | undefined;
export const runWatcher = {
  set(w: RunWatcher) {
    watcher = w;
  },
  get: () => watcher,
};

function matchesPattern(dvPattern: string, datasetPattern: string) {
  if (dvPattern === datasetPattern) return true;
  const toRe = (p: string) => new RegExp('^' + p.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  const name = datasetPattern.replace(/\*$/, 'x');
  return toRe(dvPattern).test(name) || toRe(dvPattern).test(datasetPattern);
}

// --- simple event bus so any entry point can open the global flyout ---
type OpenRequest = { context?: PageContext; prompt?: string; conversationId?: string };
const listeners = new Set<(r: OpenRequest) => void>();
export const flyoutBus = {
  open(r: OpenRequest) {
    listeners.forEach((l) => l(r));
  },
  subscribe(l: (r: OpenRequest) => void) {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  },
};
