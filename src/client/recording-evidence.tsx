import { createElement as h, useMemo, useState } from 'react';
import { ClickableShot, formatTime, icon } from './ui';

/** Display-only event type. Raw payloads, typed text and coordinates never reach the DOM. */
function eventKind(t: (zh: string, en: string) => string, event: any): { icon: string; label: string } {
  const kind = Array.isArray(event) ? event[0] : '';
  if (kind === 'mouse_abs' || kind === 'mouse_rel') return { icon: 'target', label: t('鼠标操作', 'Mouse action') };
  if (kind === 'keyboard') return { icon: 'keyboard', label: t('按键', 'Key press') };
  if (kind === 'text') return { icon: 'send', label: t('文本输入（内容已隐藏）', 'Text input (content hidden)') };
  if (kind === 'delay') return { icon: 'pause', label: t('等待', 'Wait') };
  return { icon: 'info', label: t('其他输入', 'Other input') };
}

function logKindLabel(t: (zh: string, en: string) => string, kind: any): string {
  switch (kind) {
    case 'start': return t('开始', 'Started');
    case 'note': return t('备注', 'Note');
    case 'step': return t('步骤', 'Step');
    case 'blocked': return t('阻塞', 'Blocked');
    case 'guidance': return t('指引', 'Guidance');
    case 'takeover': return t('接管', 'Takeover');
    case 'handback': return t('交还', 'Handback');
    case 'done': return t('完成', 'Done');
    case 'failed': return t('失败', 'Failed');
    case 'stopped': return t('停止', 'Stopped');
    case 'workflow': return t('草稿', 'Draft');
    default: return t('记录', 'Entry');
  }
}

/** Literal payloads that were typed during the recording must never resurface through a log. */
function rawTypedTexts(recording: any): string[] {
  const found = new Set<string>();
  for (const entry of Array.isArray(recording?.events) ? recording.events : []) {
    const event = entry?.event;
    if (Array.isArray(event) && event[0] === 'text' && typeof event[1] === 'string' && event[1].length >= 3) found.add(event[1]);
  }
  return [...found];
}

/** Keep the human log, but never echo JSON blobs or recorded plaintext. */
function safeLogText(t: (zh: string, en: string) => string, raw: any, secrets: string[]): string {
  if (typeof raw !== 'string') return '';
  let text = raw;
  for (const secret of secrets) text = text.split(secret).join('••••');
  const trimmed = text.trim();
  if (trimmed === '') return '';
  if (/^[\[{]/.test(trimmed) || /"\s*:\s*[^,}\]]+/.test(trimmed)) return t('结构化原始内容已隐藏', 'Raw structured content hidden');
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

export function RecordingEvidence(props: any): any {
  const { t, shared, recording, shotSrc, openShot } = props;
  const events: any[] = Array.isArray(recording?.events) ? recording.events : [];
  const [open, setOpen] = useState(false);
  return h('div', { className: 'kvmflow-rec-evidence' },
    h('button', {
      type: 'button',
      className: 'kvmflow-rec-disclosure',
      'aria-expanded': open,
      onClick: () => setOpen((value: boolean) => !value),
    },
      icon('detailed', 14),
      h('span', { className: 'kvmflow-rec-disclosure-label' },
        t(`原始证据（${events.length} 条事件）`, `Raw evidence (${events.length} events)`)),
      h('span', { className: 'kvmflow-rec-disclosure-state' }, open ? t('收起', 'Hide') : t('展开', 'Show')),
    ),
    open ? h('div', { className: 'kvmflow-rec-evidence-body' },
      h('div', { className: 'kvmflow-hint', style: { margin: 0 } },
        t('只显示事件类型与对应截图；原始文本、坐标和 JSON 不在界面回显。',
          'Only event types and their screenshots are shown; raw text, coordinates and JSON are not echoed.')),
      events.length === 0
        ? h('div', { className: 'kvmflow-hint' }, t('尚无事件。', 'No events yet.'))
        : h('div', { className: 'kvmflow-rec-events' }, events.map((entry: any) => {
          const kind = eventKind(t, entry?.event);
          const sides: Array<[string, string]> = [['before', t('操作前', 'Before')], ['after', t('操作后', 'After')]];
          const shots = sides.map(([side, label]) => {
            const path = shotSrc(entry?.[side]);
            if (path === undefined) return null;
            return h(ClickableShot, {
              key: `${entry.seq}-${side}`, shared, path, label, className: 'kvmflow-event-shot',
              onOpen: () => openShot(path, label),
            });
          }).filter(Boolean);
          return h('div', { className: 'kvmflow-rec-event-row', key: entry?.seq ?? `${entry?.at}` },
            h('span', { className: 'kvmflow-event-seq' }, `#${entry?.seq ?? '?'} ${formatTime(entry?.at)}`),
            h('span', { className: 'kvmflow-event-kind' }, icon(kind.icon, 13), kind.label),
            shots.length === 0
              ? h('span', { className: 'kvmflow-hint' }, t('无截图', 'No screenshot'))
              : h('div', { className: 'kvmflow-event-shots' }, ...shots),
          );
        })),
    ) : null,
  );
}

export function RecordingLog(props: any): any {
  const { t, recording } = props;
  const entries: any[] = Array.isArray(recording?.ai?.log) ? recording.ai.log : [];
  const [open, setOpen] = useState(false);
  const secrets = useMemo(() => rawTypedTexts(recording), [recording?.events]);
  if (entries.length === 0) return null;
  return h('div', { className: 'kvmflow-rec-log' },
    h('button', {
      type: 'button',
      className: 'kvmflow-rec-disclosure',
      'aria-expanded': open,
      onClick: () => setOpen((value: boolean) => !value),
    },
      icon('history', 14),
      h('span', { className: 'kvmflow-rec-disclosure-label' },
        t(`智能录制日志（${entries.length} 条）`, `Smart recording log (${entries.length})`)),
      h('span', { className: 'kvmflow-rec-disclosure-state' }, open ? t('收起', 'Hide') : t('展开', 'Show')),
    ),
    open ? h('div', { className: 'kvmflow-rec-log-list' }, entries.slice(-40).map((entry: any, index: number) => {
      const text = safeLogText(t, entry?.text, secrets);
      return h('div', { className: 'kvmflow-rec-log-row', key: `${entry?.at ?? index}-${index}` },
        h('span', { className: 'kvmflow-rec-log-kind' }, logKindLabel(t, entry?.kind)),
        h('span', { className: 'kvmflow-rec-log-time' }, formatTime(entry?.at)),
        text === '' ? null : h('span', { className: 'kvmflow-rec-log-text' }, text),
      );
    })) : null,
  );
}
