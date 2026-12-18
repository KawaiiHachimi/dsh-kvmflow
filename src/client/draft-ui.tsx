import { createElement as h, useEffect, useState } from 'react';
import { StatusPill, Field, Btn, cn } from './ui';

export const arranging = (status: any) => ['evidence', 'planning', 'validating'].includes(status?.phase);

/** Bilingual labels for draft/preflight reason codes from the Host. */
function draftReasonLabel(t: (zh: string, en: string) => string, reason?: string): string | undefined {
  if (typeof reason !== 'string' || reason === '') return undefined;
  const labels: Record<string, [string, string]> = {
    PREFLIGHT: ['预检发现需补充的信息', 'Preflight found evidence to add'],
    NO_DRAFT: ['尚未生成草稿', 'No draft yet'],
    BEFORE_REQUIRED: ['缺少操作前截图', 'Before screenshot missing'],
    FIELD_REQUIRED: ['需要补充输入字段', 'Input field required'],
    SCROLL_REQUIRED: ['滚动需补充区域与终止条件', 'Scroll needs area and stop condition'],
    NEEDS_REVIEW: ['需重新审阅或使用独立会话', 'Review again or use a separate session'],
    MISSING_RESULT: ['缺少预期结果', 'Expected result missing'],
    TARGET_REQUIRED: ['缺少点击目标', 'Click target missing'],
    MODEL: ['模型未完成此步', 'Model did not finish this step'],
    PRIVATE_INPUT: ['隐私输入不进入草稿', 'Private input excluded from drafting'],
    CANCELLED: ['已取消编排', 'Drafting cancelled'],
    REVIEW_REQUIRED: ['请先审阅录制', 'Review the recording first'],
    STALE_REVIEW: ['审阅已改变，请重新编排', 'Review changed; arrange again'],
    BUSY: ['正在生成草稿', 'Draft in progress'],
    DRAFT_FAILED: ['未能生成草稿', 'Draft not created'],
    MODEL_REQUIRED: ['需要配置视觉模型', 'Vision model required'],
  };
  const entry = labels[reason];
  // Unknown Host codes stay out of the product copy; the localized fallback is enough.
  return entry === undefined ? t('这一步需要处理', 'This step needs attention') : t(entry[0], entry[1]);
}

export function draftItemState(t: (zh: string, en: string) => string, status?: string): { label: string; tone: string } {
  switch (status) {
    case 'ready': return { label: t('已就绪', 'Ready'), tone: 'ok' };
    case 'pending': return { label: t('待补证', 'Needs evidence'), tone: 'warn' };
    case 'review': return { label: t('待审阅', 'Needs review'), tone: 'warn' };
    case 'failed': return { label: t('失败', 'Failed'), tone: 'err' };
    case 'running': return { label: t('处理中', 'Running'), tone: 'brand' };
    default: return { label: t('待处理', 'Pending'), tone: '' };
  }
}

/** A step that still has work left, whether or not the operator can do it right now. */
export function draftItemNeedsAttention(item: any): boolean {
  if (!item || typeof item !== 'object') return false;
  return Boolean(item.reason) || ['pending', 'review', 'failed', 'running'].includes(item.status);
}

/** A step with an inline fix or retry entry (the same set the old standalone list showed). */
export function draftItemNeedsFix(item: any): boolean {
  if (!item || typeof item !== 'object') return false;
  return Boolean(item.reason) || item.status === 'review' || item.status === 'failed';
}

function formatElapsed(t: (zh: string, en: string) => string, ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return t(`${Math.round(ms)} 毫秒`, `${Math.round(ms)} ms`);
  if (ms < 60000) return t(`${(ms / 1000).toFixed(1)} 秒`, `${(ms / 1000).toFixed(1)} s`);
  return t(`${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`,
    `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`);
}

/** The supplement fields accepted for a reason code. */
function supplementFieldsFor(reason?: string): string[] {
  switch (reason) {
    case 'TARGET_REQUIRED':
    case 'FIELD_REQUIRED':
    case 'BEFORE_REQUIRED': return ['target', 'context'];
    case 'MISSING_RESULT': return ['expect'];
    case 'SCROLL_REQUIRED': return ['area', 'until'];
    default: return [];
  }
}

