/** The canvas and its YAML source edit the same document. */
import type { ReactNode } from 'react';
import { Icon } from './icons';
import type { FlowDoc, FlowEditorProps, FlowView, RunRecordLike, SaveState, Translate } from './types';

export interface EditorToolbarProps {
  leading?: any;
  doc: FlowDoc;
  t: Translate;
  fixed?: FlowView['fixed'];
  saveState: SaveState;
  saveError: string;
  errorCount: number;
  warningCount: number;
  running: boolean;
  run?: RunRecordLike;
  yamlOpen: boolean;
  onCanvas: () => void;
  hotEdit?: FlowEditorProps['hotEdit'];
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onAutoLayout: () => void;
  onExport: () => void;
  onAskAi: () => void;
  onOpenYaml: () => void;
  yamlDirty: boolean;
  onRun: () => void;
  runDisabledReason?: string;
  onFork?: () => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onHotSave: () => void;
  hotSaveDisabled: boolean;
}

export function EditorToolbar(props: EditorToolbarProps): ReactNode {
  const { doc, t, fixed } = props;
  const stateLabel: Record<SaveState, string> = {
    saved: t('已保存', 'Saved'),
    dirty: t('未保存', 'Unsaved'),
    saving: t('保存中…', 'Saving…'),
    invalid: t('有错误，未保存', 'Not saved: errors'),
    error: t('保存失败', 'Save failed'),
  };
  const shownState: SaveState = props.yamlDirty && props.saveState === 'saved' ? 'dirty' : props.saveState;
  const runDisabled = props.runDisabledReason !== undefined || props.errorCount > 0 || props.yamlDirty;
  const runTitle = props.runDisabledReason ?? (props.yamlDirty
    ? t('请先应用或放弃 YAML 修改', 'Apply or discard the YAML changes first')
    : props.errorCount > 0 ? t('先修正错误', 'Fix the errors first') : undefined);
  return (
    <div className="kf-toolbar">
      <div className="kf-toolbar-title">
        {props.leading === undefined ? null : props.leading}
        <span className="kf-doc-name" title={doc.id}>{doc.name}</span>
        <span className={`kf-save kf-save-${shownState}`} title={props.saveError || undefined}>{fixed ? t('固定版本 · 只读', 'Fixed · read only') : stateLabel[shownState]}</span>
        {props.errorCount > 0 ? <span className="kf-chip err">{t(`${props.errorCount} 个错误`, `${props.errorCount} error${props.errorCount > 1 ? 's' : ''}`)}</span> : null}
        {props.warningCount > 0 ? <span className="kf-chip warn">{t(`${props.warningCount} 个提醒`, `${props.warningCount} warning${props.warningCount > 1 ? 's' : ''}`)}</span> : null}
        {props.running ? <span className="kf-chip run">{t('执行中', 'Running')} · {props.run?.phase}{props.run?.observation?.pendingSince ? ' · ' + t('等待视觉模型', 'Waiting for vision') + ' ' + Math.max(0, Math.floor((Date.now() - props.run.observation.pendingSince) / 1000)) + 's' : ''}</span> : null}
      </div>
      <div className="kf-toolbar-actions">
        <div className="kf-seg" role="tablist" aria-label={t('视图', 'View')}>
          <button type="button" role="tab" aria-selected={!props.yamlOpen} className={!props.yamlOpen ? 'on' : ''} onClick={props.onCanvas}>{t('画布', 'Canvas')}</button>
          <button type="button" role="tab" aria-selected={props.yamlOpen} className={props.yamlOpen ? 'on' : ''} onClick={props.onOpenYaml}>YAML</button>
        </div>
        {fixed || props.yamlOpen ? null : (
          <>
            <button type="button" className="kf-btn kf-btn-icon" onClick={props.onUndo} disabled={!props.canUndo} title={t('撤销', 'Undo')} aria-label={t('撤销', 'Undo')}><Icon name="undo" /></button>
            <button type="button" className="kf-btn kf-btn-icon" onClick={props.onRedo} disabled={!props.canRedo} title={t('重做', 'Redo')} aria-label={t('重做', 'Redo')}><Icon name="redo" /></button>
            <button type="button" className="kf-btn" onClick={props.onAutoLayout}><Icon name="tune" />{t('自动排版', 'Auto layout')}</button>
          </>
        )}
        <button type="button" className="kf-btn" onClick={props.onExport} title={t('导出 YAML','Export YAML')}><Icon name="upload" />{t('导出','Export')}</button>
        {!fixed && <button type="button" className="kf-btn" disabled={props.yamlDirty} onClick={props.onAskAi}><Icon name="sparkles" />{t('AI 编辑','Edit with AI')}</button>}
        {fixed && props.onFork !== undefined ? <button type="button" className="kf-btn" onClick={props.onFork}>{t('复制为草稿', 'Copy to draft')}</button> : null}
        {props.hotEdit ? (
          <button type="button" className="kf-btn kf-btn-primary" disabled={props.hotSaveDisabled} onClick={props.onHotSave}>
            {t('保存并返回暂停点', 'Save and return to pause')}
          </button>
        ) : (
          <button type="button" className="kf-btn kf-btn-primary" onClick={props.onRun} disabled={runDisabled} title={runTitle}>
            <Icon name="play" />{t('执行', 'Run')}
          </button>
        )}
        {fixed || props.yamlOpen ? null : (
          <button type="button" className="kf-btn kf-btn-icon" aria-pressed={props.inspectorOpen} onClick={props.onToggleInspector} title={t('显示/隐藏属性面板', 'Toggle the inspector')} aria-label={t('属性面板', 'Inspector')}>
            <Icon name="panel" />
          </button>
        )}
      </div>
    </div>
  );
}
