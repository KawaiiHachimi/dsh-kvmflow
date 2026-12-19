/** KeyboardEvent.code aliases accepted in the custom-shortcut field. */
const KEY_ALIASES: Record<string, string> = {
  ctrl: 'ControlLeft',
  control: 'ControlLeft',
  shift: 'ShiftLeft',
  alt: 'AltLeft',
  option: 'AltLeft',
  win: 'MetaLeft',
  meta: 'MetaLeft',
  cmd: 'MetaLeft',
  command: 'MetaLeft',
  super: 'MetaLeft',
  esc: 'Escape',
  escape: 'Escape',
  del: 'Delete',
  delete: 'Delete',
  ins: 'Insert',
  insert: 'Insert',
  enter: 'Enter',
  return: 'Enter',
  space: 'Space',
  tab: 'Tab',
  spacebar: 'Space',
  backspace: 'Backspace',
  bs: 'Backspace',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  plus: 'Equal',
  minus: 'Minus',
  comma: 'Comma',
  period: 'Period',
  slash: 'Slash',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  printscreen: 'PrintScreen',
  pause: 'Pause',
  capslock: 'CapsLock',
  numlock: 'NumLock',
  scrolllock: 'ScrollLock',
};

/**
 * Parse a typed key chord such as `Ctrl+Alt+Del` or `F2` into HID key codes.
 * @param text - keys separated by `+`, whitespace, or commas.
 * @returns the codes in press order, or `undefined` when nothing usable was typed.
 */
export function parseShortcutKeys(text: string): string[] | undefined {
  const parts = (text ?? '').split(/[+\s,、]+/).map(part => part.trim()).filter(part => part !== '');
  if (parts.length === 0 || parts.length > 4) return undefined;
  const keys: string[] = [];
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (KEY_ALIASES[lower] !== undefined) {
      keys.push(KEY_ALIASES[lower]);
      continue;
    }
    if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) {
      keys.push(`F${lower.slice(1)}`);
      continue;
    }
    if (/^[a-z]$/.test(lower)) {
      keys.push(`Key${lower.toUpperCase()}`);
      continue;
    }
    if (/^[0-9]$/.test(part)) {
      keys.push(`Digit${part}`);
      continue;
    }
    // Already a KeyboardEvent.code ("KeyA", "ArrowUp", "F12").
    if (/^[A-Za-z][A-Za-z0-9]*$/.test(part)) {
      keys.push(part);
      continue;
    }
    return undefined;
  }
  return keys.length === 0 ? undefined : keys;
}

/** Friendly label for a stored chord: modifiers keep their short names. */
export function formatShortcutKeys(keys: string[]): string {
  const short: Record<string, string> = {
    ControlLeft: 'Ctrl', ControlRight: 'Ctrl', ShiftLeft: 'Shift', ShiftRight: 'Shift',
    AltLeft: 'Alt', AltRight: 'Alt', MetaLeft: 'Win', MetaRight: 'Win',
    Escape: 'Esc', Delete: 'Del', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  };
  return keys.map(key => short[key] ?? (key.startsWith('Key') ? key.slice(3) : key.startsWith('Digit') ? key.slice(5) : key)).join('+');
}

/** Canonical modifier codes, in the order a chord is described. */
const MODIFIER_ORDER = ['ControlLeft', 'ShiftLeft', 'AltLeft', 'MetaLeft'];

/** Canonical modifier a physical modifier key belongs to, or undefined for any other key. */
export function canonicalModifier(code: string): string | undefined {
  if (code.startsWith('Control')) return 'ControlLeft';
  if (code.startsWith('Shift')) return 'ShiftLeft';
  if (code.startsWith('Alt')) return 'AltLeft';
  if (code.startsWith('Meta')) return 'MetaLeft';
  return undefined;
}

/** Sort held modifiers into the canonical chord order. */
export function orderModifiers(held: readonly string[]): string[] {
  return MODIFIER_ORDER.filter(code => held.includes(code));
}

/** Built-in shortcut buttons; a user may hide any of them and restore them later. */
export const DEFAULT_SHORTCUTS: Array<{ label: string; keys: string[] }> = [
  { label: 'Ctrl+Alt+Del', keys: ['ControlLeft', 'AltLeft', 'Delete'] },
  { label: 'Esc', keys: ['Escape'] },
  { label: 'Enter', keys: ['Enter'] },
  { label: 'F2', keys: ['F2'] },
  { label: 'F12', keys: ['F12'] },
  { label: 'Win', keys: ['MetaLeft'] },
  { label: 'Tab', keys: ['Tab'] },
  { label: 'Shift+Tab', keys: ['ShiftLeft', 'Tab'] },
  { label: 'Alt+Tab', keys: ['AltLeft', 'Tab'] },
  { label: 'Ctrl+Shift+Esc', keys: ['ControlLeft', 'ShiftLeft', 'Escape'] },
  { label: 'Alt+F4', keys: ['AltLeft', 'F4'] },
  { label: 'F11', keys: ['F11'] },
  { label: 'Backspace', keys: ['Backspace'] },
  { label: 'Delete', keys: ['Delete'] },
  { label: 'Up', keys: ['ArrowUp'] },
  { label: 'Down', keys: ['ArrowDown'] },
  { label: 'Left', keys: ['ArrowLeft'] },
  { label: 'Right', keys: ['ArrowRight'] },
];

/** Hard ceiling for stored custom shortcuts; well above any practical number. */
export const MAX_CUSTOM_SHORTCUTS = 200;

/** Labels of the built-in shortcuts this browser has hidden. */
export function readHiddenPresets(): string[] {
  try {
    const raw = window.localStorage.getItem('kvmflow.shortcuts.hidden');
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((label: unknown): label is string => typeof label === 'string' && DEFAULT_SHORTCUTS.some(entry => entry.label === label));
  } catch {
    return [];
  }
}

/** Read the saved custom shortcut buttons. */
export function readCustomShortcuts(): Array<{ label: string; keys: string[] }> {
  try {
    const raw = window.localStorage.getItem('kvmflow.shortcuts');
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry: any) => entry !== null && typeof entry === 'object' && Array.isArray(entry.keys) && entry.keys.every((key: any) => typeof key === 'string') && entry.keys.length > 0)
      .map((entry: any) => ({ label: typeof entry.label === 'string' && entry.label !== '' ? entry.label : formatShortcutKeys(entry.keys), keys: entry.keys }));
  } catch {
    return [];
  }
}
