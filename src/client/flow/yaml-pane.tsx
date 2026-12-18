/** YAML view opened from the "More" menu. */
import type { ReactNode } from 'react';
import type { SaveState, Translate } from './types';

export function YamlPane(props: {
  value: string;
  readOnly: boolean;
  dirty: boolean;
  saveState: SaveState;
  saveError: string;
  t: Translate;
  onChange: (value: string) => void;
  onApply: () => void;
  onDiscard: () => void;
  onClose: () => void;
}): ReactNode {
  const { t } = props;
  return (
    <div className="kf-yaml">
      <span className="kf-hint">
        {props.readOnly
          ? t('固定版本只读。', 'The fixed version is read-only.')
          : props.dirty
            ? t('YAML 有未应用的修改；应用前不会影响当前步骤与画布。', 'YAML has unapplied changes; steps and canvas stay untouched until you apply.')
            : t('这里显示已保存的图；画布修改保存后会同步到这里。', 'Shows the saved graph; canvas edits appear here after saving.')}
      </span>
      <textarea
        className="kf-input kf-textarea kf-mono kf-yaml-text"
        spellCheck={false}
        readOnly={props.readOnly}
        value={props.value}
        onChange={event => props.onChange(event.target.value)}
        aria-label="YAML"
      />
      <div className="kf-yaml-actions">
        <span className="kf-hint">{props.readOnly
          ? t('可以复制内容或从“更多”导出。', 'Copy the text or export it from “More”.')
          : props.dirty ? t('应用后会校验并刷新步骤与画布。', 'Applying validates the YAML and refreshes steps and canvas.') : t('修改 YAML 后记得点击“应用 YAML”。', 'After editing YAML, press “Apply YAML” to keep the changes.')}</span>
        <button type="button" className="kf-btn" disabled={props.dirty} title={props.dirty ? t('请先应用或放弃 YAML 修改', 'Apply or discard the YAML changes first') : undefined} onClick={props.onClose}>{t('返回', 'Back')}</button>
        {props.readOnly ? null : <>
          <button type="button" className="kf-btn" disabled={!props.dirty} onClick={props.onDiscard}>{t('放弃修改', 'Discard')}</button>
          <button type="button" className="kf-btn kf-btn-primary" disabled={!props.dirty} onClick={props.onApply}>{t('应用 YAML', 'Apply YAML')}</button>
        </>}
      </div>
      {props.saveState === 'invalid' || props.saveState === 'error'
        ? props.saveError !== '' ? <div className="kf-banner err">{props.saveError}</div> : null
        : null}
    </div>
  );
}
