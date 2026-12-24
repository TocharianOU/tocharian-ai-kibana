import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  EuiAccordion,
  EuiBadge,
  EuiButton,
  EuiButtonEmpty,
  EuiButtonGroup,
  EuiButtonIcon,
  EuiCallOut,
  EuiCodeBlock,
  EuiContextMenuItem,
  EuiContextMenuPanel,
  EuiDescriptionList,
  EuiEmptyPrompt,
  EuiFlexGroup,
  EuiFlexItem,
  EuiIcon,
  EuiLoadingSpinner,
  EuiPanel,
  EuiPopover,
  EuiSelect,
  EuiSpacer,
  EuiSwitch,
  EuiText,
  EuiTextArea,
  EuiToolTip,
} from '@elastic/eui';
import type { CoreStart } from '@kbn/core/public';
import { PLUGIN_ID, SKILL_TITLES, skillForRoute, type ChartSelection, type SkillId, type DisplayMessage, type Evidence, type MemoryProposal, type Mode, type PageContext, type PendingWrite, type RunInfo, type SettingsResponse, type Step } from '../../common';
import { Api, runWatcher, t } from '../services';
import { TocharianMark } from './logo';
import { contextLabel } from '../context';
import { Answer } from './answer';
import { EvidenceView } from './evidence';
import { DashboardHint } from './dashboard_hint';
import { VisualCard, href as linkHref } from './visual';
import { RecentConversations } from './conversation_picker';
import { PagePreviewButton } from './page_preview';
import { ICONS } from '../icons';

export interface ChatProps {
  api: Api;
  core: CoreStart;
  conversationId?: string;
  context?: PageContext;
  compact?: boolean;
  initialPrompt?: string;
  onConversation?: (id: string, title: string) => void;
  onOpenFull?: (conversationId?: string) => void;
  /** re-reads the page right before sending, so a document opened meanwhile is seen */
  refreshContext?: () => Promise<PageContext | undefined>;
  /** flyout: continue another conversation in place */
  onSelectConversation?: (id: string) => void;
  /** a run of this conversation ended (answered, stopped or failed) */
  onRunEnd?: () => void;
}

interface LiveTurn {
  steps: Step[];
  runId?: string;
  background?: boolean;
  /** the run continues on another Kibana instance: progress is polled */
  detached?: boolean;
  stopping?: boolean;
}

const shortTime = (v?: string) => {
  const d = v ? new Date(v) : undefined;
  return d && !isNaN(d.valueOf()) && /T/.test(v!) ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : v ?? '';
};

const selectionLabel = (x: ChartSelection) => {
  const chart = x.chart.length > 24 ? `${x.chart.slice(0, 24)}…` : x.chart;
  if (x.kind === 'range') return `${chart}: ${shortTime(x.from)} → ${shortTime(x.to)}`;
  const vals = (x.values ?? []).map((v) => `${v.field} = ${typeof v.value === 'string' && /T.*Z$/.test(v.value) ? shortTime(v.value) : String(v.value)}`).join(', ');
  return `${chart}: ${vals.length > 60 ? `${vals.slice(0, 60)}…` : vals}`;
};

