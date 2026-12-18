import { createElement as h, useState } from 'react';
import { Btn, Field, Pill, StatusPill, ClickableShot, cn } from './ui';
import { DraftFixCard, draftItemNeedsAttention, draftItemNeedsFix, draftItemState } from './draft-ui';

function actionText(t: (zh: string, en: string) => string, action: any): string {
  if (!action || typeof action !== 'object') return '';
  if (action.type === 'task' && Array.isArray(action.actions)) {
    return action.actions.map((entry: any) => actionText(t, entry)).filter(Boolean).join(t('，然后', ', then '));
  }
  const context = typeof action.context === 'string' && action.context.trim() !== '' ? `（${action.context.trim()}）` : '';
  const target = typeof action.target === 'string' && action.target.trim() !== '' ? action.target.trim() : '';
  if (action.type === 'click') {
    return target !== '' ? t(`点击“${target}”`, `Click "${target}"`) + context : t('点击目标', 'Click target') + context;
  }
  if (action.type === 'text') {
    // Proposal text is a placeholder or an operator-visible field label, never typed evidence.
    return target !== '' ? t(`输入到“${target}”`, `Type into "${target}"`) + context : t('输入文本', 'Type text') + context;
  }
  if (action.type === 'key') return t('按键', 'Press a key') + context;
  if (action.type === 'shortcut') return t('组合键', 'Press a shortcut') + context;
  if (action.type === 'scroll') return target !== '' ? t(`滚动“${target}”`, `Scroll "${target}"`) + context : t('滚动', 'Scroll') + context;
  if (action.type === 'drag') return t('拖拽', 'Drag') + context;
  return t('提议动作', 'Proposed action') + context;
}

function proposalText(t: (zh: string, en: string) => string, step: any): string {
  const proposal = step?.proposal;
  if (!proposal) return '';
  const actions = Array.isArray(proposal.actions) ? proposal.actions : [proposal];
  return actions.map((entry: any) => actionText(t, entry)).filter(Boolean).join(' → ');
}

function activityHint(t: (zh: string, en: string) => string, step: any): string {
  const activity = step?.activity;
  if (!activity || step?.proposal) return '';
  if (activity.clicks) return t('需根据操作前画面确认目标', 'Identify the target from the before image');
  if (activity.inputs) return t('文本输入将作为待审阅的参数处理', 'Text input will be handled as an input to review');
  if (activity.keys) return t('按键需要人工确认其语义', 'Keys need an operator to confirm their intent');
  if (activity.scrolls) return t('滚动区域与终止条件需要人工确认', 'Scroll area and stop condition need operator review');
  return '';
}

function MarkEditor(props: any): any {
  const { mark, values, t, busy, disabled, onChange, onSave, onCancel } = props;
  return h('div', { className: 'kvmflow-rec-mark-form' },
    h(Field, { label: t('步骤名称', 'Step name') },
      h('input', {
        className: 'kvmflow-input',
        value: values.name ?? '',
        'aria-label': t('步骤名称', 'Step name'),
        onChange: (event: any) => onChange({ ...values, name: event.target.value }),
      }),
    ),
    h(Field, { label: t('步骤描述', 'Step description') },
      h('textarea', {
        className: 'kvmflow-input kvmflow-textarea compact',
        value: values.description ?? '',
        'aria-label': t('步骤描述', 'Step description'),
        onChange: (event: any) => onChange({ ...values, description: event.target.value }),
      }),
    ),
    h('div', { className: 'kvmflow-actions' },
      h(Btn, {
        kind: 'primary', icon: 'check', disabled: disabled || busy !== '',
        onClick: () => onSave(mark),
      }, t('保存步骤', 'Save step')),
      h(Btn, { disabled: disabled, onClick: onCancel }, t('取消', 'Cancel')),
    ),
  );
}

/**
 * One timeline for the key steps. Each draft item lives under its own step, so
 * evidence fields, retry and status never float away from the action they fix.
 */
