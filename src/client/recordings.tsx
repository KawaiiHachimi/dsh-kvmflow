import { createElement as h, useEffect, useState, useCallback, useRef } from 'react';
import type { PanelContext } from './panel-context';
import { Card, Empty, cn, formatDateTime, Pill, Btn, ConfirmButton, ObservationSummary, Modal, ImageViewer } from './ui';
import { arranging, ArrangementSummary } from './draft-ui';
import { RecordingTimeline } from './recording-steps';
import { RecordingEvidence, RecordingLog } from './recording-evidence';
import REC_CSS from './recording-ui.css';

/** Prompt that turns a recording (manual or AI smart) into a reproducible workflow. */
function recordingWorkflowPrompt(info: any): string {
  const ai = info?.ai ?? {};
  const goal = typeof ai.goal === 'string' ? ai.goal : '';
  const expected = typeof ai.expected === 'string' ? ai.expected : '';
  return [
    `请使用 KVMFlow 工具把录制 ${info?.id} 整理成可审阅的工作流草稿。`,
    '',
    '仅使用 kvmflow_ 工具和本次录制，勿访问项目源码、其他工作流或其他设备。默认沿用插件设置的视觉模型。先用 kvmflow_record_get 查看关键步骤摘要。需要补充证据时仅请求相关 stepIds 的截图，必要时 includeEvents:true。不得补回已排除操作。',
    '用 kvmflow_workflow_generate 生成草稿。有可信 proposal 时传 stepId。连续导航或聚焦输入可合为一个 type:"task" 的 actions 列表。每步写明 verify:{mode:"vision",prompt:"可见结果"}。',
    '点击用 target 和 context 限定控件和所在行，只有可逆导航标 navigation:true。输入框可用 text 的 target 和 selectAll。保留授权和不可逆提交边界，结果不明绝不重发。',
    '多状态判断使用 vision_classify，可用 fields 同时读值，share:true 预定位下一步。用 kvmflow_flow_patch 补充必要的分支和变量。密码仅用 secret 输入。',
    '对输入法、窗口和可逆准备动作区分已满足、需操作和未知，未知交给操作者。未演示的候选路径需要人工核对，不添加设备动作，不自动绕过授权。用 kvmflow_flow_validate 校验，不执行或试跑。',
    ...(goal === '' && expected === '' ? [] : [
      '- 这份录制来自 AI 智能录制，record_get 返回的 summary.ai 包含目标、预期、路线和补充提示：',
      ...(goal === '' ? [] : [`  · 任务目标：${goal}`]),
      ...(ai.routeHint ? [`  · 仅使用这条操作路线，遇阻暂停：${ai.routeHint}`] : []),
      ...(expected === '' ? [] : [`  · 预期结果：${expected}`]),
      '- 只保留可复用的人工示范，排除临时处理和失败尝试。隐私输入使用 human 或 secret。最终节点应验证预期结果。',
    ]),
    '',
    '完成后告诉我工作流 id、需要的输入，以及分支与容错设计。',
    '',
    `录制名称：${info?.name ?? ''}`,
    info?.description ? `录制说明：${info.description}` : null,
    '我的目标与注意事项：',
  ].filter((line): line is string => line !== null).join('\n');
}

/** A draft without persisted content is not a state worth showing. */
function usableDraft(value: any): any {
  if (!value || typeof value !== 'object' || typeof value.phase !== 'string') return undefined;
  if (value.reason === 'NO_DRAFT' && !value.items) return undefined;
  return value;
}