export const Chat: React.FC<ChatProps> = ({ api, core, conversationId, context, compact, initialPrompt, onConversation, onOpenFull, refreshContext, onRunEnd, onSelectConversation }) => {
  const [convId, setConvId] = useState<string | undefined>(conversationId);
  const [messages, setMessages] = useState<DisplayMessage[]>([]);
  const [evidence, setEvidence] = useState<Map<string, Evidence>>(new Map());
  const [live, setLive] = useState<LiveTurn | null>(null);
  const [interrupted, setInterrupted] = useState<RunInfo | null>(null);
  const [input, setInput] = useState(initialPrompt ?? '');
  const [mode, setMode] = useState<Mode>('ro');
  const [background, setBackground] = useState(false);
  const [cfg, setCfg] = useState<SettingsResponse | null>(null);
  // the model picked for new questions, remembered per browser; '' = the default model
  const [modelId, setModelId] = useState<string>(() => readModelChoice());
  const [ctx, setCtx] = useState<PageContext | undefined>(context);
  /** working mode for the next questions: 'auto' follows the page */
  const [skillPick, setSkillPick] = useState<SkillId | 'auto'>('auto');
  /** ranges brushed / points clicked on the answers' charts, sent with every question until removed */
  const [selections, setSelections] = useState<ChartSelection[]>([]);
  const addSelection = useCallback((sel: ChartSelection) => {
    // one range per chart (the latest), any number of clicked points (latest 8 in all)
    setSelections((cur) => [...cur.filter((x) => x.id !== sel.id), sel].slice(-8));
    inputRef.current?.focus();
  }, []);
  const [openEv, setOpenEv] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** index of the question being edited, and its draft */
  const [editing, setEditing] = useState<{ at: number; text: string } | null>(null);
  const listenRef = useRef<AbortController | null>(null);
  const convRef = useRef<string | undefined>(conversationId);
  const endRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const mounted = useRef(true);
  // ids this component created itself while streaming; the parent echoes them back as props
  const ownIds = useRef<Set<string>>(new Set());
  // the conversation shown; the reset below runs only when the conversationId prop changes, not
  // when the parent re-renders (that reset aborted a question sent while the page was loading)
  const shown = useRef<{ id?: string } | null>(null);
  // a question is being sent (set before the page context is re-read, which takes a while on dashboards)
  const sending = useRef(false);
  // the parent's callbacks change on every render of the parent: read them through a ref
  const callbacks = useRef({ onConversation, onRunEnd });
  callbacks.current = { onConversation, onRunEnd };

  useEffect(() => setCtx(context), [context]);
  useEffect(() => {
    api.config().then(setCfg).catch(() => setCfg(null));
  }, [api]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // stop listening only: the run itself continues on the server
      listenRef.current?.abort();
      if (convRef.current) runWatcher.get()?.visible.delete(convRef.current);
    };
  }, []);
  useEffect(() => {
    const w = runWatcher.get();
    if (!w || !convId) return;
    w.visible.add(convId);
    convRef.current = convId;
    return () => {
      w.visible.delete(convId);
    };
  }, [convId]);

  const reload = useCallback(
    async (id: string) => {
      const c = await api.conversation(id);
      if (!mounted.current) return c;
      setMessages(c.messages);
      setEvidence(new Map(c.evidence.map((e) => [e.id, e])));
      return c;
    },
    [api]
  );

  const onEvent = useCallback(
    (e: any) => {
      if (!mounted.current) return;
      if (e.type === 'conversation') {
        ownIds.current.add(e.id);
        setConvId(e.id);
        convRef.current = e.id;
        setLive((l) => ({ ...(l ?? { steps: [] }), runId: e.runId, background: e.kind === 'background' }));
        runWatcher.get()?.watch(e.runId, e.id, e.title);
        callbacks.current.onConversation?.(e.id, e.title);
      } else if (e.type === 'step') {
        setLive((l) => {
          const steps = [...(l?.steps ?? [])];
          const i = steps.findIndex((s) => s.id === e.step.id);
          if (i >= 0) steps[i] = e.step;
          else steps.push(e.step);
          return { ...(l ?? {}), steps };
        });
      } else if (e.type === 'evidence') {
        setEvidence((m) => new Map(m).set(e.evidence.id, e.evidence));
      } else if (e.type === 'message') {
        setMessages((m) => [...m, e.message]);
        setLive(null);
      } else if (e.type === 'error') {
        setError(e.message);
      } else if (e.type === 'done') {
        setLive(null);
        // the answer arrived in this open chat: the user saw it, no "finished" toast later
        if (convRef.current) runWatcher.get()?.seen(convRef.current);
        callbacks.current.onRunEnd?.();
      }
    },
    []
  );

  /** Follows a run started earlier (page reload, another page). */
  const follow = useCallback(
    async (run: RunInfo, id: string) => {
      listenRef.current?.abort();
      const ac = new AbortController();
      listenRef.current = ac;
      setLive({ steps: [], runId: run.id, background: run.kind === 'background' });
      let detached = false;
      try {
        await api.followRun(run.id, id, 0, (e) => {
          if (e.type === 'detached') detached = true;
          else onEvent(e);
        }, ac.signal);
      } catch (e: any) {
        if (e?.name === 'AbortError') return;
        detached = true;
      }
      if (!detached || ac.signal.aborted) return;
      // runs on another Kibana instance: show saved progress and poll until it ends
      setLive({ steps: run.steps ?? [], runId: run.id, background: run.kind === 'background', detached: true });
      let failures = 0;
      for (;;) {
        await new Promise((r) => setTimeout(r, 3000));
        if (ac.signal.aborted || !mounted.current) return;
        const c = await api.conversation(id).catch(() => undefined);
        if (!c) {
          // a failed call (proxy error, timeout) does not end the wait; many in a row do
          if (++failures < 10) continue;
          setLive(null);
          setError('Lost the connection to the question. Reload the page to see its answer.');
          return;
        }
        failures = 0;
        if (c.activeRun?.status === 'running') {
          setLive({ steps: c.activeRun.steps ?? [], runId: c.activeRun.id, background: c.activeRun.kind === 'background', detached: true });
          continue;
        }
        setMessages(c.messages);
        setEvidence(new Map(c.evidence.map((x) => [x.id, x])));
        setLive(null);
        if (c.activeRun?.status === 'interrupted') setInterrupted(c.activeRun);
        return;
      }
    },
    [api, onEvent]
  );

  useEffect(() => {
    if (shown.current && shown.current.id === conversationId) return;
    shown.current = { id: conversationId };
    // the conversation this chat just created (the parent follows it): nothing to reload
    if (conversationId && ownIds.current.has(conversationId) && convRef.current === conversationId) return;
    listenRef.current?.abort();
    setConvId(conversationId);
    convRef.current = conversationId;
    setOpenEv(null);
    setLive(null);
    setInterrupted(null);
    setError(null);
    setSelections([]);
    setSkillPick('auto');
    if (!conversationId) {
      setMessages([]);
      setEvidence(new Map());
      return;
    }
    reload(conversationId)
      .then((c) => {
        if (c.activeRun?.status === 'running') follow(c.activeRun, conversationId);
        else if (c.activeRun?.status === 'interrupted') setInterrupted(c.activeRun);
      })
      .catch((e) => setError(e?.body?.message ?? e?.message));
  }, [api, conversationId, reload, follow]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, [messages, live]);

  const known = useMemo(() => new Set(evidence.keys()), [evidence]);
  const rwAccess = cfg?.readWrite;
  const rwAllowed = Boolean(rwAccess?.allowed);
  const notConfigured = cfg && (!cfg.settings.model || (!cfg.secret.isSet && /openai\.com|anthropic\.com|openrouter/.test(cfg.settings.baseUrl)));

  const send = useCallback(
    async (text?: string, editAt?: number) => {
      const q = (text ?? input).trim();
      if (!q || live || sending.current) return;
      sending.current = true;
      if (editAt === undefined) setInput('');
      setEditing(null);
      setError(null);
      setInterrupted(null);
      let pageCtx = ctx;
      if (refreshContext && ctx) {
        try {
          pageCtx = (await refreshContext()) ?? ctx;
          setCtx(pageCtx);
        } catch {
          /* keep the context read when the flyout opened */
        }
      }
      if (selections.length) pageCtx = { ...(pageCtx ?? {}), chartSelections: selections };
      const userMsg: DisplayMessage = { role: 'user', text: q, ts: new Date().toISOString(), context: pageCtx, meta: background ? { kind: 'background' } : undefined };
      // edit / regenerate: everything from the edited question on is replaced
      setMessages((m) => [...(editAt !== undefined ? m.slice(0, editAt) : m), userMsg]);
      setLive({ steps: [], background });
      listenRef.current?.abort();
      const ac = new AbortController();
      listenRef.current = ac;
      sending.current = false;
      // what the stream delivered: a run that started, its answer, its end
      let run: { id: string; conv: string; kind?: string } | undefined;
      let answered = false;
      let ended = false;
      const seen = (e: any) => {
        if (e.type === 'conversation') run = { id: e.runId, conv: e.id, kind: e.kind };
        else if (e.type === 'message') answered = true;
        else if (e.type === 'done') ended = true;
        onEvent(e);
      };
      // the run goes on on the server when the stream breaks: follow it again
      const refollow = () => {
        if (!run || ac.signal.aborted || !mounted.current) return false;
        if (answered) setLive(null);
        else follow({ id: run.id, kind: run.kind } as RunInfo, run.conv);
        return true;
      };
      try {
        const pick = cfg?.choices?.some((c) => c.id === modelId) ? modelId : undefined;
        await api.chat(
          { conversationId: convId, message: q, mode: rwAllowed ? mode : 'ro', context: pageCtx, background, modelId: pick, ...(skillPick !== 'auto' ? { skill: skillPick } : {}), ...(editAt !== undefined && convId ? { editAt } : {}) },
          seen,
          ac.signal
        );
        if (!ended && !refollow() && !ac.signal.aborted && mounted.current) setLive(null);
      } catch (e: any) {
        if (e?.name !== 'AbortError' && mounted.current && !refollow()) {
          setError(e?.body?.message ?? e?.message ?? String(e));
          setLive(null);
          // no run started (busy, model not available …): the question is not stored, take it back
          if (convId) reload(convId).catch(() => setMessages((m) => m.filter((x) => x !== userMsg)));
          else setMessages((m) => m.filter((x) => x !== userMsg));
          if (editAt === undefined) setInput(q);
        }
      }
    },
    [api, convId, ctx, input, live, mode, rwAllowed, background, onEvent, follow, reload, refreshContext, cfg, modelId, selections, skillPick]
  );

  const stop = async () => {
    if (!live?.runId || !convId) return;
    setLive((l) => (l ? { ...l, stopping: true } : l));
    try {
      await api.cancelRun(live.runId, convId);
    } catch {
      /* the run may have just ended */
    }
  };

  useEffect(() => {
    if (initialPrompt && !conversationId) {
      setInput(initialPrompt);
    }
  }, [initialPrompt, conversationId]);

  const updateWrite = (w: PendingWrite) =>
    setMessages((ms) => ms.map((m) => (m.pendingWrites ? { ...m, pendingWrites: m.pendingWrites.map((x) => (x.id === w.id ? w : x)) } : m)));
  const updateProposal = (p: MemoryProposal) =>
    setMessages((ms) => ms.map((m) => (m.proposals ? { ...m, proposals: m.proposals.map((x) => (x.id === p.id ? p : x)) } : m)));

  const evidenceOpen = openEv ? evidence.get(openEv) : undefined;

  const thread = (
    <div className={`tocharianAi__thread ${compact ? 'tocharianAi__thread--compact' : ''}`}>
      {!messages.length && !live ? (
        <EuiEmptyPrompt
          iconType={TocharianMark}
          titleSize="xs"
          title={<h3>{t('chat.welcomeTitle')}</h3>}
          body={
            <>
              <EuiText size="s">{t('chat.welcomeBody')}</EuiText>
              {onSelectConversation && !conversationId ? <RecentConversations api={api} onSelect={onSelectConversation} /> : null}
            </>
          }
        />
      ) : null}
      {notConfigured ? (
        <>
          <EuiCallOut size="s" color="warning" iconType="gear" title={t('chat.notConfigured')}>
            {cfg?.canManage ? (
              <EuiButtonEmpty size="xs" onClick={() => core.application.navigateToApp('management', { path: '/kibana/tocharianAi' })}>
                {t('chat.goSettings')}
              </EuiButtonEmpty>
            ) : null}
          </EuiCallOut>
          <EuiSpacer size="m" />
        </>
      ) : null}
      {messages.map((m, i) =>
        m.role === 'user' ? (
          <div key={i} className="tocharianAi__q">
            {editing?.at === i ? (
              <EuiPanel color="primary" paddingSize="s" hasShadow={false} hasBorder>
                <EuiTextArea
                  fullWidth
                  compressed
                  autoFocus
                  rows={Math.min(8, Math.max(2, editing.text.split('\n').length))}
                  value={editing.text}
                  onChange={(e) => setEditing({ at: i, text: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !(e.nativeEvent as any).isComposing) {
                      e.preventDefault();
                      send(editing.text, i);
                    }
                    if (e.key === 'Escape') setEditing(null);
                  }}
                />
                <EuiSpacer size="xs" />
                <EuiFlexGroup gutterSize="s" justifyContent="flexEnd" responsive={false} alignItems="center">
                  <EuiFlexItem>
                    <EuiText size="xs" color="subdued">
                      {i < messages.length - 2 ? t('chat.editNote') : ''}
                    </EuiText>
                  </EuiFlexItem>
                  <EuiFlexItem grow={false}>
                    <EuiButtonEmpty size="xs" onClick={() => setEditing(null)}>
                      {t('write.cancel')}
                    </EuiButtonEmpty>
                  </EuiFlexItem>
                  <EuiFlexItem grow={false}>
                    <EuiButton size="s" fill isDisabled={!editing.text.trim()} onClick={() => send(editing.text, i)}>
                      {t('chat.editSend')}
                    </EuiButton>
                  </EuiFlexItem>
                </EuiFlexGroup>
              </EuiPanel>
            ) : (
              <EuiPanel color="primary" paddingSize="s" hasShadow={false} hasBorder className="tocharianAi__qPanel">
                {m.meta?.kind === 'background' || m.meta?.kind === 'api' ? (
                  <EuiBadge color="hollow" iconType={m.meta.kind === 'api' ? 'link' : 'clock'} className="tocharianAi__kindBadge">
                    {m.meta.kind === 'api' ? t('chat.kindApi') : t('chat.kindBackground')}
                  </EuiBadge>
                ) : null}
                <EuiText size="s">
                  <p style={{ whiteSpace: 'pre-wrap' }}>{m.text}</p>
                </EuiText>
                {!live && convId ? (
                  <div className="tocharianAi__qActions">
                    <EuiToolTip content={t('chat.edit')}>
                      <EuiButtonIcon size="xs" iconType="pencil" aria-label={t('chat.edit')} onClick={() => setEditing({ at: i, text: m.text })} />
                    </EuiToolTip>
                  </div>
                ) : null}
              </EuiPanel>
            )}
          </div>
        ) : (
          <div key={i} className="tocharianAi__a" data-test-subj="tocharianAiAnswer">
            {m.meta?.skills?.length ? (
              <EuiBadge color="hollow" iconType="bullseye" className="tocharianAi__modeUsed" data-test-subj="tocharianAiModeUsed">
                {m.meta.skills.map((k) => SKILL_TITLES[k] ?? k).join(' + ')}
              </EuiBadge>
            ) : null}
            {m.steps?.length ? <StepsView steps={m.steps} collapsed /> : null}
            <Answer text={m.text} onEvidence={setOpenEv} known={known} />
            {m.evidenceIds?.length ? (
              <EuiFlexGroup gutterSize="xs" wrap responsive={false} style={{ marginTop: 4 }}>
                {m.evidenceIds.map((id) => (
                  <EuiFlexItem grow={false} key={id}>
                    <EuiBadge color="primary" onClick={() => setOpenEv(id)} onClickAriaLabel={id} iconType="document">
                      {id}
                      {evidence.get(id) ? ` · ${evidence.get(id)!.hits}` : ''}
                    </EuiBadge>
                  </EuiFlexItem>
                ))}
              </EuiFlexGroup>
            ) : null}
            {m.visuals?.map((v) => (
              <VisualCard key={v.id} core={core} visual={v} onSelect={addSelection} />
            ))}
            {m.proposals?.map((p) => (
              <MemoryCard key={p.id} api={api} convId={convId!} proposal={p} onChange={updateProposal} />
            ))}
            {m.pendingWrites?.map((w) => (
              <WriteCard key={w.id} api={api} core={core} convId={convId!} write={w} onChange={updateWrite} />
            ))}
            {m.meta ? <MetaLine meta={m.meta} onWrong={() => {
              setInput(`${t('chat.wrong')}: `);
              inputRef.current?.focus();
            }} /> : null}
            {i === messages.length - 1 && !live && convId && messages[i - 1]?.role === 'user' ? (
              <EuiButtonEmpty size="xs" iconType="refresh" onClick={() => send(messages[i - 1].text, i - 1)} data-test-subj="tocharianAiRegenerate">
                {t('chat.regenerate')}
              </EuiButtonEmpty>
            ) : null}
          </div>
        )
      )}
      {live ? (
        <div className="tocharianAi__a">
          {live.background || live.detached ? (
            <EuiText size="xs" color="subdued" className="tocharianAi__liveNote">
              <EuiIcon type="clock" size="s" /> {live.detached ? t('chat.detached') : t('chat.backgroundNote')}
            </EuiText>
          ) : null}
          <StepsView steps={live.steps} />
        </div>
      ) : null}
      {interrupted ? (
        <EuiCallOut size="s" color="warning" iconType="warning" title={t('chat.interrupted')}>
          <EuiButtonEmpty size="xs" iconType="refresh" onClick={() => send(interrupted.question)}>
            {t('chat.retry')}
          </EuiButtonEmpty>
        </EuiCallOut>
      ) : null}
      {error ? <EuiCallOut size="s" color="danger" iconType="error" title={error} /> : null}
      <div ref={endRef} />
    </div>
  );

  const labels = contextLabel(ctx);
  const composer = (
    <div className="tocharianAi__composer">
      {ctx?.dashboard?.id && !messages.length && !live ? <DashboardHint api={api} ctx={ctx} onAsk={(q) => send(q)} /> : null}
      {labels.length ? (
        <EuiFlexGroup gutterSize="xs" wrap responsive={false} alignItems="center" style={{ marginBottom: 6 }}>
          <EuiFlexItem grow={false}>
            <EuiText size="xs" color="subdued">
              {t('chat.context')}
            </EuiText>
          </EuiFlexItem>
          {labels.map((l, i) => (
            <EuiFlexItem grow={false} key={i} style={{ maxWidth: '100%' }}>
              <EuiBadge color="hollow">{l}</EuiBadge>
            </EuiFlexItem>
          ))}
          <EuiFlexItem grow={false}>
            <PagePreviewButton api={api} getContext={async () => (refreshContext ? (await refreshContext()) ?? ctx : ctx)} />
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <EuiButtonIcon size="xs" iconType="cross" aria-label={t('chat.removeContext')} onClick={() => setCtx(undefined)} />
          </EuiFlexItem>
        </EuiFlexGroup>
      ) : null}
      {selections.length ? (
        <EuiFlexGroup gutterSize="xs" wrap responsive={false} alignItems="center" style={{ marginBottom: 6 }} data-test-subj="tocharianAiSelections">
          <EuiFlexItem grow={false}>
            <EuiText size="xs" color="subdued">
              {t('chat.selections')}
            </EuiText>
          </EuiFlexItem>
          {selections.map((x) => (
            <EuiFlexItem grow={false} key={x.id} style={{ maxWidth: '100%' }}>
              <EuiBadge
                color="primary"
                iconType="cross"
                iconSide="right"
                iconOnClick={() => setSelections((cur) => cur.filter((y) => y.id !== x.id))}
                iconOnClickAriaLabel={t('chat.removeSelection')}
                title={x.chart}
              >
                {selectionLabel(x)}
              </EuiBadge>
            </EuiFlexItem>
          ))}
        </EuiFlexGroup>
      ) : null}
      <EuiTextArea
        data-test-subj="tocharianAiInput"
        inputRef={(el) => (inputRef.current = el)}
        fullWidth
        rows={compact ? 2 : 3}
        resize="none"
        value={input}
        placeholder={ctx ? t('chat.placeholderPage') : t('chat.placeholder')}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !(e.nativeEvent as any).isComposing) {
            e.preventDefault();
            send();
          }
        }}
      />
      <EuiSpacer size="xs" />
      <EuiFlexGroup gutterSize="s" alignItems="center" responsive={false} wrap>
        <EuiFlexItem grow={false}>
          <EuiToolTip content={rwAllowed ? undefined : rwAccess?.reason === 'role' ? t('chat.rwNoRole') : rwAccess?.reason === 'changes' ? t('chat.rwNoChanges') : t('chat.rwDisabled')}>
            <EuiButtonGroup
              legend="mode"
              buttonSize="compressed"
              idSelected={rwAllowed ? mode : 'ro'}
              isDisabled={!rwAllowed}
              options={[
                { id: 'ro', label: t('chat.ro') },
                { id: 'rw', label: t('chat.rw') },
              ]}
              onChange={(id) => setMode(id as Mode)}
            />
          </EuiToolTip>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <ModePicker pick={skillPick} auto={skillForRoute(ctx?.route, ctx?.app)} onPick={setSkillPick} />
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiToolTip content={t('chat.backgroundHelp')}>
            <EuiSwitch compressed label={t('chat.background')} checked={background} onChange={(e) => setBackground(e.target.checked)} disabled={Boolean(live)} />
          </EuiToolTip>
        </EuiFlexItem>
        {(cfg?.choices?.length ?? 0) > 1 ? (
          <EuiFlexItem grow={false}>
            <EuiToolTip content={t('chat.modelPick')}>
              <EuiSelect
                compressed
                aria-label={t('chat.modelPick')}
                value={cfg!.choices.some((c) => c.id === modelId) ? modelId : cfg!.choices.find((c) => c.isDefault)?.id}
                options={cfg!.choices.map((c) => ({ value: c.id, text: c.isDefault ? `${c.name} (${t('chat.modelDefault')})` : c.name }))}
                onChange={(e) => {
                  const v = e.target.value;
                  const def = cfg!.choices.find((c) => c.isDefault)?.id;
                  setModelId(v === def ? '' : v);
                  writeModelChoice(v === def ? '' : v);
                }}
              />
            </EuiToolTip>
          </EuiFlexItem>
        ) : cfg?.settings.model && !compact ? (
          <EuiFlexItem grow={false}>
            <EuiBadge color="hollow">{cfg.choices?.[0]?.name ?? cfg.settings.model}</EuiBadge>
          </EuiFlexItem>
        ) : null}
        <EuiFlexItem />
        {onOpenFull ? (
          <EuiFlexItem grow={false}>
            <EuiButtonEmpty size="xs" iconType={ICONS.open} onClick={() => onOpenFull(convId)}>
              {t('chat.continue')}
            </EuiButtonEmpty>
          </EuiFlexItem>
        ) : null}
        <EuiFlexItem grow={false}>
          {live ? (
            <EuiButton size="s" color="text" iconType="stop" onClick={stop} isLoading={live.stopping} isDisabled={!live.runId}>
              {t('chat.stop')}
            </EuiButton>
          ) : (
            <EuiButton size="s" fill iconType="sortUp" onClick={() => send()} isDisabled={!input.trim()} data-test-subj="tocharianAiSend">
              {t('chat.send')}
            </EuiButton>
          )}
        </EuiFlexItem>
      </EuiFlexGroup>
    </div>
  );

  if (compact) {
    return (
      <div className="tocharianAi__chat tocharianAi__chat--compact">
        {evidenceOpen ? (
          <div className="tocharianAi__scroll">
            <EvidenceView evidence={evidenceOpen} core={core} onClose={() => setOpenEv(null)} />
          </div>
        ) : (
          <div className="tocharianAi__scroll">{thread}</div>
        )}
        {composer}
      </div>
    );
  }
  return (
    <div className="tocharianAi__chat">
      <div className="tocharianAi__main">
        <div className="tocharianAi__scroll">{thread}</div>
        {composer}
      </div>
      {evidenceOpen ? (
        <div className="tocharianAi__side">
          <EvidenceView evidence={evidenceOpen} core={core} onClose={() => setOpenEv(null)} />
        </div>
      ) : null}
    </div>
  );
};

