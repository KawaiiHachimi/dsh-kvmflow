import * as React from 'react';
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react';
import { Btn, ConfirmButton, Field, Modal, cn } from './ui';
import {
  DEFAULT_SHORTCUTS, MAX_CUSTOM_SHORTCUTS, canonicalModifier, formatShortcutKeys,
  orderModifiers, parseShortcutKeys, readCustomShortcuts, readHiddenPresets,
} from './shortcuts';
import type { LiveContext } from './live-context';

interface ShortcutControlsProps {
  t: LiveContext['t'];
  notify: LiveContext['notify'];
  keyboardLocked: boolean;
  onShortcut: (keys: string[]) => void;
}

/**
 * One-click preset chords plus the editor for custom ones. The dialog records
 * real key presses; stored chords never leave this browser.
 */
export function ShortcutControls({ t, notify, keyboardLocked, onShortcut }: ShortcutControlsProps): any {
  const [customShortcuts, setCustomShortcuts] = useState<Array<{ label: string; keys: string[] }>>(readCustomShortcuts);
  const [hiddenPresets, setHiddenPresets] = useState<string[]>(readHiddenPresets);
  const [shortcutOpen, setShortcutOpen] = useState(false);
  const [shortcutLabel, setShortcutLabel] = useState('');
  const [shortcutKeys, setShortcutKeys] = useState('');
  const [shortcutError, setShortcutError] = useState('');
  const [shortcutManual, setShortcutManual] = useState(false);
  const [heldModifiers, setHeldModifiers] = useState<string[]>([]);
  const captureRef = useRef<any>(null);
  const visiblePresets = DEFAULT_SHORTCUTS.filter(entry => !hiddenPresets.includes(entry.label));

  const saveHiddenPresets = useCallback((next: string[]) => {
    setHiddenPresets(next);
    try { window.localStorage.setItem('kvmflow.shortcuts.hidden', JSON.stringify(next)); } catch { /* ignore */ }
  }, []);
  const saveCustomShortcuts = useCallback((next: Array<{ label: string; keys: string[] }>) => {
    setCustomShortcuts(next);
    try { window.localStorage.setItem('kvmflow.shortcuts', JSON.stringify(next)); } catch { /* ignore */ }
  }, []);
  useEffect(() => {
    if (!shortcutOpen || shortcutManual) return undefined;
    // Focus the capture area once it exists so the next keystroke lands here
    // instead of the page or the label field.
    const timer = setTimeout(() => captureRef.current?.focus?.(), 30);
    return () => clearTimeout(timer);
  }, [shortcutOpen, shortcutManual]);

  const closeShortcutDialog = (): void => {
    setShortcutOpen(false);
    setShortcutLabel('');
    setShortcutKeys('');
    setShortcutError('');
    setShortcutManual(false);
    setHeldModifiers([]);
  };
  /**
   * Save one chord and close the dialog; a repeated label replaces that entry.
   * Nothing is ever dropped behind the user's back: at the storage ceiling
   * the dialog reports it and keeps every existing shortcut.
   */
  const commitShortcut = (keys: string[]): void => {
    const label = shortcutLabel.trim() !== '' ? shortcutLabel.trim() : formatShortcutKeys(keys);
    const replaced = customShortcuts.some(entry => entry.label === label);
    if (!replaced && customShortcuts.length >= MAX_CUSTOM_SHORTCUTS) {
      setShortcutError(t(`最多保存 ${MAX_CUSTOM_SHORTCUTS} 个自定义快捷键，已达上限；请先删除不用的。`, `At most ${MAX_CUSTOM_SHORTCUTS} custom shortcuts; delete one first.`));
      return;
    }
    saveCustomShortcuts([...customShortcuts.filter(entry => entry.label !== label), { label, keys }]);
    notify(t(`已添加快捷键 ${label}`, `Shortcut ${label} added`), 'ok');
    closeShortcutDialog();
  };
  const addManualShortcut = (): void => {
    const keys = parseShortcutKeys(shortcutKeys);
    if (keys === undefined) {
      setShortcutError(t('请填写有效按键，例如 Ctrl+Alt+Del、F2、Alt+Tab（最多 4 个键）。', 'Enter a valid chord, e.g. Ctrl+Alt+Del, F2, Alt+Tab (up to 4 keys).'));
      return;
    }
    commitShortcut(keys);
  };
  /**
   * Record real key presses: modifiers accumulate while held, and the first
   * non-modifier key finishes the chord and saves it.
   */
  const captureKeyDown = (event: any): void => {
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    const code: string = typeof event.code === 'string' ? event.code : '';
    if (code === '') return;
    const modifier = canonicalModifier(code);
    if (modifier !== undefined) {
      setHeldModifiers((current: string[]) => (current.includes(modifier) ? current : [...current, modifier]));
      return;
    }
    commitShortcut([...orderModifiers(heldModifiers), code]);
  };
  const captureKeyUp = (event: any): void => {
    if (event.target !== event.currentTarget) return;
    const modifier = canonicalModifier(typeof event.code === 'string' ? event.code : '');
    if (modifier === undefined) return;
    event.preventDefault();
    setHeldModifiers((current: string[]) => current.filter(code => code !== modifier));
  };

  return h(React.Fragment, null,
    h('div', { className: 'kvmflow-actions', style: { marginTop: '10px' } },
      ...visiblePresets.map(entry => h(Btn, {
        key: `preset-${entry.label}`,
        onClick: () => onShortcut(entry.keys),
        disabled: keyboardLocked,
        title: t(`发送 ${entry.label}`, `Send ${entry.label}`),
      }, entry.label)),
      ...customShortcuts.map(entry => h(Btn, {
        key: `custom-${entry.label}`,
        onClick: () => onShortcut(entry.keys),
        disabled: keyboardLocked,
        title: t(`发送 ${entry.label}`, `Send ${entry.label}`),
      }, entry.label)),
      h(Btn, {
        onClick: () => { setShortcutError(''); setShortcutOpen(true); },
        disabled: keyboardLocked,
        title: t('添加快捷键', 'Add a shortcut'),
        'aria-label': t('添加快捷键', 'Add a shortcut'),
      }, '+'),
    ),
    h(Modal, {
      open: shortcutOpen,
      title: t('自定义快捷键', 'Custom shortcuts'),
      subtitle: t('按下一次要发送的按键（单个键或组合键）即保存；设置只保存在本机浏览器。', 'Press the key or chord once to send later; it is saved immediately. Settings stay in this browser.'),
      onClose: closeShortcutDialog,
      dismissOnEscape: false,
      footer: h(Btn, { onClick: closeShortcutDialog }, t('关闭', 'Close')),
    },
      !shortcutManual ? h('div', { className: 'kvmflow-col' },
        h('div', {
          ref: captureRef,
          className: 'kvmflow-capture',
          tabIndex: 0,
          role: 'button',
          autoFocus: true,
          'aria-label': t('按键捕获区，请按下要保存的按键', 'Key capture area: press the chord to save'),
          onKeyDown: captureKeyDown,
          onKeyUp: captureKeyUp,
          onBlur: () => setHeldModifiers([]),
        },
          heldModifiers.length === 0
            ? h('span', { className: 'kvmflow-capture-hint' }, t('请按下按键…', 'Press the keys now…'))
            : h('span', { className: 'kvmflow-capture-keys' }, `${formatShortcutKeys(orderModifiers(heldModifiers))} + …`),
        ),
        h('div', { className: 'kvmflow-hint' },
          t('按住修饰键再按一个键即可保存，例如按住 Ctrl 和 Shift 再按 Esc。个别组合会被浏览器抢先（如 Cmd+W），可改用手动输入。',
            'Hold the modifiers, then press one key: hold Ctrl and Shift, then press Esc. A few chords are taken by the browser (e.g. Cmd+W); use manual entry for those.'),
        ),
        h('button', { type: 'button', className: 'kf-link', onClick: () => setShortcutManual(true) }, t('改用手动输入', 'Enter manually')),
      ) : h('div', { className: 'kvmflow-col' },
        h(Field, { label: t('按键组合', 'Key chord'), hint: t('用 + 连接：Ctrl、Shift、Alt、Win、Esc、Del、Enter、Tab、F1–F24、字母或数字。', 'Join with +: Ctrl, Shift, Alt, Win, Esc, Del, Enter, Tab, F1-F24, a letter or digit.') },
          h('input', {
            className: 'kvmflow-input',
            value: shortcutKeys,
            placeholder: 'Ctrl+Shift+Esc',
            autoFocus: true,
            onChange: (event: any) => { setShortcutKeys(event.target.value); setShortcutError(''); },
            onKeyDown: (event: any) => { if (event.key === 'Enter') addManualShortcut(); },
          }),
        ),
        h('div', { className: 'kvmflow-actions' },
          h(Btn, { onClick: () => { setShortcutManual(false); setShortcutError(''); } }, t('改为按键捕获', 'Capture keys')),
          h(Btn, { kind: 'primary', onClick: addManualShortcut, disabled: shortcutKeys.trim() === '' }, t('添加', 'Add')),
        ),
      ),
      h(Field, { label: t('按钮名称（可选）', 'Button label (optional)'), hint: t('留空则用按键组合作为名称。', 'Empty uses the chord as the label.') },
        h('input', {
          className: 'kvmflow-input',
          value: shortcutLabel,
          placeholder: parseShortcutKeys(shortcutKeys) === undefined ? '' : formatShortcutKeys(parseShortcutKeys(shortcutKeys) as string[]),
          onChange: (event: any) => setShortcutLabel(event.target.value),
        }),
      ),
      shortcutError === '' ? null : h('div', { className: 'kvmflow-hint', style: { color: 'var(--dsw-alias-state-error-primary)' } }, shortcutError),
      h('div', { className: 'kvmflow-split' }),
      h('div', { className: 'kvmflow-row', style: { justifyContent: 'space-between' } },
        h('span', { className: 'kvmflow-wf-list-title' }, t('预设快捷键', 'Preset shortcuts'), h('span', { className: 'kvmflow-hint' }, ` ${visiblePresets.length}/${DEFAULT_SHORTCUTS.length}`)),
        h(Btn, {
          small: true,
          disabled: hiddenPresets.length === 0,
          title: t('把隐藏的预设快捷键全部恢复', 'Bring back every hidden preset'),
          onClick: () => {
            saveHiddenPresets([]);
            notify(t('已恢复默认预设快捷键。', 'Default preset shortcuts restored.'), 'ok');
          },
        }, t('恢复默认预设', 'Restore defaults')),
      ),
      h('div', { className: 'kvmflow-col' }, DEFAULT_SHORTCUTS.map(entry => {
        const hidden = hiddenPresets.includes(entry.label);
        return h('div', { key: `preset-${entry.label}`, className: 'kvmflow-preset-row' },
          h('span', { className: cn('kvmflow-mono', hidden ? 'kvmflow-muted' : '') }, `${entry.label}  ·  ${formatShortcutKeys(entry.keys)}`),
          hidden
            ? h('span', { className: 'kvmflow-actions' },
              h('span', { className: 'kvmflow-hint' }, t('已隐藏', 'hidden')),
              h(Btn, {
                small: true,
                'aria-label': t(`恢复预设 ${entry.label}`, `Restore preset ${entry.label}`),
                title: t(`恢复预设 ${entry.label}`, `Restore preset ${entry.label}`),
                onClick: () => {
                  saveHiddenPresets(hiddenPresets.filter(label => label !== entry.label));
                  notify(t(`已恢复预设快捷键 ${entry.label}`, `Preset shortcut ${entry.label} restored`), 'ok');
                },
              }, t('恢复', 'Restore')))
            : h(Btn, {
              small: true,
              kind: 'danger',
              'aria-label': t(`隐藏预设 ${entry.label}`, `Hide preset ${entry.label}`),
              onClick: () => saveHiddenPresets([...hiddenPresets, entry.label]),
            }, t('删除', 'Delete')),
        );
      })),
      h('div', { className: 'kvmflow-row', style: { justifyContent: 'space-between' } },
        h('span', { className: 'kvmflow-wf-list-title' }, t('自定义快捷键', 'Custom shortcuts'), h('span', { className: 'kvmflow-hint' }, ` ${customShortcuts.length}`)),
        customShortcuts.length === 0 ? null : h(ConfirmButton, {
          small: true,
          kind: 'danger',
          confirmTitle: t('清空自定义快捷键', 'Clear custom shortcuts'),
          confirmLabel: t(`确定要删除全部 ${customShortcuts.length} 个自定义快捷键吗？`, `Delete all ${customShortcuts.length} custom shortcuts?`),
          confirmAction: t('清空', 'Clear'),
          cancelLabel: t('取消', 'Cancel'),
          onConfirm: () => saveCustomShortcuts([]),
        }, t('清空', 'Clear')),
      ),
      customShortcuts.length === 0
        ? h('div', { className: 'kvmflow-hint' }, t('还没有自定义快捷键。按下按键即可添加。', 'No custom shortcuts yet. Press a chord to add one.'))
        : h('div', { className: 'kvmflow-col' }, customShortcuts.map(entry => h('div', { key: entry.label, className: 'kvmflow-custom-row' },
          h('span', { className: 'kvmflow-mono' }, `${entry.label}  ·  ${formatShortcutKeys(entry.keys)}`),
          h(Btn, {
            kind: 'danger',
            small: true,
            'aria-label': t(`删除自定义 ${entry.label}`, `Delete custom ${entry.label}`),
            onClick: () => saveCustomShortcuts(customShortcuts.filter(other => other.label !== entry.label)),
          }, t('删除', 'Delete')),
        ))),
    ),
  );
}
