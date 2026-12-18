/** Editor toolbar: view switch, run action, save state and the "More" menu. */
import { useEffect, useState, type ReactNode } from 'react';
import { Icon, type IconName } from './icons';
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
  view: 'steps' | 'canvas';
  onView: (view: 'steps' | 'canvas') => void;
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
  const [moreOpen, setMoreOpen] = useState(false);
  useEffect(() => {
    if (!moreOpen) return undefined;
    const close = (): void => setMoreOpen(false);
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, [moreOpen]);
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
  const menuItem = (label: string, icon: IconName, action: () => void, key: string): ReactNode => {
    return (
      <button
        key={key}
        type="button"
        role="menuitem"
        className="kf-menu-item"
        onClick={() => { setMoreOpen(false); action(); }}
      >
        <Icon name={icon} size={13} />{label}
      </button>
    );
  };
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
          <button type="button" role="tab" aria-selected={props.view === 'steps'} className={props.view === 'steps' ? 'on' : ''} onClick={() => props.onView('steps')}>{t('步骤', 'Steps')}</button>
          <button type="button" role="tab" aria-selected={props.view === 'canvas'} className={props.view === 'canvas' ? 'on' : ''} onClick={() => props.onView('canvas')}>{t('画布', 'Canvas')}</button>
        </div>
        {fixed ? null : (
          <>
            <button type="button" className="kf-btn kf-btn-icon" onClick={props.onUndo} disabled={!props.canUndo} title={t('撤销（⌘Z）', 'Undo (⌘Z)')} aria-label={t('撤销', 'Undo')}><Icon name="undo" /></button>
            <button type="button" className="kf-btn kf-btn-icon" onClick={props.onRedo} disabled={!props.canRedo} title={t('重做（⇧⌘Z）', 'Redo (⇧⌘Z)')} aria-label={t('重做', 'Redo')}><Icon name="redo" /></button>
          </>
        )}
        <div className="kf-more">
          <button type="button" className="kf-btn" aria-haspopup="menu" aria-expanded={moreOpen} onClick={() => setMoreOpen(open => !open)}>
            {t('更多', 'More')} ▾
          </button>
          {moreOpen ? (
            <div className="kf-menu" role="menu" aria-label={t('更多操作', 'More actions')}>
              {menuItem(fixed ? t('查看 YAML', 'View YAML') : t('编辑 YAML', 'Edit YAML'), 'workflow', props.onOpenYaml, 'yaml')}
              {fixed ? null : menuItem(t('AI 编辑', 'Edit with AI'), 'sparkles', props.onAskAi, 'ai')}
              {menuItem(t('导出 YAML', 'Export YAML'), 'upload', props.onExport, 'export')}
              {fixed ? null : menuItem(t('自动排版', 'Auto layout'), 'tune', props.onAutoLayout, 'layout')}
            </div>
          ) : null}
        </div>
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
        {fixed ? null : (
          <button type="button" className="kf-btn kf-btn-icon" aria-pressed={props.inspectorOpen} onClick={props.onToggleInspector} title={t('显示/隐藏属性面板', 'Toggle the inspector')} aria-label={t('属性面板', 'Inspector')}>
            <Icon name="panel" />
          </button>
        )}
      </div>
    </div>
  );
}
