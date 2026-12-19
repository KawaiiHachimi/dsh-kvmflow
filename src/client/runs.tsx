import { createElement as h, useCallback, useEffect, useRef, useState } from 'react';
import type { PanelContext } from './panel-context';
import RUN_CSS from './run-ui.css';
import {
  Btn, Card, CardActions, Empty, ObservationSummary, Pill, StatusPill, DisclosureSummary,
  cn, formatDateTime, formatTime, statusLabel, statusTone,
} from './ui';
import { RunPreview } from './run-preview';
import { RepairAssist, RepairProgress } from './run-repair';
import { RunPending } from './run-awaiting';
import {
  RunFocusTrace, RunGraphStats, RunLegacySteps, RunOutputs, RunRepairHistory,
  RunTrace, RunVars, RunVerification,
} from './run-details';
import { RunHistory, RunHistoryNotice, RunReadOnlyNotice } from './run-history';

const TERMINAL = ['succeeded', 'failed', 'aborted'];
// `linkPreview` is supplied by the panel when Linkr owns a shared video track.
type RunsContext = PanelContext & { linkPreview?: any };

/**
 * Run supervision. The active record comes from the root `state.activeRun`
 * poll; this tab only reads `run.get` once for history or the final record.
 * Everything that can change the device or authorize the model is explicit.
 */
