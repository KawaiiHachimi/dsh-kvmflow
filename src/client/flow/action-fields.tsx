/** Fields and editors for action nodes, verification and catalog-driven config. */
import type { ReactNode } from 'react';
import { ConditionEditor, JsonEditor, ListEditor, MapEditor, NumberInput, Row, Section, Text } from './inspector-fields';
import type { FieldSpec, FlowNodeDoc, Translate, VerifySpec } from './types';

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

export function ActionFields(props: { nested?: boolean; node: FlowNodeDoc; set: (patch: Record<string, any>) => void; t: Translate }): ReactNode {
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

export function VerifyEditor(props: { value: VerifySpec | undefined; onChange: (value: VerifySpec | undefined) => void; t: Translate; kind: 'verify' | 'precondition'; visualOnly?: boolean }): ReactNode {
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

export function ConfigField(props: { field: FieldSpec; node: FlowNodeDoc; set: (patch: Record<string, any>) => void; t: Translate; workflows: Array<{ id: string; name: string }> }): ReactNode {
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
