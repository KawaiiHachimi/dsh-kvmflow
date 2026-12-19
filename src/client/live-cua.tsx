import { createElement as h } from 'react';
import { Btn, Card, StatusPill, cn, formatTime, DisclosureSummary } from './ui';
import type { LiveContext } from './live-context';

interface CuaCardProps {
  shared: LiveContext;
  session: any;
  onReview: (session: { recordingId: string }) => void;
}

/**
 * The background KVM CUA control card. While it runs this is the only card in
 * the control column; once finished it offers one-click review of its recording.
 */
export function CuaCard({ shared, session, onReview }: CuaCardProps): any {
  const { t, busy, runRpc, refresh } = shared;
  const running = session?.status === 'running';
  const status = (() => {
    switch (session?.status) {
      case 'running': return { label: t('运行中', 'running'), tone: 'brand' };
      case 'completed': return { label: t('已完成', 'completed'), tone: 'ok' };
      case 'blocked': return { label: t('需要人工处理', 'needs help'), tone: 'warn' };
      case 'failed': return { label: t('失败', 'failed'), tone: 'err' };
      case 'stopped': return { label: t('已停止', 'stopped'), tone: '' };
      default: return { label: session?.status ?? '', tone: '' };
    }
  })();
  const stop = async (): Promise<void> => {
    const value = await runRpc(t('停止后台 KVM CUA', 'Stop background KVM CUA'), 'cua.stop');
    if (value !== undefined) await refresh();
  };
  const dismiss = async (): Promise<void> => {
    const value = await runRpc(t('关闭后台 CUA 记录', 'Dismiss background CUA session'), 'cua.clear');
    if (value !== undefined) await refresh();
  };

  return h(Card, {
    icon: 'monitor',
    title: t('后台 KVM CUA', 'Background KVM CUA'),
    actions: running ? <Btn small kind="danger" icon="stop" disabled={!!busy} onClick={stop}>{t('停止','Stop')}</Btn> : null,
  },
    h('div', { className: 'kvmflow-col' },
      h(StatusPill, { tone: status.tone }, status.label),
      running
        ? h('div', { className: 'kvmflow-hint' }, t('后台操作期间键鼠输入已锁定，画面保持只读预览；可随时停止。', 'Input is locked while CUA runs; the screen stays a read-only preview. Stop at any time.'))
        : null,
      h('div', { className: 'kvmflow-kv' },
        h('dt', null, t('目标', 'Goal')), h('dd', null, session.goal),
        ...(session.expected ? [h('dt', { key: 'exp-k' }, t('预期结果', 'Expected')), h('dd', { key: 'exp-v' }, session.expected)] : []),
        h('dt', null, t('操作次数', 'Actions')), h('dd', null, String(session.actions ?? 0)),
      ),
      session.status === 'blocked' || session.status === 'failed' ? h('div', { className: cn('kvmflow-smart-banner', session.status === 'blocked' ? 'warn' : 'err') },
        h('div', { style: { fontSize: '11.5px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, session.blockedReason ?? session.error ?? ''),
      ) : null,
      Array.isArray(session.log) && session.log.length > 0 ? <details className="kvmflow-advanced">
        <DisclosureSummary>{t('后台操作记录','Background activity')}</DisclosureSummary>
        {h('div', { className: 'kvmflow-smart-log' }, session.log.slice(-8).map((entry: any, index: number) => h('div', { key: `${entry.at}-${index}`, className: cn('kvmflow-smart-entry', entry.kind) },
        h('span', { className: 'kvmflow-smart-entry-kind' }, formatTime(entry.at)),
        h('span', { className: 'kvmflow-smart-entry-text' }, entry.text),
      )))}</details> : null,
      running ? null : h('div', { className: 'kvmflow-actions' }, [
            session.recordingId ? h(Btn, {
              key: 'review', kind: 'primary', icon: 'sparkles',
              onClick: () => onReview({ recordingId: session.recordingId }),
            }, t('审阅本次录制', 'Review this recording')) : null,
            h(Btn, { key: 'dismiss', small: true, disabled: busy !== '', onClick: () => { void dismiss(); } }, t('关闭', 'Dismiss')),
          ],
      ),
    ),
  );
}