export function RecorderTab(shared: PanelContext): any {
  const { state, runRpc, rpc, refresh, busy, t, notify, setBusy } = shared;
  const active = state.activeRecording;
  const recordings: any[] = state.recordings ?? [];
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState(undefined as any);
  const [included, setIncluded] = useState([] as string[]);
  const loadToken = useRef(0);
  const [loading, setLoading] = useState(false);
  // The response of an explicit action or `record.draftStatus` read. The
  // root `state.drafts` value remains authoritative whenever it is available.
  const [fetchedStatus, setFetchedStatus] = useState(undefined as undefined | { id: string; progress: any });
  const [draftRunning, setDraftRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [preflightRunning, setPreflightRunning] = useState(false);
  const [selectionDirty, setSelectionDirty] = useState(false);
  const draftEpoch = useRef(0);
  const lastMode = useRef('smart' as 'smart' | 'sequence');
  const lastTerminalFetch = useRef('');

  const adoptStatus = (id: string, value: any): boolean => {
    if (usableDraft(value) === undefined) return false;
    setFetchedStatus({ id, progress: value });
    return true;
  };
  const fetchDraftStatus = useCallback(async (id: string): Promise<any> => {
    if (id === '') return undefined;
    try {
      const value = await rpc('record.draftStatus', { id });
      if (usableDraft(value) !== undefined) {
        setFetchedStatus({ id, progress: value });
        return value;
      }
    } catch {
      // Older Hosts may not have persisted progress yet; keep what is shown.
    }
    return undefined;
  }, [rpc]);

  const liveStatus = selectedId === '' ? undefined : usableDraft(state.drafts?.[selectedId]);
  const fallbackStatus = fetchedStatus?.id === selectedId ? usableDraft(fetchedStatus.progress) : undefined;
  const selected = (detail?.id === selectedId ? detail : undefined)
    ?? (active !== undefined && active.id === selectedId
      ? { id: active.id, name: active.name, status: 'recording', events: [], steps: [], createdAt: active.startedAt }
      : undefined);
  // Prefer the live root snapshot; never let an older local response mask it.
  const status = selectionDirty ? undefined
    : (liveStatus ?? fallbackStatus ?? usableDraft(selected?.draft));
  const working = arranging(status) || draftRunning || preflightRunning;
  const lockSelection = working || cancelling;

  useEffect(() => {
    if (lockSelection) return;
    if (shared.recordDraft.reviewId) {
      setSelectedId(shared.recordDraft.reviewId);
      shared.setRecordDraft((draft: any) => ({ ...draft, reviewId: '' }));
    } else if (active !== undefined) {
      setSelectedId(active.id);
    } else if (selectedId === '' && recordings.length > 0) {
      setSelectedId(recordings[0].id);
    }
  }, [active?.id, recordings.length, lockSelection]);
  useEffect(() => {
    if (selectedId === '' || active?.id === selectedId) return;
    if (recordings.some((recording: any) => recording.id === selectedId)) return;
    setSelectedId(recordings[0]?.id ?? '');
  }, [recordings, active?.id, selectedId]);

  const load = useCallback(async (id: string, keepSelection = false) => {
    const token = ++loadToken.current;
    if (id === '') { setDetail(undefined); return; }
    setLoading(true);
    try {
      const value = await rpc('record.get', { id });
      if (loadToken.current !== token) return;
      const candidates = Array.isArray(value?.candidates) ? value.candidates : [];
      setDetail({ ...value.recording, candidates });
      if (!keepSelection) {
        const ids = value.recording?.review?.ids;
        setIncluded(Array.isArray(ids) ? ids : candidates.map((step: any) => step.id));
        setSelectionDirty(false);
      }
    } catch (error: any) {
      notify(error?.message ?? String(error), 'err');
    } finally {
      if (loadToken.current === token) setLoading(false);
    }
  }, [rpc, notify]);
  useEffect(() => {
    setFetchedStatus(undefined);
    setSelectionDirty(false);
    setDraftRunning(false);
    setPreflightRunning(false);
    setCancelling(false);
    lastTerminalFetch.current = '';
    if (selectedId !== '') void fetchDraftStatus(selectedId);
  }, [selectedId, fetchDraftStatus]);
  useEffect(() => {
    void load(selectedId);
    if (selectedId === '') return undefined;
    const timer = setInterval(() => {
      if (active !== undefined && active.id === selectedId) void load(selectedId);
    }, 2500);
    return () => clearInterval(timer);
  }, [selectedId, active?.id, load]);

  // The root polls active drafts once per second. Reading the persisted value
  // is only needed after selection changes and when a run reaches a terminal phase.
  useEffect(() => {
    if (selectedId === '' || liveStatus === undefined) return;
    const phase = liveStatus.phase;
    if (phase !== 'ready' && phase !== 'failed') return;
    const signature = `${selectedId}:${phase}:${liveStatus.updatedAt ?? ''}`;
    if (lastTerminalFetch.current === signature) return;
    lastTerminalFetch.current = signature;
    void fetchDraftStatus(selectedId);
  }, [selectedId, liveStatus?.phase, liveStatus?.updatedAt, fetchDraftStatus]);

  const mutateLocked = loading || working || preflightRunning || busy !== '';
  const openWorkflow = (id: string | undefined): void => {
    if (typeof id !== 'string' || id === '') return;
    shared.setWorkflowDraft((draft: any) => ({ ...draft, id }));
    shared.setTab('workflows');
  };
  const saveStep = async (mark: { id: string; name: string; description: string }): Promise<boolean> => {
    if (mark === undefined || typeof mark.id !== 'string') return false;
    const value = await runRpc(t('保存步骤', 'Save step'), 'record.updateStep', {
      recordingId: selectedId,
      stepId: mark.id,
      name: mark.name,
      description: mark.description,
    });
    if (value === undefined) return false;
    // Host invalidates progress tied to the old recording timestamp. Drop any
    // local saved response before showing the refreshed state.
    setFetchedStatus(undefined);
    await load(selectedId, true);
    await refresh();
    return true;
  };
  const removeRecording = async (): Promise<void> => {
    if (selectedId === '') return;
    const value = await runRpc(t('删除录制', 'Delete recording'), 'record.delete', { id: selectedId });
    if (value !== undefined) {
      notify(t('录制已删除。', 'Recording removed.'), 'ok');
      setSelectedId('');
      setDetail(undefined);
      await refresh();
    }
  };
  const toggleStep = (id: string): void => {
    setSelectionDirty(true);
    setIncluded((items: string[]) => items.includes(id) ? items.filter((entry) => entry !== id) : [...items, id]);
  };
  const runDraft = async (recording: any, mode: 'smart' | 'sequence', retryStepId?: string): Promise<void> => {
    const id = recording.id;
    const epoch = ++draftEpoch.current;
    lastMode.current = mode;
    setDraftRunning(true);
    setBusy(t('正在生成草稿', 'Generating draft'));
    try {
      const value = await rpc('record.draft', { id, mode, ...(retryStepId === undefined ? {} : { retryStepId }) });
      if (epoch !== draftEpoch.current) return;
      if (value && typeof value === 'object') {
        const rawSummary = value.summary && typeof value.summary === 'object'
          ? value.summary
          : (typeof value.phase === 'string' ? value : undefined);
        if (typeof value.id === 'string' && value.id !== '') {
          const summary = rawSummary === undefined
            ? undefined
            : (typeof rawSummary.workflowId === 'string' && rawSummary.workflowId !== ''
              ? rawSummary
              : { ...rawSummary, workflowId: value.id });
          if (summary !== undefined) adoptStatus(id, summary);
          await refresh();
          if (summary === undefined) {
            const latest = await fetchDraftStatus(id);
            if (latest === undefined) {
              adoptStatus(id, {
                phase: 'ready', automatic: false, workflowId: value.id,
                ...(status?.mode === undefined ? {} : { mode: status.mode }),
              });
            }
          }
          notify(t('已生成新草稿，尚未执行。', 'New draft created. No playback started.'), 'ok',
            { label: t('打开草稿', 'Open draft'), onClick: () => openWorkflow(value.id) });
          return;
        }
        if (rawSummary !== undefined) {
          adoptStatus(id, rawSummary);
          await refresh();
          notify(t('编排尚未完成，进度已保留；可补充证据或继续编排。', 'Drafting is not finished; progress is saved. Add evidence or continue.'), 'warn');
          return;
        }
      }
      await refresh();
      // A response without progress is unexpected; resynchronize once.
      await fetchDraftStatus(id);
    } catch (error: any) {
      if (epoch !== draftEpoch.current) return;
      notify(error?.message ?? String(error), 'err');
      await refresh();
      await fetchDraftStatus(id);
    } finally {
      if (epoch === draftEpoch.current) {
        setDraftRunning(false);
        setBusy('');
      }
    }
  };
  const continueDraft = async (recording: any, current: any): Promise<void> => {
    if (recording === undefined || draftRunning || preflightRunning || arranging(current)) return;
    await runDraft(recording, current?.mode === 'sequence' ? 'sequence' : current?.mode === 'smart' ? 'smart' : lastMode.current);
  };
  const retryStep = async (recording: any, item: any): Promise<void> => {
    if (recording === undefined || draftRunning || preflightRunning || arranging(status)) return;
    await runDraft(recording, status?.mode === 'sequence' ? 'sequence' : status?.mode === 'smart' ? 'smart' : lastMode.current, item.stepId);
  };
  const supplementStep = async (recording: any, item: any, values: Record<string, string>): Promise<void> => {
    if (recording === undefined || draftRunning || preflightRunning || busy !== '') return;
    const value = await runRpc(t('保存补证', 'Save evidence'), 'record.supplement', {
      id: recording.id, stepId: item.stepId, ...values,
    });
    if (value === undefined) return;
    const progress = value.summary && typeof value.summary === 'object' ? value.summary : value;
    adoptStatus(recording.id, progress);
    await refresh();
    await runDraft(recording, progress?.mode === 'sequence' ? 'sequence' : progress?.mode === 'smart' ? 'smart' : lastMode.current, item.stepId);
  };
  const cancelDraft = async (id: string): Promise<void> => {
    if (id === '' || cancelling) return;
    setCancelling(true);
    try {
      const value = await rpc('record.cancelDraft', { id });
      const accepted = usableDraft(value);
      if (accepted !== undefined) adoptStatus(id, accepted);
      if (value?.reason === 'CANCELLED') {
        draftEpoch.current += 1;
        setDraftRunning(false);
        setBusy('');
      }
      notify(value?.reason === 'CANCELLED'
        ? t('已取消编排，已就绪的进度已保留。可继续编排。', 'Drafting cancelled; ready progress was kept for continuation.')
        : t('已请求取消编排。', 'Cancellation requested.'), 'warn');
      await refresh();
      if (accepted === undefined) await fetchDraftStatus(id);
    } catch (error: any) {
      notify(error?.message ?? String(error), 'err');
      await fetchDraftStatus(id);
    } finally {
      setCancelling(false);
    }
  };
  const askAi = async (recording: any, mode: 'smart' | 'sequence' | 'session' = 'smart'): Promise<void> => {
    const result = await runRpc(t('保存审阅', 'Save review'), 'record.review', { id: recording.id, ids: included });
    if (!result) return;
    await refresh();
    if (mode === 'session') {
      const prompt = recordingWorkflowPrompt(result.recording);
      await shared.handPrompt(
        prompt,
        t('已填好草稿生成提示，检查后点击发送。', 'Review and send the prepared workflow prompt.'),
        t('无法自动创建会话，提示词已显示在下方，请手动复制。', 'Could not open a session automatically; copy the prompt shown below.'),
      );
      return;
    }
    lastMode.current = mode;
    setSelectionDirty(false);
    setFetchedStatus(undefined);
    setPreflightRunning(true);
    let preflight: any;
    try {
      preflight = await rpc('record.preflight', { id: recording.id, mode });
    } catch (error: any) {
      notify(error?.message ?? String(error), 'err');
      return;
    } finally {
      setPreflightRunning(false);
    }
    if (preflight && typeof preflight.phase === 'string') {
      const items = Array.isArray(preflight.items) ? preflight.items : [];
      const blocked = items.some((item: any) => Boolean(item?.reason));
      if (preflight.phase === 'failed' || (preflight.phase === 'review' && blocked)) {
        adoptStatus(recording.id, preflight);
        await refresh();
        notify(blocked
          ? t('预检发现需补充的步骤，尚未调用模型。请补证或继续编排其余步骤。', 'Preflight found steps needing evidence; no model was called. Add evidence or continue the remaining steps.')
          : t('预检未通过，尚未调用模型。请检查后重试。', 'Preflight did not pass; no model was called. Check and retry.'), 'warn');
        return;
      }
    }
    await runDraft(recording, mode);
  };

  const draftId = status?.workflowId ?? selected?.ai?.workflowId ?? selected?.draft?.workflowId;
  const draftWorkflowExists = typeof draftId === 'string' && draftId !== '' &&
    (state.workflows ?? []).some((flow: any) => flow.id === draftId);
  const busyDrafting = arranging(status) || draftRunning;
  const showContinue = status !== undefined && !arranging(status) && (status.phase === 'review' || status.phase === 'failed');
  const disabled = !!busy || loading || !included.length || arranging(status) || draftRunning || preflightRunning;
  const [preview, setPreview] = useState(undefined as undefined | { path: string; label: string });
  const recordingBase = selected === undefined ? '' : `recordings/${selected.id}/`;
  const openShot = (path: string | undefined, label: string): void => {
    if (typeof path === 'string' && path !== '') setPreview({ path, label });
  };
  const shotSrc = (path: string | undefined): string | undefined =>
    (typeof path === 'string' && path !== '' && selected !== undefined ? `${recordingBase}${path}` : undefined);
  const filteredRecordings = (() => {
    const needle = query.trim().toLowerCase();
    if (needle === '') return recordings;
    return recordings.filter((recording: any) => [recording.name, recording.description, recording.ai?.goal, recording.ai?.outcome, recording.ai?.routeHint]
      .some((value: any) => typeof value === 'string' && value.toLowerCase().includes(needle)));
  })();

  return h('div', { className: 'kvmflow-rec-wrap' },
    h('style', null, REC_CSS),
    h('div', { className: 'kvmflow-rec' },
      h('div', { className: 'kvmflow-rec-side' },
        h(Card, { icon: 'files', title: t('录制列表', 'Recordings'), subtitle: `${recordings.length}` },
          recordings.length === 0
            ? h(Empty, null, t('还没有录制。到“实时控制”开始一次录制。', 'No recordings yet. Start one from Live control.'))
            : h('div', { className: 'kvmflow-col' },
              h('input', {
                className: 'kvmflow-input kvmflow-rec-search',
                type: 'search',
                value: query,
                placeholder: t('搜索录制', 'Search recordings'),
                'aria-label': t('搜索录制', 'Search recordings'),
                onChange: (event: any) => setQuery(event.target.value),
              }),
              filteredRecordings.length === 0
                ? h('div', { className: 'kvmflow-hint' }, t('没有匹配的录制。', 'No recordings match the search.'))
                : filteredRecordings.map((recording: any) => h('div', {
                  key: recording.id,
                  role: 'button',
                  'aria-disabled': lockSelection || undefined,
                  tabIndex: 0,
                  className: cn('kvmflow-rec-list-item', recording.id === selectedId ? 'selected' : ''),
                  onClick: () => { if (!lockSelection) setSelectedId(recording.id); },
                  onKeyDown: (event: any) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); if (!lockSelection) setSelectedId(recording.id); } },
                },
                  h('div', { className: 'kvmflow-rec-list-main' },
                    h('div', { className: 'kvmflow-rec-list-name' }, recording.name),
                    h('div', { className: 'kvmflow-hint' },
                      recording.origin === 'kvm-cua'
                        ? h('span', { className: 'kvmflow-pill brand', style: { marginRight: '6px', fontSize: '10px' } }, t('CUA 录制', 'CUA recording'))
                        : null,
                      `${t('事件', 'events')} ${recording.eventCount} · ${t('步骤', 'steps')} ${recording.stepCount}`),
                    h('div', { className: 'kvmflow-hint' }, formatDateTime(recording.updatedAt)),
                  ),
                  h(Pill, { tone: recording.status === 'recording' ? 'warn' : '' },
                    recording.status === 'recording' ? t('录制中', 'Recording') : t('已停止', 'Stopped')),
                )),
            ),
        ),
      ),
      h(Card, {
        icon: 'document',
        title: selected === undefined ? t('录制详情', 'Recording detail') : selected.name,
        subtitle: selected === undefined ? t('未选择', 'None')
          : selected.status === 'recording' ? t('录制中', 'Recording') : t('已停止', 'Stopped'),
        actions: selected === undefined ? undefined : [
          selected.status === 'recording' ? null : h(ConfirmButton, {
            kind: 'danger',
            small: true,
            disabled: !!busy || working || preflightRunning,
            confirmTitle: t('删除录制', 'Delete recording'),
            confirmLabel: t(`确定要删除录制“${selected.name}”吗？`, `Delete recording "${selected.name}"?`),
            confirmDetail: t('录制的 HID 事件流、人工步骤以及所有截图都会永久删除。', 'All recorded HID events, steps, and screenshots will be permanently deleted.'),
            confirmAction: t('删除', 'Delete'),
            cancelLabel: t('取消', 'Cancel'),
            onConfirm: () => { void removeRecording(); },
          }, t('删除', 'Delete')),
        ],
      },
        selected === undefined
          ? h(Empty, null, t('选择左侧的一条录制查看关键步骤。', 'Select a recording on the left to inspect its key steps.'))
          : h('div', { className: 'kvmflow-col' },
            h('div', { className: 'kvmflow-kv' },
              h('dt', null, t('模式', 'Mode')), h('dd', null,
                selected.origin === 'kvm-cua'
                  ? t('后台 KVM CUA 录制（需审阅）', 'Background KVM CUA recording (requires review)')
                  : selected.mode === 'ai' ? t('AI 智能录制', 'AI smart') : t('人工录制', 'Manual')),
              h('dt', null, t('说明', 'Description')), h('dd', null, selected.description || '—'),
              h('dt', null, t('开始', 'Started')), h('dd', null, formatDateTime(selected.createdAt)),
            ),
            selected.origin === 'kvm-cua' || selected.reviewRequired === true
              ? h('div', { className: 'kvmflow-hint' },
                t('后台 KVM CUA 录制包含动作与观察片段，需要人工审阅后再生成草稿；不会自动验收或执行。',
                  'Background KVM CUA recordings contain action and observation evidence. Review them before drafting; they are not accepted or executed automatically.'))
              : null,
            selected.status === 'stopped'
              ? h('div', { className: 'kvmflow-col' },
                h('div', { className: 'kvmflow-actions' },
                  h(Btn, { kind: 'primary', icon: 'sparkles', disabled, onClick: () => {
                    if (showContinue) void continueDraft(selected, status);
                    else void askAi(selected);
                  } },
                    preflightRunning
                      ? t('正在预检…', 'Checking steps…')
                      : busyDrafting
                        ? t('正在生成草稿', 'Generating draft')
                        : showContinue
                          ? (status?.reason === 'PREFLIGHT'
                            ? t('继续编排其余步骤', 'Continue remaining steps')
                            : t('继续编排工作流', 'Continue drafting'))
                          : t('智能编排工作流', 'Arrange workflow with AI')),
                  busyDrafting ? h(Btn, {
                    kind: 'danger', icon: 'stop', disabled: cancelling,
                    onClick: () => { void cancelDraft(selectedId); },
                  }, cancelling ? t('正在取消…', 'Cancelling…') : t('取消编排', 'Cancel drafting')) : null,
                  h('select', { className: 'kvmflow-select kvmflow-inline-select', value: '', disabled,
                    'aria-label': t('更多生成方式', 'More drafting options'), onChange: (event: any) => {
                      const mode = event.target.value;
                      if (mode === 'sequence' || mode === 'session') void askAi(selected, mode);
                    } },
                    h('option', { value: '', disabled: true }, t('更多', 'More')),
                    h('option', { value: 'sequence' }, t('按原始顺序生成草稿', 'Draft in recorded order')),
                    h('option', { value: 'session' }, t('使用独立 DSH 会话生成', 'Draft in a separate DSH session'))),
                ),
                h('div', { className: 'kvmflow-hint' },
                  t(`仅使用勾选的 ${included.length} 步 · 生成只创建可编辑草稿，不会自动执行或试跑。`,
                    `Only ${included.length} selected steps · drafting only creates an editable draft; nothing runs or trials automatically.`)),
              )
              : h('div', { className: 'kvmflow-hint' },
                t('录制进行中。停止后可勾选关键步骤并生成草稿。', 'Recording in progress. Stop it to review key steps and draft a workflow.')),
            h(ArrangementSummary, { status, t, steps: selected.candidates, hideItems: true }),
            draftWorkflowExists
              ? h('div', { className: 'kvmflow-actions' },
                h(Btn, {
                  kind: status?.phase === 'ready' ? 'primary' : undefined,
                  icon: 'workflow',
                  onClick: () => openWorkflow(draftId),
                }, t('打开草稿', 'Open draft')),
                h('span', { className: 'kvmflow-hint' },
                  t('打开草稿只进入编辑器，不会开始执行。', 'Opening the draft only opens the editor; it does not start a run.')),
              )
              : null,
            h(ObservationSummary, { stats: selected.observation, t }),
            selected.ai === undefined ? null : h('div', { className: 'kvmflow-col' },
              h('div', { className: 'kvmflow-kv' },
                h('dt', null, t('AI 目标', 'AI goal')), h('dd', null, selected.ai.goal || '—'),
                ...(selected.ai.routeHint ? [
                  h('dt', { key: 'route-k' }, t('操作路线', 'Route')), h('dd', { key: 'route-v' }, selected.ai.routeHint),
                ] : []),
                ...(selected.ai.expected ? [
                  h('dt', { key: 'exp-k' }, t('预期结果', 'Expected')), h('dd', { key: 'exp-v' }, selected.ai.expected),
                ] : []),
                ...(selected.ai.outcome ? [
                  h('dt', { key: 'out-k' }, t('结果', 'Outcome')), h('dd', { key: 'out-v' }, selected.ai.outcome),
                ] : []),
              ),
              h(RecordingLog, { t, recording: selected }),
            ),
            selected.status !== 'stopped'
              ? null
              : h(RecordingTimeline, {
                key: selected.id,
                shared, t,
                recording: selected,
                candidates: selected.candidates,
                status,
                included,
                onToggle: toggleStep,
                onSupplement: (item: any, values: Record<string, string>) => { void supplementStep(selected, item, values); },
                onRetry: (item: any) => { void retryStep(selected, item); },
                onSession: () => { void askAi(selected, 'session'); },
                onSaveMark: saveStep,
                shotSrc, openShot,
                locked: mutateLocked,
                busy,
              }),
            h('div', { className: 'kvmflow-split' }),
            h(RecordingEvidence, { t, shared, recording: selected, shotSrc, openShot }),
          ),
      ),
    ),
    h(Modal, {
      open: preview !== undefined,
      wide: true,
      title: preview?.label ?? t('截图', 'Screenshot'),
      onClose: () => setPreview(undefined),
    }, preview === undefined ? null : h(ImageViewer, { shared, path: preview.path, label: preview.label })),
  );
}
