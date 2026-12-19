import * as React from 'react';
import { createElement as h, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { tr } from './locale';
import { solarIcons } from './solar-icons';

export function cn(...values: any[]): string {
  return values.filter(Boolean).join(' ');
}

/** Solar Linear line icon (CC BY 4.0, 480 Design) rendered with the current text colour. */
export function Glyph(props: any): any {
  const shapes: any[] = (solarIcons as any)[props.name] ?? solarIcons.info;
  const size = typeof props.size === 'number' ? props.size : 15;
  return h('svg', {
    className: cn('kvmflow-glyph', props.className),
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  }, shapes.map((shape: any, index: number) => {
    if (shape.tag === 'circle') return h('circle', { key: index, cx: shape.cx, cy: shape.cy, r: shape.r, fill: shape.fill, stroke: shape.stroke, strokeWidth: shape.strokeWidth });
    if (shape.tag === 'ellipse') return h('ellipse', { key: index, cx: shape.cx, cy: shape.cy, rx: shape.rx, ry: shape.ry, fill: shape.fill, stroke: shape.stroke, strokeWidth: shape.strokeWidth });
    return h('path', { key: index, d: shape.d, fill: shape.fill, stroke: shape.stroke, strokeLinejoin: shape.strokeLinejoin, strokeLinecap: shape.strokeLinecap, strokeWidth: shape.strokeWidth });
  }));
}
export const icon = (name: string, size = 15, className?: string) => h(Glyph, { name, size, className });

/** Shared disclosure header: the native marker is replaced by a library chevron. */
export function DisclosureSummary(props: any): any {
  const { children, leadingIcon, className, ...rest } = props;
  return h('summary', { ...rest, className: cn('kvmflow-disclosure-summary', className) },
    h('span', { className: 'kvmflow-disclosure-chevron' }, icon('right', 13)),
    leadingIcon === undefined ? null : icon(leadingIcon, 12),
    h('span', { className: 'kvmflow-disclosure-label' }, children));
}

export function formatTime(at?: number): string {
  if (typeof at !== 'number' || at <= 0) return '';
  const date = new Date(at);
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function formatDateTime(at?: number): string {
  if (typeof at !== 'number' || at <= 0) return '—';
  return new Date(at).toLocaleString();
}

export function statusTone(status?: string): string {
  if (status === 'succeeded' || status === 'passed') return 'ok';
  if (status === 'failed' || status === 'aborted') return 'err';
  if (status === 'paused' || status === 'armed' || status === 'verifying') return 'warn';
  if (status === 'running' || status === 'acting' || status === 'precheck') return 'brand';
  return '';
}

export function smartStatusLabel(t: (zh: string, en: string) => string, status?: string): { label: string; tone: string } {
  switch (status) {
    case 'waiting': return { label: t('等待会话接入', 'Waiting for session'), tone: 'warn' };
    case 'running': return { label: t('AI 执行中', 'AI running'), tone: 'brand' };
    case 'blocked': return { label: t('AI 等待帮助', 'AI blocked'), tone: 'warn' };
    case 'human': return { label: t('人工接管中', 'Manual takeover'), tone: 'warn' };
    case 'completed': return { label: t('已完成', 'Completed'), tone: 'ok' };
    case 'failed': return { label: t('失败', 'Failed'), tone: 'err' };
    case 'stopped': return { label: t('已停止', 'Stopped'), tone: '' };
    default: return { label: status ?? '', tone: '' };
  }
}

export function Btn(props: any): any {
  // Forward ARIA state so toggles announce themselves instead of only
  // changing their label.
  const aria: Record<string, unknown> = {};
  for (const key of Object.keys(props)) {
    if (key.startsWith('aria-')) aria[key] = props[key];
  }
  const iconNode = typeof props.icon === 'string' ? icon(props.icon, props.small ? 13 : 15) : null;
  return h('button', {
    type: 'button',
    className: cn('kvmflow-btn', props.kind, props.className, props.small && 'small', iconNode && 'has-icon', props.iconOnly && 'icon-only'),
    onClick: props.onClick,
    disabled: props.disabled === true,
    title: props.title,
    ...aria,
  }, iconNode, props.children === undefined || props.children === null ? null : h('span', { className: 'kvmflow-btn-label' }, props.children));
}

export function Pill(props: any): any {
  return h('span', { className: cn('kvmflow-pill', props.tone) }, props.children);
}
/** Status pill with a small leading dot so tones read even at a glance. */
export function StatusPill(props: any): any {
  const tone = props.tone ?? '';
  return h('span', { className: cn('kvmflow-pill', tone) }, tone === '' ? null : h('span', { className: cn('kvmflow-dot', tone === 'ok' ? 'on' : tone === 'err' ? 'err' : tone === 'warn' ? 'warn' : 'brand') }), props.children);
}

export function Field(props: any): any {
  const id = React.useId();
  const control = React.isValidElement<{id?:string}>(props.children) && typeof props.children.type === 'string' &&
    ['input','select','textarea'].includes(props.children.type) ? props.children : undefined;
  const htmlFor = control ? control.props.id ?? id : undefined;
  return h('div', { className: cn('kvmflow-field', props.className) },
    props.label === undefined ? null : h('label', {htmlFor}, props.label),
    control ? React.cloneElement(control,{id:htmlFor}) : props.children,
    props.hint === undefined ? null : h('span', { className: 'kvmflow-hint' }, props.hint),
  );
}

export function Card(props: any): any {
  // `actions` is an in-title toolbar for viewer controls; anything longer than
  // one control belongs in a CardActions row under the title instead.
  const actions = Array.isArray(props.actions)
    ? props.actions.map((node: any, index: number) => (node === null || node === undefined ? null : h(React.Fragment, { key: index }, node)))
    : props.actions;
  return h('section', { className: cn('kvmflow-card', props.className), style: props.style },
    props.title === undefined ? null : h('h2', { className: 'kvmflow-card-title' },
      h('span', { className: 'kvmflow-card-title-main' },
        typeof props.icon === 'string' ? h('span', { className: 'kvmflow-card-icon' }, icon(props.icon, 15)) : null,
        h('span', null, props.title, props.subtitle === undefined ? null : h('span', { className: 'kvmflow-card-sub' }, ` · ${props.subtitle}`)),
      ),
      actions === undefined ? null : h('div', { className: 'kvmflow-actions' }, actions),
    ),
    props.children,
  );
}

/** A card's controls, always in one wrapping row at the bottom of its body. */
export function CardActions(props: any): any {
  return h('div', { className: cn('kvmflow-card-actions', props.className) },
    props.children,
  );
}

export function Empty(props: any): any {
  return h('div', { className: 'kvmflow-empty' }, props.children);
}

export function Notice(props: any): any {
  if (props.message === undefined || props.message === null) return null;
  const toneIcon = props.tone === 'ok' ? 'check' : props.tone === 'err' ? 'bug' : props.tone === 'warn' ? 'idea' : 'info';
  return h('div', {
    className: cn('kvmflow-notice', props.tone),
    role: props.tone === 'err' ? 'alert' : 'status',
  },
    h('span', { className: 'kvmflow-notice-msg' }, h(Glyph, { name: toneIcon, size: 15 }), h('span', null, props.message)),
    h('span', { className: 'kvmflow-actions' },
      props.action === undefined ? null : h(Btn, {
        small: true,
        onClick: () => { props.action.onClick(); props.onClose(); },
      }, props.action.label),
      h('button', {
        type: 'button',
        className: 'kvmflow-icon-btn kvmflow-icon-btn-sm',
        'aria-label': props.dismissLabel ?? tr('关闭提示', 'Dismiss'),
        title: props.dismissLabel ?? tr('关闭提示', 'Dismiss'),
        onClick: props.onClose,
      }, icon('close', 13)),
    ),
  );
}

/** Lightweight modal dialog with Escape and backdrop dismissal. */
export function Modal(props: any): any {
  // A capture dialog needs Escape for itself, so it can opt out of the close key.
  const dismissOnEscape = props.dismissOnEscape !== false;
  useEffect(() => {
    if (!props.open || !dismissOnEscape) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') props.onClose?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.open, props.onClose, dismissOnEscape]);
  if (!props.open) return null;
  const overlay = h('div', {
    className: 'kvmflow-modal-backdrop',
    onClick: (event: any) => {
      event.stopPropagation();
      if (event.target === event.currentTarget) props.onClose?.();
    },
  },
    h('div', {
      className: cn('kvmflow-modal', props.wide ? 'wide' : ''),
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': props.title,
      onClick: (event: any) => event.stopPropagation(),
    },
      h('div', { className: 'kvmflow-modal-head' },
        h('div', null,
          h('h3', { className: 'kvmflow-modal-title' }, props.title),
          props.subtitle ? h('div', { className: 'kvmflow-modal-sub' }, props.subtitle) : null,
        ),
        h('button', {
          type: 'button',
          className: 'kvmflow-icon-btn kvmflow-icon-btn-sm',
          'aria-label': tr('关闭', 'Close'),
          title: tr('关闭', 'Close'),
          onClick: () => props.onClose?.(),
        }, icon('close', 14)),
      ),
      h('div', { className: 'kvmflow-modal-body' }, props.children),
      props.footer ? h('div', { className: 'kvmflow-modal-foot' }, props.footer) : null,
    ),
  );
  return typeof createPortal === 'function' && typeof document !== 'undefined' && document.body !== null
    ? createPortal(overlay, document.body)
    : overlay;
}

/** Destructive control backed by a confirmation modal so narrow layouts never jump. */
export function ConfirmButton(props: any): any {
  const [open, setOpen] = useState(false);
  return h(React.Fragment, null,
    h(Btn, {
      kind: props.kind,
      className: props.small ? 'small' : props.className,
      icon: props.icon ?? (props.kind === 'danger' ? 'trash' : undefined),
      disabled: props.disabled,
      title: props.title,
      onClick: (event: any) => {
        event?.stopPropagation?.();
        setOpen(true);
      },
    }, props.children),
    h(Modal, {
      open,
      title: props.confirmTitle ?? props.confirmLabel ?? tr('请确认', 'Confirm'),
      onClose: () => setOpen(false),
      footer: h(React.Fragment, null,
        h(Btn, { onClick: () => setOpen(false) }, props.cancelLabel ?? tr('取消', 'Cancel')),
        h(Btn, {
          kind: 'danger',
          disabled: props.disabled,
          onClick: () => {
            setOpen(false);
            props.onConfirm();
          },
        }, props.confirmAction ?? tr('删除', 'Delete')),
      ),
    },
      h('p', { className: 'kvmflow-modal-msg' }, props.confirmLabel ?? tr('确定要继续吗？', 'Are you sure?')),
      props.confirmDetail ? h('p', { className: 'kvmflow-hint', style: { margin: 0 } }, props.confirmDetail) : null,
    ),
  );
}

export function StepStatus(props: any): any {
  const status = props.status ?? 'pending';
  const label = props.t === undefined ? status : statusLabel(props.t, status);
  return h(Pill, { tone: statusTone(status), status }, label);
}

export function ObservationSummary({ stats, t }: any): any {
  if (!stats) return null;
  const seconds = (value: number) => (value / 1000).toFixed(1) + 's';
  const tokens = stats.usageReports === 0 ? t('未上报', 'not reported') :
    stats.usageReports < stats.modelRequests ? t(`${stats.tokens}（部分）`, `${stats.tokens} (partial)`) : String(stats.tokens);
  return h('details', { className: 'kvmflow-hint' },
    h(DisclosureSummary, null,
      t(`截图 ${stats.snapshots} · 发给会话 ${stats.agentImages} · 视觉请求 ${stats.modelRequests}`,
        `${stats.snapshots} captures · ${stats.agentImages} to chat · ${stats.modelRequests} vision requests`)),
    h('div', { className: 'kvmflow-run-stats' },
      h('span', null, t(`本地采样 ${stats.localSamples} · 重复图省略 ${stats.duplicates} · 缓存命中 ${stats.cacheHits}`,
        `${stats.localSamples} local samples · ${stats.duplicates} duplicates omitted · ${stats.cacheHits} cache hits`)),
      h('span', null, t(`截图耗时 ${seconds(stats.captureMs)} · 等待 ${seconds(stats.waitMs)} · 模型 ${seconds(stats.modelMs)}`,
        `Capture ${seconds(stats.captureMs)} · wait ${seconds(stats.waitMs)} · model ${seconds(stats.modelMs)}`)),
      stats.inputBatches || stats.stateMs || stats.verifyMs ? h('span', null,
        t(`定位 ${seconds(stats.locateMs)} · 焦点 ${seconds(stats.focusMs)} · 状态 ${seconds(stats.stateMs)} · 核验 ${seconds(stats.verifyMs)}`,
          `Locate ${seconds(stats.locateMs)} · focus ${seconds(stats.focusMs)} · state ${seconds(stats.stateMs)} · verify ${seconds(stats.verifyMs)}`)) : null,
      stats.inputBatches || stats.relocations || stats.loadingChecks || stats.blockedChecks ? h('span', null,
        t(`输入批次 ${stats.inputBatches} · 发送前重新定位 ${stats.relocations} · 加载复查 ${stats.loadingChecks} · 明确阻塞 ${stats.blockedChecks} · 结果不确定 ${stats.uncertainInputs ?? 0}`,
          `Input batches ${stats.inputBatches} · pre-input relocations ${stats.relocations} · loading checks ${stats.loadingChecks} · blocked ${stats.blockedChecks} · uncertain ${stats.uncertainInputs ?? 0}`)) : null,
      stats.pendingSince ? h('span', null, t('等待视觉模型', 'Waiting for vision') + ' · ' + seconds(Date.now() - stats.pendingSince)) : null,
      stats.nativeRequests || stats.plannerFallbacks ? h('span', null,
        t(`Agent Loop 请求 ${stats.nativeRequests} · 切回单帧 ${stats.plannerFallbacks} 次`, `Agent Loop requests ${stats.nativeRequests} · single-frame fallbacks ${stats.plannerFallbacks}`)) : null,
      stats.ocrChecks ? h('span', null, t(`设备 OCR ${stats.ocrChecks} 次 · 暂缓判断 ${stats.ocrDeferred} 次`,
        `${stats.ocrChecks} device OCR reads · ${stats.ocrDeferred} checks deferred`)) : null,
      stats.pixelChecks ? h('span', null, t(`像素比较 ${stats.pixelChecks} · 近似匹配 ${stats.noiseMatches} · 暂缓复核 ${stats.deferredChecks} · 回退 ${stats.pixelFallbacks} · ${stats.pixelMs} ms`,
        `${stats.pixelChecks} pixel checks · ${stats.noiseMatches} near matches · ${stats.deferredChecks} polls deferred · ${stats.pixelFallbacks} fallbacks · ${stats.pixelMs} ms`)) : null,
      stats.modelRequests ? h('span', null, t(`视觉模型 Token ${tokens}，不含 DSH 对话`, `Vision tokens ${tokens}, excluding DSH chat`)) : null,
      stats.cacheReadTokens || stats.cacheWriteTokens ? h('span', null,
        t(`缓存读取 ${stats.cacheReadTokens} · 写入 ${stats.cacheWriteTokens} Token`, `Cache read ${stats.cacheReadTokens} · write ${stats.cacheWriteTokens} tokens`)) : null,
      stats.pricedImages ? h('span', null, t(`图片估算 ${stats.estimatedImageTokens} Token（${stats.pricedImages} 张，不另计入总量）`,
        `Image estimate ${stats.estimatedImageTokens} tokens across ${stats.pricedImages} images, not added to total`)) : null,
    ),
  );
}

export function ImageThumb(props: any): any {
  const [source, setSource] = useState(undefined);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    setSource(undefined);
    setFailed(false);
    if (typeof props.path !== 'string' || props.path === '') return undefined;
    props.shared.rpc('image.read', { path: props.path })
      .then((value: any) => { if (alive) setSource(`data:${value.mediaType};base64,${value.data}`); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [props.path]);
  if (typeof props.path !== 'string' || props.path === '') return null;
  if (failed) {
    return h('span', { className: 'kvmflow-thumb-error', title: props.path },
      props.shared.t('截图不可用', 'Screenshot unavailable'),
    );
  }
  if (source === undefined) return h('span', { className: 'kvmflow-hint' }, props.label ?? props.shared.t('载入中…', 'loading…'));
  return h('img', { className: 'kvmflow-thumb', src: source, alt: props.label ?? tr('截图', 'screen capture') });
}

/** Read-only image body for the screenshot lightbox. */
export function ImageViewer(props: any): any {
  const [source, setSource] = useState(undefined);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    setSource(undefined);
    setFailed(false);
    props.shared.rpc('image.read', { path: props.path })
      .then((value: any) => { if (alive) setSource(`data:${value.mediaType};base64,${value.data}`); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [props.path]);
  if (failed) return h('div', { className: 'kvmflow-hint' }, props.shared.t('截图不可用', 'Screenshot unavailable'));
  if (source === undefined) return h('div', { className: 'kvmflow-hint' }, props.shared.t('载入中…', 'loading…'));
  return h('img', { className: 'kvmflow-image-full', src: source, alt: props.label ?? props.shared.t('截图', 'screen capture') });
}

/** Clickable screenshot thumbnail that loads a stored JPEG through the image RPC. */
export function ClickableShot(props: any): any {
  const [source, setSource] = useState(undefined);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    setSource(undefined);
    setFailed(false);
    if (typeof props.path !== 'string' || props.path === '') return undefined;
    props.shared.rpc('image.read', { path: props.path })
      .then((value: any) => { if (alive) setSource(`data:${value.mediaType};base64,${value.data}`); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [props.path]);
  if (typeof props.path !== 'string' || props.path === '') return null;
  if (failed) return h('span', { className: props.className === 'kvmflow-event-shot' ? 'kvmflow-thumb-empty' : 'kvmflow-thumb-error', title: props.path }, props.className === 'kvmflow-event-shot' ? null : tr('截图不可用', 'Screenshot unavailable'));
  if (source === undefined) return h('span', { className: props.className === 'kvmflow-event-shot' ? 'kvmflow-thumb-empty kvmflow-thumb-loading' : 'kvmflow-hint' }, props.className === 'kvmflow-event-shot' ? null : tr('载入中…', 'loading…'));
  return h('img', {
    className: props.className,
    src: source,
    alt: props.label,
    title: props.label,
    onClick: (event: any) => { event.stopPropagation(); props.onOpen?.(); },
  });
}

/** Human-readable run and step status through the active locale. */
export function statusLabel(t: (zh: string, en: string) => string, status: string): string {
  const labels: Record<string, [string, string]> = {
    starting: ['启动中', 'starting'],
    armed: ['等待开机', 'armed'],
    running: ['执行中', 'running'],
    paused: ['已暂停', 'paused'],
    succeeded: ['已完成', 'succeeded'],
    failed: ['失败', 'failed'],
    aborted: ['已中止', 'aborted'],
    pending: ['待执行', 'pending'],
    precheck: ['检查前置条件', 'precheck'],
    acting: ['执行动作', 'acting'],
    verifying: ['验证画面', 'verifying'],
    passed: ['通过', 'passed'],
    skipped: ['跳过', 'skipped'],
  };
  const entry = labels[status];
  return entry === undefined ? status : t(entry[0], entry[1]);
}

/**
 * Panel/tab glyph: the black monitor mark from icon.svg with its pink cursor.
 *
 * The left panel list asks for 16-18px and prints the artwork edge to edge.
 * The right sidebar's guide row and tab strip ask for 22-26px, where the same
 * drawing reads noticeably heavier than the glyphs beside it, so the artwork
 * shrinks to 75% inside the requested box while the box itself keeps the size
 * the slot asked for (no layout shift).
 */
export function Icon(props: any): any {
  const size = typeof props.size === 'number' ? props.size : 18;
  const shrink = size >= 20;
  // label-primary is black on the light theme and white on the dark one, so a
  // black line drawing stays legible in both instead of vanishing on dark.
  const stroke = 'var(--dsw-alias-label-primary)';
  return h('svg', {
    width: size,
    height: size,
    viewBox: '0 0 36 36',
    role: 'img',
    'aria-label': 'KVMFlow',
    focusable: 'false',
    fill: 'none',
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    ...(props.className === undefined ? {} : { className: props.className }),
  },
    h('g', { transform: shrink ? 'translate(18 18) scale(0.75) translate(-18 -18)' : undefined },
      h('g', { stroke, strokeWidth: 2 },
        h('rect', { x: 4.5, y: 6.3, width: 27, height: 18.4, rx: 2.8 }),
        h('path', { d: 'M18 24.7L18 28.5' }),
        h('path', { d: 'M11.6 29.7L24.4 29.7' }),
      ),
      h('path', {
        d: 'M14.8 11.92L15.17 11.9L21.35 15.25L21.22 15.92L18.04 16.25L16.36 19.1L15.71 18.98L14.65 12.27Z',
        stroke: '#ec4899',
        strokeWidth: 1.4,
      }),
    ),
  );
}

/** Outline glyph: corners point outward for the wide layout. */
export function IconExpand(props: any): any {
  const size = typeof props.size === 'number' ? props.size : 15;
  return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
    h('path', { d: 'M4 9V4h5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
    h('path', { d: 'M15 4h5v5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
    h('path', { d: 'M20 15v5h-5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
    h('path', { d: 'M9 20H4v-5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  );
}

/** Outline glyph: corners point inward for the standard layout. */
export function IconCollapse(props: any): any {
  const size = typeof props.size === 'number' ? props.size : 15;
  return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
    h('path', { d: 'M9 4v5H4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
    h('path', { d: 'M20 9h-5V4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
    h('path', { d: 'M15 20v-5h5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
    h('path', { d: 'M4 15h5v5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  );
}