function formatTokens(n: number) {
  return n >= 10000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(n);
}

/** The working mode tag: "Security investigation (auto)"; a click picks another for the next questions. */
const ModePicker: React.FC<{ pick: SkillId | 'auto'; auto: SkillId; onPick: (p: SkillId | 'auto') => void }> = ({ pick, auto, onPick }) => {
  const [open, setOpen] = useState(false);
  const choose = (p: SkillId | 'auto') => {
    onPick(p);
    setOpen(false);
  };
  const items = [
    <EuiContextMenuItem key="auto" icon={pick === 'auto' ? 'check' : 'empty'} onClick={() => choose('auto')} data-test-subj="tocharianAiMode-auto">
      {t('mode.auto')}: {SKILL_TITLES[auto]}
      <EuiText size="xs" color="subdued">
        {t('mode.autoHelp')}
      </EuiText>
    </EuiContextMenuItem>,
    ...(Object.keys(SKILL_TITLES) as SkillId[]).map((k) => (
      <EuiContextMenuItem key={k} icon={pick === k ? 'check' : 'empty'} onClick={() => choose(k)} data-test-subj={`tocharianAiMode-${k}`}>
        {SKILL_TITLES[k]}
      </EuiContextMenuItem>
    )),
  ];
  return (
    <EuiPopover
      isOpen={open}
      closePopover={() => setOpen(false)}
      panelPaddingSize="none"
      anchorPosition="upLeft"
      button={
        <EuiBadge
          color={pick === 'auto' ? 'hollow' : 'accent'}
          iconType="bullseye"
          onClick={() => setOpen(!open)}
          onClickAriaLabel={t('mode.pick')}
          title={t('mode.pick')}
          data-test-subj="tocharianAiModePicker"
        >
          {SKILL_TITLES[pick === 'auto' ? auto : pick]}
          {pick === 'auto' ? ` · ${t('mode.auto').toLowerCase()}` : ''}
        </EuiBadge>
      }
    >
      <EuiContextMenuPanel title={t('mode.pick')} items={items} />
    </EuiPopover>
  );
};

