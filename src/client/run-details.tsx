import { createElement as h } from 'react';
import { Btn, cn, ConfirmButton, formatTime, ImageThumb, Pill, StepStatus, DisclosureSummary } from './ui';
import { RepairChanges } from './run-repair';

/** Final screen verification is the complement to the operator's decision. */
export function RunVerification({ shared, current, live, readOnly }: any) {
  const { t, runRpc, refresh } = shared;
  if (!current.route) return null;
  return h('div', { className: 'kvmflow-step kvmflow-run-verify' },
    h('div', { className: 'kvmflow-step-head' },
      h('div', { className: 'kvmflow-step-name' }, t('最终画面核验', 'Final screen check')),
      current.route.verification
        ? h(Pill, { tone: current.route.verification.passed ? 'ok' : 'err' },
          current.route.verification.passed ? t('通过', 'Passed') : t('未通过', 'Not passed')) : null,
    ),
    h('div', null, current.route.expected),
    current.route.verification ? h('div', { className: 'kvmflow-actions' },
      h(ImageThumb, { shared, path: current.route.verification.shot, label: t('结果', 'Result') }),
      h('span', null, current.route.verification.reason)) : null,
    !live && !readOnly && !current.hotChanges?.length && !current.route.fixed && current.status === 'succeeded' && current.route.verification?.passed ? h(ConfirmButton, {
      kind: 'primary', disabled: !!shared.busy, confirmTitle: t('固定已验证路线', 'Publish verified route'),
      confirmLabel: t('确认已审阅整张图和允许的分支？', 'Have you reviewed the graph and all allowed branches?'),
      confirmDetail: t('仅本次走过的路径已实测。固定版本将保留子流程和引用图片，原稿仍可编辑。', 'Only the observed path was tested. This freezes subflows and images and keeps the draft editable.'),
      confirmAction: t('固定版本', 'Publish'), cancelLabel: t('取消', 'Cancel'),
      onConfirm: async () => {
        const result = await runRpc(t('固定版本', 'Publish version'), 'flow.publish', { runId: current.id });
        if (result) {
          await refresh();
          shared.setWorkflowDraft((draft: any) => ({ ...draft, id: result.document.id }));
          shared.setTab('workflows');
        }
      },
    }, t('固定此版本', 'Publish this version')) : null,
  );
}

/** Variables stay available without dominating the live supervision view. */
export function RunVars({ current, t }: any) {
  const vars = current.vars ?? {};
  const keys = Object.keys(vars);
  if (current.schema !== 2 || keys.length === 0) return null;
  const show = (value: any) => {
    if (typeof value === 'string') return value;
    if (value === undefined) return 'undefined';
    try { return JSON.stringify(value); } catch { return String(value); }
  };
  return h('details', { className: 'kvmflow-run-fold' },
    h(DisclosureSummary, null, t(`变量（${keys.length}）`, `Variables (${keys.length})`)),
    h('div', { className: 'kvmflow-run-fold-body' },
      h('dl', { className: 'kvmflow-run-vars' },
        ...keys.map(key => h('div', { key, className: 'kvmflow-run-var-row' },
          h('dt', null, key),
          h('dd', null, h('code', { className: 'kvmflow-run-var-value' }, show(vars[key]))),
        ))),
    ),
  );
}

export function RunFocusTrace({ shared, t, focusTrace, nodeName, onClose }: any) {
  if (!focusTrace) return null;
  return h('div', { className: 'kvmflow-trace-focus' },
    h('div', { className: 'kvmflow-step-head' },
      h('div', { className: 'kvmflow-step-name' }, nodeName(focusTrace.nodeId)),
      h(Btn, { small: true, onClick: onClose }, t('关闭', 'Close')),
    ),
    focusTrace.reason ? h('div', { className: 'kvmflow-muted' }, focusTrace.reason) : null,
    focusTrace.output === undefined ? null : h('pre', { className: 'kvmflow-pre' }, JSON.stringify(focusTrace.output, null, 2)),
    h('div', { className: 'kvmflow-thumb-row' },
      focusTrace.before ? h(ImageThumb, { shared, path: focusTrace.before, label: t('操作前', 'before') }) : null,
      focusTrace.after ? h(ImageThumb, { shared, path: focusTrace.after, label: t('画面', 'screen') }) : null,
    ),
  );
}