export function RunsTab(shared: RunsContext): any {
  const ctx = shared;
  const { state, rpc, refresh, busy, t } = ctx;
  const active = state.activeRun;
  const activeId: string | undefined = active?.id;
  const [selectedId, setSelectedId] = useState('');
  const [loaded, setLoaded] = useState<any>(undefined);
  const [latest, setLatest] = useState<any>(undefined);
  const [patched, setPatched] = useState<any>(undefined);
  const [focusNode, setFocusNode] = useState(undefined);
  const [jumpNode, setJumpNode] = useState('');
  const [traceFilter, setTraceFilter] = useState('');
  const selectedVersion = useRef(0);
  const latestVersion = useRef(0);

  const fetchSelected = useCallback(async (id: string): Promise<void> => {
    const version = ++selectedVersion.current;
    setLoaded({ id, loading: true, run: undefined, error: '' });
    try {
      const value = await rpc('run.get', { id });
      if (version !== selectedVersion.current) return;
      setLoaded({ id, loading: false, run: value?.run ?? undefined, error: '' });
    } catch (error: any) {
      if (version !== selectedVersion.current) return;
      setLoaded({ id, loading: false, run: undefined, error: error?.message ?? String(error) });
    }
  }, [rpc]);

  const loadLatest = useCallback(async (id?: string): Promise<void> => {
    const version = ++latestVersion.current;
    setLatest({ forId: id ?? '', loading: true, run: undefined, error: '' });
    try {
      const value = await rpc('run.get', id === undefined ? {} : { id });
      if (version !== latestVersion.current) return;
      setLatest({ forId: value?.run?.id ?? id ?? '', loading: false, run: value?.run ?? undefined, error: '' });
    } catch (error: any) {
      if (version !== latestVersion.current) return;
      setLatest({ forId: id ?? '', loading: false, run: undefined, error: error?.message ?? String(error) });
    }
  }, [rpc]);

  useEffect(() => {
    if (activeId === undefined) void loadLatest();
    return () => { selectedVersion.current++; latestVersion.current++; };
    // Mount only: later updates follow `state.activeRun` and termination below.
  }, []);

  const previousActive = useRef<string | undefined>(activeId);
  useEffect(() => {
    const previous = previousActive.current;
    previousActive.current = activeId;
    if (activeId !== undefined && previous !== activeId) {
      // A newly started run becomes the supervised record again.
      selectedVersion.current++;
      setSelectedId('');
      setLoaded(undefined);
    }
    if (previous !== undefined && activeId === undefined) {
      // The host stops reporting a finished run in state; read its final
      // record once instead of polling it every second.
      void loadLatest(previous);
    }
  }, [activeId, loadLatest]);

  const lastActive = useRef(active);
  useEffect(() => {
    if (lastActive.current !== active) {
      lastActive.current = active;
      setPatched(undefined);
    }
  }, [active]);

  const clearSelection = () => {
    selectedVersion.current++;
    setSelectedId('');
    setLoaded(undefined);
  };

  const historyView = selectedId !== '' && selectedId !== activeId;
  const justEndedId = activeId === undefined ? previousActive.current : undefined;
  let current: any;
  if (historyView) current = loaded?.id === selectedId ? loaded.run : undefined;
  else if (active && (!patched || patched.id !== active.id)) current = active;
  else if (patched && patched.id === (activeId ?? selectedId)) current = patched;
  else if (justEndedId !== undefined && patched?.id !== justEndedId && latest?.forId !== justEndedId) current = undefined;
  else current = latest?.run;

  const historyLoading = historyView && loaded?.id === selectedId && loaded.loading === true;
  const historyError = historyView && loaded?.id === selectedId ? (loaded.error ?? '') : '';
  const historyMissing = historyView && loaded?.id === selectedId && !loaded.loading && historyError === '' && loaded.run === undefined;
  const latestPending = !historyView && current === undefined && (
    latest === undefined || latest.loading === true ||
    (justEndedId !== undefined && latest?.forId !== justEndedId));
  const latestError = !historyView && current === undefined ? (latest?.error ?? '') : '';

  useEffect(() => {
    setFocusNode(undefined);
    setJumpNode('');
    setTraceFilter('');
  }, [current?.id]);

  const control = async (action: string, extra: any = {}): Promise<void> => {
    if (current === undefined) return;
    const value = await ctx.runRpc(t('执行控制', 'Run control'), 'run.control', { id: current.id, action, ...extra });
    if (value !== undefined) {
      if (value.run !== undefined && value.run !== null && value.run.id === current.id) setPatched(value.run);
      await refresh();
    }
  };

  const openHistory = (id: string): void => {
    setFocusNode(undefined);
    setJumpNode('');
    setTraceFilter('');
    if (id === activeId) {
      clearSelection();
      return;
    }
    setSelectedId(id);
    void fetchSelected(id);
  };

  const deleteHistoryRun = async (id: string): Promise<void> => {
    const value = await ctx.runRpc(t('清理执行记录', 'Delete run'), 'run.delete', { id });
    if (value !== undefined) {
      if (selectedId === id) clearSelection();
      if (patched?.id === id) setPatched(undefined);
      if (latest?.run?.id === id) setLatest(undefined);
      if (latest?.run?.id === id || activeId === undefined) void loadLatest();
      ctx.notify(t('已清理该执行记录与截图。', 'Run record and screenshots removed.'), 'ok');
      await refresh();
    }
  };

  const clearHistoryRuns = async (): Promise<void> => {
    const value = await ctx.runRpc(t('清空历史执行', 'Clear run history'), 'run.clear');
    if (value !== undefined) {
      clearSelection();
      setLatest(undefined);
      if (activeId !== undefined) setPatched(undefined);
      ctx.notify(t(`已清理 ${value.removed ?? 0} 条历史执行记录。`, `Removed ${value.removed ?? 0} run record(s).`), 'ok');
      await refresh();
      if (activeId === undefined) void loadLatest();
    }
  };

  const retryLoad = () => {
    if (historyView) void fetchSelected(selectedId);
    else void loadLatest();
  };

  const awaiting = current?.status === 'paused' ? current.awaiting : undefined;
  const autoRepairing = awaiting?.hot?.ai === 'pending';
  const failure = current?.awaiting;
  const repairable = current?.schema === 2 && current.id?.startsWith('run-') && (
    current.status === 'failed' || (['paused', 'aborted'].includes(current.status) && failure?.nodeId &&
      ((failure.kind === 'failure' && !failure.actions?.includes('resume')) || failure.kind === 'unrouted' ||
        failure.options?.some((item: any) => item.name === 'relocate' ||
          (failure.operatorOnly && item.name === 'recheck' && failure.nodeId.startsWith('inspect_'))))));
  const live = current !== undefined && !historyView && !TERMINAL.includes(current.status);
  const monitor = live && current.id === activeId;
  const canPause = live && (current.status === 'running' || current.status === 'armed') && awaiting === undefined;
  const trace: any[] = current?.trace ?? [];
  const graphRun = current?.schema === 2;
  const nodeName = (id: string): string => (current?.steps ?? []).find((step: any) => step.id === id)?.name ?? id;
  const focusTrace = focusNode === undefined ? undefined : [...trace].reverse().find((entry: any) => entry.nodeId === focusNode);
  const portName = (port: string): string => ({
    next: t('下一步', 'next'), error: t('出错', 'error'), true: t('是', 'true'), false: t('否', 'false'),
    ok: t('满足', 'ok'), timeout: t('超时', 'timeout'), body: t('循环体', 'body'), done: t('结束循环', 'done'),
    found: t('找到', 'found'), not_found: t('未找到', 'not found'), unknown: t('无法识别', 'unknown'),
    default: t('其他', 'default'), success: t('成功', 'success'), failure: t('失败', 'failure'),
  } as Record<string, string>)[port] ?? port;
  const RunGraph = ctx.flowUi.RunGraph;
  const loading = historyLoading || (latestPending && !latestError);

  return h('div', { className: 'kvmflow-grid two' },
    h('style', null, RUN_CSS),
    h('div', null,
      h(Card, {
        icon: 'play',
        title: current === undefined ? t('运行监督', 'Run supervision') : current.workflowName,
        subtitle: current === undefined
          ? loading ? t('载入中…', 'Loading…') : t('暂无执行', 'none')
          : formatDateTime(current.createdAt),
      },
        h(CardActions, null,
          current === undefined ? null : autoRepairing
            ? h(StatusPill, { tone: 'brand' }, t('AI 热修复中', 'AI repairing'))
            : h(StatusPill, { tone: statusTone(current.status) }, statusLabel(t, current.status)),
          current === undefined || autoRepairing ? null : h('span', { className: 'kvmflow-hint' },
            current.phase,
            live && current.observation?.pendingSince
              ? ' · ' + t('等待视觉模型', 'Waiting for vision') + ' ' + Math.max(0, Math.floor((Date.now() - current.observation.pendingSince) / 1000)) + 's' : ''),
          historyView ? h(Pill, { tone: 'warn' }, t('历史 · 只读', 'History · read-only')) : null,
          live && !autoRepairing && current?.autoHot ? h(Pill, { tone: 'brand' }, t('AI 热修复已开启', 'AI hot repair enabled')) : null,
          current?.hotChanges?.length ? h(Pill, { tone: 'warn' }, t('热调试', 'Debug'), ' · ', current.hotChanges.length) :
          current?.route ? h(Pill, { tone: 'brand' }, current.route.fixed ? t('固定版本', 'Fixed') : t('严格试跑', 'Strict trial')) : null,
          h('span', { className: 'kvmflow-run-spacer' }),
          current !== undefined && !live ? h(Btn, {
            icon: 'refresh',
            onClick: () => ctx.requestRerun(current),
            title: t('用上一次的输入重新打开执行表单', 'Reopen the run form prefilled with the last inputs'),
          }, t('再次执行', 'Run again')) : null,
          canPause ? h(Btn, { icon: 'pause', onClick: () => { void control('pause'); }, disabled: !!busy || current.pauseRequested }, current.pauseRequested ? t('等待步骤结束', 'Pausing after step') : t('暂停', 'Pause')) : null,
          live ? h(Btn, { kind: 'danger', icon: 'stop', onClick: () => { void control('abort'); }, disabled: busy !== '' }, t('中止', 'Abort')) : null,
        ),
        current !== undefined && current.pauseRequested && live ? h('div', { className: 'kvmflow-run-banner warn', role: 'status' },
          t('已请求暂停：当前步骤结束后暂停，不会中断正在发送的输入。', 'Pause requested: the run stops after the current step without interrupting input already being sent.')) : null,
        historyView ? (activeId ? h(RunReadOnlyNotice, { shared: ctx, activeId, onReturn: clearSelection })
          : h(RunHistoryNotice, { shared: ctx, onReturn: clearSelection })) : null,
        historyError !== '' ? h('div', { className: 'kvmflow-notice err', role: 'alert' },
          h('span', null, t('无法读取执行记录：', 'Cannot load run record: ') + historyError),
          h(Btn, { small: true, onClick: retryLoad }, t('重试', 'Retry'))) : null,
        latestError !== '' ? h('div', { className: 'kvmflow-notice err', role: 'alert' },
          h('span', null, t('无法读取最近执行：', 'Cannot load the latest run: ') + latestError),
          h(Btn, { small: true, onClick: retryLoad }, t('重试', 'Retry'))) : null,
        current === undefined
          ? (historyLoading || latestPending
            ? h('div', { className: 'kvmflow-hint' }, t('正在载入执行记录…', 'Loading run record…'))
            : historyMissing
              ? h('div', { className: 'kvmflow-hint' }, t('找不到该执行记录，可能已被清理。', 'This run record was not found; it may have been removed.'))
              : historyError !== '' || latestError !== '' ? null
                : h(Empty, null, t('还没有执行记录。在“工作流”页打开一个工作流并点击“执行”。', 'No runs yet. Open a workflow on the Workflows tab and press Run.')))
          : h('div', { className: 'kvmflow-run' },
            h(RunPending, {
              shared: ctx, current, awaiting, busy, monitor, onRun: setPatched, nodeName, portName, control,
              jumpNode, setJumpNode, readOnly: historyView,
            }),
            h(RepairProgress, { current, t, choice: ctx.workflowDraft.hotChoice, shared: ctx, onRun: setPatched, monitor }),
            h(RunVerification, { shared: ctx, current, live, readOnly:historyView }),
            live && current.currentNodeId ? h('div', { className: 'kvmflow-run-status-line' },
              h('span', { className: 'kvmflow-hint' }, t('当前节点', 'Current node')),
              h('span', { className: 'kvmflow-run-status-node' }, nodeName(current.currentNodeId)),
            ) : null,
            current.hotChanges?.length && !live ? h('div', { className: 'kvmflow-run-banner warn' },
              t('本次为热调试。固定版本前请从头严格试跑。', 'Debug run. Run a full strict trial before publishing.')) : null,
            !live && current.disposition === 'uncertain' ? h('div', { className: 'kvmflow-notice err', role: 'alert' },
              t('执行结果不确定，请先核对目标机，避免重复操作。', 'Uncertain result. Inspect the target before repeating any action.')) : null,
            current.disposition === 'noop' ? h('div', { className: 'kvmflow-hint' }, t('已满足条件，无需操作。', 'Already satisfied. No action needed.')) : null,
            !awaiting && current.reason && current.status !== 'succeeded' ? h('div', { className: 'kvmflow-notice err', role: 'alert', style: { marginBottom: 0 } }, failure?.message || current.reason) : null,
            repairable ? h(RepairAssist, {
              key: [current.id, current.status, current.visits, failure?.nodeId, awaiting?.hot?.id].join(':'),
              shared: ctx, current, monitor, onRun: setPatched,
              node: nodeName(failure?.nodeId ?? current.currentNodeId),
              evidence: failure?.evidence ?? trace.at(-1)?.after,
            }) : null,
            h(RunOutputs, { current, t }),
            h(RunFocusTrace, { shared: ctx, t, focusTrace, nodeName, onClose: () => setFocusNode(undefined) }),
            h('div', { className: 'kvmflow-run-folds' },
              graphRun ? h('details', { className: 'kvmflow-run-fold', key: `graph-${current.id}` },
                h(DisclosureSummary, null, t(`运行图（访问 ${current.visits ?? 0} 个节点）`, `Run graph (${current.visits ?? 0} node visits)`)),
                h('div', { className: 'kvmflow-run-fold-body' },
                  h(RunGraph, {
                    key: current.id,
                    rpc,
                    t,
                    workflowId: current.workflowId,
                    run: current,
                    height: ctx.compact ? 300 : 380,
                    ...(focusNode === undefined ? {} : { selectedNodeId: focusNode }),
                    onSelectNode: (id: string | undefined) => setFocusNode(id),
                  }),
                ),
              ) : null,
              h(RunVars, { current, t }),
              graphRun ? h(RunTrace, {
                shared: ctx, current, t, live, focusNode, setFocusNode, traceFilter, setTraceFilter, nodeName, portName,
              }) : null,
              h(RunLegacySteps, { shared: ctx, current, t }),
              h(RunRepairHistory, { shared: ctx, current, t }),
              h('div', { className: 'kvmflow-run-fold' },
                h('div', { className: 'kvmflow-run-fold-body' },
                  h(ObservationSummary, { stats: current.observation, t }),
                  h(RunGraphStats, { current, t }),
                ),
              ),
            ),
          ),
      ),
    ),
    h('div', null,
      h(RunPreview, {
        key: [current?.deviceId ?? ctx.deviceId, current?.id, monitor].join(':'),
        shared: { ...ctx, running: monitor },
        deviceId: current?.deviceId ?? ctx.deviceId,
      }),
      h(Card, { icon: 'detailed', title: t('执行日志', 'Run log'), subtitle: `${current?.log?.length ?? 0}` },
        current === undefined
          ? h('div', { className: 'kvmflow-hint' }, '—')
          : h('details', { className: 'kvmflow-run-fold' },
            h(DisclosureSummary, null, t(`查看日志（${current.log?.length ?? 0}）`, `Show log (${current.log?.length ?? 0})`)),
            h('div', { className: 'kvmflow-run-fold-body' },
              h('div', { className: 'kvmflow-log kvmflow-run-log-scroll' },
                (current.log ?? []).slice(-80).reverse().map((entry: any, index: number) => h('div', {
                  key: index,
                  className: cn('kvmflow-log-row', entry.level === 'error' ? 'err' : entry.level === 'warn' ? 'warn' : ''),
                },
                  h('span', { className: 'kvmflow-log-time' }, formatTime(entry.at)),
                  h('span', null, entry.message),
                )),
              ),
            ),
          ),
      ),
      h(RunHistory, {
        shared: ctx, state, current, activeId, busy,
        onOpen: openHistory, onDelete: deleteHistoryRun, onClear: clearHistoryRuns,
      }),
    ),
  );
}