const MetaLine: React.FC<{ meta: NonNullable<DisplayMessage['meta']>; onWrong: () => void }> = ({ meta, onWrong }) => {
  const tokens = (meta.tokensIn ?? 0) + (meta.tokensOut ?? 0);
  return (
    <EuiText size="xs" color="subdued" className="tocharianAi__meta">
      <span>
        {t('chat.meta', { llm: meta.llmCalls ?? 0, q: meta.queries ?? 0, s: ((meta.ms ?? 0) / 1000).toFixed(1) })}
        {tokens ? ` · ${t('chat.tokens', { n: formatTokens(tokens) })}` : ''}
        {meta.costUsd ? ` · $${meta.costUsd.toFixed(4)}` : ''}
        {meta.model ? ` · ${meta.model}` : ''}
        {meta.fallback ? ` (${t('chat.fallbackUsed')})` : ''}
      </span>
      {meta.masked ? (
        <EuiToolTip content={t('chat.maskedHelp')}>
          <EuiBadge color="hollow" iconType={ICONS.hidden}>
            {t('chat.masked', { n: meta.masked })}
          </EuiBadge>
        </EuiToolTip>
      ) : null}
      <EuiButtonEmpty size="xs" onClick={onWrong}>
        {t('chat.wrong')}
      </EuiButtonEmpty>
    </EuiText>
  );
};

