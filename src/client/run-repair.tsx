import { createElement as h, useState } from 'react';
import { Btn, cn, icon, ImageThumb, Modal, DisclosureSummary } from './ui';

export function RepairChanges({ changes, t }: any) {
  return h('div', { className: 'kvmflow-col' }, ...changes.map((change: any, i: number) => {
    const path = change.kind === 'prepare';
    const previous = change.previous ?? [];
    // Older single-stage proposals stored their new target in "after".
    const stages = change.stages ?? [{ ...change, target: change.after, readyNext: 0 }];
    const title = !path ? (change.kind === 'check' ? t('结果校验', 'Result check') : t('控件范围', 'Target context'))
      : !previous.length ? t('新增条件分支', 'New branch') : !stages.length
        ? t('移除准备路径', 'Remove preparation') : t('调整准备路径', 'Change preparation');
    const describe = (items: any[]) => [...items.map(s => s.target), change.before].join(' → ');
    return h('div', { key: i, className: 'kvmflow-step' },
      h('div', { className: 'kvmflow-step-name' }, change.node, ' · ', title),
      path ? h('div', { className: 'kvmflow-col' },
        h('div', { className: 'kvmflow-muted' }, t('原路径 · ', 'Before · '), describe(previous)),
        h('strong', null, t('新路径 · ', 'After · '), describe(stages)),
        ...stages.map((stage: any, j: number) => h('div', { key: j },
          h('strong', null, j + 1, '. ', stage.target, ' · ', stage.context),
          h('div', null, t('满足时跳至 ', 'When ready, go to '), stage.readyNext ? stages[stage.readyNext - 1]?.target : change.before, ' · ', stage.ready),
          h('div', null, t('仅在此时点击 · ', 'Click only when · '), stage.needed))),
        stages.length ? h('div', { className: 'kvmflow-muted' }, t('看不清状态时暂停，准备完成后重新核验。', 'Pause when unclear. Verify the result before continuing.')) : null)
      : h('div', null, h('div', { className: 'kvmflow-muted' }, change.before || '—'), h('div', null, '→ ', change.after)));
  }));
}

function ApplyRepair({ shared, current, onRun, ticket, workflowId, disabled }: any) {
  const { t, runRpc, refresh, busy } = shared;
  const hot = current.awaiting?.hot;
  if (!hot || hot.ai === 'pending' || current.status !== 'paused') return null;
  const label = t('应用并继续', 'Apply and continue');
  return h('div', { className: 'kvmflow-actions' },
    h(Btn, { kind: 'primary', icon: 'play', disabled: !!busy || !!disabled, onClick: async () => {
      const selection = ticket ? { ticket } : { workflowId };
      const value = await runRpc(label, 'run.repair.apply', { id: current.id, pause: hot.id, ...selection });
      if (value) { onRun?.(value.run); await refresh(); }
    } }, label),
    h('span', { className: 'kvmflow-hint' }, hot.mode === 'verify'
      ? t('仅重新核验已发送的操作。通过后继续，并开启本次后续 AI 热修复。', 'Recheck without resending. Continue on success and enable AI hot repair for this run.')
      : t('从暂停处继续操作设备，并开启本次后续 AI 热修复。', 'Continue on the device with AI hot repair enabled for this run.')));
}

