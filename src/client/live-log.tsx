import { createElement as h, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Btn, cn, formatTime, icon } from './ui';
import type { LiveContext } from './live-context';

interface InputLogCardProps {
  t: LiveContext['t'];
  logs: any[];
  setLogs: (logs: any) => void;
  activeTab: boolean;
}

/**
 * The running input log starts collapsed and newest-first. Only the last 80
 * rows stay on screen; expanding does not stop recording or change ownership.
 */
export function InputLogCard({ t, logs, setLogs, activeTab }: InputLogCardProps): any {
  const [open, setOpen] = useState(false);
  const [newestFirst, setNewestFirst] = useState(true);
  const listRef = useRef<any>(null);
  const inputRows = useMemo(() => {
    const recent = logs.slice(-80);
    return newestFirst ? [...recent].reverse() : recent;
  }, [logs, newestFirst]);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (open && activeTab && list) list.scrollTop = newestFirst ? 0 : list.scrollHeight;
  }, [activeTab, open, inputRows, newestFirst]);

  return h('section', { className: 'kvmflow-card kvmflow-input-log' },
    h('div', { className: 'kvmflow-card-title' },
      h('button', {
        type: 'button',
        className: 'kvmflow-collapse-btn',
        'aria-expanded': open,
        'aria-label': open ? t('收起键鼠操作日志', 'Hide input log') : t('展开键鼠操作日志', 'Show input log'),
        onClick: () => setOpen(value => !value),
      },
        h('span', { className: 'kvmflow-card-icon' }, icon(open ? 'down' : 'right', 14)),
        h('span', null, t('键鼠操作日志', 'Input log')),
        h('span', { className: 'kvmflow-hint' }, ` · ${logs.length}`),
      ),
      open ? h('div', { className: 'kvmflow-actions' },
        h(Btn, {
          small: true, onClick: () => setNewestFirst(value => !value),
          title: newestFirst ? t('当前最新操作显示在顶部', 'Newest actions are shown at the top') : t('当前最新操作显示在底部', 'Newest actions are shown at the bottom'),
        }, newestFirst ? t('切为正序', 'Oldest first') : t('切为倒序', 'Newest first')),
        h(Btn, { small: true, icon: 'trash', onClick: () => setLogs([]), disabled: logs.length === 0 }, t('清空', 'Clear')),
      ) : null,
    ),
    open
      ? logs.length === 0
        ? h('div', { className: 'kvmflow-hint' }, t('尚无操作。', 'No actions yet.'))
        : h('div', { className: 'kvmflow-log', ref: listRef }, inputRows.map((entry, index) => h('div', { key: index, className: cn('kvmflow-log-row', entry.kind === 'err' ? 'err' : entry.kind === 'warn' ? 'warn' : '') },
          h('span', { className: 'kvmflow-log-time' }, formatTime(entry.at)),
          h('span', null, entry.message),
        )))
      : null,
  );
}
