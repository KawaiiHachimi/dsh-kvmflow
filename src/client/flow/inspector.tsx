/**
 * The inspector: edits the selected node, or the document when nothing is
 * selected. Every control writes through `onChange` with a whole new node, so
 * undo and autosave see one coherent change per edit.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { portLabel } from './canvas';
import { Icon } from './icons';
import { portsFor, pruneEdges, visionModelName } from './model';
import type { AvailableModel, FieldSpec, FlowDoc, FlowInputSpec, FlowIssue, FlowNodeDoc, NodeTypeSpec, Translate, VerifySpec } from './types';

const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** A text input that commits on blur/Enter, so a half-typed value is not saved per keystroke. */
function Text(props: { value: string; onCommit: (value: string) => void; placeholder?: string; mono?: boolean; multiline?: boolean; rows?: number; invalid?: boolean; ariaLabel?: string }): ReactNode {
  const [draft, setDraft] = useState(props.value);
  useEffect(() => { setDraft(props.value); }, [props.value]);
  const commit = (): void => { if (draft !== props.value) props.onCommit(draft); };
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

function NumberInput(props: { value: number | string | undefined; onCommit: (value: number | string | undefined) => void; min?: number; max?: number; step?: number; allowTemplate?: boolean; ariaLabel?: string }): ReactNode {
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

function Row(props: { label: string; help?: string; children: ReactNode; wide?: boolean }): ReactNode {
  return (
    <label className={`kf-field${props.wide ? ' wide' : ''}`}>
      <span className="kf-field-label">{props.label}</span>
      {props.children}
      {props.help ? <span className="kf-field-help">{props.help}</span> : null}
    </label>
  );
}

function Section(props: { title: string; children: ReactNode; open?: boolean; aside?: ReactNode }): ReactNode {
  return (
    <details className="kf-section" open={props.open !== false}>
      <summary><Icon name="right" size={12} className="kf-section-caret" /><span className="kf-section-title">{props.title}</span>{props.aside}</summary>
      <div className="kf-section-body">{props.children}</div>
    </details>
  );
}

/** Condition editor for the common kinds; compound conditions edit as JSON. */
function ConditionEditor(props: { value: any; onChange: (value: any) => void; t: Translate }): ReactNode {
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

function JsonEditor(props: { value: unknown; onChange: (value: any) => void; t: Translate; rows?: number }): ReactNode {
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

/** Ordered key → value rows; keys become ports for labels and cases. */
function MapEditor(props: {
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
  const rename = (index: number, key: string): void => {
    if (props.keyIsPort && !NAME_PATTERN.test(key)) return;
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
            <Text mono value={key} onCommit={next => rename(index, next)} invalid={props.keyIsPort === true && !NAME_PATTERN.test(key)} placeholder={props.keyPlaceholder} ariaLabel={t('名称', 'Name')} />
            <button type="button" className="kf-icon-btn" onClick={() => remove(key)} aria-label={t(`删除 ${key}`, `Remove ${key}`)}>×</button>
          </div>
          {props.renderValue(value, next => setValue(key, next))}
        </div>
      ))}
      <button type="button" className="kf-btn kf-btn-ghost" onClick={add}>+ {t('添加', 'Add')}</button>
    </div>
  );
}

function ListEditor(props: { value: any[]; onChange: (value: any[]) => void; t: Translate; port?: boolean }): ReactNode {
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

function TaskFields({ node, set, t }: { node: FlowNodeDoc; set: (patch: Record<string, any>) => void; t: Translate }) {
  const actions = node.config.actions ?? [];
  const change = (index: number, action: any) => set({ actions: actions.map((old: any, i: number) => i === index ? action : old) });
  const move = (index: number, delta: number) => {
    const list = [...actions];
    list.splice(index + delta, 0, ...list.splice(index, 1));
    set({ actions: list });
  };
  return <>
    <p className="kf-hint">{t('依次执行。中间点击仅限打开菜单或页面，提交操作请放在最后。', 'Run in order. Intermediate clicks may only open menus or pages. Keep submissions last.')}</p>
    {actions.map((item: any, index: number) => (
      <Section key={index} title={`${index + 1} · ${item.target || item.key || item.keys?.join('+') || t('指定目标', 'Set target')}`} open={index === actions.length - 1}>
        <div className="kf-inline">
          <select className="kf-input kf-select" value={item.type} aria-label={t('动作类型', 'Action type')}
            onChange={event => {
              const type = event.target.value;
              const field = { type, target: item.target ?? '', context: item.context };
              change(index, type === 'key' ? { type, key: '' } : type === 'shortcut' ? { type, keys: [] }
                : type === 'text' ? { ...field, text: '' } : field);
            }}>
            <option value="click">{t('点击', 'Click')}</option>
            <option value="text">{t('定位并输入', 'Fill field')}</option>
            {(index === 0 || ['key', 'shortcut'].includes(item.type)) && <>
              <option value="key">{t('按键', 'Key')}</option><option value="shortcut">{t('快捷键', 'Shortcut')}</option>
            </>}
          </select>
          <button type="button" className="kf-icon-btn" disabled={!index} onClick={() => move(index, -1)} aria-label={t('上移', 'Move up')}>↑</button>
          <button type="button" className="kf-icon-btn" disabled={index === actions.length - 1} onClick={() => move(index, 1)} aria-label={t('下移', 'Move down')}>↓</button>
          <button type="button" className="kf-icon-btn" disabled={actions.length === 1} onClick={() => set({ actions: actions.filter((_: any, i: number) => i !== index) })} aria-label={t('移除动作', 'Remove action')}>×</button>
        </div>
        <ActionFields nested node={{ ...node, type: item.type, config: item }} t={t} set={patch => change(index, { ...item, ...patch })} />
        {index < actions.length - 1 && ['key', 'shortcut'].includes(item.type) &&
          <Row label={t('按键后必须出现', 'Required after keypress')}><Text value={item.expect ?? ''} onCommit={expect => change(index, { ...item, expect })} /></Row>}
        {index < actions.length - 1 && item.type === 'click' && !item.navigation && <span className="kf-hint">{t('请确认此动作仅用于导航，或拆成独立步骤。', 'Confirm navigation only or split this into a separate step.')}</span>}
      </Section>
    ))}
    <div className="kf-inline">
      <button type="button" className="kf-btn kf-btn-ghost" disabled={actions.length >= 12} onClick={() => set({ actions: [...actions, { type: 'click', target: '' }] })}>+ {t('点击', 'Click')}</button>
      <button type="button" className="kf-btn kf-btn-ghost" disabled={actions.length >= 12} onClick={() => set({ actions: [...actions, { type: 'text', target: '', text: '' }] })}>+ {t('输入', 'Fill')}</button>
    </div>
    <label className="kf-check"><input type="checkbox" checked={!!node.config.labels} onChange={event => set(event.target.checked
      ? { labels: { found: t('唯一匹配', 'Unique match'), absent: t('已明确不存在', 'Confirmed absent') }, prompt: t('操作后处于哪个状态？', 'Which state is visible after the step?') }
      : { labels: undefined, prompt: undefined })} />{t('按结果分支', 'Branch on result')}</label>
    {node.config.labels && <>
      <Row label={t('状态判断', 'Screen state')}><Text multiline value={node.config.prompt ?? ''} onCommit={prompt => set({ prompt })} /></Row>
      <MapEditor keyIsPort value={node.config.labels} t={t} onChange={labels => set({ labels })} makeValue={() => ''} renderValue={(text, update) => <Text multiline rows={2} value={String(text ?? '')} onCommit={update} />} />
    </>}
  </>;
}

function ActionFields(props: { nested?: boolean; node: FlowNodeDoc; set: (patch: Record<string, any>) => void; t: Translate }): ReactNode {
  const { node, set, t } = props;
  const c = node.config ?? {};
  const byTarget = node.type === 'click' && c.target !== undefined;
  switch (node.type) {
    case 'task': return <TaskFields {...props} />;
    case 'key':
      return (
        <div className="kf-grid2">
          <Row label={t('按键', 'Key')} help={t('KeyboardEvent.code，如 Enter、F2、ArrowDown', 'KeyboardEvent.code, e.g. Enter, F2, ArrowDown')} wide><Text mono value={String(c.key ?? '')} onCommit={key => set({ key })} /></Row>
          <Row label={t('重复次数', 'Repeat')}><NumberInput value={c.repeat} min={1} onCommit={repeat => set({ repeat })} /></Row>
          <Row label={t('间隔（毫秒）', 'Interval (ms)')}><NumberInput value={c.intervalMs} onCommit={intervalMs => set({ intervalMs })} /></Row>
        </div>
      );
    case 'shortcut':
      return <Row label={t('组合键（逗号分隔，按顺序按下）', 'Keys (comma separated, pressed in order)')}><Text mono value={(c.keys ?? []).join(', ')} onCommit={text => set({ keys: text.split(',').map(key => key.trim()).filter(Boolean) })} /></Row>;
    case 'text':
      return (
        <>
          {!props.nested && <label className="kf-check"><input type="checkbox" checked={c.target !== undefined} onChange={event => set(event.target.checked ? { target: '' } : { target: undefined, context: undefined, selectAll: undefined })} />{t('先定位输入框', 'Focus a named field')}</label>}
          {c.target !== undefined && <>
            <Row label={t('输入框', 'Field')}><Text value={c.target} placeholder={t('例如应用搜索框', 'e.g. Search apps')} invalid={!c.target?.trim()} onCommit={target => set({ target })} /></Row>
            <Row label={t('窗口或区域', 'Window or section')}><Text value={c.context ?? ''} onCommit={context => set({ context: context.trim() || undefined })} /></Row>
            <Row label={t('输入前全选', 'Select all first')}><select className="kf-input kf-select" value={c.selectAll ?? ''} onChange={event => set({ selectAll: event.target.value || undefined })}>
              <option value="">{t('不全选', 'Keep selection')}</option><option value="ctrl">Ctrl + A</option><option value="meta">⌘ + A</option>
            </select></Row>
          </>}
          <Row label={t('文本', 'Text')} help={t('可用 {{inputs.name}} 引用输入；只支持可打印 ASCII。', 'Use {{inputs.name}} for inputs; printable ASCII only.')}><Text multiline value={String(c.text ?? '')} onCommit={text => set({ text })} /></Row>
          <label className="kf-check"><input type="checkbox" checked={c.submit === true} onChange={event => set({ submit: event.target.checked })} />{t('输入后按回车', 'Press Enter afterwards')}</label>
        </>
      );
    case 'click':
    case 'move':
    case 'scroll':
      return (
        <div className="kf-grid2">
          {node.type === 'scroll' && <label className="kf-check"><input type="checkbox" checked={c.until !== undefined} onChange={event => set(event.target.checked ? { area: '', until: '', x: undefined, y: undefined, space: undefined, wheelX: undefined, maxScrolls: 4 } : { area: undefined, until: undefined, maxScrolls: undefined, x: 0.5, y: 0.5 })} />{t('滚动到目标', 'Scroll to target')}</label>}
          {node.type === 'click' && !props.nested && (
            <Row label={t('点击方式', 'Click mode')} wide>
              <select className="kf-input kf-select" aria-label={t('点击方式', 'Click mode')} value={byTarget ? 'target' : 'coordinates'}
                onChange={event => set(event.target.value === 'target'
                  ? { target: '', x: undefined, y: undefined, space: undefined }
                  : { target: undefined, context: undefined, x: '', y: '' })}>
                <option value="target">{t('按控件定位', 'Find control')}</option>
                <option value="coordinates">{t('坐标或定位节点输出', 'Coordinates or locator output')}</option>
              </select>
            </Row>
          )}
          {node.type === 'scroll' && c.until !== undefined ? <>
            <Row wide label={t('滚动区域', 'Scrollable area')}><Text value={c.area} onCommit={area => set({ area })} /></Row>
            <Row wide label={t('可见后停止', 'Stop when visible')}><Text value={c.until} onCommit={until => set({ until })} /></Row>
            <Row wide label={t('最多滚动次数', 'Scroll limit')}><NumberInput value={c.maxScrolls} min={1} max={12} onCommit={maxScrolls => set({ maxScrolls })} /></Row>
          </> : byTarget ? <>
            <label className="kf-check"><input type="checkbox" checked={!!c.navigation} disabled={(c.button ?? 'left') !== 'left' || (c.count ?? 1) !== 1} onChange={event => set({ navigation: event.target.checked || undefined })} />{t('仅导航', 'Navigation only')}</label>
            <Row label={t('目标控件 *', 'Target control *')} wide help={t('填写控件文字或功能，支持 {{inputs.name}}。', 'Use a label or function. Templates such as {{inputs.name}} are supported.')}>
              <Text value={c.target} invalid={!c.target?.trim()} placeholder={t('例如「卸载」按钮', 'e.g. Uninstall button')} onCommit={target => set({ target })} />
            </Row>
            <Row label={t('窗口与列表行', 'Window and row')} wide help={t('同名选项要写明所属窗口、行名或发布者。无法唯一确认时不会点击。', 'Identify the window, row or publisher. Ambiguous targets will not be clicked.')}>
              <Text multiline value={c.context ?? ''} placeholder={t('例如「已安装的应用」中 {{inputs.appName}} 所在行', 'e.g. Row for {{inputs.appName}} in Installed apps')} onCommit={context => set({ context: context.trim() || undefined })} />
            </Row>
          </> : <>
          <Row label="x" help={t('0–1，可写 {{nodes.find.output.x}}', '0–1, or {{nodes.find.output.x}}')}><NumberInput allowTemplate value={c.x} onCommit={x => set({ x })} /></Row>
          <Row label="y"><NumberInput allowTemplate value={c.y} onCommit={y => set({ y })} /></Row>
          </>}
          {node.type === 'click' ? (
            <>
              <Row label={t('按键', 'Button')}>
                <select className="kf-input kf-select" value={c.button ?? 'left'} onChange={event => set({ button: event.target.value, navigation: event.target.value === 'left' ? c.navigation : undefined })}>
                  <option value="left">{t('左键', 'left')}</option>
                  <option value="right">{t('右键', 'right')}</option>
                  <option value="middle">{t('中键', 'middle')}</option>
                </select>
              </Row>
              <Row label={t('次数', 'Count')}><NumberInput value={c.count} onCommit={count => set({ count, navigation: count === 1 ? c.navigation : undefined })} /></Row>
            </>
          ) : null}
          {node.type === 'scroll' ? <Row label={t('滚动量（正数向下）', 'Wheel (positive = down)')}><NumberInput value={c.wheelY} onCommit={wheelY => set({ wheelY })} /></Row> : null}
          {!byTarget && c.until === undefined && <Row label={t('坐标系', 'Space')} wide help={node.type === 'click' ? t('固定坐标需每次在执行页确认，建议引用同一定位节点的 x 和 y。', 'Fixed clicks require approval each time. Prefer paired x/y from one locator.') : undefined}>
            <select className="kf-input kf-select" value={c.space === 'target' ? 'target' : 'frame'} onChange={event => set({ space: event.target.value === 'target' ? 'target' : undefined })}>
              <option value="frame">{t('画面', 'frame')}</option>
              <option value="target">{t('目标屏幕', 'target')}</option>
            </select>
          </Row>}
        </div>
      );
    case 'delay':
      return <Row label={t('等待（毫秒）', 'Wait (ms)')}><NumberInput allowTemplate value={c.ms} onCommit={ms => set({ ms })} /></Row>;
    case 'sequence':
      return <Row label={t('录制事件', 'Recorded events')} help={t('原始 HID 事件中包含鼠标点击时需人工核对。', 'Raw pointer presses require operator review.')}><JsonEditor value={c.events} rows={6} onChange={events => set({ events })} t={t} /></Row>;
    default:
      return null;
  }
}

function VerifyEditor(props: { value: VerifySpec | undefined; onChange: (value: VerifySpec | undefined) => void; t: Translate; kind: 'verify' | 'precondition'; visualOnly?: boolean }): ReactNode {
  const { t } = props;
  const value = props.value ?? { mode: 'none' };
  const mode = value.mode ?? 'none';
  return (
    <div className="kf-col">
      <select className="kf-input kf-select" value={mode} onChange={event => props.onChange(event.target.value === 'none' ? (props.kind === 'precondition' ? undefined : { mode: 'none' }) : { ...value, mode: event.target.value as VerifySpec['mode'] })}>
        {!props.visualOnly && <option value="none">{props.kind === 'verify' ? t('不验证', 'No verification') : t('无前置条件', 'No precondition')}</option>}
        {!props.visualOnly && <option value="change">{t('画面发生变化', 'Screen changes')}</option>}
        <option value="vision">{t('视觉判断', 'Vision check')}</option>
        <option value="image">{t('与参考图一致', 'Matches a reference image')}</option>
      </select>
      {mode === 'vision' ? <Text multiline value={value.prompt ?? ''} onCommit={prompt => props.onChange({ ...value, prompt })} placeholder={t('成功时画面上应出现什么', 'What the screen shows on success')} /> : null}
      {mode === 'image' ? <Text value={value.image ?? ''} onCommit={image => props.onChange({ ...value, image })} placeholder="assets/step-1.jpg" /> : null}
      {mode !== 'none' ? (
        <div className="kf-grid2">
          <Row label={t('超时（秒）', 'Timeout (s)')}><NumberInput value={value.timeoutSec} onCommit={timeoutSec => props.onChange({ ...value, timeoutSec: Number(timeoutSec ?? 12) })} /></Row>
          <Row label={t('稳定等待（毫秒）', 'Settle (ms)')}><NumberInput value={value.settleMs} onCommit={settleMs => props.onChange({ ...value, settleMs: Number(settleMs ?? 800) })} /></Row>
        </div>
      ) : null}
    </div>
  );
}

function ConfigField(props: { field: FieldSpec; node: FlowNodeDoc; set: (patch: Record<string, any>) => void; t: Translate; workflows: Array<{ id: string; name: string }> }): ReactNode {
  const { field, node, set, t } = props;
  const value = node.config?.[field.key];
  const label = t(field.label[0], field.label[1]) + (field.required ? ' *' : '');
  const help = field.help ? t(field.help[0], field.help[1]) : undefined;
  if (field.kind === 'condition') {
    if (!field.required && value === undefined) {
      return <Row label={label} help={help}><button type="button" className="kf-btn kf-btn-ghost" onClick={() => set({ [field.key]: { expr: 'true' } })}>+ {t('添加条件', 'Add condition')}</button></Row>;
    }
    return (
      <Row label={label} help={help} wide>
        <ConditionEditor value={value} onChange={next => set({ [field.key]: next })} t={t} />
        {!field.required ? <button type="button" className="kf-link" onClick={() => set({ [field.key]: undefined })}>{t('移除条件', 'Remove condition')}</button> : null}
      </Row>
    );
  }
  if (field.kind === 'map') {
    if (node.type === 'switch') {
      return <Row label={label} help={help} wide><MapEditor keyIsPort value={value ?? {}} t={t} onChange={cases => set({ cases })} makeValue={() => ({ vision: t('画面上出现了……', 'The screen shows …') })} renderValue={(condition, update) => <ConditionEditor value={condition} onChange={update} t={t} />} /></Row>;
    }
    if (node.type === 'vision_classify') {
      return <Row label={label} help={help} wide><MapEditor keyIsPort value={value ?? {}} t={t} onChange={labels => set({ labels })} makeValue={() => t('这一类画面的描述', 'What this screen looks like')} renderValue={(text, update) => <Text multiline rows={2} value={String(text ?? '')} onCommit={update} />} /></Row>;
    }
    return <Row label={label} help={help} wide><MapEditor value={value ?? {}} t={t} onChange={next => set({ [field.key]: next })} makeValue={() => ''} renderValue={(text, update) => <Text mono value={String(text ?? '')} onCommit={update} placeholder="{{vars.x}}" />} /></Row>;
  }
  if (field.kind === 'list') {
    return <Row label={label} help={help} wide><ListEditor port={node.type === 'human'} value={value ?? []} t={t} onChange={next => set({ [field.key]: next })} /></Row>;
  }
  if (field.kind === 'number') {
    return <Row label={label} help={help}><NumberInput value={value} min={field.min} max={field.max} onCommit={next => set({ [field.key]: next })} /></Row>;
  }
  if (field.kind === 'boolean') {
    return <label className="kf-check"><input type="checkbox" checked={value === true} onChange={event => set({ [field.key]: event.target.checked })} />{label}</label>;
  }
  if (field.kind === 'select') {
    return (
      <Row label={label} help={help}>
        <select className="kf-input kf-select" value={String(value ?? field.options?.[0] ?? '')} onChange={event => set({ [field.key]: event.target.value })}>
          {(field.options ?? []).map(option => <option key={option} value={option}>{field.key === 'result'
            ? ({ success: t('成功', 'Success'), noop: t('无需操作', 'No action needed'), failure: t('失败', 'Failure'), uncertain: t('结果不确定', 'Uncertain') } as Record<string, string>)[option] : option}</option>)}
        </select>
      </Row>
    );
  }
  if (node.type === 'subflow' && field.key === 'workflow') {
    return (
      <Row label={label} help={help} wide>
        <select className="kf-input kf-select" value={String(value ?? '')} onChange={event => set({ workflow: event.target.value })}>
          {props.workflows.some(entry => entry.id === value) ? null : <option value={String(value ?? '')}>{String(value ?? '')}</option>}
          {props.workflows.map(entry => <option key={entry.id} value={entry.id}>{entry.name} — {entry.id}</option>)}
        </select>
      </Row>
    );
  }
  return (
    <Row label={label} help={help} wide={field.kind === 'text'}>
      <Text multiline={field.kind === 'text'} mono={field.kind === 'expression'} value={String(value ?? '')} onCommit={next => set({ [field.key]: next })} placeholder={field.placeholder} />
    </Row>
  );
}

export interface NodeInspectorProps {
  doc: FlowDoc;
  nodeId: string;
  spec?: NodeTypeSpec;
  issues: FlowIssue[];
  t: Translate;
  workflows: Array<{ id: string; name: string }>;
  onChange: (node: FlowNodeDoc) => void;
  onRename: (to: string) => void;
  onDelete: () => void;
  onSetStart: () => void;
  /** Open the run form starting at this node. */
  onRunFrom?: () => void;
  runFromDisabledReason?: string;
  onConnect: (port: string, target: string | undefined) => void;
  testing: boolean;
  testResult?: { observation?: { snapshots: number; modelRequests: number }; port?: string; reason?: string; output?: unknown; after?: string; before?: string; durationMs?: number; error?: string };
  onTest?: () => void;
  testDisabledReason?: string;
  renderThumb: (path: string | undefined, label: string) => any;
}

export function NodeInspector(props: NodeInspectorProps): ReactNode {
  const { doc, nodeId, spec, t } = props;
  const node = doc.nodes[nodeId];
  if (node === undefined) return null;
  const ports = portsFor(spec, node.config ?? {});
  const set = (patch: Record<string, any>): void => {
    const config = { ...(node.config ?? {}) };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete config[key];
      else config[key] = value;
    }
    const updated = { ...node, config };
    if (node.type === 'task' && !node.config.labels && config.labels && node.next.next) {
      updated.next = { ...node.next, [Object.keys(config.labels)[0]]: node.next.next };
    }
    if ((node.type === 'task' && config.labels) || (node.type === 'scroll' && config.until !== undefined)) {
      updated.verify = { mode: 'none' };
    } else if ((node.type === 'task' || (['click', 'text'].includes(node.type) && config.target !== undefined)) && node.verify?.mode !== 'vision' && node.verify?.mode !== 'image') {
      updated.verify = { mode: 'vision', prompt: '' };
    }
    props.onChange(pruneEdges(updated, portsFor(spec, config)));
  };
  const others = Object.entries(doc.nodes).filter(([id]) => id !== nodeId);
  return (
    <div className="kf-inspector-body">
      <div className="kf-inspector-head">
        <div>
          <div className="kf-inspector-kind">{spec ? t(spec.label[0], spec.label[1]) : node.type}</div>
          <div className="kf-hint">{spec ? t(spec.description[0], spec.description[1]) : ''}</div>
        </div>
        {doc.start === nodeId
          ? <span className="kf-badge kf-badge-start">{t('起点', 'START')}</span>
          : <button type="button" className="kf-btn kf-btn-ghost" onClick={props.onSetStart}>{t('设为起点', 'Set as start')}</button>}
      </div>
      {props.issues.length > 0 ? (
        <ul className="kf-issue-list">
          {props.issues.map((issue, index) => <li key={index} className={issue.severity}>{issue.message}</li>)}
        </ul>
      ) : null}
      <Section title={t('基本', 'Basics')}>
        <Row label={t('名称', 'Name')}><Text value={node.name} onCommit={name => props.onChange({ ...node, name })} /></Row>
        <Row label="ID" help={t('字母开头，可含数字、- 和 _；被表达式 nodes.<id> 引用。', 'Starts with a letter; letters, digits, - and _. Referenced as nodes.<id>.')}>
          <Text mono value={nodeId} onCommit={to => { if (NAME_PATTERN.test(to) && !Object.hasOwn(doc.nodes, to)) props.onRename(to); }} />
        </Row>
        <Row label={t('说明', 'Description')} wide><Text multiline rows={2} value={node.description ?? ''} onCommit={description => props.onChange({ ...node, ...(description === '' ? { description: undefined } : { description }) })} /></Row>
      </Section>
      <Section title={t('配置', 'Configuration')}>
        {['vision_classify', 'vision_check'].includes(node.type) && <Row label={t('判断方式', 'Decision mode')} help={t('已连接的分支需先断开才能更改判断方式。', 'Disconnect existing branches before switching modes.')}>
          <select className="kf-input kf-select" value={node.type} disabled={Object.keys(node.next ?? {}).some(port => port !== 'error')}
            onChange={event => {
              const type = event.target.value;
              const config = { prompt: node.config.prompt, settleMs: node.config.settleMs };
              props.onChange({ ...node, type, config: type === 'vision_check' ? config : { ...config, share: true, labels: { first: t('第一种状态', 'First state'), second: t('第二种状态', 'Second state') } } });
            }}>
            <option value="vision_classify">{t('多种状态', 'Multiple states')}</option><option value="vision_check">{t('是 / 否', 'Yes / No')}</option>
          </select>
        </Row>}
        {['key', 'shortcut'].includes(node.type) && <Row label={t('按键方式', 'Keyboard mode')}>
          <select className="kf-input kf-select" value={node.type} onChange={event => props.onChange({ ...node, type: event.target.value, config: event.target.value === 'key' ? { key: node.config.keys?.at(-1) ?? 'Enter' } : { keys: [node.config.key ?? 'Enter'] } })}>
            <option value="key">{t('按键', 'Single key')}</option><option value="shortcut">{t('快捷键', 'Shortcut')}</option>
          </select>
        </Row>}
        {spec?.action ? <ActionFields node={node} set={set} t={t} /> : (spec?.fields ?? []).map(field => <ConfigField key={field.key} field={field} node={node} set={set} t={t} workflows={props.workflows} />)}
      </Section>
      {spec?.action && node.type !== 'delay' ? (
        <Section title={t('前置条件与验证', 'Guards')} open={node.type === 'click' || node.verify?.mode !== undefined && node.verify.mode !== 'none' || node.precondition !== undefined}>
          <Row label={t('执行前检查', 'Before acting')} wide><VerifyEditor kind="precondition" value={node.precondition} onChange={precondition => props.onChange({ ...node, ...(precondition === undefined ? { precondition: undefined } : { precondition }) })} t={t} /></Row>
          {!(node.type === 'task' && node.config.labels || node.type === 'scroll' && node.config.until !== undefined) && <Row label={t('执行后验证', 'After acting')} wide><VerifyEditor kind="verify" visualOnly={node.type === 'task' || ['click', 'text'].includes(node.type) && node.config.target !== undefined} value={node.verify} onChange={verify => props.onChange({ ...node, verify: verify ?? { mode: 'none' } })} t={t} /></Row>}
        </Section>
      ) : null}
      {ports.length > 0 ? (
        <Section title={t('连接', 'Connections')} aside={<span className="kf-hint">{t('也可以在画布上拖动连线', 'or drag on the canvas')}</span>}>
          {ports.map(port => (
            <Row key={port.name} label={`${portLabel(port, t)}${port.optional ? '' : ' *'}`}>
              <select className="kf-input kf-select" value={node.next?.[port.name] ?? ''} onChange={event => props.onConnect(port.name, event.target.value === '' ? undefined : event.target.value)}>
                <option value="">{port.optional ? t('— 未连接（运行到这里会暂停）', '— not connected (the run pauses here)') : t('— 未连接', '— not connected')}</option>
                {others.map(([id, other]) => <option key={id} value={id}>{other.name || id} · {id}</option>)}
                <option value={nodeId}>{t('（回到自己）', '(this node)')}</option>
              </select>
            </Row>
          ))}
        </Section>
      ) : null}
      <Section title={t('失败与上限', 'Failures & limits')} open={node.retry.times > 0 || node.maxVisits !== 100}>
        <div className="kf-grid2">
          <Row label={t('失败重试次数', 'Retries')}><NumberInput value={node.retry.times} onCommit={times => props.onChange({ ...node, retry: { ...node.retry, times: Math.max(0, Math.floor(Number(times ?? 0))) } })} /></Row>
          <Row label={t('重试间隔（毫秒）', 'Retry delay (ms)')}><NumberInput value={node.retry.delayMs} onCommit={delayMs => props.onChange({ ...node, retry: { ...node.retry, delayMs: Math.max(0, Number(delayMs ?? 0)) } })} /></Row>
          <Row label={t('最多进入次数', 'Max visits')} help={t('防止回边死循环；超出时走“出错”出口。', 'Stops runaway back edges; exceeding it takes the error port.')}><NumberInput value={node.maxVisits} onCommit={maxVisits => props.onChange({ ...node, maxVisits: Math.max(1, Math.floor(Number(maxVisits ?? 100))) })} /></Row>
        </div>
      </Section>
      {props.onTest !== undefined ? (
        <Section title={t('单独试运行', 'Test this node')}>
          <p className="kf-hint">{spec?.action ? t('会真实向目标机发送键鼠操作。', 'This really sends input to the target.') : t('只读取画面并调用模型，不会操作目标机。', 'Reads the screen and calls the model; sends no input.')}</p>
          <button type="button" className="kf-btn" disabled={props.testing || props.testDisabledReason !== undefined} title={props.testDisabledReason} onClick={props.onTest}>
            {props.testing ? t('试运行中…', 'Testing…') : t('在目标机上试运行', 'Run on the target')}
          </button>
          {props.testResult !== undefined ? (
            <div className={`kf-test-result${props.testResult.error ? ' err' : ''}`}>
              {props.testResult.error ? <div>{props.testResult.error}</div> : (
                <>
                  <div><b>{t('出口', 'Port')}:</b> {props.testResult.port === undefined ? '—' : portLabel({ name: props.testResult.port }, t)}{props.testResult.durationMs === undefined ? '' : ` · ${props.testResult.durationMs} ms`}</div>
                  {props.testResult.observation ? <div className="kf-hint">{t(`截图 ${props.testResult.observation.snapshots} · 视觉请求 ${props.testResult.observation.modelRequests}`, `${props.testResult.observation.snapshots} captures · ${props.testResult.observation.modelRequests} vision requests`)}</div> : null}
                  {props.testResult.reason ? <div className="kf-hint">{props.testResult.reason}</div> : null}
                  {props.testResult.output !== undefined ? <pre className="kf-pre">{JSON.stringify(props.testResult.output, null, 2)}</pre> : null}
                  <div className="kf-thumbs">
                    {props.testResult.before ? props.renderThumb(props.testResult.before, t('执行前', 'before')) : null}
                    {props.testResult.after ? props.renderThumb(props.testResult.after, t('画面', 'screen')) : null}
                  </div>
                </>
              )}
            </div>
          ) : null}
        </Section>
      ) : null}
      {props.onRunFrom !== undefined ? (
        <Section title={t('从中间运行', 'Start here')}>
          <button type="button" className="kf-btn" disabled={props.runFromDisabledReason !== undefined} title={props.runFromDisabledReason} onClick={props.onRunFrom}>
            ▶ {t('从此节点开始运行', 'Run from this node')}
          </button>
        </Section>
      ) : null}
      <div className="kf-inspector-foot">
        <button type="button" className="kf-btn kf-btn-danger" onClick={props.onDelete}>{t('删除节点', 'Delete node')}</button>
      </div>
    </div>
  );
}

function WorkflowModel(props: {
  doc: FlowDoc; t: Translate; models?: AvailableModel[]; defaultModel?: FlowDoc['visionModel'];
  settingsModel?: FlowDoc['visionModel']; onChange: (doc: FlowDoc) => void;
}): ReactNode {
  const { doc, t } = props;
  const models = props.models ?? [];
  const selectedKey = doc.visionModel ? `${doc.visionModel.provider}\u0000${doc.visionModel.model}` : '';
  const byProvider = new Map<string, { label: string; items: AvailableModel[] }>();
  for (const model of models) {
    const group = byProvider.get(model.provider) ?? { label: model.providerName || model.provider, items: [] };
    group.items.push(model);
    byProvider.set(model.provider, group);
  }
  const hasSelected = selectedKey === '' || models.some(model => `${model.provider}\u0000${model.id}` === selectedKey);
  const selected = props.settingsModel ?? props.defaultModel;
  const actual = visionModelName(models, selected);
  const defaultHint = props.settingsModel ? actual : ['DSH', actual].filter(Boolean).join(' · ');
  return (
    <select
      className="kf-input kf-select" style={{width: "100%", minWidth: 0}}
      aria-label={t('执行视觉模型', 'Execution vision model')}
      value={selectedKey}
      onChange={event => {
        const raw = event.target.value;
        if (raw === '') {
          const next = { ...doc };
          delete next.visionModel;
          props.onChange(next);
          return;
        }
        const sep = raw.indexOf('\u0000');
        if (sep > 0) {
          props.onChange({ ...doc, visionModel: { provider: raw.slice(0, sep), model: raw.slice(sep + 1) } });
        }
      }}
    >
      <option value="">{t('跟随设置', 'Use settings')} · {defaultHint}</option>
      {!hasSelected && doc.visionModel ? (
        <option value={selectedKey}>{`${doc.visionModel.provider}/${doc.visionModel.model}`}</option>
      ) : null}
      {[...byProvider.entries()].map(([provider, group]) => (
        <optgroup key={provider} label={group.label}>
          {group.items.map(model => (
            <option key={`${model.provider}:${model.id}`} value={`${model.provider}\u0000${model.id}`} disabled={model.supportsImage === false}>
              {model.supportsImage ? `👁 ${model.name}` : `${model.name} (${model.supportsImage === false ? t('仅文本', 'text only') : t('视觉能力未知', 'vision unknown')})`}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/** Document settings shown when no node is selected. */
export function DocumentInspector(props: {
  doc: FlowDoc;
  issues: FlowIssue[];
  models?: AvailableModel[];
  defaultModel?: { provider: string; model: string };
  settingsModel?: FlowDoc['visionModel'];
  t: Translate;
  onChange: (doc: FlowDoc) => void;
  onSelectNode: (id: string) => void;
}): ReactNode {
  const { doc, t } = props;
  const setInputs = (inputs: Record<string, FlowInputSpec>): void => props.onChange({ ...doc, inputs });
  const docIssues = props.issues;
  return (
    <div className="kf-inspector-body">
      <div className="kf-inspector-head">
        <div>
          <div className="kf-inspector-kind">{t('工作流设置', 'Workflow settings')}</div>
          <div className="kf-hint">{t('选中节点可编辑节点；这里是整份工作流的设置。', 'Select a node to edit it; these settings apply to the whole workflow.')}</div>
        </div>
      </div>
      {docIssues.length > 0 ? (
        <Section title={t(`问题（${docIssues.length}）`, `Issues (${docIssues.length})`)}>
          <ul className="kf-issue-list">
            {docIssues.map((issue, index) => (
              <li key={index} className={issue.severity}>
                {issue.nodeId ? <button type="button" className="kf-link" onClick={() => props.onSelectNode(issue.nodeId as string)}>{issue.nodeId}</button> : null}
                {' '}{issue.message}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      <Section title={t('基本', 'Basics')}>
        <Row label={t('名称', 'Name')}><Text value={doc.name} onCommit={name => props.onChange({ ...doc, name })} /></Row>
        <Row label={t('说明', 'Description')} wide><Text multiline rows={3} value={doc.description ?? ''} onCommit={description => props.onChange({ ...doc, ...(description === '' ? { description: undefined } : { description }) })} /></Row>
      </Section>
      <Section title={t('执行视觉模型', 'Execution vision model')}>
        <Row
          label={t('视觉判断 / 分类 / 定位模型', 'Model for vision nodes & checks')}
          help={t('只影响本工作流执行与单节点试运行，不改变 DSH 对话默认模型。', 'Applies only when running or testing this workflow; leaves DSH chat default unchanged.')}
          wide
        >
          <WorkflowModel {...props} />
        </Row>
      </Section>
      <Section title={t('运行输入', 'Run inputs')} open={Object.keys(doc.inputs ?? {}).length > 0} aside={<span className="kf-hint">{'{{inputs.name}}'}</span>}>
        <MapEditor
          keyIsPort
          t={t}
          value={doc.inputs ?? {}}
          onChange={inputs => setInputs(inputs as Record<string, FlowInputSpec>)}
          makeValue={() => ({ type: 'string', required: true })}
          renderValue={(spec: FlowInputSpec, update) => {
            const setDefault = (value: unknown): void => {
              const next: FlowInputSpec = { ...spec };
              if (value === undefined || value === null || value === '') delete next.default;
              else next.default = value;
              update(next);
            };
            const setType = (type: FlowInputSpec['type']): void => {
              const next: FlowInputSpec = { ...spec, type };
              if (type === 'secret') delete next.default;
              else if (next.default !== undefined) {
                if (type === 'number') {
                  const number = Number(next.default);
                  if (Number.isFinite(number)) next.default = number;
                  else delete next.default;
                } else if (type === 'boolean') {
                  if (typeof next.default !== 'boolean') delete next.default;
                } else {
                  next.default = String(next.default);
                }
              }
              update(next);
            };
            return (
              <>
                <div className="kf-inline">
                  <select className="kf-input kf-select" value={spec.type} onChange={event => setType(event.target.value as FlowInputSpec['type'])}>
                    <option value="string">{t('文本', 'text')}</option>
                    <option value="secret">{t('密码（不落盘）', 'secret (never stored)')}</option>
                    <option value="number">{t('数字', 'number')}</option>
                    <option value="boolean">{t('是/否', 'boolean')}</option>
                  </select>
                  <label className="kf-check"><input type="checkbox" checked={spec.required !== false} onChange={event => update({ ...spec, required: event.target.checked })} />{t('必填', 'required')}</label>
                </div>
                {spec.type === 'secret' ? (
                  <div className="kf-hint">{t('密码类输入不设预设值，执行时填写。', 'Secrets have no stored default; enter at run time.')}</div>
                ) : (
                  <div className="kf-inline">
                    {spec.type === 'boolean' ? (
                      <select
                        className="kf-input kf-select"
                        aria-label={t('预设值', 'Default value')}
                        value={spec.default === undefined ? '' : String(spec.default)}
                        onChange={event => setDefault(event.target.value === '' ? undefined : event.target.value === 'true')}
                      >
                        <option value="">{t('无预设值', 'No default')}</option>
                        <option value="true">{t('是', 'true')}</option>
                        <option value="false">{t('否', 'false')}</option>
                      </select>
                    ) : spec.type === 'number' ? (
                      <NumberInput
                        ariaLabel={t('预设值', 'Default value')}
                        value={spec.default === undefined ? undefined : Number(spec.default)}
                        onCommit={value => setDefault(value)}
                      />
                    ) : (
                      <Text
                        ariaLabel={t('预设值', 'Default value')}
                        placeholder={t('预设值（可选）', 'Default value (optional)')}
                        value={spec.default === undefined ? '' : String(spec.default)}
                        onCommit={value => setDefault(value)}
                      />
                    )}
                  </div>
                )}
              </>
            );
          }}
        />
      </Section>
      <Section title={t('初始变量', 'Variables')} open={Object.keys(doc.vars ?? {}).length > 0} aside={<span className="kf-hint">{'{{vars.name}}'}</span>}>
        <JsonEditor value={doc.vars ?? {}} rows={4} t={t} onChange={vars => props.onChange({ ...doc, vars: vars ?? {} })} />
      </Section>
      <Section title={t('BIOS 前奏', 'BIOS prelude')} open={doc.bios !== undefined}>
        <label className="kf-check">
          <input type="checkbox" checked={doc.bios !== undefined} onChange={event => props.onChange(event.target.checked
            ? { ...doc, bios: { hotkey: 'F2', intervalMs: 1200, timeoutSec: 180, requireConfirm: false, settleSec: 2 } }
            : { ...doc, bios: undefined })} />
          {t('开机前持续按热键，等到有画面后再开始', 'Tap a hotkey before power-on and start once video appears')}
        </label>
        {doc.bios !== undefined ? (
          <div className="kf-grid2">
            <Row label={t('热键', 'Hotkey')}><Text mono value={doc.bios.hotkey} onCommit={hotkey => props.onChange({ ...doc, bios: { ...doc.bios!, hotkey } })} /></Row>
            <Row label={t('间隔（毫秒）', 'Interval (ms)')}><NumberInput value={doc.bios.intervalMs} onCommit={intervalMs => props.onChange({ ...doc, bios: { ...doc.bios!, intervalMs: Number(intervalMs ?? 1200) } })} /></Row>
            <Row label={t('等待开机（秒）', 'Wait for power (s)')}><NumberInput value={doc.bios.timeoutSec} onCommit={timeoutSec => props.onChange({ ...doc, bios: { ...doc.bios!, timeoutSec: Number(timeoutSec ?? 180) } })} /></Row>
            <label className="kf-check"><input type="checkbox" checked={doc.bios.requireConfirm} onChange={event => props.onChange({ ...doc, bios: { ...doc.bios!, requireConfirm: event.target.checked } })} />{t('进入后人工确认', 'Confirm manually')}</label>
          </div>
        ) : null}
      </Section>
      <Section title={t('安全上限', 'Limits')} open={false}>
        <div className="kf-grid2">
          <Row label={t('节点访问总数', 'Node visits')}><NumberInput value={doc.limits.maxNodeVisits} onCommit={value => props.onChange({ ...doc, limits: { ...doc.limits, maxNodeVisits: Number(value ?? 1000) } })} /></Row>
          <Row label={t('视觉调用次数', 'Vision calls')}><NumberInput value={doc.limits.maxVisionCalls} onCommit={value => props.onChange({ ...doc, limits: { ...doc.limits, maxVisionCalls: Number(value ?? 400) } })} /></Row>
          <Row label={t('总时长（秒）', 'Timeout (s)')}><NumberInput value={doc.limits.timeoutSec} onCommit={value => props.onChange({ ...doc, limits: { ...doc.limits, timeoutSec: Number(value ?? 7200) } })} /></Row>
          <Row label={t('动作前稳定等待（毫秒）', 'Settle before action (ms)')}><NumberInput value={doc.limits.actionSettleMs ?? 2000} onCommit={value => props.onChange({ ...doc, limits: { ...doc.limits, actionSettleMs: Number(value ?? 2000) } })} /></Row>
        </div>
        <label className="kf-check"><input type="checkbox" checked={doc.limits.smartWait === true} onChange={event => props.onChange({ ...doc, limits: { ...doc.limits, smartWait: event.target.checked } })} />{t('智能等待 · 画面稳定后再进行视觉轮询', 'Smart wait · sample locally before vision polls')}</label>
        <label className="kf-check"><input type="checkbox" checked={doc.limits.autoRecover !== false} onChange={event => props.onChange({ ...doc, limits: { ...doc.limits, autoRecover: event.target.checked } })} />{t('校验不符时自动判断并恢复', 'Diagnose and recover when a check fails')}</label>
      </Section>
    </div>
  );
}
