/** The run form: three mutually exclusive modes plus safe input prefilling. */
import { useId, type ReactNode } from 'react';
import type { FlowDoc, FlowInputSpec, FlowNodeDoc, FlowView, RunMode, Translate } from './types';

/**
 * A secret is only ever taken from what the user typed in this form. Prefills
 * (from run.lastInputs or a rerun) are ignored for secret fields, even when an
 * older stored record still carries a value.
 */
export function runInputValue(name: string, spec: FlowInputSpec, entered: Record<string, string>, prefilled: Record<string, string>): string {
  if (entered[name] !== undefined) return entered[name];
  if (spec.type !== 'secret' && prefilled[name] !== undefined) return prefilled[name];
  if (spec.type === 'secret' || spec.default === undefined || spec.default === null) return '';
  return String(spec.default);
}

export interface RunFormProps {
  doc: FlowDoc;
  t: Translate;
  fixed?: FlowView['fixed'];
  runModel?: string;
  allowAutoHot: boolean;
  repairModel: string;
  mode: RunMode;
  onModeChange: (mode: RunMode) => void;
  expected: string;
  onExpectedChange: (value: string) => void;
  startNode: string;
  onStartNodeChange: (value: string) => void;
  entered: Record<string, string>;
  prefills: Record<string, string>;
  onInputChange: (name: string, value: string) => void;
  missingInputs: string[];
  runDisabledReason?: string;
  errorCount: number;
  yamlDirty: boolean;
  onCancel: () => void;
  onStart: () => void;
}

