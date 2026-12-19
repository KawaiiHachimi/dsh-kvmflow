import { createElement as h } from 'react';
import { Btn, Card, cn, ConfirmButton, formatDateTime, Pill, statusLabel, statusTone, DisclosureSummary } from './ui';

/**
 * History is a read-only index. Selecting a row loads its detail once; the
 * detail header is the only place that can reopen a run for execution.
 */
export function RunHistory(props: any): any {
  const { shared, state, current, activeId, busy, onOpen, onDelete, onClear } = props;
  const { t } = shared;
  const runs: any[] = state.recentRuns ?? [];
  const clearable = runs.some((entry: any) => entry.id !== activeId);
  return h(Card, {
    icon: 'versions',
    title: t('历史执行', 'Recent runs'),
    subtitle: `${runs.length}`,
    actions: clearable ? [
      h(ConfirmButton, {
        small: true,
        kind: 'danger',
        disabled: busy !== '',
        confirmTitle: t('清空历史执行', 'Clear run history'),
        confirmLabel: t('确定要清理所有已结束的历史执行记录和截图吗？', 'Remove all finished run records and screenshots?'),
        confirmDetail: state.activeRun ? t('当前正在运行的执行不会被删除。', 'The currently active run will be kept.') : undefined,
        confirmAction: t('清空', 'Clear'),
        cancelLabel: t('取消', 'Cancel'),
        onConfirm: () => { void onClear(); },
      }, t('清空', 'Clear')),
    ] : undefined,
  },
    runs.length === 0
      ? h('div', { className: 'kvmflow-hint' }, t('暂无历史。', 'No history.'))
      : h('details', { className: 'kvmflow-run-fold' },
        h(DisclosureSummary, null, t(`查看历史（${runs.length}）`, `Show history (${runs.length})`)),
        h('div', { className: 'kvmflow-run-fold-body' },
          h('div', { className: 'kvmflow-col' }, ...runs.map((entry: any) => {
            const isActive = entry.id === activeId;
            const selected = entry.id === current?.id;
            return h('div', {
              key: entry.id,
              className: cn('kvmflow-device', 'kvmflow-run-item', selected ? 'selected' : ''),
              style: { cursor: 'pointer' },
              onClick: () => onOpen(entry.id),
            },
              h('button', {
                type: 'button',
                className: 'kvmflow-run-history-open',
                onClick: (event: any) => { event.stopPropagation(); onOpen(entry.id); },
                title: t('查看这次执行的只读详情', 'Open this run in read-only detail'),
                'aria-pressed': selected,
              },
                h('span', { className: 'kvmflow-device-name' }, entry.workflowName),
                h('span', { className: 'kvmflow-hint' }, `${formatDateTime(entry.createdAt)}${entry.reason ? ` · ${entry.reason}` : ''}`),
              ),
              h('div', { className: 'kvmflow-actions' },
                h(Pill, { tone: statusTone(entry.status) }, statusLabel(t, entry.status)),
                isActive ? h(Pill, { tone: 'brand' }, t('当前运行', 'Active')) : null,
                isActive ? null : h(ConfirmButton, {
                  small: true,
                  kind: 'danger',
                  disabled: busy !== '',
                  confirmTitle: t('清理执行记录', 'Delete run record'),
                  confirmLabel: t(`确定要清理“${entry.workflowName}”的这次执行记录吗？`, `Delete this run of "${entry.workflowName}"?`),
                  confirmDetail: t('该次执行的日志、轨迹与截图都会从磁盘移除。', 'Its log, trace, and screenshots will be removed from disk.'),
                  confirmAction: t('清理', 'Delete'),
                  cancelLabel: t('取消', 'Cancel'),
                  onConfirm: () => { void onDelete(entry.id); },
                }, t('清理', 'Delete')),
              ),
            );
          })),
        ),
      ),
  );
}

export function RunReadOnlyNotice({ shared, activeId, onReturn }: any): any {
  const { t } = shared;
  if (!activeId) return null;
  return h('div', { className: 'kvmflow-run-banner info', role: 'status' },
    h('span', { className: 'kvmflow-hint' }, t('正在查看历史执行，内容只读；不会自动连接设备。', 'Viewing historical run detail. It is read-only and does not connect to the device.')),
    h(Btn, { small: true, onClick: onReturn, title: t('清除历史选择，返回正在运行的执行', 'Clear the history selection and return to the active run') }, t('返回当前运行', 'Back to current run')),
  );
}

export function RunHistoryNotice({ shared, onReturn }: any): any {
  const { t } = shared;
  return h('div', { className: 'kvmflow-run-banner info', role: 'status' },
    h('span', { className: 'kvmflow-hint' }, t('正在查看历史执行，内容只读；不会自动连接设备。', 'Viewing historical run detail. It is read-only and does not connect to the device.')),
    h(Btn, { small: true, onClick: onReturn, title: t('清除历史选择，查看最新执行', 'Clear the history selection and show the latest run') }, t('返回最新执行', 'Back to latest run')),
  );
}