function RepairAssist({ shared, current, evidence, node, onRun, monitor }: any) {
  const { t, rpc, refresh } = shared;
  const [opened, setOpened] = useState(false);
  const [hint, setHint] = useState('');
  const [proposal, setProposal] = useState(undefined);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState('');
  const [candidate, setCandidate] = useState('');
  const hot = monitor && current.status === 'paused' ? current.awaiting?.hot : undefined;
  const delegate = async (stop: boolean) => {
    const value = await shared.runRpc(t('AI 热修复', 'AI hot repair'), stop ? 'run.hot.stop' : 'run.hot.ai', {
      id: current.id, pause: hot.id, ...(!stop && hint.trim() ? { hint: hint.trim() } : {}),
    });
    if (value) {
      onRun?.(value.run);
      setOpened(false);
      setHint('');
      setProposal(undefined);
      await refresh();
    }
  };
  const canDelegate = hot?.ai === 'available' || (hot?.guided && !hot.ai && hint.trim());
  const automatic = canDelegate && !proposal?.ticket ? h(Btn, { kind: 'primary', icon: 'sparkles',
    disabled: !!shared.busy || waiting, onClick: () => void delegate(false) },
    t('AI 热修复并继续', 'AI repair and continue')) : null;
  const request = async (save: boolean) => {
    if (waiting) return;
    setWaiting(true);
    setError('');
    try {
      if (!save) {
        setProposal(undefined);
        setProposal(await rpc('run.repair.preview', { id: current.id, hint: hint.trim() }));
      } else {
        const result = await rpc('run.repair.save', { id: current.id, ticket: proposal.ticket });
        setCandidate(result.id);
        if (current.awaiting?.hot) shared.setWorkflowDraft((d: any) => ({
          ...d, hotChoice: { pause: current.awaiting.hot.id, id: result.id },
        }));
        setHint('');
        setProposal(undefined);
        await refresh();
      }
    } catch (e: any) {
      setError(e.message || t('分析失败，请重试。', 'Analysis failed. Try again.'));
      setProposal(undefined);
    } finally { setWaiting(false); }
  };
  if (hot?.ai === 'pending') return h('div', { className: 'kvmflow-smart-banner', role: 'status' },
    t('符合条件时将自动继续执行。你可以随时接管。', 'The run will continue automatically if the edit is eligible. You can take over.'),
    h(Btn, { disabled: !!shared.busy, onClick: () => void delegate(true) }, t('取消热修复，保持暂停', 'Cancel repair and stay paused')));
  if (candidate) return h('div', { className: 'kvmflow-smart-banner ok', role: 'status' },
    current.awaiting?.hot && current.status === 'paused'
      ? t('已另存草稿。可在上方修复预览中直接应用。', 'Draft saved. You can apply it from the preview above.')
      : t('修复草稿已另存，原工作流未变。请审阅后从头严格试跑。', 'Repair saved separately. Review it before a new strict trial.'),
    h(Btn, { kind: 'primary', icon: 'workflow', onClick: () => {
      shared.setWorkflowDraft((d: any) => ({ ...d, id: candidate }));
      shared.setTab('workflows');
    } }, t('打开修复草稿', 'Open repair draft')));
  if (!opened) return h('div', { className: 'kvmflow-actions' },
    automatic,
    h(Btn, { kind: automatic ? undefined : 'primary', icon: automatic ? undefined : 'sparkles', onClick: () => setOpened(true) },
      automatic ? t('补充说明或仅预览', 'Add guidance or preview') : t('AI 辅助修复', 'AI-assisted repair')),
    h('span', { className: 'kvmflow-hint' }, automatic
      ? t('本次运行后续遇阻也会自动处理。视觉模型可查看当前画面、调整窗口或导航、修正定位和核验，并继续操作设备。', 'For the rest of this run, the vision model can use the current screen to adjust window layout or navigation, correct targeting or checks and continue on the device.')
      : t('预览改动，不操作设备', 'Preview changes without device input')));
  return h('div', { className: 'kvmflow-smart-banner' },
    h('div', { className: 'kvmflow-smart-title' }, t('AI 辅助修复', 'AI-assisted repair'), ' · ', node),
    evidence && current.status !== 'paused' ? h(ImageThumb, { shared, path: evidence, label: t('失败画面', 'Failure frame') }) : null,
    h('textarea', { className: 'kvmflow-input kvmflow-textarea compact', value: hint, maxLength: 1000, disabled: waiting,
      'aria-label': t('补充修复说明', 'Repair guidance'),
      placeholder: t('可选。例如，左侧导航被折叠，找不到入口时先最大化窗口。', 'Optional. For example, maximize the window if the navigation is collapsed.'),
      onChange: (event: any) => { setHint(event.target.value); setProposal(undefined); } }),
    h('div', { className: 'kvmflow-hint' }, t('仅预览时使用失败原因、节点摘要和补充说明。AI 热修复会另取当前画面交给视觉模型。请勿填写密码。', 'Preview uses the failure, step summary and guidance. AI hot repair also sends a fresh screen to the vision model. Do not enter credentials.')),
    proposal ? h('div', { className: 'kvmflow-col' },
      proposal.corrected ? h('div', { className: 'kvmflow-hint' }, t('模型已根据校验反馈修正方案。', 'The model revised its proposal after validation.')) : null,
      h('strong', null, proposal.reason),
      h(RepairChanges, { changes: proposal.changes, t }),
      proposal.ticket ? hot
        ? h(ApplyRepair, { shared, current, onRun, ticket: proposal.ticket, disabled: waiting })
        : h('div', { className: 'kvmflow-hint' }, t('仅另存新草稿，不覆盖、重试或继续当前执行。', 'Saves a new draft only. The current run stays unchanged.')) :
        h('span', null, t('未找到可安全应用的修改。', 'No safe edits were identified.'))) : null,
    error ? h('div', { role: 'alert', className: 'kvmflow-notice err' }, error) : null,
    h('div', { className: 'kvmflow-actions' },
      automatic,
      h(Btn, { kind: automatic || (hot && proposal?.ticket) ? undefined : 'primary', icon: automatic ? undefined : 'sparkles', disabled: waiting || !!shared.busy, onClick: () => void request(!!proposal?.ticket) },
        waiting ? t('处理中…', 'Working…') : proposal?.ticket
          ? hot ? t('仅另存草稿', 'Save draft only') : t('确认并另存修复草稿', 'Confirm and save repair draft')
          : t('分析并预览', 'Analyze and preview')),
      h(Btn, { disabled: waiting, onClick: () => { setOpened(false); setProposal(undefined); setHint(''); setError(''); } }, t('取消', 'Cancel'))));
}