export function RunForm(props: RunFormProps): ReactNode {
  const { doc, t, fixed } = props;
  const groupName = useId();
  const strict = fixed !== undefined || props.mode === 'strict';
  const mode = fixed !== undefined ? 'strict' : props.mode;
  const startGroups: Array<{ title: string; items: Array<[string, FlowNodeDoc]> }> = [];
  for (const [id, node] of Object.entries(doc.nodes)) {
    const match = /^\[([^\]]+)\]/.exec(node.name ?? '');
    const title = match === null ? t('其他', 'Other') : `[${match[1]}]`;
    let group = startGroups.find(entry => entry.title === title);
    if (group === undefined) {
      group = { title, items: [] };
      startGroups.push(group);
    }
    group.items.push([id, node]);
  }
  const hintId = useId();
  const blocked = props.runDisabledReason ?? (
    props.yamlDirty ? t('请先应用或放弃 YAML 修改。','Apply or discard YAML changes first.') :
    props.errorCount ? t('请先修正工作流错误。','Fix the workflow errors first.') :
    mode === 'assist' && !props.allowAutoHot ? t('此工作流不支持辅助调试。','Assisted debugging is unavailable for this workflow.') :
    mode === 'strict' && !fixed && !props.expected.trim() ? t('请填写最终画面条件。','Enter the expected final screen.') :
    props.missingInputs.length ? t(`请填写必填输入：${props.missingInputs.join('、')}`, `Fill required inputs: ${props.missingInputs.join(', ')}`) : undefined);
  return (
    <div className="kf-run-form">
      <div className="kf-run-form-title">{t('运行设置', 'Run settings')}</div>
      <div className="kf-hint">{t('视觉模型', 'Vision model')} · {props.runModel ?? t('DSH 默认模型', 'DSH default model')}</div>
      {fixed !== undefined ? (
        <>
          <div className="kf-hint">{t('固定路线 · 最终核验', 'Fixed route · final check')} · {fixed.expected}</div>
          <div className="kf-hint">{t('固定版本只读：从默认入口严格按批准路线执行，不自动应用 AI 修改。', 'Fixed version is read-only: strict approved route from the default entry, never applies AI changes automatically.')}</div>
        </>
      ) : (
        <>
          <div className="kf-run-modes" role="radiogroup" aria-label={t('执行模式', 'Run mode')}>
            <label className={`kf-run-mode${mode === 'normal' ? ' on' : ''}`}>
              <input type="radio" name={groupName} value="normal" checked={mode === 'normal'} onChange={() => props.onModeChange('normal')} />
              <span className="kf-run-mode-name">{t('正常', 'Normal')}</span>
              <span className="kf-run-mode-hint">{t('执行已保存路线，不自动应用 AI 修改。', 'Runs the saved route; never applies AI changes automatically.')}</span>
            </label>
            <label className={`kf-run-mode${mode === 'assist' ? ' on' : ''}${props.allowAutoHot ? '' : ' disabled'}`} title={props.allowAutoHot ? undefined : t('含密码输入或子流程的工作流不支持 AI 热修复。', 'Workflows with secret inputs or subflows cannot use AI hot repair.')}>
              <input type="radio" name={groupName} value="assist" checked={mode === 'assist'} disabled={!props.allowAutoHot} onChange={() => props.onModeChange('assist')} />
              <span className="kf-run-mode-name">{t('辅助调试', 'Assist debug')}</span>
              <span className="kf-run-mode-hint">{props.allowAutoHot
                ? t('允许 AI 热修复并继续；应用修改后转为调试，仅本次有效。', 'Lets AI hot-repair and continue; applying switches to debug, this run only.')
                : t('含密码输入或子流程时不可用。', 'Unavailable with secret inputs or subflows.')}</span>
            </label>
            <label className={`kf-run-mode${mode === 'strict' ? ' on' : ''}`}>
              <input type="radio" name={groupName} value="strict" checked={mode === 'strict'} onChange={() => props.onModeChange('strict')} />
              <span className="kf-run-mode-name">{t('严格试跑', 'Strict trial')}</span>
              <span className="kf-run-mode-hint">{t('从默认入口执行固定路线并核验最终画面；禁止自动改图、自动应用和起始节点切换。', 'Runs the approved route from the default entry and checks the final screen; no auto AI changes or start-node switching.')}</span>
            </label>
          </div>
          {mode === 'assist' && props.allowAutoHot ? (
            <div className="kf-hint">
              {t('修复模型', 'Repair model')} · {props.repairModel}
              {' · '}
              {t('遇阻时视觉模型会查看当前画面，可纠正定位、核验导航结果，按需最大化当前窗口或展开导航；应用后转为调试，其他新路线需确认。', 'When blocked the vision model sees the current screen and may refine targeting or navigation checks, maximize the active window or expand navigation; applying switches to debug, other routes need approval.')}
            </div>
          ) : null}
          {mode === 'strict' ? (
            <>
              <input
                className="kf-input"
                aria-label={t('最终画面条件', 'Final screen condition')}
                placeholder={t('最终画面必须满足什么？可用 {{inputs.name}} 引用非敏感输入', 'Required final screen state. Use {{inputs.name}} for non-secret inputs.')}
                value={props.expected}
                onChange={event => props.onExpectedChange(event.target.value)}
              />
              <span className="kf-hint">{t('会从默认起点实际操作设备，结束时另行截图核验；不允许 AI 自动应用修改或切换起始节点。', 'Controls the device from the default entry and checks a fresh final screenshot; AI changes and start-node switching are disabled.')}</span>
            </>
          ) : null}
        </>
      )}
      <div className="kf-run-form-grid">
        <label className="kf-field">
          <span className="kf-field-label">{t('起始节点', 'Start node')}</span>
          <select className="kf-input kf-select" disabled={strict} value={strict ? '' : props.startNode} onChange={event => props.onStartNodeChange(event.target.value)}>
            <option value="">{t('默认起点', 'Default start')} · {doc.start}</option>
            {startGroups.map(group => (
              <optgroup key={group.title} label={group.title}>
                {group.items.map(([id, node]) => (
                  <option key={id} value={id}>{node.name || id} · {id}</option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        {Object.entries(doc.inputs).map(([name, spec]) => {
          const value = runInputValue(name, spec, props.entered, props.prefills);
          return (
            <label key={name} className="kf-field">
                <span className="kf-field-label">{spec.description || name}{spec.required ? ' *' : ''}</span>
              {spec.type === 'boolean' ? (
                <select className="kf-input kf-select" value={value} onChange={event => props.onInputChange(name, event.target.value)}>
                  <option value="">{t('请选择', 'Choose a value')}</option>
                  <option value="true">true</option>
                  <option value="false">false</option>
                </select>
              ) : (
                <input
                  className={`kf-input${spec.required && value.trim() === '' ? ' kf-missing' : ''}`}
                  type={spec.type === 'secret' ? 'password' : spec.type === 'number' ? 'number' : 'text'}
                  autoComplete={spec.type === 'secret' ? 'new-password' : 'off'}
                  value={value}
                  onChange={event => props.onInputChange(name, event.target.value)}
                />
              )}
            </label>
          );
        })}
      </div>
      <div className="kf-run-form-actions">
        <span id={hintId} role="status" className="kf-hint">{blocked ?? (Object.values(doc.inputs).some(spec=>spec.type==='secret') ? t('私密输入仅本次使用，不会回填。','Private inputs are not reused.') : t('将实际操作所选设备。','This will control the selected device.'))}</span>
        <button type="button" className="kf-btn" onClick={props.onCancel}>{t('取消', 'Cancel')}</button>
        <button type="button" className="kf-btn kf-btn-primary" aria-describedby={hintId} disabled={blocked!==undefined} onClick={props.onStart}>{t('开始执行', 'Start run')}</button>
      </div>
    </div>
  );
}
