import { createElement as h, useEffect, useState } from 'react';
import { Btn, Field, ObservationSummary, StatusPill, cn, smartStatusLabel } from './ui';
import { ArrangementSummary, arranging } from './draft-ui';
import type { LiveContext } from './live-context';

interface UseSmartOptions {
  shared: LiveContext;
  deviceId: string;
  smartSession: any;
}

/**
 * Smart-recording session state and actions shared by the takeover overlay and
 * the recording card. Takeover, privacy input and hand-back stay available.
 */
export function useSmartSession({ shared, deviceId, smartSession }: UseSmartOptions): any {
  const { runRpc, rpc, refresh, notify, t } = shared;
  const [takeoverMode, setTakeoverMode] = useState('demo');
  const [smartInput, setSmartInput] = useState('');
  const [smartNote, setSmartNote] = useState('');
  const [cancellingDraft, setCancellingDraft] = useState(false);
  const smartTarget = { recordingId: smartSession?.recordingId, controlEpoch: smartSession?.controlEpoch };
  const smartHuman = smartSession?.status === 'human';
  const privateInput = smartHuman && smartSession.takeoverMode === 'private';
  const unrecorded = privateInput || (smartHuman && smartSession.takeoverMode === 'temporary');

  useEffect(() => {
    setSmartNote('');
  }, [deviceId, smartSession?.controlEpoch, smartHuman]);

  const sendSmartGuidance = async (): Promise<void> => {
    const text = smartInput.trim();
    if (text === '') return;
    const value = await runRpc(t('发送补充提示', 'Send guidance'), 'smart.guidance', { ...smartTarget, text });
    if (value === undefined) return;
    setSmartInput('');
    notify(t('已提交提示，AI 下次检查进度或观察画面时会收到。', 'Guidance queued for the next observation or check-in.'), 'ok');
    await refresh();
  };
  const requestTakeover = async (): Promise<void> => {
    const value = await runRpc(t('人工接管', 'Take over'), 'smart.takeover', { ...smartTarget, mode: takeoverMode });
    if (value === undefined) return;
    notify(t('已接管目标机。', 'You have control.'), 'ok');
    await refresh();
  };
  const handBackToAi = async (): Promise<void> => {
    const value = await runRpc(t('交还 AI 继续', 'Hand back to AI'), 'smart.handback', { ...smartTarget, ...(privateInput ? {} : { note: smartNote.trim() }) });
    if (value === undefined) return;
    setSmartNote('');
    notify(t('已交还 AI，AI 会重新确认画面后继续。', 'Handed back to AI; it will verify the screen and continue.'), 'ok');
    await refresh();
  };
  const stopSmartRecording = async (): Promise<void> => {
    const value = await runRpc(t('停止 AI 录制', 'Stop AI recording'), 'smart.stop', smartTarget);
    if (value === undefined) return;
    notify(t('AI 录制已停止，事件、截图和上下文都已保存。', 'AI recording stopped; events, screenshots, and context were saved.'), 'ok');
    await refresh();
  };
  const clearSmartSession = async (): Promise<void> => {
    const value = await runRpc(t('关闭智能录制面板', 'Dismiss smart recording'), 'smart.clear', smartTarget);
    if (value === undefined) return;
    await refresh();
  };
  const openReview = (session: any): void => {
    shared.setRecordDraft((current: any) => ({ ...current, reviewId: session.recordingId }));
    shared.setTab('recorder');
  };
  const cancelLiveDraft = async (id: string): Promise<void> => {
    if (id === '' || cancellingDraft) return;
    setCancellingDraft(true);
    try {
      const value = await rpc('record.cancelDraft', { id });
      shared.notify(value?.reason === 'CANCELLED'
        ? t('已取消编排，已就绪的进度已保留。可继续编排。', 'Drafting cancelled; ready progress was kept for continuation.')
        : t('已请求取消编排。', 'Cancellation requested.'), 'warn');
      await refresh();
    } catch (error: any) {
      shared.notify(error?.message ?? String(error), 'err');
    } finally {
      setCancellingDraft(false);
    }
  };

  return {
    smartTarget, smartHuman, privateInput, unrecorded,
    takeoverMode, setTakeoverMode,
    smartInput, setSmartInput,
    smartNote, setSmartNote,
    cancellingDraft,
    sendSmartGuidance, requestTakeover, handBackToAi, stopSmartRecording,
    clearSmartSession, openReview, cancelLiveDraft,
  };
}

