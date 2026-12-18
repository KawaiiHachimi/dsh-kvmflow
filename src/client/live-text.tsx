import * as React from 'react';
import { createElement as h, useEffect, useState } from 'react';
import { Btn, ConfirmButton } from './ui';
import type { LiveContext } from './live-context';

interface LiveTextInputProps {
  t: LiveContext['t'];
  rpc: LiveContext['rpc'];
  deviceId: string;
  keyboardLocked: boolean;
  privateInput: boolean;
  unrecorded: boolean;
  isNano: boolean;
  isGl: boolean;
  /** Resets the draft and its history popover on takeover or hand-off. */
  resetKey: string;
  onSendText: (text: string) => void;
}

/**
 * ASCII text channel with a compact command history. A history row only fills
 * the field; sending is always one deliberate action in the input row above.
 */
export function LiveTextInput(props: LiveTextInputProps): any {
  const { t, rpc, deviceId, keyboardLocked, privateInput, unrecorded, isNano, isGl, resetKey, onSendText } = props;
  const [text, setText] = useState('');
  const [textHistory, setTextHistory] = useState<string[]>([]);
  const [historyCursor, setHistoryCursor] = useState(-1);
  const [historyOpen, setHistoryOpen] = useState(false);

  useEffect(() => {
    setText('');
    setHistoryOpen(false);
    setHistoryCursor(-1);
  }, [resetKey]);
  useEffect(() => {
    let cancelled = false;
    void rpc('history.list').then(async (value: any) => {
      if (cancelled) return;
      const disk: string[] = Array.isArray(value?.items) ? value.items : [];
      if (disk.length > 0) {
        setTextHistory(disk);
        return;
      }
      // One-time migration from earlier localStorage history into ~/.dsh/kvmflow/text-history.txt.
      try {
        const raw = window.localStorage.getItem('kvmflow.textHistory');
        const legacy = raw ? JSON.parse(raw) : [];
        if (Array.isArray(legacy) && legacy.length > 0) {
          const cleaned = legacy.filter((item: unknown) => typeof item === 'string' && item !== '');
          for (const item of [...cleaned].reverse()) {
            await rpc('history.add', { text: item }).catch(() => {});
          }
          if (!cancelled) setTextHistory(cleaned);
          window.localStorage.removeItem('kvmflow.textHistory');
        }
      } catch {
        /* ignore */
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [rpc]);

  const send = (): void => {
    if (keyboardLocked || text === '') return;
    const raw = text;
    onSendText(raw);
    setText('');
    if (unrecorded) return;
    setTextHistory((current: string[]) => [raw, ...current.filter(item => item !== raw)].slice(0, 100));
    void rpc('history.add', { text: raw }).then((value: any) => {
      if (Array.isArray(value?.items)) setTextHistory(value.items);
    }).catch(() => {});
    setHistoryCursor(-1);
  };

  return h(React.Fragment, null,
    h('div', { className: 'kvmflow-row', style: { marginTop: '8px' } },
      h('input', {
        className: 'kvmflow-input',
        style: { flex: '1 1 auto' },
        key: privateInput ? 'private' : 'normal',
        type: privateInput ? 'password' : 'text',
        autoComplete: 'off',
        value: text,
        disabled: keyboardLocked,
        placeholder: privateInput ? t('隐私输入 · 不保存历史', 'Private input · no history') : isNano ? t('输入 ASCII 文本（美式键盘布局）', 'Type ASCII text using a US keyboard layout') : isGl ? t('输入 ASCII 文本（GLKVM 键盘布局）', 'Type ASCII text using the GLKVM keymap') : t('输入 ASCII 文本（Linkr 文本通道，↑/↓ 翻历史）', 'Type ASCII text (Linkr text channel, ↑/↓ for history)'),
        onChange: (event: any) => { setText(event.target.value); setHistoryCursor(-1); },
        onKeyDown: (event: any) => {
          if (event.key === 'Enter') {
            send();
          } else if (!unrecorded && event.key === 'ArrowUp' && textHistory.length > 0) {
            event.preventDefault();
            const next = Math.min(textHistory.length - 1, historyCursor + 1);
            setHistoryCursor(next);
            setText(textHistory[next]);
          } else if (!unrecorded && event.key === 'ArrowDown' && historyCursor >= 0) {
            event.preventDefault();
            const next = historyCursor - 1;
            setHistoryCursor(next);
            setText(next < 0 ? '' : textHistory[next]);
          }
        },
      }),
      h(Btn, { icon: 'send', onClick: send, disabled: keyboardLocked || text === '' || deviceId === '' }, t('输入', 'Type')),
      h(Btn, {
        icon: 'history',
        onClick: () => setHistoryOpen((open: boolean) => !open),
        disabled: unrecorded || textHistory.length === 0,
        'aria-expanded': historyOpen,
        title: t('展开/收起输入历史', 'Toggle text input history'),
      }, textHistory.length === 0 ? t('历史', 'History') : t(`历史 (${textHistory.length})`, `History (${textHistory.length})`)),
    ),
    !unrecorded && historyOpen && textHistory.length > 0 ? h('div', { className: 'kvmflow-history-panel', 'aria-label': t('输入历史', 'Text history') },
      h('div', { className: 'kvmflow-history-head' },
        h('span', null, t(`历史输入（${textHistory.length}）· 点击命令填入输入框`, `Text history (${textHistory.length}) · click a command to fill`)),
        h(ConfirmButton, {
          small: true,
          kind: 'danger',
          confirmTitle: t('清空输入历史', 'Clear text history'),
          confirmLabel: t(`确定要清空全部 ${textHistory.length} 条历史输入吗？`, `Clear all ${textHistory.length} saved text entries?`),
          confirmAction: t('清空', 'Clear'),
          cancelLabel: t('取消', 'Cancel'),
          onConfirm: () => {
            setTextHistory([]);
            setHistoryCursor(-1);
            setHistoryOpen(false);
            void rpc('history.clear').catch(() => {});
          },
        }, t('清空全部', 'Clear all')),
      ),
      h('div', { className: 'kvmflow-history-list' }, textHistory.map((item: string) => h('div', { key: item, className: 'kvmflow-history-row' },
        h('button', {
          type: 'button',
          className: 'kvmflow-history-text',
          title: item,
          onClick: () => { setText(item); setHistoryCursor(-1); },
        }, item),
        h(Btn, {
          small: true,
          kind: 'danger',
          title: t('删除此条', 'Remove entry'),
          'aria-label': t(`删除 ${item}`, `Remove ${item}`),
          onClick: () => {
            const next = textHistory.filter((entry: string) => entry !== item);
            setTextHistory(next);
            if (next.length === 0) setHistoryOpen(false);
            void rpc('history.remove', { text: item }).then((value: any) => {
              if (Array.isArray(value?.items)) setTextHistory(value.items);
            }).catch(() => {});
          },
        }, t('删除', 'Delete')),
      ))),
    ) : null,
  );
}