function supplementFieldMeta(t: (zh: string, en: string) => string, key: string): { label: string; placeholder: string } {
  switch (key) {
    case 'target': return { label: t('点击目标', 'Click target'), placeholder: t('例如：工具栏的“保存”按钮', 'e.g. the Save button on the toolbar') };
    case 'context': return { label: t('所在窗口 / 行', 'Window or row'), placeholder: t('例如：文档编辑器顶部工具栏', 'e.g. document editor toolbar') };
    case 'expect': return { label: t('预期结果', 'Expected result'), placeholder: t('例如：对话框关闭，列表中出现新条目', 'e.g. dialog closes and the new row appears') };
    case 'area': return { label: t('滚动区域', 'Scroll area'), placeholder: t('例如：右侧文件列表', 'e.g. the file list on the right') };
    case 'until': return { label: t('终止条件与上限', 'Stop condition and limit'), placeholder: t('例如：看到目标文件，最多 10 屏', 'e.g. target file visible, at most 10 screens') };
    default: return { label: key, placeholder: '' };
  }
}

function initialSupplementValues(item: any, fields: string[]): Record<string, string> {
  const initial: Record<string, string> = {};
  for (const key of fields) initial[key] = typeof item?.[key] === 'string' ? item[key] : '';
  return initial;
}

function draftFixHint(t: (zh: string, en: string) => string, reason?: string): string | undefined {
  switch (reason) {
    case 'BEFORE_REQUIRED': return t('缺少操作前截图，可补充当时点击的目标和上下文。', 'The before screenshot is missing; add the clicked target and its context.');
    case 'FIELD_REQUIRED': return t('请补充文本输入所在的字段控件与上下文。', 'Add the input field and its context.');
    case 'TARGET_REQUIRED': return t('请补充点击目标与所在上下文。', 'Add the click target and its context.');
    case 'MISSING_RESULT': return t('请补充操作后应当可见的结果。', 'Add the visible result expected after the action.');
    case 'SCROLL_REQUIRED': return t('请补充滚动区域，以及可核验的终止条件和上限。', 'Add the scroll area plus a verifiable stop condition and limit.');
    case 'NEEDS_REVIEW': return t('此类步骤不能手填动作，请重新审阅步骤、调整勾选范围，或改用独立会话生成。', 'This step cannot be authored by fields. Review the steps again, adjust the selection, or use a separate session.');
    case 'PRIVATE_INPUT': return t('隐私输入不会进入工作流草稿，请改用公开步骤或人工操作。', 'Private input is excluded from drafts. Use public steps or manual operation.');
    case 'MODEL': return t('模型未完成此步，可只重试此步，或继续编排其余未完成项。', 'The model did not finish this step. Retry this step only, or continue the remaining work.');
    case 'CANCELLED': return t('此步因取消未完成，可只重试此步，或继续编排全部未完成项。', 'This step stopped when drafting was cancelled. Retry it alone, or continue all remaining work.');
    default: return undefined;
  }
}

