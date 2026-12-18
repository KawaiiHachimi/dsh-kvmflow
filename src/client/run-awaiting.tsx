import { createElement as h } from 'react';
import { Btn, cn, ImageThumb } from './ui';
import { HotRetry } from './run-repair';

const CONTROL_LABELS: Record<string, [string, string]> = {
  resume: ['继续', 'Resume'],
  retry: ['重试此节点', 'Retry node'],
  skip: ['跳过（走主路径）', 'Skip (main path)'],
  continue: ['跳过（走主路径）', 'Skip (main path)'],
  finish: ['在此结束', 'Finish here'],
  abort: ['中止执行', 'Abort'],
  confirm_bios: ['确认已进入 BIOS', 'Confirm BIOS'],
  pause: ['暂停', 'Pause'],
};

/**
 * The operator's decisions stay above the graph and logs: what the run waits
 * for, the evidence it was based on, and every way to answer it.
 */
export function RunPending(props: any): any {
  const { shared, current, awaiting, busy, monitor, onRun, nodeName, portName, control, jumpNode, setJumpNode, readOnly } = props;
  const { t } = shared;
  if (current.status === 'armed') {
    return h('div', { className: 'kvmflow-awaiting' },
      h('div', { className: 'kvmflow-awaiting-title' }, t('现在按下目标机电源键', 'Press the target power button now')),
      h('div', { className: 'kvmflow-hint' }, readOnly
        ? t('历史记录：当时正在等待目标机开机。', 'History: the run was waiting for the target to power on.')
        : t(`正在每 ${current.bios?.intervalMs ?? 1200}ms 按一次 ${current.bios?.hotkey ?? 'F2'}，检测到画面后自动开始。`, `Tapping ${current.bios?.hotkey ?? 'F2'} every ${current.bios?.intervalMs ?? 1200}ms; the graph starts once video appears.`)),
    );
  }
  if (!awaiting) return null;
  const analysisSeconds = awaiting.analysisAt && awaiting.analysis === 'analyzing'
    ? Math.max(0, Math.floor((Date.now() - awaiting.analysisAt) / 1000)) : undefined;
  const waitSeconds = awaiting.analysisAt && awaiting.analysis === 'scheduled'
    ? Math.max(0, Math.ceil((awaiting.analysisAt - Date.now()) / 1000)) : undefined;
  const title = awaiting.actions?.includes('resume') && awaiting.hot ? t('已在节点前暂停', 'Paused before step')
    : awaiting.hot?.ai === 'pending' ? awaiting.analysis === 'analyzing'
      ? t('AI 正在热修复', 'AI repair in progress') : t('等待 AI 热修复', 'AI repair scheduled')
      : awaiting.analysis === 'scheduled' ? t('已暂停，等待 AI 分析', 'Paused, analysis scheduled')
        : awaiting.analysis === 'analyzing' ? t('AI 正在分析阻塞原因', 'Analyzing the failure')
          : awaiting.analysis === 'ready' ? t('修复草稿已生成，当前执行保持暂停', 'Repair draft ready. This run remains paused.')
            : awaiting.analysis === 'none' ? t('未找到可自动修复的改动', 'No safe repair identified')
              : awaiting.analysis === 'failed' ? t('自动分析未完成，可补充说明重试', 'Analysis failed. Add guidance and retry.')
                : awaiting.kind === 'human' ? t('需要你选择下一步', 'Your decision is needed')
                  : awaiting.kind === 'unrouted' ? t('流程走到了未连接的出口', 'The run reached an unconnected port')
                    : awaiting.kind === 'bios_confirm' ? t('请确认已进入 BIOS', 'Confirm the target is in BIOS')
                      : t('需要人工介入', 'Intervention needed');
  if (readOnly) {
    return h('div', { className: cn('kvmflow-awaiting', awaiting.kind === 'human' ? 'human' : 'attention') },
      h('div', { className: 'kvmflow-awaiting-title' },
        title,
        awaiting.nodeId ? h('span', { className: 'kvmflow-hint' }, ` · ${nodeName(awaiting.nodeId)}`) : null,
      ),
      h('div', { className: 'kvmflow-awaiting-msg' }, awaiting.message),
      awaiting.analysisMessage ? h('div', { className: 'kvmflow-hint' }, awaiting.analysisMessage) : null,
      awaiting.evidence !== undefined ? h('div', { className: 'kvmflow-thumb-row' }, h(ImageThumb, { shared, path: awaiting.evidence, label: t('当前画面', 'screen') })) : null,
      awaiting.hot ? h('div', { className: 'kvmflow-hint' },
        t('这次暂停可以通过下方的 AI 辅助修复另存草稿；历史详情不会继续推进或控制设备。', 'This pause can still save a repair draft below; history detail never continues or controls the device.')) : null,
      h('div', { className: 'kvmflow-hint' },
        t('历史记录仅供查看。如需继续，请使用右上角“再次执行”重新打开执行表单。', 'History is read-only. Use “Run again” above to reopen the run form.')),
    );
  }
  const actions: string[] = (awaiting.actions ?? []).filter((action: string) => action !== 'route');
  return h('div', { className: cn('kvmflow-awaiting', awaiting.kind === 'human' ? 'human' : 'attention') },
    h('div', { className: 'kvmflow-awaiting-title' },
      title,
      awaiting.nodeId ? h('span', { className: 'kvmflow-hint' }, ` · ${nodeName(awaiting.nodeId)}`) : null,
      analysisSeconds !== undefined ? h('span', { className: 'kvmflow-hint' }, ' · ', analysisSeconds, 's') : null,
      waitSeconds !== undefined ? h('span', { className: 'kvmflow-hint' }, ' · ', waitSeconds, 's') : null,
    ),
    h('div', { className: 'kvmflow-awaiting-msg' }, awaiting.message),
    awaiting.analysisMessage ? h('div', { className: 'kvmflow-hint' }, awaiting.analysisMessage) : null,
    awaiting.evidence !== undefined ? h('div', { className: 'kvmflow-thumb-row' }, h(ImageThumb, { shared, path: awaiting.evidence, label: t('当前画面', 'screen') })) : null,
    monitor && awaiting.hot ? h(HotRetry, { key: awaiting.hot.id, shared, current, onRun }) : null,
    (awaiting.options ?? []).length === 0 ? null : h('div', { className: 'kvmflow-actions' },
      (awaiting.options ?? []).map((option: any, index: number) => h(Btn, {
        key: option.name, kind: index === 0 ? 'primary' : undefined, icon: index === 0 ? 'check' : undefined,
        onClick: () => { void control('choose', { option: option.name }); }, disabled: busy !== '',
      }, awaiting.operatorOnly && option.name === 'confirmCoordinates' ? t('仅本次允许坐标操作', 'Allow coordinates once') :
        awaiting.operatorOnly && option.name === 'relocate' ? t('重新定位', 'Locate again') : option.label ?? option.name)),
    ),
    (awaiting.routes ?? []).length === 0 ? null : h('div', { className: 'kvmflow-actions' },
      h('span', { className: 'kvmflow-hint' }, t('改走：', 'Route via:')),
      (awaiting.routes ?? []).map((port: string) => h(Btn, { key: port, onClick: () => { void control('route', { port }); }, disabled: busy !== '' }, portName(port))),
    ),
    !awaiting.jumpTargets?.length ? null : h('div', { className: 'kvmflow-actions' },
      h('span', { className: 'kvmflow-hint' }, t('跳到节点：', 'Jump to node:')),
      h('select', {
        className: 'kvmflow-input',
        style: { width: 'auto', maxWidth: '280px', height: 'var(--kvmflow-control-h)' },
        value: jumpNode,
        onChange: (event: any) => setJumpNode(event.target.value),
        'aria-label': t('选择要跳转的节点', 'Choose a node to jump to'),
      },
        h('option', { value: '' }, t('选择节点…', 'Choose a node…')),
        (awaiting.jumpTargets ?? []).map((step: any) => h('option', { key: step.id, value: step.id }, `${step.name} · ${step.id}`)),
      ),
      h(Btn, { disabled: busy !== '' || !awaiting.jumpTargets?.some((step: any) => step.id === jumpNode), onClick: () => { void control('jump', { nodeId: jumpNode }); } }, t('跳转', 'Jump')),
    ),
    h('div', { className: 'kvmflow-actions' }, actions.map(action => h(Btn, {
      key: action,
      kind: action === 'abort' ? 'danger' : action === 'confirm_bios' || action === 'retry' || action === 'resume' ? 'primary' : undefined,
      onClick: () => { void control(action); },
      disabled: busy !== '',
    }, t(...(CONTROL_LABELS[action] ?? [action, action]) as [string, string])))),
    h('div', { className: 'kvmflow-hint' },
      awaiting.hot ? (awaiting.hot.mode === 'verify'
        ? t('输入已发送。重新核验只检查新画面，不重复输入。', 'Input sent. Recheck uses a fresh screen without sending it again.')
        : t('保存后可在这里预览修改。原有继续操作仍使用暂停前的版本。', 'Preview saved edits here. Other controls continue on the previous version.'))
      : awaiting.operatorOnly ? t('请先核对当前画面。若需要修改路线，请中止并编辑草稿。', 'Review the current screen. Abort and edit a draft to change the route.') : awaiting.kind === 'human'
        ? t('这是工作流设置的人工确认节点，请根据目标机画面选择下一步。', 'This workflow stopped at a manual confirmation node; choose the next step that matches the target screen.')
        : current.route ? t('严格模式不允许跳步、改道或自动重试。', 'Strict replay prevents jumps, rerouting and automatic retries.') : t('重试：重跑此节点 · 跳过：走主路径 · 也可跳到任意节点或中止', 'Retry reruns this node · Skip takes the main path · Jump to any node or abort')),
  );
}
