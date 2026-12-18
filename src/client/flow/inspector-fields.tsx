/** Small, reusable controls shared by the node and workflow inspectors. */
import { useEffect, useState, type ReactNode } from 'react';
import { Icon } from './icons';
import type { Translate } from './types';

export const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** A text input that commits on blur/Enter, so a half-typed value is not saved per keystroke. */
export function Text(props: { value: string; onCommit: (value: string) => unknown; placeholder?: string; mono?: boolean; multiline?: boolean; rows?: number; invalid?: boolean; ariaLabel?: string }): ReactNode {
  const [draft, setDraft] = useState(props.value);
  useEffect(() => { setDraft(props.value); }, [props.value]);
  const commit = (): void => { if (draft !== props.value && props.onCommit(draft) === false) setDraft(props.value); };
  const className = `kf-input${props.mono ? ' kf-mono' : ''}${props.invalid ? ' kf-invalid' : ''}`;
  if (props.multiline) {
    return (
      <textarea
        className={`${className} kf-textarea`}
        value={draft}
        rows={props.rows ?? 3}
        placeholder={props.placeholder}
        aria-label={props.ariaLabel}
        onChange={event => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) commit(); }}
      />
    );
  }
  return (
    <input
      className={className}
      value={draft}
      placeholder={props.placeholder}
      aria-label={props.ariaLabel}
      onChange={event => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={event => { if (event.key === 'Enter') commit(); }}
    />
  );
}