const StepsView: React.FC<{ steps: Step[]; collapsed?: boolean }> = ({ steps, collapsed }) => {
  const list = (
    <div className="tocharianAi__steps">
      {steps.map((s) => (
        <div key={s.id} className="tocharianAi__step">
          {s.status === 'running' ? (
            <EuiLoadingSpinner size="s" />
          ) : s.status === 'done' ? (
            <EuiIcon type={ICONS.ok} color="success" size="s" />
          ) : (
            <EuiIcon type={ICONS.failed} color="danger" size="s" />
          )}
          <EuiText size="xs">
            <span>
              {s.label}
              {s.ms !== undefined ? <span className="tocharianAi__muted"> · {s.ms} ms</span> : null}
              {s.detail ? <span className="tocharianAi__muted"> — {s.detail}</span> : null}
            </span>
          </EuiText>
        </div>
      ))}
      {!collapsed && !steps.some((s) => s.status === 'running') ? (
        <div className="tocharianAi__step">
          <EuiLoadingSpinner size="s" />
          <EuiText size="xs">{t('chat.thinking')}</EuiText>
        </div>
      ) : null}
    </div>
  );
  if (!collapsed) return list;
  const total = steps.reduce((a, s) => a + (s.ms ?? 0), 0);
  return (
    <EuiAccordion
      id={`steps-${steps[0]?.id}`}
      buttonContent={
        <EuiText size="xs" color="subdued">
          {t('chat.steps', { n: steps.length, s: (total / 1000).toFixed(1) })}
        </EuiText>
      }
      paddingSize="xs"
    >
      {list}
    </EuiAccordion>
  );
};

