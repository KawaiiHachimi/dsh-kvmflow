/**
 * Node inspector: edits the selected node through the shared document.
 * Every control writes a whole new node through `onChange`, so undo and
 * autosave see one coherent change per edit.
 */
import type { ReactNode } from 'react';
import { ActionFields, ConfigField, VerifyEditor } from './action-fields';
import { portLabel } from './canvas';
import { NAME_PATTERN, NumberInput, Row, Section, Text } from './inspector-fields';
import { portsFor, pruneEdges } from './model';
import type { FlowDoc, FlowIssue, FlowNodeDoc, NodeTypeSpec, Translate } from './types';

export { DocumentInspector } from './document-inspector';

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
  const hasGuards = node.precondition !== undefined || node.verify?.mode !== undefined && node.verify.mode !== 'none';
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
        <Section title={t('前置条件与验证', 'Guards')} open={node.type === 'click' || hasGuards}>
          <Row label={t('执行前检查', 'Before acting')} wide><VerifyEditor kind="precondition" value={node.precondition} onChange={precondition => props.onChange({ ...node, ...(precondition === undefined ? { precondition: undefined } : { precondition }) })} t={t} /></Row>
          {!(node.type === 'task' && node.config.labels || node.type === 'scroll' && node.config.until !== undefined) && <Row label={t('执行后验证', 'After acting')} wide><VerifyEditor kind="verify" visualOnly={node.type === 'task' || ['click', 'text'].includes(node.type) && node.config.target !== undefined} value={node.verify} onChange={verify => props.onChange({ ...node, verify: verify ?? { mode: 'none' } })} t={t} /></Row>}
        </Section>
      ) : null}
      {ports.length > 0 ? (
        <Section title={t('连接', 'Connections')} open={false} aside={<span className="kf-hint">{t('也可以在画布上拖动连线', 'or drag on the canvas')}</span>}>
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
      <Section title={t('标识、重试与上限', 'Identifier, retries and limits')} open={node.retry.times > 0 || node.maxVisits !== 100}>
        <Row label="ID" help={t('字母开头，可含数字、- 和 _；被表达式 nodes.<id> 引用。', 'Starts with a letter; letters, digits, - and _. Referenced as nodes.<id>.')}>
          <Text mono value={nodeId} onCommit={to => {
            if (to === nodeId) return;
            if (!NAME_PATTERN.test(to) || Object.hasOwn(doc.nodes,to)) return false;
            props.onRename(to);
          }} />
        </Row>
        <div className="kf-grid2">
          <Row label={t('失败重试次数', 'Retries')}><NumberInput value={node.retry.times} onCommit={times => props.onChange({ ...node, retry: { ...node.retry, times: Math.max(0, Math.floor(Number(times ?? 0))) } })} /></Row>
          <Row label={t('重试间隔（毫秒）', 'Retry delay (ms)')}><NumberInput value={node.retry.delayMs} onCommit={delayMs => props.onChange({ ...node, retry: { ...node.retry, delayMs: Math.max(0, Number(delayMs ?? 0)) } })} /></Row>
          <Row label={t('最多进入次数', 'Max visits')} help={t('防止回边死循环；超出时走“出错”出口。', 'Stops runaway back edges; exceeding it takes the error port.')}><NumberInput value={node.maxVisits} onCommit={maxVisits => props.onChange({ ...node, maxVisits: Math.max(1, Math.floor(Number(maxVisits ?? 100))) })} /></Row>
        </div>
      </Section>
      {props.onTest !== undefined ? (
        <Section title={t('单独试运行', 'Test this node')} open={false}>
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
        <Section title={t('从中间运行', 'Start here')} open={false}>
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
