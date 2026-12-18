/** Workflow-level settings shown when no step is selected. */
import type { ReactNode } from 'react';
import { JsonEditor, MapEditor, NumberInput, Row, Section, Text } from './inspector-fields';
import { renameInput, visionModelName } from './model';
import type { AvailableModel, FlowDoc, FlowInputSpec, FlowIssue, Translate } from './types';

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
  const docIssues = props.issues;
  return (
    <div className="kf-inspector-body">
      <div className="kf-inspector-head">
        <div>
          <div className="kf-inspector-kind">{t('工作流设置', 'Workflow settings')}</div>
          <div className="kf-hint">{t('选中步骤可编辑其属性；这里是整份工作流的设置。', 'Select a step to edit it; these settings apply to the whole workflow.')}</div>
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
      <Section title={t('运行输入', 'Run inputs')} open={Object.keys(doc.inputs ?? {}).length > 0} aside={<span className="kf-hint">{'{{inputs.name}}'}</span>}>
        <MapEditor
          keyIsPort
          t={t}
          value={doc.inputs ?? {}}
          onChange={inputs => {
            const next = inputs as Record<string, FlowInputSpec>;
            const before = Object.keys(doc.inputs ?? {});
            const after = Object.keys(next);
            const removed = before.filter(key => !Object.hasOwn(next, key));
            const added = after.filter(key => !Object.hasOwn(doc.inputs ?? {}, key));
            props.onChange(removed.length === 1 && added.length === 1
              ? renameInput(doc, removed[0], added[0]) : { ...doc, inputs: next });
          }}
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
      <Section title={t('执行视觉模型', 'Execution vision model')} open={false}>
        <Row
          label={t('视觉判断 / 分类 / 定位模型', 'Model for vision nodes & checks')}
          help={t('只影响本工作流执行与单节点试运行，不改变 DSH 对话默认模型。', 'Applies only when running or testing this workflow; leaves DSH chat default unchanged.')}
          wide
        >
          <WorkflowModel {...props} />
        </Row>
      </Section>
      <Section title={t('初始变量', 'Variables')} open={false} aside={<span className="kf-hint">{'{{vars.name}}'}</span>}>
        <JsonEditor value={doc.vars ?? {}} rows={4} t={t} onChange={vars => props.onChange({ ...doc, vars: vars ?? {} })} />
      </Section>
      <Section title={t('BIOS 前奏', 'BIOS prelude')} open={false}>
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
      </Section>
    </div>
  );
}
