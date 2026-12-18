/** The node palette beside the step view and the canvas. */
import { useMemo, type ReactNode } from 'react';
import { DRAG_MIME } from './canvas';
import { Icon } from './icons';
import type { NodeTypeSpec, Translate } from './types';

const PALETTE = [
  { name: ['常用', 'Essentials'], types: ['task', 'vision_classify', 'click', 'text', 'key', 'vision_extract'] },
  { name: ['流程', 'Flow'], types: ['if', 'switch', 'wait_until', 'loop', 'human', 'subflow', 'end'] },
  { name: ['高级', 'Advanced'], types: ['locate', 'scroll', 'move', 'delay', 'image_match', 'screen_change', 'set', 'sequence'] },
];

export function Palette(props: {
  catalog: Map<string, NodeTypeSpec>;
  t: Translate;
  selected?: string;
  filter: string;
  onFilter: (value: string) => void;
  onAdd: (type: string) => void;
}): ReactNode {
  const { catalog, t } = props;
  const needle = props.filter.trim().toLowerCase();
  const groups = useMemo(() => PALETTE.map(({ name, types }, group) => ({
    name,
    group,
    items: (needle && group === 2 ? [...types, 'shortcut', 'vision_check'] : types)
      .map(type => catalog.get(type)).filter((spec): spec is NodeTypeSpec => !!spec)
      .filter(spec => !needle || `${spec.type} ${spec.label.join(' ')}`.toLowerCase().includes(needle)),
  })).filter(group => group.items.length > 0), [catalog, needle]);
  return (
    <aside className="kf-palette" aria-label={t('节点', 'Nodes')}>
      <div className="kf-palette-search-wrap">
        <Icon name="search" size={13} />
        <input className="kf-input kf-palette-search" placeholder={t('搜索节点…', 'Search nodes…')} value={props.filter} onChange={event => props.onFilter(event.target.value)} />
      </div>
      <div className="kf-palette-hint">{props.selected === undefined ? t('点击添加步骤；拖到画布定位', 'Click to add a step; drag onto the canvas to place it') : t('点击：接在选中步骤之后', 'Click: continue after the selected step')}</div>
      {groups.map(group => (
        <details key={group.group} className="kf-section" open={group.group !== 2 || !!needle}>
          <summary><Icon name="right" size={12} className="kf-section-caret" /><span className="kf-section-title">{t(group.name[0], group.name[1])}</span></summary>
          <div className="kf-palette-group">
            {group.items.map(spec => (
              <button
                key={spec.type}
                type="button"
                className={`kf-palette-item kf-cat-${spec.category}`}
                draggable
                onDragStart={event => { event.dataTransfer.setData(DRAG_MIME, spec.type); event.dataTransfer.effectAllowed = 'copy'; }}
                onClick={() => props.onAdd(spec.type)}
                title={t(spec.description[0], spec.description[1])}
              >
                <span className="kf-palette-name">{spec.type === 'key' ? t('按键 / 快捷键', 'Key / shortcut') : t(spec.label[0], spec.label[1])}</span>
                <span className="kf-palette-type">{spec.type}</span>
              </button>
            ))}
          </div>
        </details>
      ))}
    </aside>
  );
}