export function RunTrace({ current, t, live, focusNode, setFocusNode, traceFilter, setTraceFilter, nodeName, portName }: any) {
  const trace: any[] = current.trace ?? [];
  const needle = traceFilter.trim().toLowerCase();
  const matches = (entry: any) => `${entry.nodeId} ${entry.port ?? ''} ${entry.reason ?? ''} ${nodeName(entry.nodeId)}`.toLowerCase().includes(needle);
  const visibleTrace = [...trace].reverse().filter((entry: any) => needle === '' || matches(entry));
  const label = needle === '' ? t(`执行轨迹（${trace.length}）`, `Trace (${trace.length})`)
    : t(`匹配 ${visibleTrace.length} / ${trace.length}`, `${visibleTrace.length} / ${trace.length} matched`);
  return h('details', { className: 'kvmflow-run-fold' },
    h(DisclosureSummary, null, label),
    h('div', { className: 'kvmflow-run-fold-body' },
      trace.length === 0 ? null : h('div', { className: 'kvmflow-trace-toolbar' },
        h('span', { className: 'kvmflow-hint' }, t('点选轨迹行查看节点与截图', 'Select a row to inspect the node and screenshots')),
        h('input', {
          className: 'kvmflow-input kvmflow-trace-filter',
          placeholder: t('筛选轨迹…', 'Filter trace…'),
          value: traceFilter,
          onChange: (event: any) => setTraceFilter(event.target.value),
          'aria-label': t('筛选执行轨迹', 'Filter trace'),
        }),
      ),
      trace.length === 0
        ? h('div', { className: 'kvmflow-hint' }, live ? t('等待第一个节点…', 'Waiting for the first node…') : '—')
        : visibleTrace.length === 0
          ? h('div', { className: 'kvmflow-hint' }, t('没有匹配的轨迹。', 'No matching trace entries.'))
          : h('ol', { className: 'kvmflow-trace' }, visibleTrace.slice(0, 120).map((entry: any) => h('li', {
            key: entry.seq,
            className: cn('kvmflow-trace-row', entry.status, entry.nodeId === focusNode ? 'focus' : ''),
            style: entry.depth > 0 ? { paddingLeft: `${8 + entry.depth * 14}px` } : undefined,
            onClick: () => setFocusNode(entry.nodeId),
          },
            h('span', { className: 'kvmflow-trace-seq' }, `#${entry.seq}`),
            h('span', { className: 'kvmflow-trace-node' }, entry.depth > 0 ? `↳ ${entry.nodeId}` : nodeName(entry.nodeId)),
            entry.port ? h('span', { className: cn('kvmflow-trace-port', entry.port === 'error' ? 'err' : '') }, `→ ${portName(entry.port)}`) : h('span', { className: 'kvmflow-trace-port' }, t('结束', 'end')),
            h('span', { className: 'kvmflow-trace-reason', title: entry.reason }, entry.reason ?? ''),
            h('span', { className: 'kvmflow-trace-time' }, `${formatTime(entry.at)} · ${entry.durationMs}ms`),
          ))),
    ),
  );
}

export function RunLegacySteps({ shared, current, t }: any) {
  if (current.schema === 2) return null;
  return h('details', { className: 'kvmflow-run-fold', open: true },
    h(DisclosureSummary, null, t(`步骤（${current.steps?.length ?? 0}）`, `Steps (${current.steps?.length ?? 0})`)),
    h('div', { className: 'kvmflow-run-fold-body' },
      h('div', { className: 'kvmflow-steps' }, (current.steps ?? []).map((step: any) => h('div', { key: step.id, className: cn('kvmflow-step', step.status) },
        h('div', { className: 'kvmflow-step-head' },
          h('div', { className: 'kvmflow-step-name' }, `${step.index + 1}. ${step.name}`),
          h(StepStatus, { status: step.status, t }),
        ),
        step.verify ? h('div', { className: 'kvmflow-step-body' }, h('div', { className: 'kvmflow-muted' }, `${step.verify.mode}: ${step.verify.reason}`)) : null,
        h('div', { className: 'kvmflow-thumb-row' },
          h(ImageThumb, { shared, path: step.before, label: t('操作前', 'before') }),
          h(ImageThumb, { shared, path: step.after, label: t('操作后', 'after') }),
        ),
      ))),
    ),
  );
}

export function RunRepairHistory({ shared, current, t }: any) {
  const repairs: any[] = current.repairs ?? [];
  if (repairs.length === 0) return null;
  return h('details', { className: 'kvmflow-run-fold' },
    h(DisclosureSummary, null, t(`AI 修复记录（${repairs.length}）`, `AI repair history (${repairs.length})`)),
    h('div', { className: 'kvmflow-run-fold-body' },
      ...repairs.slice(-8).map((repair: any, index: number) => h('div', { key: index, className: 'kvmflow-run-repair-row' },
        h('div', { className: 'kvmflow-actions' },
          current.hotChanges?.some((change: any) => change.automatic && change.to === repair.candidateId)
            ? h(Pill, { tone: 'ok' }, t('已自动应用', 'Applied automatically')) : null,
          h('span', { className: 'kvmflow-hint' }, `${formatTime(repair.at)} · ${repair.summary}`),
        ),
        repair.changes ? h('details', { className: 'kvmflow-advanced' },
          h(DisclosureSummary, null, t('查看改动', 'Review changes')), h(RepairChanges, { changes: repair.changes, t })) : null,
        repair.candidateId ? h(Btn, { small: true, onClick: () => {
          shared.setWorkflowDraft((d: any) => ({ ...d, id: repair.candidateId }));
          shared.setTab('workflows');
        } }, t('打开修复草稿', 'Open repair draft')) : null,
      ))),
  );
}

export function RunGraphStats({ current, t }: any) {
  if (current.schema !== 2) return null;
  return h('div', { className: 'kvmflow-run-stats' },
    h('span', null, t(`节点访问 ${current.visits ?? 0}`, `${current.visits ?? 0} node visits`)),
    h('span', null, t(`视觉判断 ${current.visionCalls ?? 0}`, `${current.visionCalls ?? 0} vision decisions`)),
  );
}

export function RunOutputs({ current, t }: any) {
  if (current.status !== 'succeeded' || current.outputs === undefined) return null;
  return h('div', { className: 'kvmflow-notice ok', style: { marginBottom: 0 } }, `${t('输出', 'Outputs')}: ${JSON.stringify(current.outputs)}`);
}