/** Inline controls for one draft item: evidence fields, retry, or handoff to a session. */
export function DraftFixCard(props: any): any {
  const { item, t, busy, onSupplement, onRetry, onSession, showTitle } = props;
  const fields = supplementFieldsFor(item.reason);
  const [values, setValues] = useState(() => initialSupplementValues(item, fields));
  useEffect(() => {
    setValues(initialSupplementValues(item, fields));
    // The fields depend only on the reason code; reset when the same step changes shape.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.stepId, item.reason, item.status]);
  const state = draftItemState(t, item.status);
  const hasValue = fields.some((key: string) => String(values[key] ?? '').trim() !== '');
  const hint = draftFixHint(t, item.reason);
  const retryable = item.reason === undefined || item.reason === 'MODEL' || item.reason === 'CANCELLED';
  return h('div', { className: 'kvmflow-draft-item' },
    h('div', { className: 'kvmflow-draft-item-head' },
      showTitle === true ? h('span', { className: 'kvmflow-draft-item-title' }, t(`第 ${item.index} 步`, `Step ${item.index}`)) : null,
      h('span', { className: 'kvmflow-actions' },
        item.reason ? h('span', { className: 'kvmflow-draft-reason' }, draftReasonLabel(t, item.reason)) : null,
        h(StatusPill, { tone: state.tone }, state.label),
      ),
    ),
    hint ? h('div', { className: 'kvmflow-hint', style: { margin: 0 } }, hint) : null,
    fields.length > 0 ? h('div', { className: 'kvmflow-draft-form' }, fields.map((key: string) => {
      const meta = supplementFieldMeta(t, key);
      return h(Field, { key, label: meta.label },
        h('input', {
          className: 'kvmflow-input',
          value: values[key] ?? '',
          placeholder: meta.placeholder,
          'aria-label': `${meta.label} #${item.index}`,
          onChange: (event: any) => setValues((current: any) => ({ ...current, [key]: event.target.value })),
        }));
    })) : null,
    h('div', { className: 'kvmflow-actions' },
      fields.length > 0 ? h(Btn, {
        kind: 'primary', small: true, icon: 'check', disabled: busy !== '' || !hasValue,
        onClick: () => {
          const payload: Record<string, string> = {};
          for (const key of fields) {
            const value = String(values[key] ?? '').trim();
            if (value !== '') payload[key] = value;
          }
          onSupplement(item, payload);
        },
      }, t('保存补证并续编', 'Save evidence & continue')) : null,
      retryable ? h(Btn, {
        small: true, icon: 'refresh', disabled: busy !== '', onClick: () => onRetry(item),
      }, t('重试此步', 'Retry this step')) : null,
      item.reason === 'NEEDS_REVIEW' && onSession ? h(Btn, {
        small: true, icon: 'sparkles', disabled: busy !== '', onClick: () => onSession(),
      }, t('改用独立会话生成', 'Use a separate session')) : null,
    ),
  );
}

export function ArrangementSummary({ status, t, steps, hideItems, onCancel, cancelling, running }: any): any {
  if (!status) return null;
  const items: any[] = Array.isArray(status.items) ? status.items : [];
  const blockers = items.filter((item: any) => Boolean(item?.reason) || item?.status === 'review' || item?.status === 'failed');
  const readyCount = items.filter((item: any) => item?.status === 'ready').length;
  const pendingCount = items.filter((item: any) => item?.status === 'pending' && !item?.reason).length;
  const cancelled = status.reason === 'CANCELLED';
  const preflight = status.reason === 'PREFLIGHT';
  const total = status.total ?? items.length;
  const completed = status.completed ?? 0;
  const title = cancelled
    ? t('已取消编排', 'Drafting cancelled')
    : status.phase === 'review' && preflight
      ? t('预检发现待补证步骤', 'Preflight found steps needing evidence')
      : ({
        evidence: t('整理已选步骤与画面', 'Preparing selected evidence'),
        planning: t('分析操作意图与条件分支', 'Planning steps and branches'),
        validating: t('校验工作流', 'Validating workflow'),
        review: t('请先审阅关键步骤', 'Review key steps first'),
        failed: t('编排未完成', 'Draft not created'),
        ready: t('工作流草稿已生成', 'Workflow draft ready'),
      } as Record<string, string>)[status.phase];
  const tone = status.phase === 'ready' ? 'ok' : cancelled ? 'warn' : status.phase === 'failed' ? 'err' : arranging(status) ? '' : 'warn';
  const showProgress = arranging(status) || (running === true && status.phase !== 'ready');
  const percent = total > 0 ? Math.min(100, Math.max(0, Math.round(completed / total * 100))) : 0;
  const reason = draftReasonLabel(t, status.reason);
  const showItems = hideItems !== true && blockers.length > 0;
  return h('div', { className: cn('kvmflow-smart-banner', tone), role: 'status' },
    h('strong', null, title, showProgress && total ? ` · ${completed}/${total}` : ''),
    showProgress ? h('div', { className: 'kvmflow-progress-track' },
      h('div', { className: 'kvmflow-progress-fill', style: { width: `${percent}%` } })) : null,
    preflight && status.phase === 'review'
      ? h('div', { className: 'kvmflow-hint', style: { margin: 0 } },
        t(`未调用模型 · 已检查 ${total} 步 · 就绪 ${readyCount} · 待补充 ${blockers.length}${pendingCount ? ` · 待模型补证 ${pendingCount}` : ''}`,
          `No model called yet · checked ${total} steps · ready ${readyCount} · needs evidence ${blockers.length}${pendingCount ? ` · for model ${pendingCount}` : ''}`))
      : null,
    status.phase === 'review' && !preflight && !cancelled
      ? h('div', { className: 'kvmflow-col' },
        h('span', null, t('存在接管、试错或未确认的结果。请核对勾选范围。', 'Check the selected range for handoffs, detours or uncertain results.')),
        reason ? h('span', { className: 'kvmflow-hint' }, t('待审原因：', 'Reason: '), reason) : null)
      : null,
    cancelled
      ? h('div', { className: 'kvmflow-hint', style: { margin: 0 } },
        t('本次模型处理已停止，已就绪的进度已保留。可补充证据或继续编排。', 'Model work stopped; ready progress was kept. Add evidence or continue drafting.'))
      : null,
    status.phase === 'failed'
      ? h('div', { className: 'kvmflow-col' },
        h('span', null, t('原录制已保留，可重试或在更多选项中按原始顺序生成。', 'The recording is safe. Retry or choose sequential generation under More.')),
        reason ? h('span', { className: 'kvmflow-hint' }, t('未完成原因：', 'Reason: '), reason) : null)
      : null,
    status.phase === 'ready' ? h('div', { className: 'kvmflow-col' },
      h('span', null, t(`已选 ${status.total ?? total} 步 → ${status.steps ?? total} 个关键步骤 · ${status.checks ?? 0} 个条件判断 · ${status.parameters ?? 0} 个参数`,
        `${status.total ?? total} selected → ${status.steps ?? total} key steps · ${status.checks ?? 0} checks · ${status.parameters ?? 0} inputs`)),
      status.branches?.length ? h('span', null, status.branches.join(' · ')) : null,
      status.pending ? h('strong', null, t(`${status.pending} 处候选分支或疑问需人工确认`, `${status.pending} suggestions require operator review`)) : null,
      h('span', { className: 'kvmflow-hint' }, t('草稿尚未执行，也不会自动试跑。请审阅后再决定是否运行。', 'The draft was not run or trialled automatically. Review it before running.'))) : null,
    (status.elapsedMs !== undefined || status.reused !== undefined || status.requests !== undefined || total > 0)
      ? h('div', { className: 'kvmflow-draft-meta' },
        status.elapsedMs !== undefined ? h('span', null, t('耗时 ', 'Elapsed '), formatElapsed(t, status.elapsedMs)) : null,
        status.reused !== undefined ? h('span', null, t(`复用 ${status.reused} 步`, `${status.reused} reused`)) : null,
        status.requests !== undefined ? h('span', null, t(`模型请求 ${status.requests} 次`, `${status.requests} model requests`)) : null,
        items.length > 0 && status.phase !== 'ready' ? h('span', null, t(`就绪 ${readyCount}/${items.length}`, `${readyCount}/${items.length} ready`)) : null)
      : null,
    showItems ? h('div', { className: 'kvmflow-draft-list' }, blockers.map((item: any) => {
      const step = Array.isArray(steps) ? steps.find((entry: any) => entry.id === item.stepId) : undefined;
      const state = draftItemState(t, item.status);
      return h('div', { className: 'kvmflow-draft-item', key: item.stepId ?? item.index },
        h('div', { className: 'kvmflow-draft-item-head' },
          h('span', { className: 'kvmflow-draft-item-title' }, step?.name ? t(`第 ${item.index} 步 · ${step.name}`, `Step ${item.index} · ${step.name}`) : t(`第 ${item.index} 步`, `Step ${item.index}`)),
          h('span', { className: 'kvmflow-actions' },
            item.reason ? h('span', { className: 'kvmflow-draft-reason' }, draftReasonLabel(t, item.reason)) : null,
            h(StatusPill, { tone: state.tone }, state.label))),
      );
    })) : null,
    onCancel && (arranging(status) || running === true)
      ? h('div', { className: 'kvmflow-actions' },
        h(Btn, {
          kind: 'danger', small: true, icon: 'stop', disabled: cancelling === true, onClick: onCancel,
        }, cancelling === true ? t('正在取消…', 'Cancelling…') : t('取消编排', 'Cancel drafting')))
      : null,
  );
}