export function NumberInput(props: { value: number | string | undefined; onCommit: (value: number | string | undefined) => void; min?: number; max?: number; step?: number; allowTemplate?: boolean; ariaLabel?: string }): ReactNode {
  const shown = props.value === undefined ? '' : String(props.value);
  const [draft, setDraft] = useState(shown);
  useEffect(() => { setDraft(shown); }, [shown]);
  const commit = (): void => {
    if (draft === shown) return;
    if (draft.trim() === '') { props.onCommit(undefined); return; }
    if (props.allowTemplate && draft.includes('{{')) { props.onCommit(draft); return; }
    const value = Number(draft);
    if (Number.isFinite(value)) props.onCommit(value);
    else setDraft(shown);
  };
  return (
    <input
      className="kf-input kf-num"
      inputMode="decimal"
      value={draft}
      aria-label={props.ariaLabel}
      onChange={event => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={event => { if (event.key === 'Enter') commit(); }}
    />
  );
}

export function Row(props: { label: string; help?: string; children: ReactNode; wide?: boolean }): ReactNode {
  return (
    <label className={`kf-field${props.wide ? ' wide' : ''}`}>
      <span className="kf-field-label">{props.label}</span>
      {props.children}
      {props.help ? <span className="kf-field-help">{props.help}</span> : null}
    </label>
  );
}

export function Section(props: { title: string; children: ReactNode; open?: boolean; aside?: ReactNode }): ReactNode {
  return (
    <details className="kf-section" open={props.open !== false}>
      <summary><Icon name="right" size={12} className="kf-section-caret" /><span className="kf-section-title">{props.title}</span>{props.aside}</summary>
      <div className="kf-section-body">{props.children}</div>
    </details>
  );
}

export function JsonEditor(props: { value: unknown; onChange: (value: any) => void; t: Translate; rows?: number }): ReactNode {
  const text = JSON.stringify(props.value ?? null, null, 2);
  const [draft, setDraft] = useState(text);
  const [error, setError] = useState('');
  useEffect(() => { setDraft(text); setError(''); }, [text]);
  return (
    <>
      <textarea
        className={`kf-input kf-textarea kf-mono${error ? ' kf-invalid' : ''}`}
        rows={props.rows ?? 5}
        value={draft}
        onChange={event => setDraft(event.target.value)}
        onBlur={() => {
          if (draft === text) return;
          try {
            props.onChange(JSON.parse(draft));
            setError('');
          } catch (failure) {
            setError(failure instanceof Error ? failure.message : String(failure));
          }
        }}
      />
      {error ? <span className="kf-field-error">{error}</span> : null}
    </>
  );
}

/** Condition editor for the common kinds; compound conditions edit as JSON. */
export function ConditionEditor(props: { value: any; onChange: (value: any) => void; t: Translate }): ReactNode {
  const { value, t } = props;
  const kind = value === null || typeof value !== 'object'
    ? 'vision'
    : ['vision', 'expr', 'image', 'change'].find(key => key in value) ?? 'json';
  const setKind = (next: string): void => {
    if (next === kind) return;
    if (next === 'vision') props.onChange({ vision: t('画面上出现了……', 'The screen shows …') });
    else if (next === 'expr') props.onChange({ expr: 'vars.count < 3' });
    else if (next === 'image') props.onChange({ image: 'assets/reference.jpg' });
    else if (next === 'change') props.onChange({ change: true });
    else props.onChange({ all: [value ?? { change: true }] });
  };
  return (
    <div className="kf-condition">
      <select className="kf-input kf-select" value={kind} onChange={event => setKind(event.target.value)} aria-label={t('条件类型', 'Condition kind')}>
        <option value="vision">{t('视觉判断', 'Vision')}</option>
        <option value="expr">{t('表达式', 'Expression')}</option>
        <option value="change">{t('画面变化', 'Screen change')}</option>
        <option value="image">{t('参考图', 'Reference image')}</option>
        <option value="json">{t('组合（JSON）', 'Compound (JSON)')}</option>
      </select>
      {kind === 'vision' ? (
        <>
          <Text multiline rows={3} value={String(value.vision ?? '')} onCommit={text => props.onChange({ ...value, vision: text })} placeholder={t('具体描述画面上必须出现什么', 'Describe exactly what must be visible')} />
          <Text value={String(value.context ?? '')} onCommit={text => props.onChange(text === '' ? { vision: value.vision, ...(value.settleMs === undefined ? {} : { settleMs: value.settleMs }) } : { ...value, context: text })} placeholder={t('背景说明（可选）', 'Context (optional)')} />
        </>
      ) : null}
      {kind === 'expr' ? <Text mono value={String(value.expr ?? '')} onCommit={text => props.onChange({ expr: text })} placeholder="vars.count < 3 && nodes.detect.output.label == 'network'" /> : null}
      {kind === 'image' ? (
        <div className="kf-inline">
          <Text value={String(value.image ?? '')} onCommit={text => props.onChange({ ...value, image: text })} placeholder="assets/step-1.jpg" />
          <NumberInput value={value.maxByteDelta} onCommit={delta => props.onChange(delta === undefined ? { image: value.image } : { ...value, maxByteDelta: delta })} ariaLabel={t('允许字节差', 'Byte delta')} />
        </div>
      ) : null}
      {kind === 'change' ? (
        <select className="kf-input kf-select" value={value.change === false ? 'same' : 'changed'} onChange={event => props.onChange({ change: event.target.value !== 'same' })}>
          <option value="changed">{t('与上一帧不同', 'differs from the previous frame')}</option>
          <option value="same">{t('与上一帧相同', 'same as the previous frame')}</option>
        </select>
      ) : null}
      {kind === 'json' ? <JsonEditor value={value} onChange={props.onChange} t={t} /> : null}
    </div>
  );
}

/** Ordered key → value rows; keys become ports for labels and cases. */
export function MapEditor(props: {
  value: Record<string, any>;
  onChange: (value: Record<string, any>) => void;
  t: Translate;
  keyIsPort?: boolean;
  renderValue: (value: any, set: (value: any) => void) => ReactNode;
  makeValue: () => any;
  keyPlaceholder?: string;
}): ReactNode {
  const entries = Object.entries(props.value ?? {});
  const { t } = props;
  const [rejected, setRejected] = useState<{key:string;message:string}>();
  const rename = (index: number, key: string): boolean | void => {
    const oldKey = entries[index][0];
    if (key === oldKey) return;
    if (!key.trim() || (props.keyIsPort && !NAME_PATTERN.test(key)) || Object.hasOwn(props.value,key)) {
      setRejected({key:oldKey,message:Object.hasOwn(props.value,key)
        ? t('名称重复，已保留原名称。','Name already in use. Kept the previous name.')
        : t('名称无效，已保留原名称。','Invalid name. Kept the previous name.')});
      return false;
    }
    setRejected(undefined);
    const next: Record<string, any> = {};
    entries.forEach(([oldKey, value], position) => { next[position === index ? key : oldKey] = value; });
    props.onChange(next);
  };
  const setValue = (key: string, value: any): void => props.onChange({ ...props.value, [key]: value });
  const remove = (key: string): void => {
    const next = { ...props.value };
    delete next[key];
    props.onChange(next);
  };
  const add = (): void => {
    let index = entries.length + 1;
    while (Object.hasOwn(props.value ?? {}, `item${index}`)) index += 1;
    props.onChange({ ...props.value, [`item${index}`]: props.makeValue() });
  };
  return (
    <div className="kf-map">
      {entries.map(([key, value], index) => (
        <div key={`${index}`} className="kf-map-row">
          <div className="kf-map-head">
            <Text key={key} mono value={key} onCommit={next => rename(index, next)} invalid={props.keyIsPort === true && !NAME_PATTERN.test(key)} placeholder={props.keyPlaceholder} ariaLabel={t('名称', 'Name')} />
            <button type="button" className="kf-icon-btn" onClick={() => remove(key)} aria-label={t(`删除 ${key}`, `Remove ${key}`)}>×</button>
          </div>
          {rejected?.key===key && <span role="alert" className="kf-banner warn">{rejected.message}</span>}
          {props.renderValue(value, next => setValue(key, next))}
        </div>
      ))}
      <button type="button" className="kf-btn kf-btn-ghost" onClick={add}>+ {t('添加', 'Add')}</button>
    </div>
  );
}

export function ListEditor(props: { value: any[]; onChange: (value: any[]) => void; t: Translate; port?: boolean }): ReactNode {
  const items = (props.value ?? []).map(item => (typeof item === 'string' ? item : item?.name ?? ''));
  return (
    <div className="kf-list">
      {items.map((item, index) => (
        <div key={`${index}`} className="kf-inline">
          <Text mono value={item} invalid={props.port === true && !NAME_PATTERN.test(item)} onCommit={value => props.onChange(items.map((old, position) => (position === index ? value : old)))} />
          <button type="button" className="kf-icon-btn" onClick={() => props.onChange(items.filter((_, position) => position !== index))} aria-label={props.t('删除', 'Remove')}>×</button>
        </div>
      ))}
      <button type="button" className="kf-btn kf-btn-ghost" onClick={() => props.onChange([...items, `option${items.length + 1}`])}>+ {props.t('添加', 'Add')}</button>
    </div>
  );
}