export function repairSelection(current: any, choice: any) {
  const hot = current.awaiting?.hot;
  if (hot && choice?.pause === hot.id && (choice.id === current.workflowId ||
      hot.candidates.some((c: any) => c.id === choice.id))) return choice.id;
  return hot?.candidates.at(-1)?.id ?? current.workflowId;
}

export function HotRetry({ shared, current, onRun }: any) {
  const { t, busy, runRpc, refresh } = shared;
  const hot = current.awaiting.hot;
  const scope = { id: current.id, pause: hot.id };
  const [plan, setPlan] = useState(undefined);
  const selected = repairSelection(current, shared.workflowDraft.hotChoice);
  const copy = selected !== current.workflowId;
  const edit = async () => {
    const draft = copy ? { id: selected } : await runRpc(t('创建编辑副本', 'Create edit copy'), 'run.hot.edit', scope);
    if (!draft) return;
    await refresh();
    shared.setWorkflowDraft((d: any) => ({ ...d, id: draft.id }));
    shared.setTab('workflows');
  };
  const title = hot.mode === 'verify' ? t('重新核验', 'Recheck result')
    : hot.mode === 'edge' ? t('从已选出口继续', 'Continue from the selected port') : t('从暂停点继续', 'Continue from pause');
  const describe = (fields: any) => {
    const { config, next, verify } = fields;
    const lines = [config?.target, config?.context, config?.labels?.ready, config?.labels?.needed,
      verify?.prompt, config?.key, config?.keys?.join?.(' + '),
      next && Object.entries(next).map(([port, to]) => port + ' → ' + to).join(' · ')].filter(Boolean);
    return lines.length ? lines.join(' · ') : fields.name || fields.type || Object.keys(fields).join(' · ');
  };
  const apply = async () => {
    const result = await runRpc(title, 'run.hot.apply', { ...scope, ticket: plan.ticket });
    setPlan(undefined);
    if (result) { onRun?.(result.run); await refresh(); }
  };
  return h('div', { className: 'kvmflow-col' },
    hot.candidates.length ? h('select', {
      className: 'kvmflow-input', value: selected, disabled: !!busy,
      'aria-label': t('热重试版本', 'Retry version'), onChange: (event: any) => {
        const id = event.target.value;
        shared.setWorkflowDraft((d: any) => ({ ...d, hotChoice: { pause: hot.id, id } }));
      },
    }, h('option', { value: current.workflowId }, t('当前工作流 · 已保存', 'Current workflow · saved')),
    hot.candidates.map((c: any) => h('option', { key: c.id, value: c.id }, c.name))) : null,
    h('div', { className: 'kvmflow-actions' },
      h(Btn, { icon: 'workflow', disabled: !!busy, onClick: edit }, copy ? t('编辑草稿', 'Edit draft') : t('热修改副本', 'Edit a copy')),
      h(Btn, { icon: 'refresh', disabled: !!busy, onClick: async () => {
        setPlan(await runRpc(title, 'run.hot.preview', { ...scope, workflowId: selected }));
      } }, hot.mode === 'verify' ? t('预览重新核验', 'Preview recheck') : t('预览热重试', 'Preview retry'))),
    h(Modal, {
      open: !!plan, wide: true, title, subtitle: plan?.workflow,
      onClose: () => setPlan(undefined),
      footer: h('div', { className: 'kvmflow-actions' },
        h(Btn, { onClick: () => setPlan(undefined) }, t('取消', 'Cancel')),
        h(Btn, { kind: 'primary', disabled: !!busy, onClick: apply },
          hot.mode === 'verify' ? t('核验通过后继续', 'Continue if verified') : t('确认并继续执行', 'Confirm and continue'))),
    }, plan ? h('div', { className: 'kvmflow-col' },
      h('strong', null, title, ' · ', plan.name, ' · ', plan.entry),
      h('div', null, hot.mode === 'verify'
        ? t('只用新画面核验已发送的操作。通过后继续，未通过则保持暂停。', 'Recheck on a fresh screen without resending input. Stay paused if it fails.')
        : hot.mode === 'edge'
          ? t('沿原出口继续，不重复上一步。', 'Follow the original port without replaying the step.') + ' · ' + hot.port
          : t('从这里重新观察，保留已完成的步骤和变量。', 'Observe again from here and keep completed steps and variables.')),
      h('div', { className: 'kvmflow-hint' }, t('继续后会操作真实设备。本次转为调试，固定版本前需从头严格试跑。', 'Continuing controls the real device. This debug run requires a full strict trial before publishing.')),
      plan.view && plan.changes.length ? h(shared.flowUi.RunGraph, {
        rpc: shared.rpc, t, workflowId: plan.workflowId, run: current, height: 245,
        preview: { view: plan.view, changedNodes: plan.changes.map((c: any) => c.id) },
        selectedNodeId: plan.entry,
      }) : null,
      !plan.changes.length ? h('div', null, t('节点和连线没有改动。', 'No node or connection changes.')) :
        plan.changes.map((change: any) => h('div', { key: change.id, className: 'kvmflow-step' },
          h('strong', null, !change.before ? t('新增', 'Added') : !change.after ? t('移除', 'Removed') : t('修改', 'Changed'), ' · ', change.name || change.id),
          [change.before, change.after].map((fields: any, index: number) => fields ? h('details', { key: index },
            h(DisclosureSummary, null, index ? t('新', 'New') : t('原', 'Old'), ' · ', describe(fields)),
            h('pre', { className: 'kvmflow-hint', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } },
              JSON.stringify(fields, null, 2))) : null)))) : null));
}