function smartLogLabel(t: (zh: string, en: string) => string, kind: string): string {
  switch (kind) {
    case 'start': return t('开始', 'start');
    case 'note': return t('进展', 'note');
    case 'step': return t('步骤', 'step');
    case 'blocked': return t('阻塞', 'blocked');
    case 'guidance': return t('补充', 'guide');
    case 'takeover': return t('接管', 'take');
    case 'handback': return t('交还', 'back');
    case 'done': return t('完成', 'done');
    case 'failed': return t('失败', 'fail');
    case 'stopped': return t('停止', 'stop');
    case 'workflow': return t('工作流', 'flow');
    default: return kind;
  }
}

interface SmartSessionBodyProps {
  shared: LiveContext;
  session: any;
  recording: any;
  smart: any;
}

/** Body of the old AI smart-recording panel, including takeover and guidance. */
export function SmartSessionBody({ shared, session, recording, smart }: SmartSessionBodyProps): any {
  const { state, busy, t } = shared;
  const {
    takeoverMode, setTakeoverMode, smartInput, setSmartInput, smartNote, setSmartNote,
    privateInput, unrecorded, cancellingDraft, sendSmartGuidance, requestTakeover,
    handBackToAi, stopSmartRecording, clearSmartSession, openReview, cancelLiveDraft,
  } = smart;
  const draftStatus = state.drafts?.[session.recordingId];
  const status = smartStatusLabel(t, session.waitingForAgent ? 'waiting' : session.status);
  const phase = ({
    observe: t('读取当前画面', 'Observing the screen'),
    plan: t('核对上一步并判断下一步', 'Checking progress and planning'),
    locate: t('定位控件', 'Locating the control'),
    confirm: t('复核点击位置', 'Checking the click point'),
    send: t('发送操作', 'Sending input'),
    wait: t('等待画面更新', 'Waiting for the screen'),
    verify: t('核验结果', 'Verifying the result'),
    recover: t('重新观察', 'Observing again'),
  } as Record<string, string>)[session.panelPhase];
  const active = session.status === 'running' || session.status === 'blocked' || session.status === 'human';
  const log = Array.isArray(session.log) ? session.log.slice(-40) : [];
  return h('div', { className: 'kvmflow-col' },
    h('div', { className: 'kvmflow-row', style: { justifyContent: 'space-between', gap: '6px' } },
      h(StatusPill, { tone: status.tone }, status.label),
      h('span', { className: 'kvmflow-hint kvmflow-mono' }, session.recordingId),
    ),
    h('div', { className: 'kvmflow-kv' },
      h('dt', null, t('名称', 'Name')), h('dd', null, session.recordingName),
      h('dt', null, t('目标', 'Goal')), h('dd', null, session.goal),
      session.routeHint ? h('dt', null, t('操作路线', 'Route')) : null,
      session.routeHint ? h('dd', null, session.routeHint) : null,
      session.expected === '' ? null : h('dt', null, t('预期结果', 'Expected')),
      session.expected === '' ? null : h('dd', null, session.expected),
      ...(recording !== undefined && recording.id === session.recordingId ? [
        h('dt', { key: 'events-k' }, t('事件', 'Events')), h('dd', { key: 'events-v' }, String(recording.eventCount)),
        h('dt', { key: 'steps-k' }, t('步骤', 'Steps')), h('dd', { key: 'steps-v' }, String(recording.stepCount)),
      ] : []),
    ),
    h(ObservationSummary, { stats: session.observation, t }),
    session.status === 'running'
      ? h('div', { className: 'kvmflow-smart-banner' },
        h('div', { className: 'kvmflow-smart-title' }, h('span', { className: 'kvmflow-dot brand' }), session.waitingForAgent ? status.label : phase ?? t('AI 正在操作目标机', 'AI is driving the target')),
        phase && session.note ? h('div', { className: 'kvmflow-hint' }, t('最近操作 · ', 'Latest action · '), session.note) : null,
        session.recovery ? h('div', { role: 'status' }, session.recovery) : null,
        h('div', { className: 'kvmflow-hint', style: { margin: 0 } }, session.waitingForAgent ? t('请在新会话中发送录制提示。尚未收到 AI 的工具调用。', 'Send the recording prompt in the new session. No tool call received yet.') : t('你可以随时点击“人工接管”亲自操作，或停止录制。', 'Take over at any time, or stop the recording.')),
      )
      : null,
    session.status === 'blocked'
      ? h('div', { className: 'kvmflow-smart-banner warn' },
        h('div', { className: 'kvmflow-smart-title' }, h('span', { className: 'kvmflow-dot warn' }), t('AI 遇到阻塞，等待你的帮助', 'AI is blocked and needs you')),
        session.note ? h('div', { className: 'kvmflow-hint' }, t('最近操作 · ', 'Latest action · '), session.note) : null,
        h('div', { style: { fontSize: '11.5px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, session.blockedReason ?? t('AI 需要补充说明才能继续。', 'The AI needs more guidance to continue.')),
        h('div', { className: 'kvmflow-hint', style: { margin: 0 } }, t('在下方补充提示词并继续，或点击“人工接管”亲自完成当前步骤。', 'Add guidance below to continue, or take over and do the step yourself.')),
      )
      : null,
    session.status === 'human'
      ? h('div', { className: 'kvmflow-smart-banner warn' },
        h('div', { className: 'kvmflow-smart-title' }, h('span', { className: 'kvmflow-dot warn' }), t('你已接管目标机', 'You have control')),
        h('div', { className: 'kvmflow-hint', style: { margin: 0 } }, privateInput
          ? t('隐私输入中。暂停录制和文本历史，实时画面仍可见。请先隐藏敏感内容再交还 AI。', 'Private input. Recording and history are paused. Live preview stays visible. Hide sensitive content before handing back.')
          : unrecorded
            ? t('临时操作不保存输入和截图。交还时可说明处理结果。', 'Temporary inputs and screenshots are excluded. You can describe the outcome on hand-back.')
            : t('正在录制人工示范，包括键鼠、文本和截图。请勿输入密码。', 'Recording your demonstration, including input and screenshots. Avoid passwords.')),
      )
      : null,
    session.status === 'completed'
      ? h('div', { className: 'kvmflow-smart-banner ok' },
        h('div', { className: 'kvmflow-smart-title' }, h('span', { className: 'kvmflow-dot on' }), t('AI 已完成目标，录制已停止', 'AI finished; recording stopped')),
        session.workflowId !== undefined || draftStatus
          ? null
          : h('div', { className: 'kvmflow-hint', style: { margin: 0 } }, t('先核对关键步骤，排除试错操作，再生成工作流草稿。', 'Review key steps and exclude detours before creating a draft.')),
      )
      : null,
    session.status === 'failed'
      ? h('div', { className: 'kvmflow-smart-banner err' },
        h('div', { className: 'kvmflow-smart-title' }, h('span', { className: 'kvmflow-dot err' }), t('AI 未能完成任务', 'AI could not finish')),
        h('div', { style: { fontSize: '11.5px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, session.error ?? t('未知原因', 'Unknown reason')),
      )
      : null,
    session.status === 'stopped'
      ? h('div', { className: 'kvmflow-smart-banner' },
        h('div', { className: 'kvmflow-smart-title' }, t('AI 录制已停止', 'AI recording stopped')),
        h('div', { className: 'kvmflow-hint', style: { margin: 0 } }, t('已保存事件、步骤、截图和 AI 上下文，可以继续生成工作流。', 'Events, steps, screenshots, and AI context were saved; you can still generate a workflow.')),
      )
      : null,
    !active ? h(ArrangementSummary, {
      status: draftStatus, t,
      onCancel: () => { void cancelLiveDraft(session.recordingId); },
      cancelling: cancellingDraft,
    }) : null,
    session.status === 'completed' && session.workflowId !== undefined
      ? h(Btn, { kind: 'primary', icon: 'workflow', onClick: async () => { await shared.refresh(); shared.setWorkflowDraft((draft: any) => ({ ...draft, id: session.workflowId })); shared.setTab('workflows'); } }, t('查看工作流', 'Open workflow'))
      : null,
    active && session.status !== 'human'
      ? h('div', { className: 'kvmflow-col' },
        h(Field, { label: t('补充提示词', 'Guidance') },
          h('textarea', {
            className: 'kvmflow-input kvmflow-textarea compact',
            value: smartInput,
            placeholder: t('补充你的要求或告诉 AI 怎么继续，例如：选择“以后”，不要登录 Apple ID', 'Tell the AI how to continue, e.g. choose Later and skip Apple ID'),
            onChange: (event: any) => setSmartInput(event.target.value),
          }),
        ),
        h(Field, { label: t('接管方式', 'Takeover mode') },
          h('select', {
            className: 'kvmflow-select', 'aria-label': t('接管方式', 'Takeover mode'), value: takeoverMode,
            disabled: busy !== '', onChange: (event: any) => setTakeoverMode(event.target.value),
          },
            h('option', { value: 'demo' }, t('人工示范 · 录制操作', 'Demonstrate · record actions')),
            h('option', { value: 'temporary' }, t('临时处理 · 暂停录制', 'Temporary fix · pause recording')),
            h('option', { value: 'private' }, t('隐私输入 · 暂停录制与历史', 'Private input · pause recording and history')),
          ),
        ),
        h('div', { className: 'kvmflow-actions' },
          h(Btn, { kind: 'primary', icon: 'send', disabled: busy !== '' || smartInput.trim() === '', onClick: () => { void sendSmartGuidance(); } }, t('发送并继续', 'Send & continue')),
          h(Btn, { icon: 'target', disabled: busy !== '', onClick: () => { void requestTakeover(); } }, t('人工接管', 'Take over')),
          h(Btn, { kind: 'danger', icon: 'stop', disabled: busy !== '', onClick: () => { void stopSmartRecording(); } }, t('停止录制', 'Stop')),
        ),
      )
      : null,
    session.status === 'human'
      ? h('div', { className: 'kvmflow-col' },
        privateInput ? null : h(Field, { label: t('交还说明（可选）', 'Hand-back note (optional)') },
          h('input', {
            className: 'kvmflow-input',
            value: smartNote,
            placeholder: t('告诉 AI 你刚才完成了什么，例如：已关闭自动更新', 'What you just did, e.g. turned off automatic updates'),
            onChange: (event: any) => setSmartNote(event.target.value),
          }),
        ),
        h('div', { className: 'kvmflow-actions' },
          h(Btn, { kind: 'primary', icon: 'play', disabled: busy !== '', onClick: () => { void handBackToAi(); } }, t('交还 AI 继续', 'Hand back to AI')),
          h(Btn, { kind: 'danger', icon: 'stop', disabled: busy !== '', onClick: () => { void stopSmartRecording(); } }, t('停止录制', 'Stop')),
        ),
      )
      : null,
    active ? null : h('div', { className: 'kvmflow-actions' },
      session.workflowId === undefined && !arranging(draftStatus)
        ? h(Btn, { kind: 'primary', icon: 'sparkles', disabled: busy !== '', onClick: () => openReview(session) }, t('审阅并智能编排', 'Review and arrange'))
        : null,
      h(Btn, { disabled: busy !== '', onClick: () => { void clearSmartSession(); } }, t('关闭', 'Dismiss')),
    ),
    log.length === 0 ? null : h('div', { className: 'kvmflow-smart-log' }, log.map((entry: any) => h('div', { key: entry.id ?? `${entry.at}-${entry.kind}`, className: cn('kvmflow-smart-entry', entry.kind) },
      h('span', { className: 'kvmflow-smart-entry-kind' }, smartLogLabel(t, entry.kind)),
      h('span', { className: 'kvmflow-smart-entry-text' }, entry.text),
    ))),
  );
}