const KIND_TITLE: Record<string, () => string> = {
  index: () => t('write.title'),
  case: () => t('write.caseTitle'),
  case_comment: () => t('write.commentTitle'),
  rule: () => t('write.ruleTitle'),
  dashboard: () => t('write.dashboardTitle'),
  case_update: () => t('write.caseUpdateTitle'),
  case_alerts: () => t('write.caseAlertsTitle'),
  case_push: () => t('write.casePushTitle'),
  alerts_update: () => t('write.alertsTitle'),
  detection_rule: () => t('write.detectionTitle'),
  rule_manage: () => t('write.ruleManageTitle'),
};

/** Details, query and (dashboards) a per-panel preview with real rows. */
const GenericWrite: React.FC<{ write: PendingWrite }> = ({ write }) => (
  <>
    {write.details?.length ? (
      <EuiDescriptionList
        compressed
        type="column"
        columnWidths={[1, 4]}
        listItems={write.details.map((d) => ({ title: d.label, description: <span style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{d.value}</span> }))}
      />
    ) : null}
    {write.code ? (
      <>
        <EuiSpacer size="s" />
        <EuiCodeBlock language={write.code.language} fontSize="s" paddingSize="s" overflowHeight={220} whiteSpace="pre-wrap" isCopyable>
          {write.code.text}
        </EuiCodeBlock>
      </>
    ) : null}
    {write.preview?.length ? (
      <>
        <EuiSpacer size="s" />
        <EuiText size="xs" color="subdued">
          {t('write.preview')}
        </EuiText>
        {write.preview.map((p, i) => (
          <EuiAccordion
            key={i}
            id={`${write.id}-pv-${i}`}
            paddingSize="xs"
            buttonContent={
              <EuiText size="xs">
                <strong>{p.title}</strong> <EuiBadge color="hollow">{p.type}</EuiBadge> {p.rows !== undefined ? t('write.rows', { n: p.rows }) : p.summary ?? ''}
                {p.warning ? (
                  <EuiBadge color="warning" style={{ marginLeft: 4 }}>
                    {p.warning}
                  </EuiBadge>
                ) : null}
              </EuiText>
            }
          >
            {p.columns?.length && p.sample?.length ? (
              <div className="tocharianAi__previewTable">
                <table>
                  <thead>
                    <tr>
                      {p.columns.map((c) => (
                        <th key={c}>{c}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {p.sample.map((r, k) => (
                      <tr key={k}>
                        {(r as unknown[]).map((v, j) => (
                          <td key={j}>{v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <EuiText size="xs" color="subdued">
                {p.summary ?? '-'}
              </EuiText>
            )}
          </EuiAccordion>
        ))}
      </>
    ) : null}
  </>
);

const WriteCard: React.FC<{ api: Api; core: CoreStart; convId: string; write: PendingWrite; onChange: (w: PendingWrite) => void }> = ({ api, core, convId, write, onChange }) => {
  const [busy, setBusy] = useState(false);
  const kind = write.kind ?? 'index';
  const p: any = write.payload ?? {};
  const act = async (d: 'confirm' | 'cancel') => {
    setBusy(true);
    try {
      const r = await api.confirmWrite(convId, write.id, d);
      onChange(r.write);
    } catch (e: any) {
      onChange({ ...write, status: 'error', result: e?.body?.message ?? e?.message });
    } finally {
      setBusy(false);
    }
  };
  const resultText =
    write.status === 'done'
      ? kind === 'index'
        ? t('write.doneN', { n: write.result ?? write.documents.length })
        : t('write.doneKibana')
      : write.status === 'cancelled'
      ? t('write.cancelled')
      : `${t('common.error')}${write.result ? ` · ${write.result}` : ''}`;
  return (
    <>
      <EuiSpacer size="s" />
      <EuiPanel hasBorder paddingSize="m" className={write.status === 'pending' ? 'tocharianAi__writeCard' : ''}>
        <EuiText size="s">
          <strong>
            {write.status === 'pending'
              ? (kind === 'dashboard' && p.op === 'modify' ? () => t('write.dashboardModifyTitle') : KIND_TITLE[kind] ?? KIND_TITLE.index)()
              : // once handled, drop the "(needs confirmation)" suffix
                (kind === 'dashboard' && p.op === 'modify' ? () => t('write.dashboardModifyTitle') : KIND_TITLE[kind] ?? KIND_TITLE.index)().replace(/\s*[（(][^）)]*[）)]\s*$/, '')}
          </strong>{' '}
          {kind === 'index' ? <span className="tocharianAi__muted">{t('write.summary', { index: write.index, n: write.documents.length })}</span> : null}
        </EuiText>
        {write.reason ? (
          <EuiText size="xs" color="subdued">
            <p>{write.reason}</p>
          </EuiText>
        ) : null}
        <EuiSpacer size="s" />
        {write.details ? (
          <GenericWrite write={write} />
        ) : kind === 'index' ? (
          <EuiCodeBlock language="json" fontSize="s" paddingSize="s" overflowHeight={200}>
            {write.documents.map((d) => JSON.stringify(d)).join('\n')}
          </EuiCodeBlock>
        ) : kind === 'case' ? (
          <>
            <EuiDescriptionList
              compressed
              type="column"
              columnWidths={[1, 4]}
              listItems={[
                { title: t('write.caseName'), description: p.title },
                { title: t('write.severity'), description: p.severity },
                { title: t('write.tags'), description: (p.tags ?? []).join(', ') || '-' },
              ]}
            />
            <EuiSpacer size="s" />
            <EuiCodeBlock language="markdown" fontSize="s" paddingSize="s" overflowHeight={220} whiteSpace="pre-wrap">
              {p.description}
            </EuiCodeBlock>
          </>
        ) : kind === 'case_comment' ? (
          <>
            <EuiText size="xs" color="subdued">
              {t('write.caseId', { id: p.caseId })}
            </EuiText>
            <EuiCodeBlock language="markdown" fontSize="s" paddingSize="s" overflowHeight={200} whiteSpace="pre-wrap">
              {p.comment}
            </EuiCodeBlock>
          </>
        ) : (
          <>
            <EuiDescriptionList
              compressed
              type="column"
              columnWidths={[1, 4]}
              listItems={[
                { title: t('write.ruleName'), description: p.name },
                { title: t('write.schedule'), description: t('write.scheduleText', { i: p.interval, w: p.windowMinutes }) },
              ]}
            />
            <EuiSpacer size="s" />
            <EuiCodeBlock language="sql" fontSize="s" paddingSize="s" whiteSpace="pre-wrap">
              {p.esql}
            </EuiCodeBlock>
          </>
        )}
        <EuiSpacer size="s" />
        {write.status === 'pending' ? (
          <EuiFlexGroup gutterSize="s" responsive={false}>
            <EuiFlexItem grow={false}>
              <EuiButton size="s" color="warning" fill isLoading={busy} onClick={() => act('confirm')}>
                {kind === 'index' ? t('write.confirm') : write.details && kind !== 'dashboard' && kind !== 'rule' && kind !== 'detection_rule' ? t('write.confirmChange') : t('write.confirmKibana')}
              </EuiButton>
            </EuiFlexItem>
            <EuiFlexItem grow={false}>
              <EuiButtonEmpty size="s" isDisabled={busy} onClick={() => act('cancel')}>
                {t('write.cancel')}
              </EuiButtonEmpty>
            </EuiFlexItem>
          </EuiFlexGroup>
        ) : (
          <EuiFlexGroup gutterSize="s" alignItems="center" responsive={false} wrap>
            <EuiFlexItem grow={false}>
              <EuiBadge color={write.status === 'done' ? 'success' : write.status === 'cancelled' ? 'hollow' : 'danger'}>{resultText}</EuiBadge>
            </EuiFlexItem>
            {write.link ? (
              <EuiFlexItem grow={false}>
                <EuiButtonEmpty size="xs" iconType={ICONS.open} href={linkHref(core, write.link)} target="_blank">
                  {t('write.open')}
                </EuiButtonEmpty>
              </EuiFlexItem>
            ) : null}
          </EuiFlexGroup>
        )}
      </EuiPanel>
    </>
  );
};

const MemoryCard: React.FC<{ api: Api; convId: string; proposal: MemoryProposal; onChange: (p: MemoryProposal) => void }> = ({ api, convId, proposal, onChange }) => {
  const [busy, setBusy] = useState(false);
  const act = async (d: 'shared' | 'personal' | 'dismiss') => {
    setBusy(true);
    try {
      const r = await api.memory(convId, proposal.id, d);
      onChange(r.proposal);
    } finally {
      setBusy(false);
    }
  };
  const done =
    proposal.status === 'saved_shared' ? t('mem.savedShared') : proposal.status === 'saved_personal' ? t('mem.savedPersonal') : proposal.status === 'dismissed' ? t('mem.dismissed') : null;
  return (
    <>
      <EuiSpacer size="s" />
      <EuiPanel hasBorder paddingSize="s" color="subdued">
        <EuiText size="s">
          <strong>{t('mem.title')}</strong> <span>“{proposal.text}”</span>
          {proposal.dataset ? <span className="tocharianAi__muted"> · {proposal.dataset}</span> : null}
        </EuiText>
        <EuiSpacer size="xs" />
        {done ? (
          <EuiText size="xs" color={proposal.status === 'dismissed' ? 'subdued' : 'success'}>
            {done}
          </EuiText>
        ) : (
          <EuiFlexGroup gutterSize="s" responsive={false}>
            <EuiFlexItem grow={false}>
              <EuiButton size="s" fill isDisabled={busy} onClick={() => act('shared')}>
                {t('mem.shared')}
              </EuiButton>
            </EuiFlexItem>
            <EuiFlexItem grow={false}>
              <EuiButton size="s" isDisabled={busy} onClick={() => act('personal')}>
                {t('mem.personal')}
              </EuiButton>
            </EuiFlexItem>
            <EuiFlexItem grow={false}>
              <EuiButtonEmpty size="s" isDisabled={busy} onClick={() => act('dismiss')}>
                {t('mem.dismiss')}
              </EuiButtonEmpty>
            </EuiFlexItem>
          </EuiFlexGroup>
        )}
      </EuiPanel>
    </>
  );
};

const MODEL_KEY = `${PLUGIN_ID}.model`;
function readModelChoice(): string {
  try {
    return window.localStorage.getItem(MODEL_KEY) ?? '';
  } catch {
    return '';
  }
}
function writeModelChoice(id: string) {
  try {
    if (id) window.localStorage.setItem(MODEL_KEY, id);
    else window.localStorage.removeItem(MODEL_KEY);
  } catch {
    /* storage unavailable */
  }
}