/** Keep the newest edit visible even when rechecking finishes between two polls. */
export function RepairProgress({ current, t, choice, shared, onRun, monitor }: any) {
  const change = current.hotChanges?.at(-1);
  const pause = current.status === 'paused' ? current.awaiting : undefined;
  const candidate = pause?.hot ? repairSelection(current, choice) : current.workflowId;
  const repair = current.repairs?.find((item: any) => item.candidateId === candidate);
  const proposed = candidate !== current.workflowId && pause?.hot?.candidates.find((d: any) => d.id === candidate);
  const applied = candidate && change?.to === candidate && (change.automatic || change.reviewedRepair);
  if (!repair?.changes?.length || (!applied && !proposed)) return null;
  const passed = applied && current.trace?.some((step: any) => step.workflowId === candidate &&
    step.nodeId === change.entry && step.at >= change.at && ['ok', 'retried'].includes(step.status));
  const blocked = applied && !passed && !!pause;
  const preparing = change?.entry !== change?.nodeId;
  const pendingStep = current.steps?.find((step: any) => step.id === current.currentNodeId)?.name;
  const verifying = applied && change.mode === 'verify';
  const label = !applied ? t('草稿待确认，尚未应用', 'Draft awaiting approval')
    : preparing ? blocked ? t('前置检查暂停', 'Prerequisite paused') :
      t('已加入条件判断', 'Conditional step added') + (pendingStep ? ' · ' + pendingStep : '')
    : passed ? verifying ? t('核验通过，已自动继续', 'Verified and continued') : t('定位成功，已自动继续', 'Located and continued')
    : blocked ? verifying ? t('新条件未通过，已暂停', 'New check failed. Paused.') : t('重新定位未成功，已暂停', 'Target not located. Paused.')
    : current.status !== 'running' ? t('已应用修复', 'Repair applied')
    : verifying ? t('正在用新画面核验，不重复输入', 'Checking a fresh screen without resending input')
    : t('正在按原目标重新定位', 'Locating the original target again');
  return h('div', { role: 'status', className: cn('kvmflow-smart-banner', !applied || blocked ? 'warn' : passed ? 'ok' : '') },
    h('div', { className: 'kvmflow-smart-title' }, icon('sparkles', 14),
      applied ? change.automatic ? t('AI 已自动应用', 'AI repair applied') : t('修复已应用', 'Repair applied')
        : t('AI 修复预览', 'AI repair preview'), ' · ', label),
    h(RepairChanges, { t, changes: repair.changes }),
    monitor && proposed?.repairDigest ? h(ApplyRepair, { shared, current, onRun, workflowId: candidate }) : null,
    blocked ? h('span', { className: 'kvmflow-hint' },
      t('请核对当前画面。本步不会再自动重试。', 'Check the current screen. This step will not retry automatically.')) : null);
}

/** A saved proposal is used only after a separate, explicit approval. */
export { RepairAssist };