export function RecordingTimeline(props: any): any {
  const {
    shared, t, recording, candidates, status, included, onToggle, onSupplement,
    onRetry, onSession, onSaveMark, shotSrc, openShot, locked, busy,
  } = props;
  const [filter, setFilter] = useState('all');
  const [editingId, setEditingId] = useState(undefined as string | undefined);
  const [editValues, setEditValues] = useState({ name: '', description: '' });
  const [saving, setSaving] = useState(false);

  const steps: any[] = Array.isArray(candidates) ? candidates : [];
  const marks: any[] = Array.isArray(recording?.steps) ? recording.steps : [];
  const items: any[] = Array.isArray(status?.items) ? status.items : [];
  const itemByStep = new Map<string, any>();
  for (const item of items) if (item && typeof item.stepId === 'string') itemByStep.set(item.stepId, item);
  const stepIds = new Set(steps.map((step: any) => step.id));
  const unmatchedItems = items.filter((item: any) => item && typeof item.stepId === 'string' && !stepIds.has(item.stepId) && draftItemNeedsFix(item));

  const matchedMarks = new Map<string, any>();
  const matchedIds = new Set<string>();
  for (const step of steps) {
    const mark = marks.find((entry: any) => entry && entry.startSeq === step.startSeq &&
      typeof entry.endSeq === 'number' && entry.endSeq >= entry.startSeq);
    if (mark !== undefined) {
      matchedMarks.set(step.id, mark);
      matchedIds.add(mark.id);
    }
  }
  const legacyMarks = marks.filter((mark: any) => mark && !matchedIds.has(mark.id));

  const beginEdit = (mark: any): void => {
    setEditingId(mark.id);
    setEditValues({ name: mark.name ?? '', description: mark.description ?? '' });
  };
  const saveEdit = async (mark: any): Promise<void> => {
    if (saving) return;
    setSaving(true);
    try {
      const saved = await onSaveMark({ id: mark.id, name: editValues.name, description: editValues.description });
      if (saved === true) setEditingId(undefined);
    } finally {
      setSaving(false);
    }
  };

  const pendingCount = steps.filter((step: any) => draftItemNeedsAttention(itemByStep.get(step.id))).length;
  const excludedCount = steps.filter((step: any) => !included.includes(step.id)).length;
  const filters: Array<{ key: string; label: string; count: number }> = [
    { key: 'all', label: t('全部', 'All'), count: steps.length },
    { key: 'pending', label: t('待处理', 'Needs action'), count: pendingCount },
    { key: 'excluded', label: t('已排除', 'Excluded'), count: excludedCount },
  ];
  const visible = steps.map((step: any, index: number) => ({ step, index })).filter(({ step }: any) => {
    if (filter === 'excluded') return !included.includes(step.id);
    if (filter === 'pending') return draftItemNeedsAttention(itemByStep.get(step.id));
    return true;
  });
  const emptyFilterText = filter === 'pending'
    ? t('没有待处理的步骤。', 'No steps need attention.')
    : filter === 'excluded'
      ? t('没有已排除的步骤。', 'No steps are excluded.')
      : t('没有可复用的输入事件。', 'No actionable input was recorded.');

  return h('div', { className: 'kvmflow-rec-timeline' },
    h('div', { className: 'kvmflow-rec-timeline-head' },
      h('div', { className: 'kvmflow-section-title' }, t('关键步骤', 'Key steps'), ` · ${included.length}/${steps.length}`),
      h('div', { className: 'kvmflow-hint' },
        t('取消勾选试错和无关操作；只使用勾选的步骤生成草稿，不会自动执行。',
          'Uncheck detours and unrelated actions; only selected steps are drafted, and nothing runs automatically.')),
    ),
    steps.length > 0 ? h('div', { className: 'kvmflow-rec-filters', role: 'group', 'aria-label': t('筛选步骤', 'Filter steps') },
      filters.map((entry) => h('button', {
        key: entry.key,
        type: 'button',
        className: cn('kvmflow-rec-filter', filter === entry.key ? 'active' : ''),
        'aria-pressed': filter === entry.key,
        onClick: () => setFilter(entry.key),
      }, h('span', null, entry.label), h('span', { className: 'kvmflow-rec-filter-count' }, String(entry.count)))),
    ) : null,
    steps.length === 0
      ? h('div', { className: 'kvmflow-hint' }, emptyFilterText)
      : visible.length === 0
        ? h('div', { className: 'kvmflow-hint' }, emptyFilterText)
        : h('div', { className: 'kvmflow-rec-timeline-list' }, visible.map(({ step, index }: any) => {
          const item = itemByStep.get(step.id);
          const mark = matchedMarks.get(step.id);
          const key = `${step.id}-${item?.reason ?? ''}-${item?.status ?? ''}`;
          const state = item === undefined ? undefined : draftItemState(t, item.status);
          const proposal = proposalText(t, step);
          const activity = activityHint(t, step);
          const checked = included.includes(step.id);
          const sides: Array<[string, string]> = [['before', t('步骤前', 'Before')], ['after', t('步骤后', 'After')]];
          const shots = sides.map(([side, label]) => {
            const source = step?.[side];
            if (typeof source !== 'string' || source === '') return null;
            const path = shotSrc(source);
            if (path === undefined) return null;
            return h(ClickableShot, {
              key: side, shared, path, label, className: 'kvmflow-thumb kvmflow-clickable-thumb',
              onOpen: () => openShot(path, label),
            });
          }).filter(Boolean);
          return h('div', {
            key: step.id,
            className: cn('kvmflow-rec-step', checked ? '' : 'excluded', item !== undefined && draftItemNeedsAttention(item) ? 'attention' : ''),
          },
            h('div', { className: 'kvmflow-rec-step-head' },
              h('label', { className: 'kvmflow-rec-step-check' },
                h('input', {
                  type: 'checkbox', checked, disabled: locked === true,
                  'aria-label': t(`包含第 ${index + 1} 步`, `Include step ${index + 1}`),
                  onChange: () => onToggle(step.id),
                }),
                h('span', { className: 'kvmflow-rec-step-index' }, String(index + 1)),
                h('span', { className: 'kvmflow-rec-step-name' }, step.name || t(`操作 ${index + 1}`, `Action ${index + 1}`)),
              ),
              h('div', { className: 'kvmflow-actions' },
                step.source === 'ai' ? h(Pill, { tone: 'brand' }, 'AI') : null,
                checked ? null : h(Pill, { tone: 'warn' }, t('已排除', 'Excluded')),
                state === undefined ? null : h(StatusPill, { tone: state.tone }, state.label),
                mark === undefined || editingId === mark.id ? null : h(Btn, {
                  small: true, icon: 'tune', disabled: locked === true,
                  onClick: () => beginEdit(mark),
                }, t('编辑', 'Edit')),
              ),
            ),
            typeof step.description === 'string' && step.description.trim() !== ''
              ? h('div', { className: 'kvmflow-muted kvmflow-rec-step-desc' }, step.description)
              : null,
            proposal !== '' ? h('div', { className: 'kvmflow-rec-step-note' }, proposal) : null,
            activity !== '' ? h('div', { className: 'kvmflow-hint kvmflow-rec-step-note' }, activity) : null,
            shots.length === 0 ? null : h('div', { className: 'kvmflow-thumb-row' }, ...shots),
            mark !== undefined && editingId === mark.id
              ? h(MarkEditor, {
                mark, values: editValues, t, busy, disabled: locked === true,
                onChange: setEditValues, onSave: saveEdit, onCancel: () => setEditingId(undefined),
              })
              : null,
            item === undefined
              ? null
              : draftItemNeedsFix(item)
                ? h('div', { key }, h(DraftFixCard, {
                  item, t, busy: locked === true ? (busy !== '' ? busy : t('处理中', 'Working')) : busy,
                  onSupplement, onRetry, onSession,
                }))
                : item.status === 'running'
                  ? h('div', { className: 'kvmflow-hint kvmflow-rec-step-note' }, t('正在处理此步…', 'Working on this step…'))
                  : item.status === 'pending'
                    ? h('div', { className: 'kvmflow-hint kvmflow-rec-step-note' },
                      t('等待继续编排时由模型补证。', 'The model will add evidence when drafting continues.'))
                    : null,
          );
        })),

    unmatchedItems.length === 0 ? null : h('div', { className: 'kvmflow-rec-unmatched' },
      h('div', { className: 'kvmflow-hint' },
        t('下列待处理项没有对应的当前步骤，仍可补证或重试。',
          'These draft items no longer match a current step; they can still be fixed or retried.')),
      h('div', { className: 'kvmflow-draft-list' }, unmatchedItems.map((item: any) => h(DraftFixCard, {
        key: `${item.stepId}-${item.reason ?? ''}-${item.status}`,
        item, t, busy: locked === true ? (busy !== '' ? busy : t('处理中', 'Working')) : busy,
        onSupplement, onRetry, onSession, showTitle: true,
      }))),
    ),

    legacyMarks.length === 0 ? null : h('div', { className: 'kvmflow-rec-legacy' },
      h('div', { className: 'kvmflow-section-title' }, t('旧标记', 'Older marks'), ` · ${legacyMarks.length}`),
      h('div', { className: 'kvmflow-hint' },
        t('这些标记不在当前关键步骤内（例如已结束录制的空标记），仍可修改名称和说明。',
          'These marks fall outside the key steps (for example an empty mark at the end of a recording); their names and descriptions can still be edited.')),
      h('div', { className: 'kvmflow-rec-legacy-list' }, legacyMarks.map((mark: any) => h('div', { className: 'kvmflow-rec-legacy-row', key: mark.id },
        h('div', { className: 'kvmflow-rec-legacy-main' },
          h('div', { className: 'kvmflow-rec-step-name' }, mark.name || t('未命名标记', 'Unnamed mark')),
          typeof mark.description === 'string' && mark.description.trim() !== ''
            ? h('div', { className: 'kvmflow-muted' }, mark.description)
            : null,
        ),
        editingId === mark.id ? null : h(Btn, {
          small: true, icon: 'tune', disabled: locked === true,
          onClick: () => beginEdit(mark),
        }, t('编辑', 'Edit')),
        editingId === mark.id
          ? h(MarkEditor, {
            mark, values: editValues, t, busy, disabled: locked === true,
            onChange: setEditValues, onSave: saveEdit, onCancel: () => setEditingId(undefined),
          })
          : null,
      ))),
    ),
  );
}
