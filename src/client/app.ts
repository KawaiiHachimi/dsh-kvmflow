/**
 * KVMFlow browser half: a native DSH main panel plus sidebar entry.
 *
 * `main.tsx` bundles this module with the graph editor; React comes from the
 * DSH module table, and Host operations go through the authenticated
 * `/kvmflow` RPC channel.
 */
import type { FlowUi } from './flow/types';
import { useDevicePreview } from './preview';
import { ModelSettings } from './model-settings';
import { executionRoute } from '../shared/models';
import { VideoSettings } from './video-settings';
import { useRelativeMouse } from './relative-mouse';
import { hardwareNames } from '../shared/hardware';
import { solarIcons } from './solar-icons';

/**
 * Build the client plugin.
 * @param requireModule - resolves modules from the DSH module table.
 * @param flowUi - graph editor and run graph components.
 * @returns the plugin's inject list and apply function.
 */
export function createPlugin(requireModule: (id: string) => any, flowUi: FlowUi): { inject: string[]; apply: (ctx: any) => void } {
    const React = requireModule('react');
    const ReactDOM = requireModule('react-dom');
    const createPortal = ReactDOM?.createPortal;
    const h = React.createElement;
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useMemo = React.useMemo;
    const useCallback = React.useCallback;
    const useRef = React.useRef;

    const CSS = `
.kvmflow-root {
  container-type: inline-size;
  --kvmflow-control-h: 28px;
  height: 100%;
  overflow: auto;
  padding: max(14px, calc(var(--dsh-frame-top-clearance, 0px) - 6px)) 22px 64px;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  box-sizing: border-box;
  font-size: 13px;
  line-height: 1.5;
}
.kvmflow-root * { box-sizing: border-box; }
.kvmflow-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; flex-wrap: nowrap; }
.kvmflow-head-main { min-width: 0; flex: 1 1 auto; overflow: hidden; }
.kvmflow-title-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.kvmflow-title { margin: 0; font-size: 18px; font-weight: 650; letter-spacing: -0.01em; line-height: 1.3; white-space: nowrap; }
.kvmflow-sub { margin: 1px 0 0; color: var(--dsw-alias-label-secondary); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* Device pill, selector, and Refresh stay on one line: each shrinks instead of
   wrapping, and the pill's text (already shown by the selector) drops first. */
.kvmflow-head-right { display: flex; align-items: center; gap: 6px; flex-wrap: nowrap; min-width: 0; flex: 0 1 auto; }
.kvmflow-pill-device { max-width: 10rem; min-width: 0; }
.kvmflow-pill-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.kvmflow-head-right .kvmflow-btn { flex: none; }
.kvmflow-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--dsw-alias-border-l1); margin: 6px 0 12px; position: sticky; top: 0; z-index: 20; background: var(--dsw-alias-bg-base); }
.kvmflow-tab { appearance: none; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); padding: 6px 10px 7px; font: inherit; cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; border-radius: 6px 6px 0 0; }
@media (hover: hover) {
  .kvmflow-tab:hover { color: var(--dsw-alias-label-primary); background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 70%, transparent); }
}
.kvmflow-tab.active { color: var(--dsw-alias-brand-primary); border-bottom-color: var(--dsw-alias-brand-primary); }
.kvmflow-tab:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.kvmflow-grid { display: grid; gap: 14px; }
.kvmflow-grid.two { grid-template-columns: minmax(0, 2.1fr) minmax(280px, 0.75fr); align-items: start; }
/* Wide mode drops the side column so the screen owns the panel width, and caps
   its height so the controls below stay reachable. */
.kvmflow-grid.wide { grid-template-columns: minmax(0, 1fr); }
.kvmflow-grid.wide .kvmflow-screen-wrap { display: flex; justify-content: center; }
.kvmflow-grid.wide .kvmflow-screen-stage { width: 100%; }
.kvmflow-grid.wide .kvmflow-screen { width: 100%; }
@media (max-width: 980px) { .kvmflow-grid.two { grid-template-columns: minmax(0, 1fr); } }
.kvmflow-card { background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md, 12px); padding: 14px 16px; }
.kvmflow-card + .kvmflow-card { margin-top: 12px; }
.kvmflow-card-title { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-weight: 600; font-size: 13px; margin: 0 0 10px; flex-wrap: nowrap; min-height: 28px; }
.kvmflow-card-sub { color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 400; }
.kvmflow-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.kvmflow-col { display: flex; flex-direction: column; gap: 8px; }
.kvmflow-muted { color: var(--dsw-alias-label-secondary); }
.kvmflow-mono { font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 12px; }
/* Buttons, selects, and text inputs share one height so a toolbar row lines up. */
.kvmflow-btn { appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: var(--kvmflow-control-h); border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 1; padding: 0 10px; border-radius: 7px; cursor: pointer; white-space: nowrap; }
@media (hover: hover) {
  .kvmflow-btn:hover:not(:disabled) { border-color: var(--dsw-alias-border-l2); background: color-mix(in srgb, var(--dsw-alias-label-primary) 10%, var(--dsw-alias-bg-layer-2)); }
}
.kvmflow-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.kvmflow-btn:disabled { opacity: 0.45; cursor: default; }
.kvmflow-btn.primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); font-weight: 600; }
@media (hover: hover) {
  .kvmflow-btn.primary:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 86%, var(--dsw-alias-label-primary)); border-color: transparent; color: var(--dsw-alias-bg-base); }
}
.kvmflow-btn.danger { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l1)); }
.kvmflow-btn.small { height: 24px; padding: 0 8px; font-size: 11px; }
.kvmflow-input, .kvmflow-select, .kvmflow-textarea { width: 100%; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-primary); border-radius: 7px; padding: 0 8px; font: inherit; font-size: 12px; outline: none; }
.kvmflow-input, .kvmflow-select { height: var(--kvmflow-control-h); }
.kvmflow-input:focus, .kvmflow-select:focus, .kvmflow-textarea:focus { border-color: var(--dsw-alias-brand-primary); }
.kvmflow-textarea { height: auto; min-height: 260px; padding: 6px 8px; resize: vertical; line-height: 1.55; font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 12px; }
.kvmflow-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.kvmflow-field > label { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.kvmflow-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.kvmflow-form-grid .wide { grid-column: 1 / -1; }
.kvmflow-pill { display: inline-flex; align-items: center; gap: 5px; border-radius: 999px; padding: 1px 8px; font-size: 11px; border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); white-space: nowrap; }
.kvmflow-pill.ok { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 40%, var(--dsw-alias-border-l1)); }
.kvmflow-pill.warn { color: var(--dsw-alias-state-warn-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, var(--dsw-alias-border-l1)); }
.kvmflow-pill.err { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, var(--dsw-alias-border-l1)); }
.kvmflow-pill.brand { color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 40%, var(--dsw-alias-border-l1)); }
.kvmflow-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); display: inline-block; }
.kvmflow-dot.on { background: var(--dsw-alias-state-success-primary); }
.kvmflow-dot.err { background: var(--dsw-alias-state-error-primary); }
.kvmflow-notice { animation: kvmflow-fade-in 0.18s ease; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); border-radius: 8px; padding: 7px 10px; margin-bottom: 10px; font-size: 12px; display: flex; align-items: center; justify-content: space-between; gap: 12px; line-height: 1.45; }
/* The message keeps the row height and wraps; the actions stay one compact row,
   vertically centred against it, so a one-line notice is not top-heavy. */
.kvmflow-notice > :first-child { flex: 1 1 auto; min-width: 0; }
.kvmflow-notice > .kvmflow-actions { flex: none; align-items: center; }
.kvmflow-notice.err { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l1)); }
.kvmflow-notice.ok { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, var(--dsw-alias-border-l1)); }
.kvmflow-screen-wrap { position: relative; background: #000; border-radius: 9px; overflow: hidden; border: 1px solid var(--dsw-alias-border-l1); outline: none; touch-action: none; overscroll-behavior: contain; }
.kvmflow-screen-wrap:focus { border-color: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 35%, transparent); }
.kvmflow-screen-stage { position: relative; display: block; line-height: 0; }
.kvmflow-screen-stage.kvmflow-screen-pending { aspect-ratio: 16 / 9; background: #000; }
.kvmflow-screen-stage.kvmflow-screen-pending .kvmflow-screen { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
.kvmflow-screen { display: block; width: 100%; height: auto; background: #000; user-select: none; -webkit-user-drag: none; cursor: crosshair; }
.kvmflow-screen-target { position: absolute; border: 1px dashed color-mix(in srgb, var(--dsw-alias-brand-primary) 75%, transparent); border-radius: 2px; pointer-events: none; box-sizing: border-box; }
.kvmflow-screen-readout { font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); }
.kvmflow-screen-empty { aspect-ratio: 16 / 9; width: 100%; display: flex; align-items: center; justify-content: center; color: color-mix(in srgb, #fff 55%, transparent); font-size: 12px; background: #000; border-radius: 8px; }
/* Square icon control that lines up with the text buttons beside it. */
.kvmflow-icon-btn { appearance: none; display: inline-flex; align-items: center; justify-content: center; flex: none; width: var(--kvmflow-control-h); height: var(--kvmflow-control-h); padding: 0; border-radius: 7px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); cursor: pointer; }
@media (hover: hover) {
  .kvmflow-icon-btn:hover { border-color: var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary); background: color-mix(in srgb, var(--dsw-alias-label-primary) 10%, var(--dsw-alias-bg-layer-2)); }
}
.kvmflow-icon-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.kvmflow-icon-btn[aria-pressed='true'] { color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, var(--dsw-alias-border-l1)); }
.kvmflow-screen-status { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin-top: 8px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.kvmflow-screen-focus { margin-left: auto; color: var(--dsw-alias-brand-primary); font-weight: 500; }
.kvmflow-inline-select { width: auto; flex: none; height: var(--kvmflow-control-h); padding: 0 8px; font-size: 12px; }
.kvmflow-log { max-height: 260px; overflow: auto; display: flex; flex-direction: column; gap: 3px; font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 11px; }
.kvmflow-log-row { display: flex; gap: 8px; border-bottom: 1px dashed color-mix(in srgb, var(--dsw-alias-border-l1) 60%, transparent); padding-bottom: 3px; }
.kvmflow-log-time { color: var(--dsw-alias-label-secondary); flex: none; }
.kvmflow-log-row.err { color: var(--dsw-alias-state-error-primary); }
.kvmflow-log-row.warn { color: var(--dsw-alias-state-warn-primary); }
.kvmflow-steps { display: flex; flex-direction: column; gap: 8px; }
.kvmflow-step { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 9px 11px; background: var(--dsw-alias-bg-layer-2); }
.kvmflow-step.passed { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 40%, var(--dsw-alias-border-l1)); }
.kvmflow-step.failed, .kvmflow-step.paused { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l1)); }
.kvmflow-step-head { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
.kvmflow-step-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kvmflow-step-body { margin-top: 5px; display: flex; flex-direction: column; gap: 4px; }
.kvmflow-thumb-row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 6px; }
.kvmflow-preview { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: contain; background: #000; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1); cursor: pointer; }
.kvmflow-rec { display: grid; grid-template-columns: minmax(240px, 290px) minmax(0, 1fr); gap: 14px; align-items: start; }
@media (max-width: 860px) { .kvmflow-rec { grid-template-columns: minmax(0, 1fr); } }
.kvmflow-rec-side { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.kvmflow-rec-list-item { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 8px 10px; background: var(--dsw-alias-bg-layer-1); cursor: pointer; display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; transition: border-color 0.12s ease, background-color 0.12s ease; }
@media (hover: hover) { .kvmflow-rec-list-item:hover { border-color: var(--dsw-alias-border-l2); } }
.kvmflow-rec-list-item.selected { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 65%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 6%, var(--dsw-alias-bg-layer-1)); }
.kvmflow-rec-list-main { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.kvmflow-rec-list-name { font-weight: 600; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kvmflow-mode-tabs { display: inline-flex; gap: 3px; padding: 2px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 7px; background: var(--dsw-alias-bg-layer-2); margin-bottom: 9px; }
.kvmflow-mode-tab { appearance: none; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11.5px; line-height: 1; padding: 5px 9px; border-radius: 5px; cursor: pointer; }
.kvmflow-mode-tab:hover { color: var(--dsw-alias-label-primary); }
.kvmflow-mode-tab.active { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-weight: 600; box-shadow: 0 1px 2px color-mix(in srgb, #000 12%, transparent); }
.kvmflow-smart-banner { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 8px 9px; background: var(--dsw-alias-bg-layer-2); display: flex; flex-direction: column; gap: 5px; }
.kvmflow-smart-banner.warn { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, var(--dsw-alias-bg-layer-1)); }
.kvmflow-smart-banner.err { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 6%, var(--dsw-alias-bg-layer-1)); }
.kvmflow-smart-banner.ok { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 6%, var(--dsw-alias-bg-layer-1)); }
.kvmflow-draft { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 8px 9px; background: var(--dsw-alias-bg-layer-2); display: flex; flex-direction: column; gap: 6px; }
.kvmflow-draft-list { display: flex; flex-direction: column; gap: 6px; }
.kvmflow-draft-item { border: 1px solid var(--dsw-alias-border-l1); border-radius: 7px; padding: 7px 8px; background: var(--dsw-alias-bg-layer-1); display: flex; flex-direction: column; gap: 5px; }
.kvmflow-draft-item-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.kvmflow-draft-item-title { font-size: 12px; font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
.kvmflow-draft-reason { font-size: 11px; color: var(--dsw-alias-state-warn-primary); }
.kvmflow-draft-meta { display: flex; gap: 8px; flex-wrap: wrap; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.kvmflow-draft-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px; }
.kvmflow-progress-track { height: 4px; border-radius: 999px; background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-border-l1)); overflow: hidden; }
.kvmflow-progress-fill { height: 100%; border-radius: 999px; background: var(--dsw-alias-brand-primary); transition: width 0.2s ease; }
.kvmflow-smart-title { font-size: 12px; font-weight: 650; display: flex; align-items: center; gap: 6px; }
.kvmflow-smart-log { max-height: 190px; overflow: auto; display: flex; flex-direction: column; gap: 4px; padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 7px; background: var(--dsw-alias-bg-layer-2); font-size: 11px; line-height: 1.4; }
.kvmflow-smart-entry { display: flex; gap: 6px; align-items: flex-start; min-width: 0; }
.kvmflow-smart-entry-kind { flex: none; font-size: 10px; color: var(--dsw-alias-label-secondary); min-width: 2.4em; }
.kvmflow-smart-entry.blocked .kvmflow-smart-entry-kind { color: var(--dsw-alias-state-warn-primary); }
.kvmflow-smart-entry.guidance .kvmflow-smart-entry-kind, .kvmflow-smart-entry.takeover .kvmflow-smart-entry-kind { color: var(--dsw-alias-brand-primary); }
.kvmflow-smart-entry.failed .kvmflow-smart-entry-kind { color: var(--dsw-alias-state-error-primary); }
.kvmflow-smart-entry-text { min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.kvmflow-screen-overlay { position: absolute; inset: 0; z-index: 5; display: flex; align-items: flex-start; justify-content: flex-end; padding: 12px; pointer-events: auto; }
.kvmflow-screen-overlay-title { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 8px; color: #fff; background: rgba(15,23,42,.82); font-size: 12px; font-weight: 550; }
.kvmflow-screen-badge { position: absolute; z-index: 4; top: 8px; right: 8px; pointer-events: none; }
.kvmflow-events { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; max-height: 460px; overflow: auto; }
.kvmflow-event-row { display: grid; grid-template-columns: 58px 68px minmax(0, 1fr) auto; gap: 8px; align-items: center; padding: 4px 8px; border-bottom: 1px solid var(--dsw-alias-border-l1); font-size: 11.5px; }
.kvmflow-event-row:last-child { border-bottom: 0; }
.kvmflow-event-seq { color: var(--dsw-alias-label-secondary); font-family: var(--ds-font-family-code, ui-monospace, monospace); font-size: 10.5px; }
.kvmflow-event-kind { display: inline-flex; align-items: center; gap: 4px; color: var(--dsw-alias-label-secondary); font-size: 11px; }
.kvmflow-event-data { font-family: var(--ds-font-family-code, ui-monospace, monospace); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); }
.kvmflow-event-shots { display: flex; gap: 4px; align-items: center; }
.kvmflow-event-shot { width: 54px; height: 30px; object-fit: cover; border-radius: 4px; border: 1px solid var(--dsw-alias-border-l1); cursor: zoom-in; background: #000; }
.kvmflow-step-shot { cursor: zoom-in; }
.kvmflow-image-full { display: block; width: 100%; height: auto; max-height: calc(100vh - 160px); object-fit: contain; background: #000; border-radius: 8px; }
.kvmflow-thumb-empty { width: 54px; height: 30px; border-radius: 4px; border: 1px dashed var(--dsw-alias-border-l1); }
.kvmflow-thumb.kvmflow-clickable-thumb { cursor: zoom-in; }
.kvmflow-thumb { width: 170px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l1); display: block; background: #000; }
.kvmflow-empty { border: 1px dashed var(--dsw-alias-border-l2); border-radius: 9px; padding: 26px; text-align: center; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.kvmflow-kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 12px; font-size: 12px; }
.kvmflow-kv dt { color: var(--dsw-alias-label-secondary); }
.kvmflow-kv dd { margin: 0; }
.kvmflow-hardware .kvmflow-kv { align-items: center; }
.kvmflow-video-settings { padding-bottom: 4px; margin-bottom: 10px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.kvmflow-video-settings dl { align-items: center; gap: 6px 10px; margin: 6px 0; }
.kvmflow-video-settings select { width: 100%; min-width: 0; font-size: 12px; }
.kvmflow-video-settings .kvmflow-actions { margin-top: 6px; }
.kvmflow-device { border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-sm, 8px); padding: 11px 13px; display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; background: var(--dsw-alias-bg-layer-1); flex-wrap: wrap; min-width: 0; }
.kvmflow-device > div:first-child { min-width: 0; flex: 1 1 160px; }
.kvmflow-device.kvmflow-run-item { display: flex; flex-direction: column; align-items: stretch; gap: 6px; padding: 9px 11px; min-width: 0; max-width: 100%; overflow: hidden; }
.kvmflow-device.kvmflow-run-item > div:first-child { min-width: 0; max-width: 100%; flex: none; display: flex; flex-direction: column; gap: 2px; overflow: hidden; }
.kvmflow-device.kvmflow-run-item .kvmflow-device-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; display: block; }
.kvmflow-device.kvmflow-run-item .kvmflow-hint { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; display: block; }
.kvmflow-device.kvmflow-run-item > .kvmflow-actions { flex-wrap: wrap; justify-content: flex-start; min-width: 0; }
.kvmflow-device-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kvmflow-device.selected { border-color: var(--dsw-alias-brand-primary); }
.kvmflow-device-name { font-weight: 600; min-width: 0; }
.kvmflow-tag { font-size: 10px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--dsw-alias-label-secondary); }
.kvmflow-split { height: 1px; background: var(--dsw-alias-border-l1); margin: 12px 0; }
.kvmflow-actions { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
/* Every card keeps its controls in one wrapping row at the bottom of the body:
   a header row has no room for four buttons plus an armed confirmation. */
.kvmflow-card-actions { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-bottom: 10px; }
.kvmflow-card-actions > .kvmflow-btn { flex: none; }
.kvmflow-card-actions > .kvmflow-confirm { flex: 1 1 100%; justify-content: flex-start; }
/* An even row of controls where the label lengths differ but the boxes do not. */
.kvmflow-form-actions { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; justify-content: flex-end; }
.kvmflow-form-actions > .kvmflow-btn { flex: none; }
.kvmflow-textarea.compact { min-height: 90px; }
.kvmflow-hint { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.kvmflow-code { font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 11px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; padding: 2px 5px; }
.kvmflow-checkline { display: flex; align-items: center; gap: 8px; font-size: 12px; }
.kvmflow-scroll-y { max-height: 440px; overflow: auto; padding-right: 2px; }
.kvmflow-busy { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.kvmflow-spinner { width: 10px; height: 10px; border-radius: 50%; border: 2px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 35%, transparent); border-top-color: var(--dsw-alias-brand-primary); animation: kvmflow-spin 0.8s linear infinite; }
@keyframes kvmflow-spin { to { transform: rotate(360deg); } }
@keyframes kvmflow-fade-in { from { opacity: 0; transform: translateY(-3px); } to { opacity: 1; transform: none; } }
@keyframes kvmflow-pop-in { from { opacity: 0; transform: translateY(4px) scale(0.985); } to { opacity: 1; transform: none; } }
.kvmflow-btn, .kvmflow-icon-btn, .kvmflow-tab, .kvmflow-wf-item, .kvmflow-device { transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease, box-shadow 0.12s ease; }
.kvmflow-preview { transition: opacity 0.15s ease; }
@media (prefers-reduced-motion: reduce) { .kvmflow-spinner { animation: none; } }
.kvmflow-thumb-error { display: inline-flex; align-items: center; justify-content: center; width: 130px; height: 74px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-xs, 4px); color: var(--dsw-alias-label-secondary); font-size: 11px; text-align: center; padding: 4px; }
.kvmflow-confirm { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; color: var(--dsw-alias-state-warn-primary); flex-wrap: wrap; justify-content: flex-end; }

.kvmflow-confirm-text { white-space: nowrap; }
.kvmflow-root.compact { padding: 12px 14px 40px; }
.kvmflow-device-select { flex: 0 1 auto; min-width: 7rem; max-width: 18rem; width: auto; }

/* Solar line icons shared by buttons, tabs and cards. */
.kvmflow-glyph { flex: none; display: block; overflow: visible; }
.kvmflow-btn.has-icon { gap: 6px; }
.kvmflow-btn .kvmflow-btn-label { display: inline-flex; align-items: center; gap: 5px; }
.kvmflow-btn.icon-only { padding: 0 6px; }
.kvmflow-btn.small.icon-only { width: 24px; padding: 0; }
.kvmflow-icon-btn-sm { width: 24px; height: 24px; border-radius: 6px; }
.kvmflow-card-title-main { display: inline-flex; align-items: center; gap: 7px; min-width: 0; overflow: hidden; }
.kvmflow-card-title-main > span:last-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kvmflow-card-title > .kvmflow-actions { flex: none; flex-wrap: nowrap; }
.kvmflow-viewer .kvmflow-card-title, .kvmflow-viewer .kvmflow-card-title > .kvmflow-actions { flex-wrap: wrap; max-width: 100%; }
.kvmflow-advanced > summary { cursor: pointer; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.kvmflow-advanced[open] > summary { margin-bottom: 8px; }
.kvmflow-card-icon { display: inline-flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-secondary); }
.kvmflow-notice-msg { display: inline-flex; align-items: flex-start; gap: 8px; }
.kvmflow-notice-msg > .kvmflow-glyph { margin-top: 2px; }
.kvmflow-tab .kvmflow-glyph { opacity: 0.8; }
.kvmflow-tab.active .kvmflow-glyph { opacity: 1; }
.kvmflow-pill .kvmflow-glyph { flex: none; }
.kvmflow-dot.brand { background: var(--dsw-alias-brand-primary); }
.kvmflow-dot.warn { background: var(--dsw-alias-state-warn-primary); }
.kvmflow-section-title { display: inline-flex; align-items: center; gap: 6px; }
.kvmflow-inline-icon { display: inline-flex; align-items: center; gap: 6px; }
.kf-flip-up { display: inline-flex; transform: rotate(180deg); }
.kvmflow-card-title-main + .kvmflow-actions, .kvmflow-card-title-main { letter-spacing: -0.005em; }
.kvmflow-tab { font-weight: 500; }
.kvmflow-tab.active { font-weight: 600; }
.kvmflow-wf-item-name .kvmflow-glyph { color: var(--dsw-alias-label-secondary); }
.kvmflow-device-name { display: inline-flex; align-items: center; gap: 6px; }
.kvmflow-btn.primary .kvmflow-glyph, .kvmflow-btn.danger .kvmflow-glyph { opacity: 0.95; }
.kvmflow-tag { display: inline-flex; align-items: center; gap: 4px; }
@container (max-width: 720px) {
  /* The selector already names the device, so the pill's text goes first. */
  .kvmflow-pill-device { display: none; }
}
@container (max-width: 560px) {
  .kvmflow-grid.two { grid-template-columns: minmax(0, 1fr); }
  .kvmflow-sub { display: none; }
  .kvmflow-head-right { flex: 1 1 auto; justify-content: flex-end; }
  .kvmflow-device-select { flex: 1 1 auto; min-width: 0; max-width: none; }
  .kvmflow-thumb { width: 130px; }
  .kvmflow-title { font-size: 17px; }
}

.kvmflow-pill-btn { appearance: none; cursor: pointer; font: inherit; font-size: 11px; max-width: 18rem; overflow: hidden; text-overflow: ellipsis; }
@media (hover: hover) { .kvmflow-pill-btn:hover { border-color: currentColor; } }
.kvmflow-pill-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.kvmflow-pill.attention { color: var(--dsw-alias-state-warn-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 55%, var(--dsw-alias-border-l1)); }
.kvmflow-rec-dot { animation: kvmflow-blink 1.2s ease-in-out infinite; }
@keyframes kvmflow-blink { 50% { opacity: 0.25; } }
@media (prefers-reduced-motion: reduce) { .kvmflow-rec-dot { animation: none; } }
.kvmflow-tab { display: inline-flex; align-items: center; gap: 6px; }
.kvmflow-tab-badge { font-size: 10px; line-height: 15px; min-width: 15px; padding: 0 4px; border-radius: 8px; text-align: center; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); border: 1px solid var(--dsw-alias-border-l1); }
.kvmflow-tab-badge.alert { color: var(--dsw-alias-state-warn-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, transparent); }

/* Workflows: a narrow list beside a full-height editor. */
.kvmflow-wf { display: grid; grid-template-columns: 230px minmax(0, 1fr); gap: 12px; align-items: start; transition: grid-template-columns 0.22s ease, gap 0.22s ease; }
.kvmflow-wf.collapsed { grid-template-columns: 0 minmax(0, 1fr); gap: 0; }
.kvmflow-wf.collapsed .kvmflow-wf-list { opacity: 0; pointer-events: none; }
.kvmflow-wf-list { display: flex; flex-direction: column; gap: 8px; position: sticky; top: 0; max-height: calc(100vh - 170px); overflow: auto; min-width: 0; transition: opacity 0.16s ease; }
@media (prefers-reduced-motion: reduce) { .kvmflow-wf, .kvmflow-wf-list { transition: none; } }
.kvmflow-wf-list-head { display: flex; align-items: center; gap: 6px; }
.kvmflow-wf-list-title { font-weight: 650; flex: 1 1 auto; }
.kvmflow-search { position: relative; display: flex; align-items: center; }
.kvmflow-search > .kvmflow-glyph { position: absolute; left: 8px; color: var(--dsw-alias-label-secondary); pointer-events: none; }
.kvmflow-search > .kvmflow-input { padding-left: 26px; }
.kvmflow-wf-items { display: flex; flex-direction: column; gap: 6px; }
.kvmflow-wf-item { border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; padding: 8px 10px; background: var(--dsw-alias-bg-layer-1); cursor: pointer; display: flex; flex-direction: column; gap: 3px; outline: none; }
.kvmflow-wf-item:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
@media (hover: hover) { .kvmflow-wf-item:hover { border-color: var(--dsw-alias-border-l2); } }
.kvmflow-wf-item.selected { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 65%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 6%, var(--dsw-alias-bg-layer-1)); }
.kvmflow-wf-item { position: relative; }
.kvmflow-wf-item.dragging { opacity: 0.5; }
.kvmflow-wf-item.drop-before { box-shadow: 0 -2px 0 var(--dsw-alias-brand-primary); }
.kvmflow-wf-item.drop-after { box-shadow: 0 2px 0 var(--dsw-alias-brand-primary); }
.kvmflow-wf-handle { position: absolute; left: 2px; top: 50%; transform: translateY(-50%); width: 12px; height: 24px; display: inline-flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-secondary); opacity: 0; cursor: grab; border-radius: 4px; }
.kvmflow-wf-item:hover .kvmflow-wf-handle, .kvmflow-wf-item.selected .kvmflow-wf-handle { opacity: 0.75; }
.kvmflow-wf-item { padding-left: 16px; }
.kvmflow-wf-item-name { display: flex; align-items: center; gap: 6px; font-weight: 600; font-size: 12.5px; min-width: 0; }
.kvmflow-wf-item-name > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kvmflow-wf-item-meta { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.kvmflow-wf-item-meta.err, .kvmflow-wf-issues { color: var(--dsw-alias-state-warn-primary); }
.kvmflow-wf-item-meta.err { color: var(--dsw-alias-state-error-primary); word-break: break-word; }
.kvmflow-wf-item-foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-height: 20px; }
.kvmflow-wf-empty { border: 1px dashed var(--dsw-alias-border-l2); border-radius: 9px; padding: 14px; display: flex; flex-direction: column; gap: 6px; align-items: flex-start; }
.kvmflow-wf-empty p { margin: 0; }
.kvmflow-wf-main { min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.kvmflow-wf-reopen { appearance: none; align-self: flex-start; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); border-radius: 7px; font: inherit; font-size: 11.5px; padding: 3px 9px; cursor: pointer; }
@container (max-width: 860px) {
  .kvmflow-wf { grid-template-columns: minmax(0, 1fr); }
  .kvmflow-wf-list { position: static; max-height: 260px; }
}
.kvmflow-awaiting { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; background: var(--dsw-alias-bg-layer-2); }
.kvmflow-awaiting.attention { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 55%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 6%, var(--dsw-alias-bg-layer-1)); }
.kvmflow-awaiting.human { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 50%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, var(--dsw-alias-bg-layer-1)); }
.kvmflow-awaiting-title { font-weight: 650; }
.kvmflow-awaiting-msg { font-size: 12px; }
.kvmflow-run-stats { display: flex; gap: 12px; flex-wrap: wrap; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.kvmflow-run-stats .kvmflow-mono { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.kvmflow-section-title { font-size: 12px; font-weight: 650; margin: 4px 0 6px; }
.kvmflow-trace { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; max-height: 360px; overflow: auto; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; }
.kvmflow-trace-row { display: grid; grid-template-columns: 42px minmax(70px, max-content) max-content minmax(0, 1fr) max-content; gap: 8px; align-items: baseline; padding: 5px 8px; font-size: 11.5px; border-bottom: 1px solid var(--dsw-alias-border-l1); cursor: pointer; }
.kvmflow-trace-row:last-child { border-bottom: 0; }
@media (hover: hover) { .kvmflow-trace-row:hover { background: var(--dsw-alias-bg-layer-2); } }
.kvmflow-trace-row.focus { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent); }
.kvmflow-trace-row.failed .kvmflow-trace-node { color: var(--dsw-alias-state-error-primary); }
.kvmflow-trace-seq, .kvmflow-trace-time { color: var(--dsw-alias-label-secondary); font-family: var(--ds-font-family-code, ui-monospace, monospace); font-size: 10.5px; }
.kvmflow-trace-node { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kvmflow-trace-port { color: var(--dsw-alias-brand-primary); white-space: nowrap; }
.kvmflow-trace-port.err { color: var(--dsw-alias-state-error-primary); }
.kvmflow-trace-reason { color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kvmflow-trace-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 4px 0 6px; }
.kvmflow-trace-toolbar .kvmflow-section-title { margin: 0; }
.kvmflow-trace-filter { width: 200px; max-width: 45%; height: 24px; font-size: 11px; }
.kvmflow-settings { border: 0; padding: 0; margin: 0; min-width: 0; display: flex; flex-direction: column; gap: 22px; max-width: 560px; }
.kvmflow-settings-group { display: flex; flex-direction: column; gap: 10px; }
.kvmflow-settings-group + .kvmflow-settings-group { padding-top: 4px; }
.kvmflow-settings-group-title { font-size: 12px; font-weight: 650; color: var(--dsw-alias-label-primary); }
.kvmflow-settings label.kvmflow-checkline { cursor: pointer; align-items: flex-start; line-height: 1.45; }
.kvmflow-settings label.kvmflow-checkline input { margin-top: 2px; }
.kvmflow-settings-field { display: flex; flex-direction: column; gap: 4px; max-width: 340px; }
.kvmflow-model-row { display: grid; grid-template-columns: minmax(0, 1.65fr) minmax(0, 1fr); gap: 8px 12px; margin-bottom: 4px; }
.kvmflow-model-row .kvmflow-settings-field { max-width: none; min-width: 0; }
@container (max-width: 460px) { .kvmflow-model-row { grid-template-columns: minmax(0, 1fr); } }
.kvmflow-settings-field > span { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.kvmflow-trace-focus { border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; padding: 9px 11px; background: var(--dsw-alias-bg-layer-2); display: flex; flex-direction: column; gap: 6px; }
.kvmflow-pre { margin: 0; font-size: 11px; font-family: var(--ds-font-family-code, ui-monospace, monospace); white-space: pre-wrap; word-break: break-word; max-height: 160px; overflow: auto; }
@container (max-width: 560px) {
  .kvmflow-trace-row { grid-template-columns: 36px minmax(0, 1fr) max-content; }
  .kvmflow-trace-reason, .kvmflow-trace-time { display: none; }
}

/* Modal dialog & workflow composer. Portaled to document.body so container-type / sticky / canvas stacking contexts never clip it. */
.kvmflow-modal-backdrop { --kvmflow-control-h: 28px; position: fixed; inset: 0; z-index: 9999; background: color-mix(in srgb, #000 52%, transparent); display: flex; align-items: center; justify-content: center; padding: 20px; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-primary); box-sizing: border-box; }
.kvmflow-modal-backdrop * { box-sizing: border-box; }
.kvmflow-modal { animation: kvmflow-pop-in 0.16s ease; width: min(520px, 100%); max-height: calc(100vh - 48px); display: flex; flex-direction: column; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md, 12px); box-shadow: 0 18px 44px color-mix(in srgb, #000 32%, transparent); color: var(--dsw-alias-label-primary); overflow: hidden; }
.kvmflow-modal.wide { width: min(760px, 100%); }
.kvmflow-modal-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 13px 16px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.kvmflow-modal-title { font-size: 14px; font-weight: 650; margin: 0; }
.kvmflow-modal-sub { font-size: 11.5px; color: var(--dsw-alias-label-secondary); margin-top: 2px; }
.kvmflow-modal-body { padding: 14px 16px; overflow: auto; display: flex; flex-direction: column; gap: 10px; }
.kvmflow-modal-foot { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 11px 16px; border-top: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); }
.kvmflow-modal-msg { margin: 0; font-size: 13px; line-height: 1.55; color: var(--dsw-alias-label-primary); }
.kvmflow-device-wrap { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.kvmflow-compose-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr); gap: 12px; min-height: 240px; }
.kvmflow-compose-col { border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; padding: 10px; background: var(--dsw-alias-bg-base); display: flex; flex-direction: column; gap: 6px; max-height: 320px; overflow: auto; }
.kvmflow-compose-col-head { font-size: 11.5px; font-weight: 650; color: var(--dsw-alias-label-secondary); display: flex; justify-content: space-between; align-items: center; margin-bottom: 2px; }
.kvmflow-compose-item { border: 1px solid var(--dsw-alias-border-l1); border-radius: 7px; padding: 7px 9px; background: var(--dsw-alias-bg-layer-1); display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.kvmflow-compose-item-info { min-width: 0; flex: 1 1 auto; }
.kvmflow-compose-item-name { font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kvmflow-compose-selected { flex-direction: column; align-items: stretch; gap: 6px; }
.kvmflow-compose-selected-top { display: flex; align-items: center; gap: 6px; }
.kvmflow-compose-index { width: 20px; height: 20px; border-radius: 50%; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); display: inline-flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 600; flex: none; color: var(--dsw-alias-label-secondary); }
.kvmflow-compose-modes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.kvmflow-compose-mode { appearance: none; text-align: left; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 9px 11px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); cursor: pointer; display: flex; flex-direction: column; gap: 3px; font: inherit; }
.kvmflow-compose-mode.on { border-color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-1)); }
.kvmflow-compose-mode-title { font-size: 12.5px; font-weight: 650; }
.kvmflow-preset-row, .kvmflow-custom-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 8px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 7px; background: var(--dsw-alias-bg-layer-2); font-size: 11.5px; min-height: 30px; }
.kvmflow-capture { display: flex; align-items: center; justify-content: center; min-height: 84px; padding: 14px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: 9px; background: var(--dsw-alias-bg-layer-2); cursor: text; outline: none; }
.kvmflow-capture:focus { border-color: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent); }
.kvmflow-capture-hint { color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
.kvmflow-capture-keys { font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 15px; font-weight: 600; color: var(--dsw-alias-brand-primary); }
.kvmflow-history-panel { margin-top: 8px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; }
.kvmflow-history-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 10px; border-bottom: 1px solid var(--dsw-alias-border-l1); font-size: 11px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-1); }
.kvmflow-history-list { display: flex; flex-direction: column; max-height: 200px; overflow: auto; }
.kvmflow-history-row { display: flex; align-items: center; gap: 6px; padding: 4px 8px; border-bottom: 1px dashed color-mix(in srgb, var(--dsw-alias-border-l1) 70%, transparent); }
.kvmflow-history-row:last-child { border-bottom: 0; }
.kvmflow-history-text { appearance: none; border: 0; background: transparent; color: var(--dsw-alias-label-primary); font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11.5px; padding: 3px 4px; cursor: pointer; flex: 1 1 auto; min-width: 0; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border-radius: 5px; }
@media (hover: hover) {
  .kvmflow-history-text:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); }
}
@media (max-width: 680px) {
  .kvmflow-compose-grid, .kvmflow-compose-modes { grid-template-columns: minmax(0, 1fr); }
}

`;

    /**
     * Coerce a typed device origin into an absolute http(s) URL, mirroring the
     * Host's rule: a bare IP or host defaults to http:// and a trailing slash is
     * dropped, while a path prefix is kept.
     */
    function normalizeBaseUrlInput(raw: string): string {
      const text = (raw ?? '').trim();
      if (text === '') return '';
      const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
      try {
        const url = new URL(withScheme);
        if (url.hostname === '') return text;
        const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
        return `${url.protocol}//${url.host}${path}`;
      } catch {
        return text;
      }
    }

    /** KeyboardEvent.code aliases accepted in the custom-shortcut field. */
    const KEY_ALIASES: Record<string, string> = {
      ctrl: 'ControlLeft',
      control: 'ControlLeft',
      shift: 'ShiftLeft',
      alt: 'AltLeft',
      option: 'AltLeft',
      win: 'MetaLeft',
      meta: 'MetaLeft',
      cmd: 'MetaLeft',
      command: 'MetaLeft',
      super: 'MetaLeft',
      esc: 'Escape',
      escape: 'Escape',
      del: 'Delete',
      delete: 'Delete',
      ins: 'Insert',
      insert: 'Insert',
      enter: 'Enter',
      return: 'Enter',
      space: 'Space',
      tab: 'Tab',
      spacebar: 'Space',
      backspace: 'Backspace',
      bs: 'Backspace',
      up: 'ArrowUp',
      down: 'ArrowDown',
      left: 'ArrowLeft',
      right: 'ArrowRight',
      arrowup: 'ArrowUp',
      arrowdown: 'ArrowDown',
      arrowleft: 'ArrowLeft',
      arrowright: 'ArrowRight',
      plus: 'Equal',
      minus: 'Minus',
      comma: 'Comma',
      period: 'Period',
      slash: 'Slash',
      home: 'Home',
      end: 'End',
      pageup: 'PageUp',
      pagedown: 'PageDown',
      printscreen: 'PrintScreen',
      pause: 'Pause',
      capslock: 'CapsLock',
      numlock: 'NumLock',
      scrolllock: 'ScrollLock',
    };

    /**
     * Parse a typed key chord such as `Ctrl+Alt+Del` or `F2` into HID key codes.
     * @param text - keys separated by `+`, whitespace, or commas.
     * @returns the codes in press order, or `undefined` when nothing usable was typed.
     */
    function parseShortcutKeys(text: string): string[] | undefined {
      const parts = (text ?? '').split(/[+\s,、]+/).map(part => part.trim()).filter(part => part !== '');
      if (parts.length === 0 || parts.length > 4) return undefined;
      const keys: string[] = [];
      for (const part of parts) {
        const lower = part.toLowerCase();
        if (KEY_ALIASES[lower] !== undefined) {
          keys.push(KEY_ALIASES[lower]);
          continue;
        }
        if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) {
          keys.push(`F${lower.slice(1)}`);
          continue;
        }
        if (/^[a-z]$/.test(lower)) {
          keys.push(`Key${lower.toUpperCase()}`);
          continue;
        }
        if (/^[0-9]$/.test(part)) {
          keys.push(`Digit${part}`);
          continue;
        }
        // Already a KeyboardEvent.code ("KeyA", "ArrowUp", "F12").
        if (/^[A-Za-z][A-Za-z0-9]*$/.test(part)) {
          keys.push(part);
          continue;
        }
        return undefined;
      }
      return keys.length === 0 ? undefined : keys;
    }

    /** Friendly label for a stored chord: modifiers keep their short names. */
    function formatShortcutKeys(keys: string[]): string {
      const short: Record<string, string> = {
        ControlLeft: 'Ctrl', ControlRight: 'Ctrl', ShiftLeft: 'Shift', ShiftRight: 'Shift',
        AltLeft: 'Alt', AltRight: 'Alt', MetaLeft: 'Win', MetaRight: 'Win',
        Escape: 'Esc', Delete: 'Del', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
      };
      return keys.map(key => short[key] ?? (key.startsWith('Key') ? key.slice(3) : key.startsWith('Digit') ? key.slice(5) : key)).join('+');
    }

    /** Canonical modifier codes, in the order a chord is described. */
    const MODIFIER_ORDER = ['ControlLeft', 'ShiftLeft', 'AltLeft', 'MetaLeft'];

    /** Canonical modifier a physical modifier key belongs to, or undefined for any other key. */
    function canonicalModifier(code: string): string | undefined {
      if (code.startsWith('Control')) return 'ControlLeft';
      if (code.startsWith('Shift')) return 'ShiftLeft';
      if (code.startsWith('Alt')) return 'AltLeft';
      if (code.startsWith('Meta')) return 'MetaLeft';
      return undefined;
    }

    /** Sort held modifiers into the canonical chord order. */
    function orderModifiers(held: readonly string[]): string[] {
      return MODIFIER_ORDER.filter(code => held.includes(code));
    }

    /** Built-in shortcut buttons; a user may hide any of them and restore them later. */
    const DEFAULT_SHORTCUTS: Array<{ label: string; keys: string[] }> = [
      { label: 'Ctrl+Alt+Del', keys: ['ControlLeft', 'AltLeft', 'Delete'] },
      { label: 'Esc', keys: ['Escape'] },
      { label: 'Enter', keys: ['Enter'] },
      { label: 'F2', keys: ['F2'] },
      { label: 'F12', keys: ['F12'] },
      { label: 'Win', keys: ['MetaLeft'] },
    ];

    /** Hard ceiling for stored custom shortcuts; well above any practical number. */
    const MAX_CUSTOM_SHORTCUTS = 200;

    /** Labels of the built-in shortcuts this browser has hidden. */
    function readHiddenPresets(): string[] {
      try {
        const raw = window.localStorage.getItem('kvmflow.shortcuts.hidden');
        const parsed = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((label: unknown): label is string => typeof label === 'string' && DEFAULT_SHORTCUTS.some(entry => entry.label === label));
      } catch {
        return [];
      }
    }

    /** Read the saved custom shortcut buttons. */
    function readCustomShortcuts(): Array<{ label: string; keys: string[] }> {
      try {
        const raw = window.localStorage.getItem('kvmflow.shortcuts');
        const parsed = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) return [];
        return parsed
          .filter((entry: any) => entry !== null && typeof entry === 'object' && Array.isArray(entry.keys) && entry.keys.every((key: any) => typeof key === 'string') && entry.keys.length > 0)
          .map((entry: any) => ({ label: typeof entry.label === 'string' && entry.label !== '' ? entry.label : formatShortcutKeys(entry.keys), keys: entry.keys }));
      } catch {
        return [];
      }
    }

    /**
     * Live locale reader, installed by `apply()`.
     *
     * Most UI text goes through the `t(zh, en)` hook a component receives, but a
     * few strings live outside any component: the module-scope defaults of Modal
     * and ConfirmButton, an image alt, and the right sidebar's guide row, whose
     * title and description are callbacks the shell invokes. Those read the same
     * locale snapshot through this bridge so the whole panel follows the DSH
     * language instead of falling back to English.
     */
    let readLocale: (() => any) | undefined;

    /**
     * Translate one string outside a component render.
     * @param zh - Chinese text.
     * @param en - English text.
     * @returns the text for the locale DSH is currently showing.
     */
    function tr(zh: string, en: string): string {
      let snapshot: any;
      try {
        snapshot = readLocale?.();
      } catch {
        snapshot = undefined;
      }
      const active = typeof snapshot?.active === 'string' ? snapshot.active : 'en';
      return active.toLowerCase().startsWith('zh') ? zh : en;
    }

    function cn(...values: any[]): string {
      return values.filter(Boolean).join(' ');
    }

    /** Solar Linear line icon (CC BY 4.0, 480 Design) rendered with the current text colour. */
    function Glyph(props: any): any {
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
    const icon = (name: string, size = 15, className?: string) => h(Glyph, { name, size, className });

    // Mirrors src/host/view.ts. The client half cannot import the Host module
    // across the bundle boundary, so the same two formulas live here.
    function isFullFrameMapping(mapping: any): boolean {
      return mapping === undefined || mapping === null
        || (mapping.left === 0 && mapping.top === 0 && mapping.right === 1 && mapping.bottom === 1);
    }

    function clamp01(value: number): number {
      return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
    }

    function frameToTargetPoint(mapping: any, x: number, y: number): { x: number; y: number } {
      if (isFullFrameMapping(mapping)) return { x: clamp01(x), y: clamp01(y) };
      return {
        x: clamp01((x - mapping.left) / Math.max(1e-6, mapping.right - mapping.left)),
        y: clamp01((y - mapping.top) / Math.max(1e-6, mapping.bottom - mapping.top)),
      };
    }

    /**
     * Find the target's screen inside a captured frame by trimming uniform black
     * bars. A frame that is entirely the target returns undefined; so does an
     * ambiguous result, because a wrong mapping is worse than no mapping.
     */
    function detectContentMapping(media: any): any {
      try {
        // Works for an <img> snapshot and for a <video> element.
        const naturalWidth = media.videoWidth || media.naturalWidth || media.width;
        const naturalHeight = media.videoHeight || media.naturalHeight || media.height;
        if (!(naturalWidth > 0) || !(naturalHeight > 0)) return undefined;
        const width = 360;
        const height = Math.max(8, Math.round(width * naturalHeight / naturalWidth));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (context === null || context === undefined) return undefined;
        context.drawImage(media, 0, 0, width, height);
        const data = context.getImageData(0, 0, width, height).data;
        const luma = (x: number, y: number): number => {
          const index = (y * width + x) * 4;
          return (data[index] + data[index + 1] + data[index + 2]) / 3;
        };
        const isBar = (x: number, y: number): boolean => luma(x, y) <= 22;
        const columnIsBar = (x: number): boolean => {
          let dark = 0;
          for (let y = 0; y < height; y += 1) if (isBar(x, y)) dark += 1;
          return dark / height >= 0.985;
        };
        const rowIsBar = (y: number): boolean => {
          let dark = 0;
          for (let x = 0; x < width; x += 1) if (isBar(x, y)) dark += 1;
          return dark / width >= 0.985;
        };
        const limitX = Math.floor(width * 0.3);
        const limitY = Math.floor(height * 0.3);
        let left = 0;
        while (left < limitX && columnIsBar(left)) left += 1;
        let right = width - 1;
        while (right > width - 1 - limitX && columnIsBar(right)) right -= 1;
        let top = 0;
        while (top < limitY && rowIsBar(top)) top += 1;
        let bottom = height - 1;
        while (bottom > height - 1 - limitY && rowIsBar(bottom)) bottom -= 1;
        if (right - left + 1 < width * 0.45 || bottom - top + 1 < height * 0.45) return undefined;
        let sum = 0;
        let count = 0;
        for (let y = top; y <= bottom; y += 2) {
          for (let x = left; x <= right; x += 2) {
            sum += luma(x, y);
            count += 1;
          }
        }
        const contentLuma = count === 0 ? 0 : sum / count;
        // An all-black frame would otherwise trim to a false 40% box.
        if (contentLuma < 12) return null; // No usable frame yet. Preserve the last mapping.
        const mapping = {
          left: left / width,
          top: top / height,
          right: (right + 1) / width,
          bottom: (bottom + 1) / height,
        };
        if (mapping.left < 0.006) mapping.left = 0;
        if (mapping.top < 0.006) mapping.top = 0;
        if (mapping.right > 0.994) mapping.right = 1;
        if (mapping.bottom > 0.994) mapping.bottom = 1;
        if (isFullFrameMapping(mapping)) return undefined;
        const contentAspect = ((mapping.right - mapping.left) * naturalWidth) / ((mapping.bottom - mapping.top) * naturalHeight);
        if (contentAspect < 0.4 || contentAspect > 2.8) return undefined;
        return mapping;
      } catch (error) {
        return undefined;
      }
    }

    function formatTime(at?: number): string {
      if (typeof at !== 'number' || at <= 0) return '';
      const date = new Date(at);
      return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    function formatDateTime(at?: number): string {
      if (typeof at !== 'number' || at <= 0) return '—';
      return new Date(at).toLocaleString();
    }

    function statusTone(status?: string): string {
      if (status === 'succeeded' || status === 'passed') return 'ok';
      if (status === 'failed' || status === 'aborted') return 'err';
      if (status === 'paused' || status === 'armed' || status === 'verifying') return 'warn';
      if (status === 'running' || status === 'acting' || status === 'precheck') return 'brand';
      return '';
    }

    function smartStatusLabel(t: (zh: string, en: string) => string, status?: string): { label: string; tone: string } {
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

    function Btn(props: any): any {
      // Forward ARIA state so toggles announce themselves instead of only
      // changing their label.
      const aria: Record<string, unknown> = {};
      for (const key of Object.keys(props)) {
        if (key.startsWith('aria-')) aria[key] = props[key];
      }
      const iconNode = typeof props.icon === 'string' ? icon(props.icon, props.small ? 13 : 15) : null;
      return h('button', {
        type: 'button',
        className: cn('kvmflow-btn', props.kind, props.className, iconNode !== null && typeof props.children !== 'string' ? '' : '', iconNode !== null ? 'has-icon' : '', props.iconOnly ? 'icon-only' : ''),
        onClick: props.onClick,
        disabled: props.disabled === true,
        title: props.title,
        ...aria,
      }, iconNode, props.children === undefined || props.children === null ? null : h('span', { className: 'kvmflow-btn-label' }, props.children));
    }

    function Pill(props: any): any {
      return h('span', { className: cn('kvmflow-pill', props.tone) }, props.children);
    }
    /** Status pill with a small leading dot so tones read even at a glance. */
    function StatusPill(props: any): any {
      const tone = props.tone ?? '';
      return h('span', { className: cn('kvmflow-pill', tone) }, tone === '' ? null : h('span', { className: cn('kvmflow-dot', tone === 'ok' ? 'on' : tone === 'err' ? 'err' : tone === 'warn' ? 'warn' : 'brand') }), props.children);
    }

    function Field(props: any): any {
      return h('div', { className: cn('kvmflow-field', props.className) },
        props.label === undefined ? null : h('label', null, props.label),
        props.children,
        props.hint === undefined ? null : h('span', { className: 'kvmflow-hint' }, props.hint),
      );
    }

    function Card(props: any): any {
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
    function CardActions(props: any): any {
      return h('div', { className: cn('kvmflow-card-actions', props.className) },
        props.children,
      );
    }

    function Empty(props: any): any {
      return h('div', { className: 'kvmflow-empty' }, props.children);
    }

    function Notice(props: any): any {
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
    function Modal(props: any): any {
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
    function ConfirmButton(props: any): any {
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

    function StepStatus(props: any): any {
      const status = props.status ?? 'pending';
      const label = props.t === undefined ? status : statusLabel(props.t, status);
      return h(Pill, { tone: statusTone(status), status }, label);
    }

    const arranging = (status: any) => ['evidence', 'planning', 'validating'].includes(status?.phase);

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
      return entry === undefined ? reason : t(entry[0], entry[1]);
    }

    function draftItemState(t: (zh: string, en: string) => string, status?: string): { label: string; tone: string } {
      switch (status) {
        case 'ready': return { label: t('已就绪', 'Ready'), tone: 'ok' };
        case 'pending': return { label: t('待补证', 'Needs evidence'), tone: 'warn' };
        case 'review': return { label: t('待审阅', 'Needs review'), tone: 'warn' };
        case 'failed': return { label: t('失败', 'Failed'), tone: 'err' };
        case 'running': return { label: t('处理中', 'Running'), tone: 'brand' };
        default: return { label: status ?? '', tone: '' };
      }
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

    function DraftFixCard(props: any): any {
      const { item, step, t, busy, onSupplement, onRetry, onSession } = props;
      const fields = supplementFieldsFor(item.reason);
      const [values, setValues] = useState(() => {
        const initial: Record<string, string> = {};
        for (const key of fields) initial[key] = typeof item[key] === 'string' ? item[key] : '';
        return initial;
      });
      const state = draftItemState(t, item.status);
      const hasValue = fields.some((key: string) => String(values[key] ?? '').trim() !== '');
      const hint = draftFixHint(t, item.reason);
      const retryable = item.reason === undefined || item.reason === 'MODEL' || item.reason === 'CANCELLED';
      return h('div', { className: 'kvmflow-draft-item' },
        h('div', { className: 'kvmflow-draft-item-head' },
          h('span', { className: 'kvmflow-draft-item-title' }, `#${item.index}${step?.name ? ' · ' + step.name : ''}`),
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

    function DraftReviewItems({ items, steps, t, busy, onSupplement, onRetry, onSession }: any): any {
      const list = (Array.isArray(items) ? items : [])
        .filter((item: any) => Boolean(item?.reason) || item?.status === 'review' || item?.status === 'failed')
        .slice().sort((a: any, b: any) => (a.index ?? 0) - (b.index ?? 0));
      if (list.length === 0) return null;
      return h('div', { className: 'kvmflow-draft-list' }, list.map((item: any) => {
        const step = Array.isArray(steps) ? steps.find((entry: any) => entry.id === item.stepId) : undefined;
        return h(DraftFixCard, {
          key: `${item.stepId}-${item.reason ?? ''}-${item.status}`,
          item, step, t, busy, onSupplement, onRetry, onSession,
        });
      }));
    }

    function ArrangementSummary({ status, t, steps, hideItems, onCancel, cancelling, running }: any): any {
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
          h('span', { className: 'kvmflow-hint' }, t('尚未执行。请审阅草稿后再试跑。', 'Not executed. Review before a trial.'))) : null,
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
              h('span', { className: 'kvmflow-draft-item-title' }, `#${item.index}${step?.name ? ' · ' + step.name : ''}`),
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

    function ObservationSummary({ stats, t }: any): any {
      if (!stats) return null;
      const seconds = (value: number) => (value / 1000).toFixed(1) + 's';
      const tokens = stats.usageReports === 0 ? t('未上报', 'not reported') :
        stats.usageReports < stats.modelRequests ? t(`${stats.tokens}（部分）`, `${stats.tokens} (partial)`) : String(stats.tokens);
      return h('details', { className: 'kvmflow-hint' },
        h('summary', { style: { cursor: 'pointer' } },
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

    function ImageThumb(props: any): any {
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
    function ImageViewer(props: any): any {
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
    function ClickableShot(props: any): any {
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
    function statusLabel(t: (zh: string, en: string) => string, status: string): string {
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

    /** Prompt that turns a recording (manual or AI smart) into a reproducible workflow. */
    function recordingWorkflowPrompt(info: any): string {
      const ai = info?.ai ?? {};
      const goal = typeof ai.goal === 'string' ? ai.goal : '';
      const expected = typeof ai.expected === 'string' ? ai.expected : '';
      return [
        `请使用 KVMFlow 工具把录制 ${info?.id} 整理成可审阅的工作流草稿。`,
        '',
        '仅使用 kvmflow_ 工具和本次录制，勿访问项目源码、其他工作流或其他设备。默认沿用插件设置的视觉模型。先用 kvmflow_record_get 查看关键步骤摘要。需要补充证据时仅请求相关 stepIds 的截图，必要时 includeEvents:true。不得补回已排除操作。',
        '用 kvmflow_workflow_generate 生成草稿。有可信 proposal 时传 stepId。连续导航或聚焦输入可合为一个 type:"task" 的 actions 列表。每步写明 verify:{mode:"vision",prompt:"可见结果"}。',
        '点击用 target 和 context 限定控件和所在行，只有可逆导航标 navigation:true。输入框可用 text 的 target 和 selectAll。保留授权和不可逆提交边界，结果不明绝不重发。',
        '多状态判断使用 vision_classify，可用 fields 同时读值，share:true 预定位下一步。用 kvmflow_flow_patch 补充必要的分支和变量。密码仅用 secret 输入。',
        '对输入法、窗口和可逆准备动作区分已满足、需操作和未知，未知交给操作者。未演示的候选路径需要人工核对，不添加设备动作，不自动绕过授权。用 kvmflow_flow_validate 校验，不执行或试跑。',
        ...(goal === '' && expected === '' ? [] : [
          '- 这份录制来自 AI 智能录制，record_get 返回的 summary.ai 包含目标、预期、路线和补充提示：',
          ...(goal === '' ? [] : [`  · 任务目标：${goal}`]),
          ...(ai.routeHint ? [`  · 仅使用这条操作路线，遇阻暂停：${ai.routeHint}`] : []),
          ...(expected === '' ? [] : [`  · 预期结果：${expected}`]),
          '- 只保留可复用的人工示范，排除临时处理和失败尝试。隐私输入使用 human 或 secret。最终节点应验证预期结果。',
        ]),
        '',
        '完成后告诉我工作流 id、需要的输入，以及分支与容错设计。',
        '',
        `录制名称：${info?.name ?? ''}`,
        info?.description ? `录制说明：${info.description}` : null,
        '我的目标与注意事项：',
      ].filter((line): line is string => line !== null).join('\n');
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
    function Icon(props: any): any {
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
    function IconExpand(props: any): any {
      const size = typeof props.size === 'number' ? props.size : 15;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M4 9V4h5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M15 4h5v5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M20 15v5h-5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M9 20H4v-5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      );
    }

    /** Outline glyph: corners point inward for the standard layout. */
    function IconCollapse(props: any): any {
      const size = typeof props.size === 'number' ? props.size : 15;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M9 4v5H4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M20 9h-5V4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M15 20v-5h5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M4 15h5v5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      );
    }

    function apply(ctx: any): void {
      // One subscription thunk and one snapshot reader for every panel instance:
      // a fresh arrow per render would resubscribe the whole page each time.
      const subscribeLocale = (listener: () => void) => ctx.locale.subscribe(listener);
      const localeSnapshot = () => ctx.locale.getSnapshot();
      readLocale = localeSnapshot;

      function useT(): (zh: string, en: string) => string {
        const snapshot = React.useSyncExternalStore(subscribeLocale, localeSnapshot, localeSnapshot);
        const active = typeof snapshot?.active === 'string' ? snapshot.active : 'en';
        // Stable identity while the locale is unchanged: an effect that lists the
        // translator would otherwise re-run on every render.
        return React.useCallback((zh: string, en: string) => (active.toLowerCase().startsWith('zh') ? zh : en), [active]);
      }

      async function rpc(method: string, params: any = {}, signal?: AbortSignal): Promise<any> {
        const response = await fetch(new URL('kvmflow/rpc', document.baseURI), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ method, params }),
          credentials: 'same-origin',
          ...(signal === undefined ? {} : { signal }),
        });
        const text = await response.text();
        let result: any;
        try {
          result = JSON.parse(text);
        } catch {
          throw new Error(`KVMFlow RPC ${method} returned HTTP ${response.status}`);
        }
        if (result === undefined || result.ok !== true) {
          const error = new Error(result?.error?.message ?? `KVMFlow RPC ${method} failed`);
          (error as any).code = result?.error?.code ?? 'kvmflow/rpc';
          throw error;
        }
        return result.value;
      }

      function Panel(props: any): any {
        const t = useT();
        const compact = props?.compact === true;
        const [state, setState] = useState(undefined);
        const [loadError, setLoadError] = useState('');
        const [tab, setTab] = useState('live');
        const [deviceId, setDeviceIdState] = useState(() => {
          try { return window.localStorage.getItem('kvmflow.deviceId') ?? ''; } catch { return ''; }
        });
        const [busy, setBusy] = useState('');
        const [notice, setNotice] = useState(undefined);
        // Drafts live above the tab switch so an unsaved YAML edit or a half-typed
        // step never disappears when the user looks at another tab.
        const [workflowDraft, setWorkflowDraft] = useState({ id: '', yaml: '', dirty: false });
        // Last run inputs per workflow, kept in page memory only so secrets are never stored.
        const lastRunInputs = useRef(new Map());
        const [runPrefill, setRunPrefill] = useState(undefined);
        const rememberRunInputs = useCallback((workflowId: string, runId: string, inputs: Record<string, unknown>) => {
          lastRunInputs.current.set(workflowId, { runId, inputs: { ...inputs } });
        }, []);
        const [recordDraft, setRecordDraft] = useState({ reviewId: '', name: '', description: '', stepName: '', stepDesc: '' });
        const [promptFallback, setPromptFallback] = useState('');
        const [logs, setLogs] = useState([]);
        const [newestFirst, setNewestFirst] = useState(false);
        const [linkPreview, setLinkPreview] = useState(undefined);
        const [deviceHealth, setDeviceHealth] = useState({});
        // Stable container used to tell a retained Linkr preview that the DSH
        // panel itself is still on screen, even while another internal tab is
        // showing instead of the Live tab.
        const tabPanelRef = useRef(null);
        const reportDeviceHealth = useCallback((id: string, status: 'ok' | 'err') => {
          if (id === '') return;
          setDeviceHealth((current: Record<string, 'ok' | 'err'>) => (current[id] === status ? current : { ...current, [id]: status }));
          // A reconnected device invalidates its connection errors: drop them automatically.
          if (status === 'ok') setNotice((current: any) => (current?.connection === true && (current.tone === 'err' || current.tone === 'warn') ? undefined : current));
        }, []);
        const log = useCallback((kind: 'info' | 'err' | 'warn', message: string) => {
          setLogs(current => [...current.slice(-119), { at: Date.now(), kind, message }]);
        }, []);
        const notify = useCallback((message: string, tone?: string, action?: { label: string; onClick: () => void }, meta?: { connection?: boolean }) => {
          setNotice({ message, tone, ...(action === undefined ? {} : { action }), ...(meta?.connection === true ? { connection: true } : {}) });
          log(tone === 'err' ? 'err' : tone === 'ok' ? 'info' : 'warn', message);
        }, [log]);
        /** Hand one prompt to the agent in a new Session, or surface it for manual copy. */
        const handPrompt = useCallback(async (prompt: string, okMessage: string, errMessage: string) => {
          const workspace = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined;
          if (workspace !== undefined && typeof workspace.startSession === 'function') {
            workspace.startSession(undefined, { prompt, whenDraftExists: 'append' });
            setPromptFallback('');
            notify(okMessage, 'ok');
            return;
          }
          if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
            try {
              await navigator.clipboard.writeText(prompt);
              setPromptFallback('');
              notify(t('提示词已复制。请在 DSH 新会话中粘贴并发送。', 'Prompt copied. Paste and send it in a new DSH session.'), 'warn');
              return;
            } catch (error: any) {
              // Fall through to the inline prompt.
            }
          }
          setPromptFallback(prompt);
          notify(errMessage, 'warn');
        }, [notify, t]);
        const setDeviceId = useCallback((id: string) => {
          setDeviceIdState(id);
          try { window.localStorage.setItem('kvmflow.deviceId', id); } catch { /* ignore */ }
        }, []);
        const refresh = useCallback(async () => {
          try {
            const next = await rpc('state');
            setLoadError('');
            setNotice((current: any) => (current?.backend === true ? undefined : current));
            setState((previous: any) => {
              if (previous === undefined && (next.devices ?? []).length === 0) setTab('devices');
              return next;
            });
            if (deviceId === '' && typeof next.defaultDeviceId === 'string') setDeviceId(next.defaultDeviceId);
            if (deviceId !== '' && Array.isArray(next.devices) && !next.devices.some((device: any) => device.id === deviceId)) {
              setDeviceId(typeof next.defaultDeviceId === 'string' ? next.defaultDeviceId : '');
            }
          } catch (error: any) {
            // Keep the reason visible: the first `state` call decides whether the
            // whole panel can render at all, and the polling retry below heals a
            // transient failure without the user reloading the page.
            setLoadError(error?.message ?? String(error));
            setNotice({ message: error?.message ?? String(error), tone: 'err', backend: true });
          }
        }, [deviceId, setDeviceId]);
        const smartBusy = Object.values(state?.drafts ?? {}).some(arranging) ||
          (state?.smartSession !== undefined && ['running', 'blocked', 'human'].includes(state.smartSession.status)) ||
          state?.cuaSession?.status === 'running';
        useEffect(() => {
          void refresh();
          const timer = setInterval(() => { void refresh(); }, smartBusy ? 1000 : 4000);
          return () => clearInterval(timer);
        }, [refresh, smartBusy]);
        const runRpc = useCallback(async (label: string, method: string, params: any = {}, meta?: { connection?: boolean }) => {
          setBusy(label);
          try {
            const value = await rpc(method, params);
            return value;
          } catch (error: any) {
            notify(error.message ?? String(error), 'err', undefined, meta);
            return undefined;
          } finally {
            setBusy('');
          }
        }, [notify]);
        const requestRerun = useCallback(async (summary: any) => {
          const value = await runRpc(t('读取执行记录', 'Load run record'), 'run.get', { id: summary.id });
          if (!value?.run || value.run.id !== summary.id) return;
          const run = value.run;
          const remembered = lastRunInputs.current.get(run.workflowId);
          const fromRecord = Object.fromEntries(Object.entries(run.inputs ?? {})
            .filter(([, spec]: [string, any]) => spec && spec.secret !== true && spec.value !== undefined && spec.value !== null && spec.value !== '')
            .map(([name, spec]: [string, any]) => [name, spec.value]));
          setRunPrefill({
            token: Date.now(),
            workflowId: run.workflowId,
            targetWorkflowId: run.workflowId,
            inputs: { ...(remembered?.runId === run.id ? remembered.inputs : {}), ...fromRecord },
            ...(run.startNode ? { startNode: run.startNode } : {}),
            ...(run.route ? { expected: run.route.expected } : {}),
          });
          setTab('workflows');
        }, [runRpc, t]);

        const probe = useCallback(async (id: string) => {
          if (id === '') {
            notify(t('请先选择设备。', 'Select a device first.'), 'warn');
            return;
          }
          const value = await runRpc(t('测试连接', 'Test connection'), 'device.probe', { deviceId: id }, { connection: true });
          if (value === undefined) {
            reportDeviceHealth(id, 'err');
            return;
          }
          const probeValue = value.probe ?? {};
          const connected = probeValue.video === true || (probeValue.reachable === true && probeValue.authenticated === true);
          reportDeviceHealth(id, connected ? 'ok' : 'err');
          if (probeValue.driver === 'nanokvm') notify(t('NanoKVM Pro 登录成功。', 'Connected to NanoKVM Pro.'), 'ok');
          else if (probeValue.driver === 'glkvm') notify(t('GLKVM 登录成功。打开实时画面可查看信号和硬件能力。', 'GLKVM connected. Open Live for signal and hardware details.'), 'ok');
          else if (probeValue.video === true) notify(t('连接成功，已获取画面信号。', 'Connected; video signal available.'), 'ok');
          else if (probeValue.reachable === false) notify(t('无法连接设备，请检查地址与网络。', 'Cannot reach the device; check the origin and network.'), 'err', undefined, { connection: true });
          else if (probeValue.authenticated === false) notify(t('设备可达但访问令牌被拒绝。', 'Device reachable but the access token was rejected.'), 'err', undefined, { connection: true });
          else notify(t('设备与令牌有效，但当前没有画面信号（目标机可能未开机）。', 'Device and token are valid, but there is no video signal (the target may be off).'), 'warn', undefined, { connection: true });
        }, [notify, reportDeviceHealth, runRpc, t]);
        useEffect(() => {
          // Active viewers report their own health. Linkr's probe itself grabs a JPEG.
          if (!deviceId || !state || tab === 'live' || tab === 'runs') return;
          let cancelled = false;
          let timer: any;
          const check = (): void => {
            if (document.hidden) { timer = setTimeout(check, 15000); return; }
            void rpc('device.probe', { deviceId }).then((value: any) => {
              if (cancelled) return;
              const probeValue = value?.probe ?? {};
              const connected = probeValue.video === true || (probeValue.reachable === true && probeValue.authenticated === true);
              reportDeviceHealth(deviceId, connected ? 'ok' : 'err');
              // Keep polling while the device is unreachable so reconnection is noticed promptly.
              timer = setTimeout(check, connected ? 15000 : 5000);
            }).catch(() => {
              if (cancelled) return;
              reportDeviceHealth(deviceId, 'err');
              timer = setTimeout(check, 5000);
            });
          };
          check();
          return () => { cancelled = true; clearTimeout(timer); };
        }, [deviceId, state !== undefined, tab, reportDeviceHealth]);
        const shared = useMemo(() => ({
          state, setState, tab, setTab, deviceId, setDeviceId, busy, setBusy, notify, log, logs, setLogs, refresh, rpc, runRpc, t,
          workflowDraft, setWorkflowDraft, recordDraft, setRecordDraft, handPrompt, probe, reportDeviceHealth, compact,
          lastRunInputs: lastRunInputs.current, rememberRunInputs, runPrefill, setRunPrefill, requestRerun,
        }), [state, tab, deviceId, busy, notify, log, logs, refresh, runRpc, t, workflowDraft, recordDraft, handPrompt, probe, reportDeviceHealth, compact,
          rememberRunInputs, runPrefill, requestRerun]);
        if (state === undefined) {
          return h('div', { className: 'kvmflow-root' },
            h('style', null, CSS),
            loadError === ''
              ? h('div', { className: 'kvmflow-empty' }, busy || t('正在加载 KVMFlow…', 'Loading KVMFlow…'))
              : h('div', { className: 'kvmflow-card' },
                h('div', { className: 'kvmflow-card-title' }, t('无法连接 KVMFlow 后端', 'Cannot reach the KVMFlow backend')),
                h('p', { className: 'kvmflow-hint', style: { marginTop: 0, wordBreak: 'break-word' } }, loadError),
                h('p', { className: 'kvmflow-hint' },
                  t('插件可能未启用、刚被 DSH 更新替换，或它在 Host 侧加载时出错。请在 DSH 的插件页确认 KVMFlow 已启用；改动过代码时请重新安装插件。此页面每 4 秒自动重试。',
                    'The plugin may be disabled, replaced by a DSH update, or failed to load on the Host. Check that KVMFlow is enabled in the Plugins page; after changing code, reinstall the plugin. This page retries every 4 seconds.'),
                ),
                h('div', { className: 'kvmflow-actions' },
                  h(Btn, { icon: 'refresh', onClick: () => { void refresh(); }, disabled: busy !== '' }, t('立即重试', 'Retry now')),
                ),
              ),
          );
        }
        const tabs: Array<{ id: string; zh: string; en: string; glyph: string }> = [
          { id: 'live', zh: '实时画面', en: 'Live screen', glyph: 'monitor' },
          { id: 'devices', zh: '设备', en: 'Devices', glyph: 'tune' },
          { id: 'recorder', zh: '录制', en: 'Recordings', glyph: 'record' },
          { id: 'workflows', zh: '工作流', en: 'Workflows', glyph: 'workflow' },
          { id: 'runs', zh: '执行', en: 'Runs', glyph: 'play' },
          { id: 'settings', zh: '设置', en: 'Settings', glyph: 'gear' },
        ];
        const selectedDevice = (state.devices ?? []).find((device: any) => device.id === deviceId);
        // Keep the Live tab mounted for Linkr so its WebRTC session and the
        // official input DataChannel survive internal tab switches. GL.iNet and
        // the other tabs keep their previous unmount behavior.
        const retainLiveTab = tab === 'live' || selectedDevice?.driver === 'linkr';
        return h('div', { className: cn('kvmflow-root', compact ? 'compact' : '') },
          h('style', null, CSS),
          h('style', null, flowUi.CSS),
          h('div', { className: 'kvmflow-head' },
            h('div', { className: 'kvmflow-head-main' },
              h('div', { className: 'kvmflow-title-row' },
                h('h1', { className: 'kvmflow-title' }, 'KVMFlow'),
                state.activeRun === undefined || state.activeRun === null ? null : h('button', {
                  type: 'button',
                  className: cn('kvmflow-pill', 'kvmflow-pill-btn', statusTone(state.activeRun.status), state.activeRun.awaiting ? 'attention' : ''),
                  onClick: () => setTab('runs'),
                  title: t('查看执行', 'Open the run'),
                }, h('span', { className: cn('kvmflow-dot', state.activeRun.awaiting ? 'err' : 'on') }), state.activeRun.awaiting?.hot?.ai === 'pending' ? t('AI 热修复中', 'AI repairing') :
                  state.activeRun.awaiting ? t('等待处理', 'Needs you') : statusLabel(t, state.activeRun.status), ` · ${state.activeRun.workflowName}`),
                state.activeRecording === undefined ? null : h('button', {
                  type: 'button',
                  className: 'kvmflow-pill kvmflow-pill-btn warn',
                  onClick: () => {
                    if (state.activeRecording.deviceId) setDeviceId(state.activeRecording.deviceId);
                    setTab('live');
                  },
                  title: t('在实时画面中控制录制', 'Control the recording from the Live screen'),
                }, h('span', { className: 'kvmflow-dot err kvmflow-rec-dot' }), state.activeRecording.mode === 'ai'
                  ? t(`AI 录制中 · ${state.activeRecording.eventCount} 事件`, `AI recording · ${state.activeRecording.eventCount} events`)
                  : t(`录制中 · ${state.activeRecording.eventCount} 事件`, `Recording · ${state.activeRecording.eventCount} events`)),
              ),
              h('p', { className: 'kvmflow-sub' },
                t('录制、编排和执行 IP-KVM 工作流', 'Record, author and run IP-KVM workflows'),
              ),
            ),
            h('div', { className: 'kvmflow-head-right' },
              h('span', { className: 'kvmflow-device-wrap' },
                (() => {
                  const health = selectedDevice === undefined ? undefined : deviceHealth[selectedDevice.id];
                  const dotClass = selectedDevice === undefined ? 'err' : health === 'ok' ? 'on' : 'err';
                  const dotTitle = selectedDevice === undefined
                    ? t('未连接设备', 'No device connected')
                    : health === 'ok'
                      ? t(`已连接：${selectedDevice.name}`, `Connected: ${selectedDevice.name}`)
                      : t(`未连接或无法访问：${selectedDevice.name}`, `Disconnected or unreachable: ${selectedDevice.name}`);
                  return h('span', { className: cn('kvmflow-dot', dotClass), title: dotTitle });
                })(),
                h('select', {
                  className: 'kvmflow-select kvmflow-device-select',
                  value: deviceId,
                  onChange: (event: any) => setDeviceId(event.target.value),
                  'aria-label': t('选择设备', 'Select device'),
                  title: selectedDevice === undefined ? '' : `${selectedDevice.name} — ${selectedDevice.baseUrl}`,
                },
                  h('option', { value: '' }, t('选择 KVM 设备…', 'Select a KVM device…')),
                  (state.devices ?? []).map((device: any) => h('option', { key: device.id, value: device.id }, `${device.name} — ${device.baseUrl}`)),
                ),
              ),
              h(Btn, { icon: 'refresh', onClick: () => { void refresh(); }, disabled: busy !== '', title: t('刷新设备状态与工作流', 'Refresh devices and workflows') }, t('刷新', 'Refresh')),
              busy === '' ? null : h('span', { className: 'kvmflow-busy', role: 'status' }, h('span', { className: 'kvmflow-spinner' }), busy),
            ),
          ),
          h(Notice, {
            message: notice?.message,
            tone: notice?.tone,
            action: notice?.action,
            dismissLabel: t('关闭提示', 'Dismiss notice'),
            onClose: () => setNotice(undefined),
          }),
          promptFallback === '' ? null : h('div', { className: 'kvmflow-card', style: { marginBottom: '10px' } },
            h('div', { className: 'kvmflow-card-title' },
              h('span', { className: 'kvmflow-card-title-main' }, h('span', { className: 'kvmflow-card-icon' }, icon('sparkles', 15)), t('复制这段提示词给 AI', 'Copy this prompt to the agent')),
              h(Btn, { small: true, icon: 'down', onClick: () => setPromptFallback('') }, t('收起', 'Hide')),
            ),
            h('textarea', { className: 'kvmflow-textarea compact', readOnly: true, value: promptFallback, onFocus: (event: any) => event.target.select() }),
          ),
          h('div', {
            className: 'kvmflow-tabs',
            role: 'tablist',
            'aria-label': 'KVMFlow',
            onKeyDown: (event: any) => {
              const ids = tabs.map(entry => entry.id);
              const index = ids.indexOf(tab);
              if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
                event.preventDefault();
                setTab(ids[(index + 1) % ids.length]);
              } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
                event.preventDefault();
                setTab(ids[(index - 1 + ids.length) % ids.length]);
              } else if (event.key === 'Home') {
                event.preventDefault();
                setTab(ids[0]);
              } else if (event.key === 'End') {
                event.preventDefault();
                setTab(ids[ids.length - 1]);
              }
            },
          },
            tabs.map(entry => {
              const badge = entry.id === 'devices' ? ((state.devices ?? []).length === 0 ? '!' : '')
                : entry.id === 'workflows' ? String((state.workflows ?? []).length || '')
                  : entry.id === 'recorder' ? (state.activeRecording === undefined ? '' : '●')
                    : entry.id === 'runs' ? (state.activeRun?.awaiting ? '!' : state.activeRun ? '●' : '')
                      : '';
              const alert = badge === '!' || (entry.id === 'recorder' && badge === '●');
              return h('button', {
                key: entry.id,
                type: 'button',
                role: 'tab',
                id: `kvmflow-tab-${entry.id}`,
                tabIndex: tab === entry.id ? 0 : -1,
                'aria-selected': tab === entry.id,
                'aria-controls': 'kvmflow-tabpanel',
                className: cn('kvmflow-tab', tab === entry.id ? 'active' : ''),
                onClick: () => setTab(entry.id),
              }, icon(entry.glyph, 15), h('span', null, t(entry.zh, entry.en)), badge === '' ? null : h('span', { className: cn('kvmflow-tab-badge', alert ? 'alert' : '') }, badge));
            }),
          ),
          h('div', { role: 'tabpanel', id: 'kvmflow-tabpanel', 'aria-labelledby': `kvmflow-tab-${tab}`, ref: tabPanelRef },
            retainLiveTab ? h('div', {
              key: 'live-pane',
              hidden: tab !== 'live',
              style: { display: tab === 'live' ? undefined : 'none' },
            }, h(LiveTab, { ...shared, key: deviceId, activeTab: tab === 'live', panelRef: tabPanelRef, newestFirst, setNewestFirst, setLinkPreview })) : null,
            tab === 'devices' ? h(DevicesTab, shared) : null,
            tab === 'recorder' ? h(RecorderTab, shared) : null,
            tab === 'workflows' ? h(WorkflowsTab, shared) : null,
            tab === 'runs' ? h(RunsTab, { ...shared, linkPreview }) : null,
            tab === 'settings' ? h(SettingsTab, shared) : null,
          ),
        );
      }

      function SettingsTab(shared: any): any {
        const { state, rpc, runRpc, refresh, t } = shared;
        const [settings, setSettings] = useState(state.settings ?? {
          aiAutoDecide: false, aiAutoRepair: true, aiDecideAfterSec: 10, reasoningEffort: '',
        });
        const [saveStatus, setSaveStatus] = useState('idle');
        useEffect(() => {
          if (state.settings !== undefined && state.settings !== null) setSettings(state.settings);
        }, [state.settings]);
        const save = async (patch: any): Promise<void> => {
          if (saveStatus === 'saving') return;
          setSaveStatus('saving');
          const value = await runRpc(t('保存设置', 'Save settings'), 'settings.set', { settings: patch });
          if (value === undefined) {
            setSettings(state.settings ?? settings);
            setSaveStatus('error');
            return;
          }
          setSettings(value.settings);
          await refresh();
          setSaveStatus('saved');
        };
        // Schema-driven sections so new settings only need another item here.
        const sections = [
          {
            id: 'ai',
            title: t('AI 自动化', 'AI automation'),
            items: [
              { kind: 'checkbox', key: 'aiAutoDecide', label: t('暂停等待人工时，超时后由 AI 自主判断下一步', 'After a pause times out, let the AI pick the next step from the screen') },
              { kind: 'checkbox', key: 'aiAutoRepair', label: t('遇阻时自动分析并另存草稿。自动应用需在执行时单独开启 AI 热修复。', 'Analyze blocks and save drafts. Applying them automatically requires enabling AI hot repair for the run.') },
              { kind: 'number', key: 'aiDecideAfterSec', label: t('AI 等待时间（秒）', 'AI delay (s)'), min: 3, max: 600 },
            ],
          },
        ];
        const renderItem = (item: any) => {
          if (item.kind === 'checkbox') {
            return h('label', { key: item.key, className: 'kvmflow-checkline' },
              h('input', {
                type: 'checkbox',
                checked: settings[item.key] === true || (item.key === 'aiAutoRepair' && settings[item.key] !== false),
                onChange: (event: any) => { void save({ [item.key]: event.target.checked }); },
              }),
              h('span', null, item.label),
            );
          }
          if (item.kind === 'number') {
            return h('label', { key: item.key, className: 'kvmflow-settings-field' },
              h('span', null, item.label),
              h('input', {
                className: 'kvmflow-input',
                type: 'number',
                min: item.min,
                max: item.max,
                key: settings[item.key] ?? 10,
                defaultValue: settings[item.key] ?? 10,
                disabled: item.disabled === undefined ? false : item.disabled(settings),
                onBlur: (event: any) => {
                  const previous = settings[item.key] ?? 10;
                  const raw = event.currentTarget.valueAsNumber;
                  const seconds = Number.isFinite(raw) ? Math.min(item.max, Math.max(item.min, Math.round(raw))) : previous;
                  event.currentTarget.value = String(seconds);
                  if (seconds !== previous) void save({ [item.key]: seconds });
                },
              }),
            );
          }
          return null;
        };
        return h(Card, { icon: 'gear', title: t('设置', 'Settings'), subtitle: saveStatus === 'saving' ? t('正在保存…', 'Saving…') : saveStatus === 'error' ? t('保存失败', 'Save failed') : saveStatus === 'saved' ? t('已保存', 'Saved') : undefined },
          h('fieldset', { className: 'kvmflow-settings', disabled: saveStatus === 'saving' },
            sections.map(section => h('div', { key: section.id, className: 'kvmflow-settings-group' },
              h('div', { className: 'kvmflow-settings-group-title' }, section.title),
              section.items.map(renderItem),
            )),
            h(ModelSettings, {settings,rpc,t,save}),
          ),
        );
      }

      function DevicesTab(shared: any): any {
        const { state, deviceId, setDeviceId, runRpc, refresh, busy, t } = shared;
        const [modalOpen, setModalOpen] = useState(false);
        const [editingId, setEditingId] = useState('');
        const EMPTY_FORM = {
          driver: 'linkr', name: '', baseUrl: '', token: '', notes: '',
          webUsername: '', webPassword: '', fingerprint: '',
        };
        const [form, setForm] = useState(EMPTY_FORM);
        const secure = form.driver !== 'linkr';
        const [pendingPin, setPendingPin] = useState('');
        const readPin = async () => {
          const value = await runRpc(t('读取设备证书', 'Inspect certificate'), 'device.certificate', { baseUrl: form.baseUrl });
          if (value) setPendingPin(value.fingerprint);
        };
        const editingDevice = (state.devices ?? []).find((device: any) => device.id === editingId);
        const openAdd = (): void => {
          setEditingId('');
          setPendingPin('');
          setForm(EMPTY_FORM);
          setModalOpen(true);
        };
        const openEdit = (device: any): void => {
          setEditingId(device.id);
          setPendingPin('');
          setForm({
            fingerprint: device.fingerprint ?? '',
            driver: device.driver ?? 'linkr',
            name: device.name ?? '',
            baseUrl: device.baseUrl ?? '',
            token: '',
            notes: device.notes ?? '',
            webUsername: device.username ?? '',
            webPassword: '',
          });
          setModalOpen(true);
        };
        const closeModal = (): void => {
          setModalOpen(false);
          setPendingPin('');
          setEditingId('');
          setForm(EMPTY_FORM);
        };
        const save = async (): Promise<void> => {
          if (editingId === '') {
            const value = await runRpc(t('添加设备', 'Add device'), 'device.add', {
              name: form.name,
              driver: form.driver,
              ...(secure ? { fingerprint: form.fingerprint } : {}),
              baseUrl: form.baseUrl,
              token: form.token,
              notes: form.notes,
              username: form.webUsername,
              ...(form.webPassword === '' ? {} : { password: form.webPassword }),
            });
            if (value !== undefined) {
              shared.notify(t('设备已添加', 'Device added'), 'ok');
              if (value.device?.id !== undefined) setDeviceId(value.device.id);
              closeModal();
              await refresh();
            }
          } else {
            // The frame mapping is detected from arriving frames, never typed:
            // saving the form must not overwrite a measurement.
            const patch: any = {
              id: editingId,
              name: form.name,
              driver: form.driver,
              ...(secure ? { fingerprint: form.fingerprint } : {}),
              baseUrl: form.baseUrl,
              notes: form.notes,
              username: form.webUsername,
            };
            if (typeof form.token === 'string' && form.token.trim() !== '') patch.token = form.token.trim();
            // An empty password field keeps the stored one, mirroring the token.
            if (typeof form.webPassword === 'string' && form.webPassword !== '') patch.password = form.webPassword;
            const value = await runRpc(t('保存设备', 'Save device'), 'device.update', patch);
            if (value !== undefined) {
              shared.notify(t('设备已保存', 'Device saved'), 'ok');
              closeModal();
              await refresh();
            }
          }
        };
        const remove = async (id: string): Promise<void> => {
          const value = await runRpc(t('删除设备', 'Remove device'), 'device.remove', { id });
          if (value !== undefined) {
            shared.notify(t('设备已删除', 'Device removed'), 'ok');
            if (deviceId === id) setDeviceId('');
            if (editingId === id) closeModal();
            await refresh();
          }
        };
        const identityChanged = editingId === '' || editingDevice?.baseUrl !== form.baseUrl || (editingDevice?.fingerprint ?? '') !== form.fingerprint;
        const canSave = busy === '' && form.baseUrl.trim() !== '' && (secure
          ? (!identityChanged || !!form.webPassword) && (!pendingPin || pendingPin === form.fingerprint)
          : editingId !== '' || form.token.trim() !== '');
        return h('div', null,
          h(Card, {
            icon: 'tune',
            title: t('KVM 设备', 'KVM devices'),
            subtitle: `${state.devices?.length ?? 0}`,
            actions: [
              h(Btn, { kind: 'primary', icon: 'plus', onClick: openAdd, disabled: busy !== '' }, t('添加设备', 'Add device')),
            ],
          },
            (state.devices ?? []).length === 0
              ? h('div', { className: 'kvmflow-empty' },
                h('div', { style: { marginBottom: '10px' } }, t('还没有配置 IP-KVM 设备。支持同时管理多台设备并随时切换。', 'No IP-KVM devices yet. You can manage multiple devices and switch between them at any time.')),
                h(Btn, { kind: 'primary', icon: 'plus', onClick: openAdd }, t('添加第一台设备', 'Add your first device')),
              )
              : h('div', { className: 'kvmflow-col' }, (state.devices ?? []).map((device: any) => h('div', {
                key: device.id,
                className: cn('kvmflow-device', device.id === deviceId ? 'selected' : ''),
              },
                h('div', null,
                  h('div', { className: 'kvmflow-device-name' }, device.name),
                  h('div', { className: 'kvmflow-muted kvmflow-mono' }, device.baseUrl),
                  h('div', { className: 'kvmflow-hint' }, [
                    hardwareNames[device.driver],
                    device.driver !== 'linkr' ? (device.fingerprint ? t('证书已固定', 'Pinned certificate') : 'HTTPS') : device.hasToken ? t('令牌已保存', 'token saved') : t('缺少令牌', 'token missing'),
                    device.driver !== 'linkr' ? (device.hasWebCredentials ? t('账号已配置', 'Account configured') : t('缺少密码', 'Missing password')) : device.hasWebCredentials ? t('视频账号已配置', 'video account set') : t('无视频账号', 'no video account'),
                    device.id === deviceId ? t('当前使用中', 'active') : '',
                  ].filter(Boolean).join(' · ')),
                  device.notes ? h('div', { className: 'kvmflow-hint' }, device.notes) : null,
                  device.viewMapping === undefined ? null : h('div', { className: 'kvmflow-hint' }, t(
                    `画面映射：左 ${Math.round(device.viewMapping.left * 100)}% 上 ${Math.round(device.viewMapping.top * 100)}% 右 ${Math.round(device.viewMapping.right * 100)}% 下 ${Math.round(device.viewMapping.bottom * 100)}%`,
                    `view mapping: left ${Math.round(device.viewMapping.left * 100)}% top ${Math.round(device.viewMapping.top * 100)}% right ${Math.round(device.viewMapping.right * 100)}% bottom ${Math.round(device.viewMapping.bottom * 100)}%`,
                  )),
                ),
                h('div', { className: 'kvmflow-actions' },
                  h(Btn, { small: true, icon: 'check', onClick: () => { setDeviceId(device.id); }, disabled: device.id === deviceId }, device.id === deviceId ? t('使用中', 'Active') : t('使用', 'Use')),
                  h(Btn, { small: true, icon: 'tune', onClick: () => openEdit(device) }, t('编辑', 'Edit')),
                  h(Btn, { small: true, icon: 'link', onClick: () => { void shared.probe(device.id); }, disabled: busy !== '' }, t('测试', 'Test')),
                  h(ConfirmButton, {
                    kind: 'danger',
                    disabled: busy !== '',
                    confirmTitle: t('删除设备', 'Remove device'),
                    confirmLabel: t(`确定要删除设备“${device.name}”吗？`, `Remove device "${device.name}"?`),
                    confirmDetail: t('该设备的访问令牌与 Web 账号将一并从 devices.json 移除。', 'Its access token and web credentials will also be removed from devices.json.'),
                    confirmAction: t('删除', 'Delete'),
                    cancelLabel: t('取消', 'Cancel'),
                    onConfirm: () => { void remove(device.id); },
                  }, t('删除', 'Remove')),
                ),
              ))),
          ),
          h(Modal, {
            open: modalOpen,
            title: editingId === '' ? t('添加 IP-KVM 设备', 'Add IP-KVM device') : t('编辑设备', 'Edit device'),
            subtitle: editingId === '' ? t('可添加多台设备，在顶部下拉框随时切换。', 'Add multiple devices and switch between them from the top bar.') : editingDevice?.baseUrl,
            onClose: closeModal,
            footer: h(React.Fragment, null,
              h(Btn, { onClick: closeModal }, t('取消', 'Cancel')),
              h(Btn, { kind: 'primary', icon: editingId === '' ? 'plus' : 'check', onClick: () => { void save(); }, disabled: !canSave }, editingId === '' ? t('添加', 'Add') : t('保存', 'Save')),
            ),
          },
            h('div', { className: 'kvmflow-form-grid' },
              h(Field, { label: t('设备类型', 'Device driver'), className: 'wide' },
                h('select', { className: 'kvmflow-select', value: form.driver, disabled: !!editingId, 'aria-label': t('设备类型', 'Device driver'), onChange: (event: any) => {
                  const driver = event.target.value;
                  setPendingPin('');
                  setForm({ ...EMPTY_FORM, driver, name: form.name, notes: form.notes, webUsername: driver !== 'linkr' ? 'admin' : '' });
                } },
                  h('option', { value: 'linkr' }, t('Radxa Linkr（公开 HTTP API + WebRTC）', 'Radxa Linkr (Public HTTP API + WebRTC)')),
                  h('option', { value: 'glkvm' }, 'GL.iNet Comet · GLKVM (WebRTC + HID)'),
                  h('option', { value: 'nanokvm' }, 'Sipeed NanoKVM Pro (H.264 / MJPEG + HID)'),
                ),
              ),
              h(Field, { label: t('名称', 'Name'), className: 'wide' },
                h('input', { className: 'kvmflow-input', value: form.name, placeholder: form.driver === 'nanokvm' ? 'NanoKVM Pro' : secure ? 'Comet Pro' : 'Lab Linkr', onChange: (event: any) => setForm({ ...form, name: event.target.value }) }),
              ),
              h(Field, { label: t('地址', 'Origin'), className: 'wide', hint: secure ? t('使用设备的局域网地址，默认 HTTPS。', 'Enter the LAN address. HTTPS is required.') : t('填 IP 或主机名即可，保存时会自动补全 http://。', 'An IP or host name is enough; http:// is added on save.') },
                h('input', {
                  className: 'kvmflow-input',
                  value: form.baseUrl,
                  placeholder: '192.168.1.100',
                  onChange: (event: any) => { setPendingPin(''); setForm({ ...form, baseUrl: event.target.value, fingerprint: '' }); },
                  disabled: busy !== '',
                  onBlur: () => setForm((current: any) => ({ ...current, baseUrl: normalizeBaseUrlInput(secure && current.baseUrl.trim() && !current.baseUrl.includes('://') ? 'https://' + current.baseUrl.trim() : current.baseUrl) })),
                }),
              ),
              secure ? h('details', { className: 'wide kvmflow-advanced' },
                h('summary', null, t('高级设置 · 设备证书', 'Advanced · Device certificate'),
                  pendingPin && pendingPin !== form.fingerprint ? t('（待核对）', ' (review required)') : ''),
                h(Field, { label: 'SHA-256', className: 'wide',
                hint: t('默认使用系统信任。自签名证书请读取并核对指纹，确认后仅信任该证书。', 'System trust by default. For a self-signed device, inspect and verify its fingerprint before pinning.') },
                h('div', { className: 'kvmflow-actions' },
                  h(Btn, { small: true, disabled: !!busy || !form.baseUrl.trim(), onClick: readPin }, t('读取指纹', 'Inspect certificate')),
                  pendingPin && pendingPin !== form.fingerprint ? h(Btn, { small: true, onClick: () => setForm({ ...form, fingerprint: pendingPin }) }, t('确认并固定', 'Verify and pin')) : null,
                  form.fingerprint ? h(Btn, { small: true, onClick: () => { setPendingPin(''); setForm({ ...form, fingerprint: '' }); } }, t('改用系统信任', 'Use system trust')) : null),
                h('div', { className: 'kvmflow-hint kvmflow-mono', style: { overflowWrap: 'anywhere' } }, pendingPin || form.fingerprint)),
              ) : h(Field, { label: t('访问令牌', 'Access token'), className: 'wide', hint: editingId === '' ? t('在 Linkr Web 控制台的“系统设置 → 访问令牌”中生成后粘贴到这里；保存为 devices.json（权限 0600）。', 'Generate one in the Linkr web console under System settings → Access tokens, then paste it here. Stored in devices.json with mode 0600.') : t('留空表示保留现有令牌。', 'Leave blank to keep the current token.') },
                h('input', { className: 'kvmflow-input', type: 'password', value: form.token, placeholder: editingId === '' ? 'radxa_linkr_…' : '••••••••', onChange: (event: any) => setForm({ ...form, token: event.target.value }) }),
              ),
              h(Field, { label: t('备注', 'Notes'), className: 'wide' },
                h('input', { className: 'kvmflow-input', value: form.notes, onChange: (event: any) => setForm({ ...form, notes: event.target.value }) }),
              ),
              h(Field, { label: secure ? t('设备用户名', 'Device username') : t('Web 用户名（实时视频用）', 'Web username (for live video)'), hint: secure ? t('使用设备本地账号。', 'Use a local device account.') : t('只有实时视频需要 Web 账号。', 'Only live video needs the web account.') },
                h('input', { className: 'kvmflow-input', value: form.webUsername, autoComplete: 'off', onChange: (event: any) => setForm({ ...form, webUsername: event.target.value }) }),
              ),
              h(Field, { label: t('Web 密码', 'Web password'), hint: secure && identityChanged ? t('保存到本机 devices.json（0600）。修改地址或证书后需重新输入。', 'Saved locally in devices.json (0600). Re-enter after changing address or certificate.') : editingId === '' ? t('与 Web 控制台登录密码相同（0600）。', 'Same as web console password (0600).') : t('留空表示保留现有密码。', 'Leave blank to keep stored password.') },
                h('input', { className: 'kvmflow-input', type: 'password', value: form.webPassword, autoComplete: 'new-password', placeholder: editingId === '' ? '' : (editingDevice?.hasWebCredentials ? '••••••••' : t('未设置', 'not set')), onChange: (event: any) => setForm({ ...form, webPassword: event.target.value }) }),
              ),
            ),
          ),
        );
      }

      function LiveTab(shared: any): any {
        const { state, deviceId, runRpc, rpc, log, logs, t, refresh, busy } = shared;
        const activeTab = shared.activeTab !== false;
        const panelRef = shared.panelRef;
        const { newestFirst, setNewestFirst } = shared;
        const inputLogRef = useRef(null);
        const inputRows = useMemo(() => {
          const recent = logs.slice(-80);
          return newestFirst ? recent.reverse() : recent;
        }, [logs, newestFirst]);
        React.useLayoutEffect(() => {
          const list = inputLogRef.current;
          if (activeTab && list) list.scrollTop = newestFirst ? 0 : list.scrollHeight;
        }, [activeTab, inputRows, newestFirst]);
        const device = (state.devices ?? []).find((entry: any) => entry.id === deviceId);
        const isGl = device?.driver === 'glkvm';
        const isNano = device?.driver === 'nanokvm';
        const isLinkr = device?.driver === 'linkr';
        const [hardware, setHardware] = useState(undefined);
        const [videoSize, setVideoSize] = useState(undefined);
        const [linkInfo, setLinkInfo] = useState(undefined);
        const [nativeEnabled, setNativeEnabled] = useState(() => {
          try { return window.localStorage.getItem('kvmflow.linkrInput.'+deviceId) !== 'http'; }
          catch { return true; }
        });
        const [ocrText, setOcrText] = useState('');
        const [previewWidth, setPreviewWidth] = useState(0);
        const [still, setStill] = useState('');
        const smartSession = state?.smartSession !== undefined && state.smartSession.deviceId === deviceId ? state.smartSession : undefined;
        const cuaSession = state?.cuaSession?.deviceId === deviceId ? state.cuaSession : undefined;
        const smartLocked = smartSession !== undefined && (smartSession.status === 'running' || smartSession.status === 'blocked');
        const smartHuman = smartSession?.status === 'human';
        const [takeoverMode, setTakeoverMode] = useState('demo');
        const privateInput = smartHuman && smartSession.takeoverMode === 'private';
        const unrecorded = privateInput || (smartHuman && smartSession.takeoverMode === 'temporary');
        const smartTarget = { recordingId: smartSession?.recordingId, controlEpoch: smartSession?.controlEpoch };
        const [recordMode, setRecordMode] = useState('manual');
        const [smartName, setSmartName] = useState('');
        const [actionLimit, setActionLimit] = useState('');
        const [sessionMode, setSessionMode] = useState(false);
        const [autoArrange, setAutoArrange] = useState(false);
        const [manualFinished, setManualFinished] = useState('');
        const [preferAgent, setPreferAgent] = useState(true);
        const nativePlanner = state.nativePlanner && preferAgent;
        const [smartGoal, setSmartGoal] = useState('');
        const [routeHint, setRouteHint] = useState('');
        const [smartExpected, setSmartExpected] = useState('');
        const [smartInput, setSmartInput] = useState('');
        const [smartNote, setSmartNote] = useState('');
        const [cancellingDraft, setCancellingDraft] = useState(false);
        // Wide mode gives the screen the whole panel instead of one grid column.
        const [wide, setWide] = useState(() => {
          try { return window.localStorage.getItem('kvmflow.wide') === '1'; } catch { return false; }
        });
        const toggleWide = useCallback(() => {
          setWide((current: boolean) => {
            const next = !current;
            try { window.localStorage.setItem('kvmflow.wide', next ? '1' : '0'); } catch { /* ignore */ }
            return next;
          });
        }, []);
        const [live, setLive] = useState(true);
        const [videoBusy, setVideoBusy] = useState(false);
        const [videoRevision, setVideoRevision] = useState(0);
        const [followMouse, setFollowMouse] = useState(false);
        const [localRelative, setLocalRelative] = useState(() => {
          try { return window.localStorage.getItem('kvmflow.mouseMode.'+deviceId)==='relative'; }
          catch { return false; }
        });
        const [mouseBusy, setMouseBusy] = useState(false);
        const runningHere = state.activeRun?.deviceId === deviceId;
        const videoLocked = !!deviceId && (runningHere || state.activeRecording?.deviceId === deviceId || smartLocked || smartHuman);
        const {
          features, active: previewActive, screenRef, videoRef, videoLive, videoStream, mjpeg, videoFps, interrupted, videoError, retry, protocol, canChoose, chooseMode,
          frame, frameError, capture, polling, frameIntervalMs, chooseFrameInterval, beginInput, sendLive, inputState, retryInput, inputActive, streamStats, nanoRtc, chooseNano, fallback,
        } = useDevicePreview(device, live, rpc, t, shared.reportDeviceHealth, {
          interactive: true,
          log,
          evidence: videoLocked,
          foreground: activeTab,
          ...(panelRef === undefined ? {} : { panelRef }),
        });
        // Share the selected Linkr's pending or live peer with the read-only
        // monitor. Never share the input channel or another device's video.
        React.useLayoutEffect(() => {
          if (!previewActive || protocol !== 'whep') return;
          shared.setLinkPreview({deviceId,stream:videoStream,interrupted,error:videoError,retry});
          return () => shared.setLinkPreview(undefined);
        }, [deviceId,previewActive,protocol,videoStream,interrupted,videoError,retry,shared.setLinkPreview]);
        const manualFrame = !features.snapshotPolling && (!live || !!videoError);
        const videoFallback = protocol === 'whep' && !!videoError;
        const videoConnecting = protocol === 'whep' && previewActive && !videoError && !videoLive;
        const deviceInfo = isLinkr ? linkInfo : hardware;
        const localMouse = isNano || (isLinkr && !device.hasWebCredentials);
        const modeKnown = localMouse || typeof deviceInfo?.absolute === 'boolean';
        const canChangeMouse = !isGl || hardware?.mouseModes;
        const relative = localMouse ? localRelative && !videoLocked : deviceInfo?.absolute === false;
        const changeMouse = async (value:string) => {
          if (videoLocked || mouseBusy || !canChangeMouse) return;
          const absolute = value === 'absolute';
          if (localMouse) {
            setLocalRelative(!absolute);
            try { window.localStorage.setItem('kvmflow.mouseMode.'+deviceId,value); } catch { /* optional */ }
            return;
          }
          setMouseBusy(true);
          try {
            const result = await rpc('mouse.mode',{deviceId,absolute});
            if (result.deviceId !== deviceId || result.absolute !== absolute) throw new Error(t('鼠标模式未确认。','Mouse mode not confirmed.'));
            const setInfo = isLinkr ? setLinkInfo : setHardware;
            setInfo(old=>({...old,absolute}));
          } catch (error:any) {
            shared.notify(error.message ?? String(error),'err');
            setVideoRevision(v=>v+1);
          } finally { setMouseBusy(false); }
        };
        const hardwareTitle = isLinkr ? 'Linkr' : isGl ? 'GL.iNet · ' + (hardware?.model || 'GLKVM') : 'Sipeed · NanoKVM Pro';
        const hiddenPeer = isLinkr && previewActive && !inputActive;
        const keyboardLocked = hiddenPeer || smartLocked || interrupted || videoBusy || mouseBusy || hardware?.keyboard === false;
        const pointerLocked = hiddenPeer || smartLocked || interrupted || videoBusy || mouseBusy || (isNano && videoLive && !videoSize) || deviceInfo?.mouse === false ||
          (relative && (videoLocked || !canChangeMouse)) ||
          (!videoLive && (!frame || !!frameError || !polling));
        const recordingElsewhere = state.activeRecording?.deviceId && state.activeRecording.deviceId !== deviceId;
        const nanoH264 = protocol === 'nano-rtc';
        const videoSettings = device && h(VideoSettings, {
          driver:device.driver, t, settings:deviceInfo?.videoSettings, needsLogin:isLinkr && !device.hasWebCredentials,
          locked:videoLocked, busy:videoBusy || mouseBusy,
          mouse:{ mode:modeKnown ? (relative ? 'relative' : 'absolute') : '', available:canChangeMouse && deviceInfo?.mouse !== false, change:changeMouse },
          nano:isNano ? { h264:nanoH264, available:nanoRtc, choose:chooseNano, fallback } : undefined,
          apply: async (key:string,value:string) => {
            setVideoBusy(true);
            try {
              await rpc('video.set',{deviceId,key,value,confirmed:true});
              shared.notify(t('已发送画面设置，请核对实际信号。','Video setting sent. Check the live signal.'),'ok');
              if (key==='edid' || key==='resolution' || isGl) {
                detected.current.size = '';
                setStill('');
                retry();
              }
              return true;
            } catch (error:any) {
              shared.notify(error.message ?? String(error),'err');
              return false;
            } finally {
              setVideoBusy(false);
              setVideoRevision(v=>v+1);
            }
          }
        });
        const liveInputAvailable = videoLive && isLinkr && !!sendLive && modeKnown && linkInfo?.mouse !== false;
        const liveInput = liveInputAvailable && nativeEnabled && !runningHere && !smartHuman &&
          (!state.activeRecording || recordingElsewhere) && !smartLocked;
        const displaySize = videoLive ? videoSize : frame;
        const source = videoLive ? protocol === 'mjpeg' ? 'MJPEG' : ['WebRTC',streamStats.codec || (nanoH264 ? 'H.264' : '')].filter(Boolean).join(' · ')
          : polling ? t('截图轮询','JPEG polling') : !live ? t('已暂停','Paused') : videoError ? t('未连接','Disconnected') : t('连接中','Connecting');
        const inputTransport = isNano ? 'WebSocket · USB HID' : isGl ? 'WebSocket · KVMD' :
          interrupted ? t('恢复中','Reconnecting') : liveInput ? 'WebRTC · DataChannel' : t('公开 API · HTTP','Public API · HTTP');
        const currentFps = protocol === 'mjpeg' ? hardware?.fps : videoFps;
        const deviceRows = [
          [t('预览信号','Preview'), source],
          [t('画面尺寸','Resolution'), displaySize ? displaySize.width+' × '+displaySize.height : '—'],
          [t('视频帧率','Video FPS'), videoLive && currentFps !== undefined ? currentFps+' fps' : '—'],
          [t('视频码率','Video bitrate'), videoLive && streamStats.kbps !== undefined ? streamStats.kbps+' kbps' : '—'],
          [t('往返延迟','Round trip'), videoLive && streamStats.rtt !== undefined ? streamStats.rtt+' ms' : '—'],
          [t('键鼠通道','Keyboard & mouse'),inputTransport],
          ...(isNano ? [
            [t('系统镜像','System image'),hardware?.imageVersion || '—'],
            [t('HDMI 采集','HDMI capture'),hardware?.captureEnabled === undefined ? '—' : hardware.captureEnabled ? t('已启用','Enabled') : t('已禁用','Disabled')],
            [t('USB 模式','USB mode'),hardware?.hidMode || '—'],
          ] : isGl ? [
            [t('输入信号','Source'),hardware?.source || '—'],
            [t('采集帧率','Capture rate'),hardware?.fps ? hardware.fps+' fps' : '—'],
            [t('编码能力','Codecs'),[hardware?.h264 && 'H.264', hardware?.h265 && 'H.265'].filter(Boolean).join(' / ') || '—'],
            [t('键盘','Keyboard'),hardware?.keyboard === undefined ? '—' : hardware.keyboard ? t('在线','Online') : t('离线','Offline')],
            ...(hardware?.ocr ? [[t('设备 OCR','On-device OCR'),hardware.ocr]] : []),
          ] : []),
        ];
        const inputHint = !nativeEnabled ? t('已选择公开 API。','Public API selected.')
          : videoLocked ? t('录制、接管和执行期间使用公开 API。','Recording, takeover and playback use the public API.')
          : !device?.hasWebCredentials ? t('实时键鼠需要 Web 账号。','Live input requires a web account.')
          : !live ? t('恢复视频后可使用实时键鼠。','Resume video to use live input.')
          : !protocol || videoFallback ? t('截图轮询时使用公开 API，恢复视频后自动切回。','Polling uses the public API. Live input returns with video.')
          : interrupted || videoConnecting || inputState === 'connecting' ? t('正在连接实时键鼠…','Connecting live input…')
          : inputState === 'recovering' ? t('实时键鼠已断开，正在自动重连。','Live input dropped. Reconnecting.')
          : !sendLive ? t('实时键鼠未连接，暂用公开 API。','Live input unavailable. Using the public API.')
          : linkInfo?.absolute === undefined ? t('未确认鼠标模式，暂用公开 API。','Mouse mode unknown. Using the public API.')
          : !liveInputAvailable ? t('设备鼠标已禁用。','The device mouse is disabled.')
          : t('文本、录制和工作流使用公开 API。','Text, recordings and workflows use the public API.');
        const ocrAvailable = hardware?.ocr && !smartLocked && !unrecorded && (!state.activeRecording || recordingElsewhere) && !runningHere && previewActive;
        const [pressed, setPressed] = useState({});
        const [focused, setFocused] = useState(false);
        const [text, setText] = useState('');
        const [textHistory, setTextHistory] = useState([]);
        const [historyCursor, setHistoryCursor] = useState(-1);
        const [historyOpen, setHistoryOpen] = useState(false);
        useEffect(() => {
          setText('');
          setPressed({});
          setHistoryOpen(false);
          setHistoryCursor(-1);
          setSmartNote('');
        }, [deviceId, smartSession?.controlEpoch, smartHuman]);
        const [customShortcuts, setCustomShortcuts] = useState(readCustomShortcuts);
        const [hiddenPresets, setHiddenPresets] = useState(readHiddenPresets);
        const saveHiddenPresets = useCallback((next: string[]) => {
          setHiddenPresets(next);
          try { window.localStorage.setItem('kvmflow.shortcuts.hidden', JSON.stringify(next)); } catch { /* ignore */ }
        }, []);
        const visiblePresets = DEFAULT_SHORTCUTS.filter(entry => !hiddenPresets.includes(entry.label));
        const [shortcutOpen, setShortcutOpen] = useState(false);
        const [shortcutLabel, setShortcutLabel] = useState('');
        const [shortcutKeys, setShortcutKeys] = useState('');
        const [shortcutError, setShortcutError] = useState('');
        const [shortcutManual, setShortcutManual] = useState(false);
        const [heldModifiers, setHeldModifiers] = useState([]);
        const captureRef = useRef(null);
        useEffect(() => {
          if (!shortcutOpen || shortcutManual) return undefined;
          // Focus the capture area once it exists so the next keystroke lands here
          // instead of the page or the label field.
          const timer = setTimeout(() => captureRef.current?.focus?.(), 30);
          return () => clearTimeout(timer);
        }, [shortcutOpen, shortcutManual]);
        const saveCustomShortcuts = useCallback((next: Array<{ label: string; keys: string[] }>) => {
          setCustomShortcuts(next);
          try { window.localStorage.setItem('kvmflow.shortcuts', JSON.stringify(next)); } catch { /* ignore */ }
        }, []);
        /**
         * Save one chord and close the dialog; a repeated label replaces that entry.
         * Nothing is ever dropped behind the user's back: at the storage ceiling
         * the dialog reports it and keeps every existing shortcut.
         */
        const commitShortcut = (keys: string[]): void => {
          const label = shortcutLabel.trim() !== '' ? shortcutLabel.trim() : formatShortcutKeys(keys);
          const replaced = customShortcuts.some(entry => entry.label === label);
          if (!replaced && customShortcuts.length >= MAX_CUSTOM_SHORTCUTS) {
            setShortcutError(t(`最多保存 ${MAX_CUSTOM_SHORTCUTS} 个自定义快捷键，已达上限；请先删除不用的。`, `At most ${MAX_CUSTOM_SHORTCUTS} custom shortcuts; delete one first.`));
            return;
          }
          saveCustomShortcuts([...customShortcuts.filter(entry => entry.label !== label), { label, keys }]);
          shared.notify(t(`已添加快捷键 ${label}`, `Shortcut ${label} added`), 'ok');
          closeShortcutDialog();
        };
        const closeShortcutDialog = (): void => {
          setShortcutOpen(false);
          setShortcutLabel('');
          setShortcutKeys('');
          setShortcutError('');
          setShortcutManual(false);
          setHeldModifiers([]);
        };
        const addManualShortcut = (): void => {
          const keys = parseShortcutKeys(shortcutKeys);
          if (keys === undefined) {
            setShortcutError(t('请填写有效按键，例如 Ctrl+Alt+Del、F2、Alt+Tab（最多 4 个键）。', 'Enter a valid chord, e.g. Ctrl+Alt+Del, F2, Alt+Tab (up to 4 keys).'));
            return;
          }
          commitShortcut(keys);
        };
        /**
         * Record real key presses: modifiers accumulate while held, and the first
         * non-modifier key finishes the chord and saves it.
         */
        const captureKeyDown = (event: any): void => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.repeat) return;
          const code: string = typeof event.code === 'string' ? event.code : '';
          if (code === '') return;
          const modifier = canonicalModifier(code);
          if (modifier !== undefined) {
            setHeldModifiers((current: string[]) => (current.includes(modifier) ? current : [...current, modifier]));
            return;
          }
          commitShortcut([...orderModifiers(heldModifiers), code]);
        };
        const captureKeyUp = (event: any): void => {
          if (event.target !== event.currentTarget) return;
          const modifier = canonicalModifier(typeof event.code === 'string' ? event.code : '');
          if (modifier === undefined) return;
          event.preventDefault();
          setHeldModifiers((current: string[]) => current.filter(code => code !== modifier));
        };
        useEffect(() => {
          let cancelled = false;
          void rpc('history.list').then(async (value: any) => {
            if (cancelled) return;
            const disk: string[] = Array.isArray(value?.items) ? value.items : [];
            if (disk.length > 0) {
              setTextHistory(disk);
              return;
            }
            // One-time migration from earlier localStorage history into ~/.dsh/kvmflow/text-history.txt.
            try {
              const raw = window.localStorage.getItem('kvmflow.textHistory');
              const legacy = raw ? JSON.parse(raw) : [];
              if (Array.isArray(legacy) && legacy.length > 0) {
                const cleaned = legacy.filter((item: unknown) => typeof item === 'string' && item !== '');
                for (const item of [...cleaned].reverse()) {
                  await rpc('history.add', { text: item }).catch(() => {});
                }
                if (!cancelled) setTextHistory(cleaned);
                window.localStorage.removeItem('kvmflow.textHistory');
              }
            } catch {
              /* ignore */
            }
          }).catch(() => {});
          return () => { cancelled = true; };
        }, [rpc]);
        // The target's screen inside the frame, when the frame is letterboxed.
        const [mapping, setMapping] = useState(device?.viewMapping);
        const [pointer, setPointer] = useState(undefined);
        useEffect(() => { if (!videoLive) setVideoSize(undefined); }, [videoLive]);
        const detected = useRef({ size: '', persisted: JSON.stringify(device?.viewMapping ?? null) });

        useEffect(() => {
          setMapping(device?.viewMapping);
          detected.current = { size: '', persisted: JSON.stringify(device?.viewMapping ?? null) };
        }, [device?.id, JSON.stringify(device?.viewMapping ?? null)]);
        const applyDetected = useCallback(async (image: any) => {
          if (image.tagName === 'VIDEO' && image.readyState < 2) return;
          const size = `${image.tagName}:${image.videoWidth || image.naturalWidth}x${image.videoHeight || image.naturalHeight}`;
          if (detected.current.size === size) return;
          const next = detectContentMapping(image);
          if (next === null) return;
          detected.current.size = size;
          const serialized = JSON.stringify(next ?? null);
          setMapping(next);
          if (serialized === detected.current.persisted) return;
          detected.current.persisted = serialized;
          try {
            await rpc('device.update', { id: deviceId, viewMapping: next ?? null });
            log('info', next === undefined
              ? 'Frame covers the whole target screen; click mapping is 1:1.'
              : `Detected a letterboxed target area (${(next.right - next.left).toFixed(3)}×${(next.bottom - next.top).toFixed(3)} of the frame); mapping clicks to it.`);
          } catch (error: any) {
            shared.notify(error.message ?? String(error), 'err');
          }
        }, [deviceId, rpc, log, shared]);
        // NanoKVM can change the active area without changing frame size.
        // Recheck after a cold HDMI connection even when onload fired once.
        useEffect(() => {
          if (!isNano || !videoLive || !activeTab) return;
          const remeasure = () => {
            const image = videoRef.current ?? screenRef.current?.querySelector('img');
            if (!image || !('videoWidth' in image ? image.videoWidth : image.naturalWidth)) return;
            detected.current.size = '';
            void applyDetected(image);
          };
          const timer = setTimeout(remeasure, 2500);
          const interval = setInterval(remeasure, 15000);
          return () => { clearTimeout(timer); clearInterval(interval); };
        }, [isNano, videoLive, activeTab, deviceId, videoRevision]);
        const inspectVideo = (element: any) => {
          if (!element.videoWidth || !element.videoHeight) return;
          setVideoSize({ width: element.videoWidth, height: element.videoHeight });
          // WebRTC metadata can arrive before the decoder presents any pixels.
          const presented = () => {
            if (videoRef.current === element && element.srcObject) void applyDetected(element);
          };
          if (element.requestVideoFrameCallback) element.requestVideoFrameCallback(presented);
          else requestAnimationFrame(presented);
        };
        useEffect(() => {
          const element = screenRef.current;
          if (element === null || element === undefined) return undefined;
          const listener = (event: any): void => wheelHandler.current(event);
          element.addEventListener('wheel', listener, { passive: false });
          // A press released outside the screen never reaches the element, so the
          // target would keep the button down. Window-level pointerup covers it,
          // and pointerleave covers dragging off the edge.
          const onPointerUp = (event: any): void => {
            if (heldButton.current === 0) return;
            if (typeof element.contains === 'function' && event.target !== null && element.contains(event.target)) return;
            releaseHeldRef.current();
          };
          const onPointerLeave = (): void => { releaseHeldRef.current(); };
          window.addEventListener('pointerup', onPointerUp, true);
          element.addEventListener('pointerleave', onPointerLeave);
          return () => {
            element.removeEventListener('wheel', listener);
            window.removeEventListener('pointerup', onPointerUp, true);
            element.removeEventListener('pointerleave', onPointerLeave);
          };
        }, [deviceId]);
        useEffect(() => {
          if (!features.reportsHardware || !previewActive || mouseBusy) return;
          let active = true;
          const update = () => {
            void rpc('device.capabilities', { deviceId }).then((value: any) => {
              if (active) {
                setHardware(value.capabilities);
                shared.reportDeviceHealth?.(deviceId, 'ok');
              }
            }).catch(() => { if (active) shared.reportDeviceHealth?.(deviceId,'err'); });
          };
          update();
          const timer = setInterval(update, 15000);
          return () => { active = false; clearInterval(timer); };
        }, [features.reportsHardware, deviceId, previewActive, videoLive, rpc, shared.reportDeviceHealth, videoRevision, mouseBusy]);
        useEffect(() => {
          if (!isLinkr || !previewActive || !device?.hasWebCredentials || videoConnecting || mouseBusy) return;
          let active = true;
          let timer: ReturnType<typeof setTimeout>;
          const update = async (first:boolean) => {
            const info = await rpc('video.status', {deviceId}).catch(() => undefined);
            if (!active) return;
            if (info?.available) setLinkInfo(previous=>({...info,firmware:info.firmware || previous?.firmware}));
            if (first && (videoRevision || !info?.firmware || info.absolute === undefined || info?.videoSettings?.length !== 2))
              timer = setTimeout(()=>void update(false),2500);
          };
          void update(true);
          return () => { active=false; clearTimeout(timer); };
        },[deviceId, device?.hasWebCredentials, isLinkr, previewActive, rpc, videoRevision, videoConnecting, mouseBusy]);
        useEffect(() => {
          if (!ocrText) return;
          if (!ocrAvailable) { setOcrText(''); return; }
          const timer = setTimeout(() => setOcrText(''), 30000);
          return () => clearTimeout(timer);
        }, [ocrText, ocrAvailable]);
        const send = useCallback(async (events: any[], label: string, quiet = false) => {
          if (deviceId === '') {
            shared.notify(t('请先选择设备。', 'Select a device first.'), 'warn');
            return;
          }
          if (smartLocked) {
            shared.notify(
              smartSession?.status === 'blocked'
                ? t('AI 正在等待你的处理，请先在录制面板补充提示词或点击“人工接管”。', 'AI needs your help; guide it or take over from the recording panel first.')
                : t('AI 正在操作目标机，请先在录制面板点击“人工接管”。', 'AI is driving the target; take over from the recording panel first.'),
              'warn',
            );
            return;
          }
          const done = beginInput();
          try {
            if (liveInput && !events.some(e => e[0] === 'text')) await sendLive!(events);
            else await rpc('screen.control', { deviceId, events, ...(smartHuman ? smartTarget : {}) });
            if (!quiet && !unrecorded) log('info', label);
          } catch (error: any) {
            shared.notify(error.message ?? String(error), 'err');
          } finally { done?.(); }
        }, [deviceId, rpc, log, shared, t, smartLocked, smartSession, beginInput, liveInput, sendLive]);
        const relativeMouse = useRelativeMouse(screenRef, relative && !pointerLocked && activeTab && previewActive, send);
        // Measure the rendered image, never the padded/bordered wrapper, and then
        // convert the image point into the target's absolute HID space.
        const point = (event: any, useMapping = true): { x: number; y: number; frameX: number; frameY: number } => {
          const stage = event.currentTarget as any;
          const image = stage !== null && typeof stage.querySelector === 'function' ? stage.querySelector('img, video') : null;
          const rect = (image ?? stage).getBoundingClientRect();
          const frameX = clamp01((event.clientX - rect.left) / Math.max(1, rect.width));
          const frameY = clamp01((event.clientY - rect.top) / Math.max(1, rect.height));
          const target = frameToTargetPoint(useMapping ? mapping : undefined, frameX, frameY);
          return { x: target.x, y: target.y, frameX, frameY };
        };
        // A button pressed in the screen and released outside it would otherwise
        // stay pressed on the target, which looks like a stuck drag.
        const heldButton = useRef(0);
        const lastPoint = useRef({ x: 0.5, y: 0.5 });
        const dragAt = useRef(0);
        // Retain only the newest hover while a USB report is in flight.
        // Button down/up, scroll, recording and playback never use this path.
        const hover = useRef({busy:false, pending:false, timer:undefined});
        const cancelHover = () => {
          hover.current.pending = false;
          clearTimeout(hover.current.timer);
          hover.current.timer = undefined;
        };
        useEffect(() => cancelHover, [deviceId,followMouse,videoLocked,videoLive,pointerLocked,activeTab]);
        const scheduleHover = () => {
          const state = hover.current;
          if (state.busy || state.timer || !state.pending) return;
          state.timer = setTimeout(async () => {
            state.timer = undefined;
            if (!state.pending || heldButton.current) return;
            state.pending = false;
            state.busy = true;
            const {x,y} = lastPoint.current;
            try {
              await rpc('screen.control',{deviceId,events:[['mouse_abs',0,x,y,0,0]],previewMove:true});
            } catch (error:any) {
              cancelHover();
              setFollowMouse(false);
              shared.notify(error.message ?? String(error),'err');
            } finally { state.busy = false; scheduleHover(); }
          }, 16);
        };
        // Native listeners outlive one render, so they reach the current closure
        // through this ref instead of capturing a stale one.
        const releaseHeldRef = useRef((): void => {});
        const releaseHeld = (): void => {
          if (heldButton.current === 0) return;
          const button = heldButton.current;
          heldButton.current = 0;
          const { x, y } = lastPoint.current;
          void send([['mouse_abs', 0, x, y, 0, 0]], `release ${button} on leave`);
        };
        releaseHeldRef.current = releaseHeld;
        const mouseDown = (event: any): void => {
          cancelHover();
          if (pointerLocked) { if (!keyboardLocked) screenRef.current?.focus(); return; }
          event.preventDefault();
          screenRef.current?.focus();
          if (relative) { relativeMouse.down(event); return; }
          const { x, y } = point(event);
          const button = event.button === 2 ? 2 : event.button === 1 ? 4 : 1;
          heldButton.current = button;
          lastPoint.current = { x, y };
          // Let the first move through immediately so a drag starts crisply;
          // later moves then coalesce to the device's request budget.
          dragAt.current = Date.now() - 200;
          setPointer({ x, y });
          void send([['mouse_abs', 0, x, y, 0, 0], ['mouse_abs', button, x, y, 0, 0]], `mouse down ${button} @ ${x.toFixed(3)},${y.toFixed(3)}`);
        };
        const mouseUp = (event: any): void => {
          if (relative) { relativeMouse.up(event); return; }
          if (smartLocked || !heldButton.current) return;
          event.preventDefault();
          const { x, y } = point(event);
          heldButton.current = 0;
          lastPoint.current = { x, y };
          setPointer({ x, y });
          void send([['mouse_abs', 0, x, y, 0, 0]], `mouse up @ ${x.toFixed(3)},${y.toFixed(3)}`);
        };
        // Linkr wheel steps are -20..20, where one detent is one step. Browsers
        // report pixels (100 per detent), lines, or pages, and a precision
        // trackpad reports fractions, so deltas accumulate until they reach a
        // whole step instead of being rounded away.
        const wheelAccum = useRef({ x: 0, y: 0 });
        const wheelDelta = (event: any): { steps: number; stepsX: number } => {
          // A browser reports positive deltaY when the user scrolls down, and
          // Linkr's positive wheelY also scrolls the target down, so the sign
          // carries through unchanged. (Verified on hardware: wheelY +3 advanced
          // an alphabetical list forward.)
          const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
          wheelAccum.current.y = clampStep(wheelAccum.current.y + (event.deltaY * unit) / 100);
          wheelAccum.current.x = clampStep(wheelAccum.current.x + (event.deltaX * unit) / 100);
          const steps = Math.trunc(wheelAccum.current.y);
          const stepsX = Math.trunc(wheelAccum.current.x);
          wheelAccum.current.y -= steps;
          wheelAccum.current.x -= stepsX;
          return { steps, stepsX };
        };
        const clampStep = (value: number): number => (Number.isFinite(value) ? Math.max(-20, Math.min(20, value)) : 0);
        // React installs `wheel` passively at its root, so preventDefault() in a
        // synthetic handler is ignored and the page scrolls. Attach the wheel
        // listener directly with passive:false; the ref keeps the closure fresh
        // without re-registering on every frame.
        const wheelHandler = useRef((event: any): void => {});
        const wheel = (event: any): void => {
          cancelHover();
          // The page must not scroll while the pointer is over the target; the
          // gesture belongs to the remote machine.
          event.preventDefault();
          event.stopPropagation();
          if (!deviceId || pointerLocked) return;
          const { steps, stepsX: rawStepsX } = wheelDelta(event);
          const stepsX = isNano ? 0 : rawStepsX;
          if (steps === 0 && stepsX === 0) return;
          if (relative) { relativeMouse.wheel(steps,stepsX); return; }
          const { x, y } = point(event);
          setPointer({ x, y });
          void send([['mouse_abs', 0, x, y, steps, stepsX]], `wheel ${steps}${stepsX === 0 ? '' : `,${stepsX}`}`);
        };
        wheelHandler.current = wheel;
        const keyDown = (event: any): void => {
          if (relative && event.code === 'Escape') { relativeMouse.stop(); return; }
          if (keyboardLocked) return;
          // Tab must move focus back out of the capture surface; forwarding it
          // would trap keyboard users inside the screen.
          if (event.key === 'Tab') return;
          if (event.repeat) { event.preventDefault(); return; }
          event.preventDefault();
          event.stopPropagation();
          setPressed(current => ({ ...current, [event.code]: true }));
          void send([['keyboard', event.code, true]], `key down ${event.code}`);
        };
        const keyUp = (event: any): void => {
          if (relative && event.code === 'Escape') return;
          if (smartLocked || (keyboardLocked && !pressed[event.code])) return;
          if (event.key === 'Tab') return;
          event.preventDefault();
          event.stopPropagation();
          setPressed(current => {
            const next = { ...current };
            delete next[event.code];
            return next;
          });
          void send([['keyboard', event.code, false]], `key up ${event.code}`);
        };
        const shortcut = (keys: string[]): void => {
          if (keyboardLocked) return;
          const events: any[] = keys.map(key => ['keyboard', key, true]);
          events.push(['delay', 80]);
          for (const key of [...keys].reverse()) events.push(['keyboard', key, false]);
          void send(events, `shortcut ${keys.join('+')}`);
        };
        const sendTextValue = (raw: string): void => {
          if (keyboardLocked) return;
          if (raw === '') return;
          const events: any[] = [];
          for (let index = 0; index < raw.length; index += 120) events.push(['text', raw.slice(index, index + 120)]);
          void send(events, `text ${Math.min(raw.length, 60)}${raw.length > 60 ? '…' : ''}`);
          if (unrecorded) return;
          setTextHistory((current: string[]) => [raw, ...current.filter(item => item !== raw)].slice(0, 100));
          void rpc('history.add', { text: raw }).then((value: any) => {
            if (Array.isArray(value?.items)) setTextHistory(value.items);
          }).catch(() => {});
          setHistoryCursor(-1);
        };
        const typeText = (): void => {
          if (text === '') return;
          sendTextValue(text);
          setText('');
        };
        const recording = recordingElsewhere ? undefined : state.activeRecording;
        const draft = shared.recordDraft;
        const setDraft = shared.setRecordDraft;
        const stepName = draft.stepName;
        const stepDesc = draft.stepDesc;
        const recordName = draft.name;
        const setStepName = (value: string) => setDraft({ ...draft, stepName: value });
        const setStepDesc = (value: string) => setDraft({ ...draft, stepDesc: value });
        const setRecordName = (value: string) => setDraft({ ...draft, name: value });
        const startSmartRecording = async (): Promise<void> => {
          if (smartGoal.trim() === '') {
            shared.notify(t('请先填写 AI 要完成的任务目标。', 'Describe the goal for the AI first.'), 'warn');
            return;
          }
          const value = await runRpc(t('启动 AI 智能录制', 'Start AI smart recording'), 'smart.start', {
            deviceId,
            ...(smartName.trim() === '' ? {} : { name: smartName.trim() }),
            mode: sessionMode ? 'session' : 'panel',
            ...(!sessionMode && autoArrange ? { autoArrange: true } : {}),
            ...(!sessionMode ? { planner: preferAgent ? 'auto' : 'single' } : {}),
            ...(!sessionMode && actionLimit !== '' ? { maxInputs: Number(actionLimit) } : {}),
            description: smartGoal.trim(),
            goal: smartGoal.trim(),
            routeHint: routeHint.trim(),
            expected: smartExpected.trim(),
          });
          if (value === undefined) return;
          if (sessionMode) await shared.handPrompt(
            value.prompt,
            t('录制提示已填入新会话，点击发送后 AI 才会操作设备。', 'Recording prompt ready in a new session. Send it to start control.'),
            t('未能自动打开 AI 会话，请复制页面顶部显示的提示词手动启动。', 'Could not open an AI session; copy the prompt shown at the top of the page.'),
          );
          setSmartName('');
          setSmartGoal('');
          setRouteHint('');
          setSmartExpected('');
          await refresh();
        };
        const startBackgroundCua = async (): Promise<void> => {
          if (smartGoal.trim() === '') {
            shared.notify(t('请先填写 CUA 要完成的任务目标。', 'Describe the goal for CUA first.'), 'warn');
            return;
          }
          const value = await runRpc(t('启动后台 KVM CUA', 'Start background KVM CUA'), 'cua.start', {
            deviceId,
            ...(smartName.trim() === '' ? {} : { name: smartName.trim() }),
            goal: smartGoal.trim(),
            ...(smartExpected.trim() === '' ? {} : { expected: smartExpected.trim() }),
          });
          if (value !== undefined) {
            shared.notify(t('后台 KVM CUA 已开始：模型直接在 Host 侧观察原始画面并操作，不占用窗口。', 'Background KVM CUA started: it reads full-resolution frames and drives the target from the Host, without a window.'), 'ok');
            await refresh();
          }
        };
        const stopBackgroundCua = async (): Promise<void> => {
          const value = await runRpc(t('停止后台 KVM CUA', 'Stop background KVM CUA'), 'cua.stop');
          if (value !== undefined) await refresh();
        };
        const dismissBackgroundCua = async (): Promise<void> => {
          const value = await runRpc(t('关闭后台 CUA 记录', 'Dismiss background CUA session'), 'cua.clear');
          if (value !== undefined) await refresh();
        };
        const sendSmartGuidance = async (): Promise<void> => {
          const text = smartInput.trim();
          if (text === '') return;
          const value = await runRpc(t('发送补充提示', 'Send guidance'), 'smart.guidance', { ...smartTarget, text });
          if (value === undefined) return;
          setSmartInput('');
          shared.notify(t('已提交提示，AI 下次检查进度或观察画面时会收到。', 'Guidance queued for the next observation or check-in.'), 'ok');
          await refresh();
        };
        const requestTakeover = async (): Promise<void> => {
          const value = await runRpc(t('人工接管', 'Take over'), 'smart.takeover', { ...smartTarget, mode: takeoverMode });
          if (value === undefined) return;
          shared.notify(t('已接管目标机。', 'You have control.'), 'ok');
          await refresh();
        };
        const handBackToAi = async (): Promise<void> => {
          const value = await runRpc(t('交还 AI 继续', 'Hand back to AI'), 'smart.handback', { ...smartTarget, ...(privateInput ? {} : { note: smartNote.trim() }) });
          if (value === undefined) return;
          setSmartNote('');
          shared.notify(t('已交还 AI，AI 会重新确认画面后继续。', 'Handed back to AI; it will verify the screen and continue.'), 'ok');
          await refresh();
        };
        const stopSmartRecording = async (): Promise<void> => {
          const value = await runRpc(t('停止 AI 录制', 'Stop AI recording'), 'smart.stop', smartTarget);
          if (value === undefined) return;
          shared.notify(t('AI 录制已停止，事件、截图和上下文都已保存。', 'AI recording stopped; events, screenshots, and context were saved.'), 'ok');
          await refresh();
        };
        const clearSmartSession = async (): Promise<void> => {
          const value = await runRpc(t('关闭智能录制面板', 'Dismiss smart recording'), 'smart.clear', smartTarget);
          if (value === undefined) return;
          await refresh();
        };
        const openReview = (session: any) => {
          shared.setRecordDraft((current: any) => ({ ...current, reviewId: session.recordingId }));
          shared.setTab('recorder');
        };
        const cancelLiveDraft = async (id: string): Promise<void> => {
          if (id === '' || cancellingDraft) return;
          setCancellingDraft(true);
          try {
            const value = await rpc('record.cancelDraft', { id });
            shared.notify(value?.reason === 'CANCELLED'
              ? t('已取消编排，已就绪的进度已保留。可继续编排。', 'Drafting cancelled; ready progress was kept for continuation.')
              : t('已请求取消编排。', 'Cancellation requested.'), 'warn');
            await refresh();
          } catch (error: any) {
            shared.notify(error?.message ?? String(error), 'err');
          } finally {
            setCancellingDraft(false);
          }
        };
        const smartLogLabel = (kind: string): string => {
          switch (kind) {
            case 'start': return t('开始', 'start');
            case 'note': return t('进展', 'note');
            case 'step': return t('步骤', 'step');
            case 'blocked': return t('阻塞', 'blocked');
            case 'guidance': return t('补充', 'guide');
            case 'takeover': return t('接管', 'take');
            case 'handback': return t('交还', 'back');
            case 'done': return t('完成', 'done');
            case 'failed': return t('失败', 'fail');
            case 'stopped': return t('停止', 'stop');
            case 'workflow': return t('工作流', 'flow');
            default: return kind;
          }
        };
        const renderSmartCardBody = (session: any): any => {
          const draftStatus = state.drafts?.[session.recordingId];
          const status = smartStatusLabel(t, session.waitingForAgent ? 'waiting' : session.status);
          const phase = ({
            observe: t('读取当前画面', 'Observing the screen'),
            plan: t('核对上一步并判断下一步', 'Checking progress and planning'),
            locate: t('定位控件', 'Locating the control'),
            confirm: t('复核点击位置', 'Checking the click point'),
            send: t('发送操作', 'Sending input'),
            wait: t('等待画面更新', 'Waiting for the screen'),
            verify: t('核验结果', 'Verifying the result'),
            recover: t('重新观察', 'Observing again'),
          } as Record<string, string>)[session.panelPhase];
          const active = session.status === 'running' || session.status === 'blocked' || session.status === 'human';
          const log = Array.isArray(session.log) ? session.log.slice(-40) : [];
          return h('div', { className: 'kvmflow-col' },
            h('div', { className: 'kvmflow-row', style: { justifyContent: 'space-between', gap: '6px' } },
              h(StatusPill, { tone: status.tone }, status.label),
              h('span', { className: 'kvmflow-hint kvmflow-mono' }, session.recordingId),
            ),
            h('div', { className: 'kvmflow-kv' },
              h('dt', null, t('名称', 'Name')), h('dd', null, session.recordingName),
              h('dt', null, t('目标', 'Goal')), h('dd', null, session.goal),
              session.routeHint ? h('dt', null, t('操作路线', 'Route')) : null,
              session.routeHint ? h('dd', null, session.routeHint) : null,
              session.expected === '' ? null : h('dt', null, t('预期结果', 'Expected')),
              session.expected === '' ? null : h('dd', null, session.expected),
              ...(recording !== undefined && recording.id === session.recordingId ? [
                h('dt', { key: 'events-k' }, t('事件', 'Events')), h('dd', { key: 'events-v' }, String(recording.eventCount)),
                h('dt', { key: 'steps-k' }, t('步骤', 'Steps')), h('dd', { key: 'steps-v' }, String(recording.stepCount)),
              ] : []),
            ),
            h(ObservationSummary, { stats: session.observation, t }),
            session.status === 'running'
              ? h('div', { className: 'kvmflow-smart-banner' },
                h('div', { className: 'kvmflow-smart-title' }, h('span', { className: 'kvmflow-dot brand' }), session.waitingForAgent ? status.label : phase ?? t('AI 正在操作目标机', 'AI is driving the target')),
                phase && session.note ? h('div', { className: 'kvmflow-hint' }, t('最近操作 · ', 'Latest action · '), session.note) : null,
                session.recovery ? h('div', { role: 'status' }, session.recovery) : null,
                h('div', { className: 'kvmflow-hint', style: { margin: 0 } }, session.waitingForAgent ? t('请在新会话中发送录制提示。尚未收到 AI 的工具调用。', 'Send the recording prompt in the new session. No tool call received yet.') : t('你可以随时点击“人工接管”亲自操作，或停止录制。', 'Take over at any time, or stop the recording.')),
              )
              : null,
            session.status === 'blocked'
              ? h('div', { className: 'kvmflow-smart-banner warn' },
                h('div', { className: 'kvmflow-smart-title' }, h('span', { className: 'kvmflow-dot warn' }), t('AI 遇到阻塞，等待你的帮助', 'AI is blocked and needs you')),
                session.note ? h('div', { className: 'kvmflow-hint' }, t('最近操作 · ', 'Latest action · '), session.note) : null,
                h('div', { style: { fontSize: '11.5px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, session.blockedReason ?? t('AI 需要补充说明才能继续。', 'The AI needs more guidance to continue.')),
                h('div', { className: 'kvmflow-hint', style: { margin: 0 } }, t('在下方补充提示词并继续，或点击“人工接管”亲自完成当前步骤。', 'Add guidance below to continue, or take over and do the step yourself.')),
              )
              : null,
            session.status === 'human'
              ? h('div', { className: 'kvmflow-smart-banner warn' },
                h('div', { className: 'kvmflow-smart-title' }, h('span', { className: 'kvmflow-dot warn' }), t('你已接管目标机', 'You have control')),
                h('div', { className: 'kvmflow-hint', style: { margin: 0 } }, privateInput
                  ? t('隐私输入中。暂停录制和文本历史，实时画面仍可见。请先隐藏敏感内容再交还 AI。', 'Private input. Recording and history are paused. Live preview stays visible. Hide sensitive content before handing back.')
                  : unrecorded
                    ? t('临时操作不保存输入和截图。交还时可说明处理结果。', 'Temporary inputs and screenshots are excluded. You can describe the outcome on hand-back.')
                    : t('正在录制人工示范，包括键鼠、文本和截图。请勿输入密码。', 'Recording your demonstration, including input and screenshots. Avoid passwords.')),
              )
              : null,
            session.status === 'completed'
              ? h('div', { className: 'kvmflow-smart-banner ok' },
                h('div', { className: 'kvmflow-smart-title' }, h('span', { className: 'kvmflow-dot on' }), t('AI 已完成目标，录制已停止', 'AI finished; recording stopped')),
                session.workflowId !== undefined || draftStatus
                  ? null
                  : h('div', { className: 'kvmflow-hint', style: { margin: 0 } }, t('先核对关键步骤，排除试错操作，再生成工作流草稿。', 'Review key steps and exclude detours before creating a draft.')),
              )
              : null,
            session.status === 'failed'
              ? h('div', { className: 'kvmflow-smart-banner err' },
                h('div', { className: 'kvmflow-smart-title' }, h('span', { className: 'kvmflow-dot err' }), t('AI 未能完成任务', 'AI could not finish')),
                h('div', { style: { fontSize: '11.5px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, session.error ?? t('未知原因', 'Unknown reason')),
              )
              : null,
            session.status === 'stopped'
              ? h('div', { className: 'kvmflow-smart-banner' },
                h('div', { className: 'kvmflow-smart-title' }, t('AI 录制已停止', 'AI recording stopped')),
                h('div', { className: 'kvmflow-hint', style: { margin: 0 } }, t('已保存事件、步骤、截图和 AI 上下文，可以继续生成工作流。', 'Events, steps, screenshots, and AI context were saved; you can still generate a workflow.')),
              )
              : null,
            !active ? h(ArrangementSummary, {
              status: draftStatus, t,
              onCancel: () => { void cancelLiveDraft(session.recordingId); },
              cancelling: cancellingDraft,
            }) : null,
            session.status === 'completed' && session.workflowId !== undefined
              ? h(Btn, { kind: 'primary', icon: 'workflow', onClick: async () => { await refresh(); shared.setWorkflowDraft((draft: any) => ({ ...draft, id: session.workflowId })); shared.setTab('workflows'); } }, t('查看工作流', 'Open workflow'))
              : null,
            active && session.status !== 'human'
              ? h('div', { className: 'kvmflow-col' },
                h(Field, { label: t('补充提示词', 'Guidance') },
                  h('textarea', {
                    className: 'kvmflow-input kvmflow-textarea compact',
                    value: smartInput,
                    placeholder: t('补充你的要求或告诉 AI 怎么继续，例如：选择“以后”，不要登录 Apple ID', 'Tell the AI how to continue, e.g. choose Later and skip Apple ID'),
                    onChange: (event: any) => setSmartInput(event.target.value),
                  }),
                ),
                h(Field, { label: t('接管方式', 'Takeover mode') },
                  h('select', {
                    className: 'kvmflow-select', 'aria-label': t('接管方式', 'Takeover mode'), value: takeoverMode,
                    disabled: busy !== '', onChange: (event: any) => setTakeoverMode(event.target.value),
                  },
                    h('option', { value: 'demo' }, t('人工示范 · 录制操作', 'Demonstrate · record actions')),
                    h('option', { value: 'temporary' }, t('临时处理 · 暂停录制', 'Temporary fix · pause recording')),
                    h('option', { value: 'private' }, t('隐私输入 · 暂停录制与历史', 'Private input · pause recording and history')),
                  ),
                ),
                h('div', { className: 'kvmflow-actions' },
                  h(Btn, { kind: 'primary', icon: 'send', disabled: busy !== '' || smartInput.trim() === '', onClick: () => { void sendSmartGuidance(); } }, t('发送并继续', 'Send & continue')),
                  h(Btn, { icon: 'target', disabled: busy !== '', onClick: () => { void requestTakeover(); } }, t('人工接管', 'Take over')),
                  h(Btn, { kind: 'danger', icon: 'stop', disabled: busy !== '', onClick: () => { void stopSmartRecording(); } }, t('停止录制', 'Stop')),
                ),
              )
              : null,
            smartSession?.status === 'human'
              ? h('div', { className: 'kvmflow-col' },
                privateInput ? null : h(Field, { label: t('交还说明（可选）', 'Hand-back note (optional)') },
                  h('input', {
                    className: 'kvmflow-input',
                    value: smartNote,
                    placeholder: t('告诉 AI 你刚才完成了什么，例如：已关闭自动更新', 'What you just did, e.g. turned off automatic updates'),
                    onChange: (event: any) => setSmartNote(event.target.value),
                  }),
                ),
                h('div', { className: 'kvmflow-actions' },
                  h(Btn, { kind: 'primary', icon: 'play', disabled: busy !== '', onClick: () => { void handBackToAi(); } }, t('交还 AI 继续', 'Hand back to AI')),
                  h(Btn, { kind: 'danger', icon: 'stop', disabled: busy !== '', onClick: () => { void stopSmartRecording(); } }, t('停止录制', 'Stop')),
                ),
              )
              : null,
            active ? null : h('div', { className: 'kvmflow-actions' },
              session.workflowId === undefined && !arranging(draftStatus)
                ? h(Btn, { kind:'primary', icon: 'sparkles', disabled: busy !== '', onClick: () => openReview(session) }, t('审阅并智能编排', 'Review and arrange'))
                : null,
              h(Btn, { disabled: busy !== '', onClick: () => { void clearSmartSession(); } }, t('关闭', 'Dismiss')),
            ),
            log.length === 0 ? null : h('div', { className: 'kvmflow-smart-log' }, log.map((entry: any) => h('div', { key: entry.id ?? `${entry.at}-${entry.kind}`, className: cn('kvmflow-smart-entry', entry.kind) },
              h('span', { className: 'kvmflow-smart-entry-kind' }, smartLogLabel(entry.kind)),
              h('span', { className: 'kvmflow-smart-entry-text' }, entry.text),
            ))),
          );
        };
        const recordingCardBody = smartSession !== undefined
          ? renderSmartCardBody(smartSession)
          : recording === undefined
            ? h('div', { className: 'kvmflow-col' },
              h('div', { className: 'kvmflow-mode-tabs', role: 'tablist', 'aria-label': t('录制模式', 'Recording mode') },
                h('button', {
                  type: 'button',
                  role: 'tab',
                  className: cn('kvmflow-mode-tab', recordMode === 'manual' ? 'active' : ''),
                  'aria-selected': recordMode === 'manual',
                  onClick: () => setRecordMode('manual'),
                }, t('人工录制', 'Manual')),
                h('button', {
                  type: 'button',
                  role: 'tab',
                  className: cn('kvmflow-mode-tab', recordMode === 'ai' ? 'active' : ''),
                  'aria-selected': recordMode === 'ai',
                  onClick: () => setRecordMode('ai'),
                }, t('AI 智能录制', 'AI smart')),
              ),
              recordMode === 'manual'
                ? h('div', { className: 'kvmflow-col' },
                  h(Field, { label: t('录制名称', 'Recording name') },
                    h('input', { className: 'kvmflow-input', value: recordName, placeholder: t('例如：进入 BIOS 开启虚拟化', 'e.g. Enter BIOS and enable virtualization'), onChange: (event: any) => setRecordName(event.target.value) }),
                  ),
                  h(Field, { label: t('录制说明', 'Recording description') },
                    h('textarea', { className: 'kvmflow-input kvmflow-textarea compact', value: draft.description, placeholder: t('这次录制要完成什么？', 'What should this recording accomplish?'), onChange: (event: any) => setDraft({ ...draft, description: event.target.value }) }),
                  ),
                  h(Btn, {
                    kind: 'primary',
                    disabled: deviceId === '',
                    onClick: async () => {
                      const value = await runRpc(t('开始录制', 'Start recording'), 'record.start', {
                        deviceId,
                        name: recordName || t('未命名录制', 'Untitled recording'),
                        description: draft.description,
                      });
                      if (value !== undefined) {
                        shared.notify(t('录制已开始，操作画面会自动记录。', 'Recording started; your input is captured.'), 'ok');
                        setDraft({ ...draft, name: '', description: '' });
                        await refresh();
                      }
                    },
                  }, t('开始录制', 'Start recording')),
                  h('p', { className: 'kvmflow-hint' }, t('录制期间所有键盘、鼠标和文本操作都会写入事件流，并在操作前后保存截图。', 'Every keyboard, mouse, and text action is stored with before/after screenshots.')),
                )
                : h('div', { className: 'kvmflow-col' },
                  h(Field, { label: t('录制名称', 'Recording name') },
                    h('input', { className: 'kvmflow-input', value: smartName, placeholder: t('例如：关闭系统自动更新', 'e.g. Turn off automatic updates'), onChange: (event: any) => setSmartName(event.target.value) }),
                  ),
                  h(Field, { label: t('任务目标', 'Goal') },
                    h('textarea', {
                      className: 'kvmflow-input kvmflow-textarea compact',
                      value: smartGoal,
                      placeholder: t('用一句话描述要完成的任务，例如：打开系统设置，关闭自动更新并重启', 'Describe the task, e.g. open System Settings, turn off automatic updates, and restart'),
                      onChange: (event: any) => setSmartGoal(event.target.value),
                    }),
                  ),
                  h(Field, { label: t('操作路线（可选）', 'Route constraint (optional)') },
                    h('input', { className: 'kvmflow-input', value: routeHint,
                      placeholder: t('例如：仅通过设置 → 已安装的应用，遇阻先询问', 'e.g. Use Settings → Installed apps only. Ask if blocked.'),
                      onChange: (event: any) => setRouteHint(event.target.value) }),
                  ),
                  h(Field, { label: t('预期结果', 'Expected result') },
                    h('textarea', {
                      className: 'kvmflow-input kvmflow-textarea compact',
                      value: smartExpected,
                      placeholder: t('完成后画面应出现什么，用于 AI 验证目标和生成工作流校验', 'What the screen should show when done; used to verify the goal and generate checks'),
                      onChange: (event: any) => setSmartExpected(event.target.value),
                    }),
                  ),
                  !sessionMode ? h('label', { className: 'kvmflow-row' },
                    h('input', { type:'checkbox', checked:autoArrange, onChange:(event:any) => setAutoArrange(event.target.checked) }),
                    t('完成后自动智能编排', 'Automatically arrange after recording')) : null,
                  !sessionMode && autoArrange ? h('div', { className:'kvmflow-hint' },
                    t('仅授权使用本次已确认的 AI 步骤生成草稿，不自动执行。有接管、试错或未确认步骤时先审阅。', 'Use only confirmed AI steps from this recording to create a draft. Handoffs, detours and uncertain steps require review. No automatic playback.')) : null,
                  !sessionMode ? h('details', { className: 'kvmflow-hint' },
                    h('summary', null, t('试跑限制与高级选项', 'Trial limit and advanced options'), actionLimit ? ' · ' + actionLimit : '', nativePlanner ? ' · Agent Loop' : ''),
                    state.nativePlanner ? h('label', { className: 'kvmflow-row' },
                      h('input', { type: 'checkbox', checked: nativePlanner, onChange: (event: any) => setPreferAgent(event.target.checked) }),
                      t('优先使用 DSH Agent Loop', 'Prefer DSH Agent Loop')) : null,
                    h(Field, { label: t('最多发送几次 AI 操作', 'Maximum AI input actions') },
                      h('input', { className: 'kvmflow-input', type: 'number', min: 1, max: 40, value: actionLimit,
                        placeholder: t('留空不额外限制', 'No extra limit'), onChange: (event: any) => setActionLimit(event.target.value) })),
                    t('达到上限后仅核验并停止。每次点击、按键组合或文本输入各计一次。', 'Verify and stop at the limit. Each click, chord or text entry counts once.')) : null,
                  h('label', { className: 'kvmflow-row' },
                    h('input', { type: 'checkbox', checked: sessionMode, onChange: (event: any) => setSessionMode(event.target.checked) }),
                    t('使用独立 DSH 会话', 'Use a separate DSH session')),
                  h('div', { className: 'kvmflow-hint' }, sessionMode
                    ? t('将打开独立 DSH 会话。请确认并发送提示词，发送后返回这里查看进度或接管。', 'Send the prepared prompt in the separate DSH session, then return here to monitor or take over.')
                    : nativePlanner
                      ? t('使用设置页的模型，在面板中连续观察。历史图片可能增加用量。引擎不可用时切回单帧模式。', 'Use the Settings model with recent frames. History may cost more. Falls back to single-frame mode when unavailable.')
                      : t('直接在面板中运行，使用设置页的视觉模型。', 'Run here with the vision model from Settings.')),
                  h('div', { className: 'kvmflow-hint' }, t('发给模型的截图会保存在 DSH 附件中。输入密码前请先选择隐私接管。', 'DSH keeps images sent to the model. Use private takeover before entering secrets.')),
                  h(Btn, {
                    kind: 'primary',
                    icon: 'sparkles',
                    disabled: deviceId === '' || busy !== '' || smartGoal.trim() === '',
                    onClick: () => { void startSmartRecording(); },
                  }, sessionMode ? t('打开录制会话', 'Open recording session') : t('开始 AI 智能录制', 'Start AI smart recording')),
                  h(Btn, {
                    icon: 'monitor',
                    disabled: deviceId === '' || busy !== '' || smartGoal.trim() === '' || !!state.activeRecording,
                    onClick: () => { void startBackgroundCua(); },
                    title: t('Host 在后台读取原始分辨率画面并操作目标机；不打开新会话、不占用窗口', 'The Host reads full-resolution frames and drives the target in the background; no window or new session'),
                  }, t('后台 KVM CUA（实验）', 'Background KVM CUA (experimental)')),
                  h('p', { className: 'kvmflow-hint' }, t('AI 会操作设备并标记步骤。你可以随时补充要求、接管或停止。', 'AI operates the device and marks steps. Guide, take over or stop at any time.')),
                ),
            )
            : h('div', { className: 'kvmflow-col' },
              h('div', { className: 'kvmflow-kv' },
                h('dt', null, t('名称', 'Name')), h('dd', null, recording.name),
                h('dt', null, t('事件', 'Events')), h('dd', null, String(recording.eventCount)),
                h('dt', null, t('步骤', 'Steps')), h('dd', null, String(recording.stepCount)),
                h('dt', null, t('开始', 'Started')), h('dd', null, formatDateTime(recording.startedAt)),
              ),
              h('div', { className: 'kvmflow-split' }),
              h(Field, { label: t('步骤名称', 'Step name') },
                h('input', { className: 'kvmflow-input', value: stepName, placeholder: t('例如：打开 Advanced 菜单', 'e.g. Open the Advanced menu'), onChange: (event: any) => setStepName(event.target.value) }),
              ),
              h(Field, { label: t('步骤描述', 'Step description') },
                h('textarea', { className: 'kvmflow-input kvmflow-textarea compact', value: stepDesc, placeholder: t('这一步完成什么，画面应该出现什么', 'What this step does and what should appear'), onChange: (event: any) => setStepDesc(event.target.value) }),
              ),
              h(Btn, {
                onClick: async () => {
                  const value = await runRpc(t('标记步骤', 'Mark step'), 'record.markStep', { deviceId, name: stepName || t('步骤', 'Step'), description: stepDesc });
                  if (value !== undefined) {
                    setStepName('');
                    setStepDesc('');
                    shared.notify(t('已保存步骤边界。', 'Step boundary saved.'), 'ok');
                    await refresh();
                  }
                },
              }, t('标记步骤', 'Mark step')),
              h(Btn, {
                kind: 'primary',
                onClick: async () => {
                  const value = await runRpc(t('停止录制', 'Stop recording'), 'record.stop');
                  if (value !== undefined) {
                    setManualFinished(value.recording.id);
                    shared.notify(
                      t('录制结束，已保存步骤与截图。', 'Recording stopped; steps and screenshots saved.'),
                      'ok',
                      { label: t('查看录制', 'Review recording'), onClick: () => openReview({ recordingId:value.recording.id }) },
                    );
                    await refresh();
                  }
                },
              }, t('停止录制', 'Stop recording')),
            );
        const cuaStatus = (() => {
          switch (cuaSession?.status) {
            case 'running': return { label: t('运行中', 'running'), tone: 'brand' };
            case 'completed': return { label: t('已完成', 'completed'), tone: 'ok' };
            case 'blocked': return { label: t('需要人工处理', 'needs help'), tone: 'warn' };
            case 'failed': return { label: t('失败', 'failed'), tone: 'err' };
            case 'stopped': return { label: t('已停止', 'stopped'), tone: '' };
            default: return { label: cuaSession?.status ?? '', tone: '' };
          }
        })();
        const cuaCard = cuaSession ? h(Card, {
          icon: 'monitor',
          title: t('后台 KVM CUA', 'Background KVM CUA'),
          subtitle: cuaStatus.label,
        },
          h('div', { className: 'kvmflow-col' },
            h(StatusPill, { tone: cuaStatus.tone }, cuaStatus.label),
            h('div', { className: 'kvmflow-kv' },
              h('dt', null, t('目标', 'Goal')), h('dd', null, cuaSession.goal),
              ...(cuaSession.expected ? [h('dt', { key: 'exp-k' }, t('预期结果', 'Expected')), h('dd', { key: 'exp-v' }, cuaSession.expected)] : []),
              h('dt', null, t('操作次数', 'Actions')), h('dd', null, String(cuaSession.actions ?? 0)),
              h('dt', null, t('模型请求', 'Model requests')), h('dd', null, String(cuaSession.observation?.modelRequests ?? 0)),
              ...(cuaSession.observation?.tokens ? [h('dt', { key: 'tok-k' }, t('用量 Token', 'Tokens')), h('dd', { key: 'tok-v' }, String(cuaSession.observation.tokens))] : []),
              h('dt', null, t('录制', 'Recording')), h('dd', { className: 'kvmflow-mono' }, cuaSession.recordingId),
            ),
            cuaSession.status === 'blocked' || cuaSession.status === 'failed' ? h('div', { className: cn('kvmflow-smart-banner', cuaSession.status === 'blocked' ? 'warn' : 'err') },
              h('div', { style: { fontSize: '11.5px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, cuaSession.blockedReason ?? cuaSession.error ?? ''),
            ) : null,
            Array.isArray(cuaSession.log) && cuaSession.log.length > 0 ? h('div', { className: 'kvmflow-smart-log' }, cuaSession.log.slice(-8).map((entry: any, index: number) => h('div', { key: `${entry.at}-${index}`, className: cn('kvmflow-smart-entry', entry.kind) },
              h('span', { className: 'kvmflow-smart-entry-kind' }, formatTime(entry.at)),
              h('span', { className: 'kvmflow-smart-entry-text' }, entry.text),
            ))) : null,
            h('div', { className: 'kvmflow-actions' },
              cuaSession.status === 'running'
                ? h(Btn, { small: true, kind: 'danger', icon: 'stop', disabled: busy !== '', onClick: () => { void stopBackgroundCua(); } }, t('停止', 'Stop'))
                : h(Btn, { small: true, disabled: busy !== '', onClick: () => { void dismissBackgroundCua(); } }, t('关闭', 'Dismiss')),
            ),
          ),
        ) : null;
        const recordingCard = h(Card, {
          icon: 'record',
          title: smartSession === undefined ? t('录制', 'Recording') : t('AI 智能录制', 'AI smart recording'),
          subtitle: smartSession === undefined ? (recording === undefined ? undefined : t('录制中', 'recording')) : smartStatusLabel(t, smartSession.waitingForAgent ? 'waiting' : smartSession.status).label,
        }, recordingElsewhere ? h('div', { className: 'kvmflow-actions' },
          h('span', { className: 'kvmflow-hint' }, t('另一台设备正在录制。', 'Recording on another device.')),
          h(Btn, { small: true, onClick: () => shared.setDeviceId(state.activeRecording.deviceId) }, t('切回录制设备', 'Return to recording device')),
        ) : runningHere && !smartSession ? h('div', { className: 'kvmflow-actions' },
          h('span', { className: 'kvmflow-hint' }, t('当前设备正在执行工作流。', 'A workflow is running on this device.')),
          h(Btn, { small: true, onClick: () => shared.setTab('runs') }, t('查看执行', 'View run')),
        ) : h(React.Fragment, null,
          !smartSession && !recording && manualFinished && state.recordings.some((r:any) => r.id === manualFinished)
            ? h('div', { className:'kvmflow-smart-banner ok' }, t('人工录制已保存', 'Manual recording saved'),
              h(Btn, { kind:'primary', icon:'sparkles', onClick:() => openReview({ recordingId:manualFinished }) },
                t('审阅并智能编排', 'Review and arrange'))) : null,
          recordingCardBody));
        return h('div', { className: cn('kvmflow-grid', wide ? 'wide' : 'two') },
          h('div', null,
            h(Card, {
              icon: 'monitor',
              className: 'kvmflow-viewer',
              title: t('实时画面', 'Live screen'),
              subtitle: device?.name ?? t('未选择设备', 'No device'),
              // Viewer controls stay on the title line, right-aligned.
              actions: [
                  manualFrame && !unrecorded && device && hardware?.snapshotWidths?.length ? h('select', {
                    className: 'kvmflow-select kvmflow-inline-select', value: String(previewWidth),
                    'aria-label': t('单帧分辨率', 'Still image size'),
                    onChange: (event: any) => setPreviewWidth(Number(event.target.value)),
                  }, h('option', { value: '0' }, t('原图', 'Original')),
                  ...hardware.snapshotWidths.map((width: number) => h('option', { key: width, value: String(width) }, width + ' px'))) : null,
                  device && !unrecorded && (manualFrame || features.snapshotPolling || (isNano && videoLive)) ? h(Btn, {
                    icon: 'camera', onClick: async () => {
                      if (!videoLive) { await capture(manualFrame ? previewWidth : undefined); return; }
                      if (nanoH264) {
                        // A panel still must not switch the device encoder. Evidence stays on the Host.
                        const video = videoRef.current;
                        if (!video?.videoWidth || video.readyState < 2) return;
                        const canvas = document.createElement('canvas');
                        canvas.width = video.videoWidth;
                        canvas.height = video.videoHeight;
                        canvas.getContext('2d')?.drawImage(video,0,0);
                        setStill(canvas.toDataURL('image/jpeg',0.95));
                        return;
                      }
                      const shot = await capture(undefined, true);
                      if (shot) setStill(`data:${shot.mediaType};base64,${shot.data}`);
                      else shared.notify(t('暂时无法截图，请稍后重试。', 'Snapshot unavailable. Try again shortly.'), 'warn');
                    },
                  }, manualFrame ? t('获取单帧', 'Get still') : t('截图', 'Snapshot')) : null,
                  device && features.snapshotPolling ? h('select', {
                    className: 'kvmflow-select kvmflow-inline-select',
                    value: videoFallback ? 'fallback' : videoConnecting ? 'connecting' : protocol ? 'video' : 'snapshot',
                    disabled: !canChoose,
                    title: !device.hasWebCredentials ? t('请在设备页配置 Web 账号以启用实时视频。', 'Configure web credentials in Devices to enable video.')
                      : t('刷新频率只控制截图轮询，实时视频使用设备帧率。', 'The refresh setting controls polling only. Live video follows the device.'),
                    'aria-label': t('预览方式', 'Preview mode'),
                    onChange: (event: any) => chooseMode(event.target.value),
                  },
                    videoFallback ? h('option', { value:'fallback', disabled:true }, t('截图轮询（临时）','Snapshot polling (temporary)')) : null,
                    videoConnecting ? h('option', { value:'connecting', disabled:true }, t('视频连接中…','Connecting video…')) : null,
                    h('option', { value: 'video' }, t('实时视频', 'Live video')),
                    h('option', { value: 'snapshot' }, t('截图轮询', 'Snapshot polling')),
                  ) : null,
                  !device || !features.snapshotPolling || (protocol && !videoError) ? null : h('select', {
                    className: 'kvmflow-select kvmflow-inline-select',
                    value: String(frameIntervalMs),
                    'aria-label': t('预览刷新频率', 'Preview refresh rate'),
                    title: t('截图与键鼠共用设备请求额度。', 'Captures and input share the device request quota.'),
                    onChange: (event: any) => chooseFrameInterval(Number(event.target.value)),
                  },
                    h('option', { value: '2000' }, t('0.5 帧/秒', '0.5 fps')),
                    h('option', { value: '1100' }, t('1 帧/秒', '1 fps')),
                    h('option', { value: '700' }, t('1.5 帧/秒', '1.5 fps')),
                    h('option', { value: '500' }, t('2 帧/秒', '2 fps')),
                  ),
                  h(Btn, { icon: live ? 'pause' : 'play', onClick: () => setLive(value => !value) }, live ? t('暂停', 'Pause') : t('继续', 'Resume')),
                  h('button', {
                    type: 'button',
                    className: 'kvmflow-icon-btn',
                    'aria-pressed': wide,
                    'aria-label': wide ? t('切换为标准布局', 'Switch to the standard layout') : t('切换为宽屏布局', 'Switch to the wide layout'),
                    title: wide
                      ? t('切换为标准布局（右侧显示录制与设备信息）', 'Switch to the standard layout with recording and device panes')
                      : t('切换为宽屏：画面占满面板宽度，其余卡片移到下方', 'Switch to wide: the screen takes the whole panel width and the other cards move below'),
                    onClick: toggleWide,
                  }, wide ? h(IconCollapse) : h(IconExpand)),
              ],
            },
              h(Modal, { open: !!still && !unrecorded, wide: true, title: t('截图', 'Snapshot'), onClose: () => setStill('') },
                still ? h('img', { className: 'kvmflow-image-full', src: still, alt: t('当前画面截图', 'Current screen snapshot') }) : null),
              deviceId === '' ? h('div', { className: 'kvmflow-screen-wrap' }, h('div', { className: 'kvmflow-screen-empty' }, t('先在“设备”页添加并选择一个 KVM。', 'Add and select a KVM on the Devices tab first.'))) : null,
              deviceId === '' ? null : h('div', {
                ref: screenRef,
                className: 'kvmflow-screen-wrap',
                tabIndex: 0,
                role: 'application',
                'aria-label': t('KVM 画面，点击可发送鼠标，聚焦后可用键盘', 'KVM screen; click for mouse and focus for keyboard'),
                onMouseMove: (event: any) => {
                  if (relative) { relativeMouse.move(event.nativeEvent); return; }
                  const { x, y } = point(event);
                  lastPoint.current = { x, y };
                  setPointer(current => {
                    if (current !== undefined && Math.round(current.x * 1000) === Math.round(x * 1000) && Math.round(current.y * 1000) === Math.round(y * 1000)) return current;
                    return { x, y };
                  });
                  // A drag has to reach the target while the button is held. The
                  // selected driver determines the interval between drag updates.
                  if (isNano && followMouse && videoLive && !videoLocked && !pointerLocked && !heldButton.current && !event.buttons) {
                    hover.current.pending = true;
                    scheduleHover();
                  }
                  if (!pointerLocked && heldButton.current !== 0) {
                    const now = Date.now();
                    if (now - dragAt.current >= (liveInput ? 24 : features.dragIntervalMs)) {
                      dragAt.current = now;
                      void send([['mouse_abs', heldButton.current, x, y, 0, 0]], 'drag', true);
                    }
                  }
                },
                onMouseLeave: () => {
                  relativeMouse.leave();
                  cancelHover();
                  setPointer(undefined);
                  releaseHeld();
                },
                onMouseDown: mouseDown,
                onMouseUp: mouseUp,
                onContextMenu: (event: any) => event.preventDefault(),
                onKeyDown: keyDown,
                onKeyUp: keyUp,
                onFocus: () => setFocused(true),
                onBlur: () => {
                  relativeMouse.stop();
                  setFocused(false);
                  const codes = Object.keys(pressed);
                  setPressed({});
                  if (codes.length > 0) {
                    void send(codes.map(code => ['keyboard', code, false]), `release ${codes.join(',')}`);
                  }
                },
              },
                videoLive || mjpeg
                  ? h('div', { className: cn('kvmflow-screen-stage', videoSize === undefined ? 'kvmflow-screen-pending' : '') },
                    mjpeg ? h('img', {
                      ...mjpeg, className:'kvmflow-screen', alt:t('实时画面','Live screen'), draggable:false,
                      onLoad:(event:any) => {
                        const image = event.currentTarget;
                        mjpeg.onLoad();
                        if (videoSize?.width !== image.naturalWidth || videoSize?.height !== image.naturalHeight) {
                          setVideoSize({ width:image.naturalWidth, height:image.naturalHeight });
                          void applyDetected(image);
                        }
                      },
                    }) : h('video', {
                      ref: videoRef,
                      className: 'kvmflow-screen',
                      autoPlay: true,
                      muted: true,
                      playsInline: true,
                      onLoadedData: (event: any) => inspectVideo(event.currentTarget),
                      onResize: (event: any) => inspectVideo(event.currentTarget),
                    }),
                    isFullFrameMapping(mapping) ? null : h('div', {
                      className: 'kvmflow-screen-target',
                      'aria-hidden': true,
                      style: {
                        left: `${mapping.left * 100}%`,
                        top: `${mapping.top * 100}%`,
                        width: `${(mapping.right - mapping.left) * 100}%`,
                        height: `${(mapping.bottom - mapping.top) * 100}%`,
                      },
                    }),
                  )
                  : frame === undefined
                  ? h('div', { className: 'kvmflow-screen-empty' }, frameError ? t('无画面信号', 'No video signal') : !live ? t('画面已暂停', 'Screen paused') :
                      manualFrame ? t('视频不可用，可重试或获取单帧。', 'Video unavailable. Retry or get a still.') :
                        protocol && !polling ? t('正在连接实时视频…', 'Connecting to video…') : t('正在获取画面…', 'Capturing…'))
                  : h('div', { className: 'kvmflow-screen-stage' },
                    h('img', {
                      className: 'kvmflow-screen',
                      src: `data:${frame.mediaType};base64,${frame.data}`,
                      alt: tr('KVM 画面', 'KVM screen'),
                      draggable: false,
                      onLoad: (event: any) => { void applyDetected(event.currentTarget); },
                    }),
                    isFullFrameMapping(mapping) ? null : h('div', {
                      className: 'kvmflow-screen-target',
                      'aria-hidden': true,
                      style: {
                        left: `${mapping.left * 100}%`,
                        top: `${mapping.top * 100}%`,
                        width: `${(mapping.right - mapping.left) * 100}%`,
                        height: `${(mapping.bottom - mapping.top) * 100}%`,
                      },
                    }),
                  ),
                smartHuman ? h('div', { className: 'kvmflow-screen-badge' },
                  h(StatusPill, { tone: 'warn' }, privateInput ? t('隐私输入 · 暂停录制', 'Private · recording paused') : unrecorded ? t('临时处理 · 暂停录制', 'Temporary · recording paused') : t('人工接管中 · 操作会记录', 'Manual takeover · recorded')),
                ) : null,
                smartLocked ? h('div', { className: 'kvmflow-screen-overlay' },
                  h('div', { className: 'kvmflow-screen-overlay-title' },
                    smartSession?.status === 'blocked'
                      ? t('AI 正在等待你的处理', 'AI is waiting for you')
                      : smartSession?.waitingForAgent ? t('等待 AI 会话接入', 'Waiting for AI session') : t('AI 正在操作目标机', 'AI is driving the target'),
                  h(Btn, {
                    kind: 'primary',
                    icon: 'target',
                    disabled: busy !== '',
                    onClick: () => { void requestTakeover(); },
                  }, takeoverMode === 'private' ? t('隐私输入接管', 'Take over privately') : takeoverMode === 'temporary' ? t('临时接管', 'Take over temporarily') : t('人工接管', 'Take over'))),
                ) : null,
              ),
              deviceId === '' ? null : h('div', { className: 'kvmflow-screen-status' },
                h('span', { className: cn('kvmflow-dot', videoLive || (polling && frame && !frameError) ? 'on' : videoError || frameError ? 'err' : '') }),
                h('span', null, videoLive
                  ? `${videoSize === undefined ? '—' : `${videoSize.width}×${videoSize.height}`} · ${nanoH264 ? 'H.264 · WebRTC' : isNano ? 'MJPEG' : 'WebRTC'}`
                  : (frameError === '' ? (frame === undefined ? '—' : `${frame.width}×${frame.height} · ${(frame.bytes / 1024).toFixed(0)} KB`) : t('无信号', 'No signal'))),
                isFullFrameMapping(mapping) || (!frame && !videoSize) ? null : (() => {
                  const sourceWidth = videoLive ? (videoSize?.width ?? 0) : (frame?.width ?? 0);
                  const sourceHeight = videoLive ? (videoSize?.height ?? 0) : (frame?.height ?? 0);
                  const targetWidth = Math.round((mapping.right - mapping.left) * sourceWidth);
                  const targetHeight = Math.round((mapping.bottom - mapping.top) * sourceHeight);
                  return h('span', null, t(`目标区 ${targetWidth}×${targetHeight}`, `target ${targetWidth}×${targetHeight}`));
                })(),
                relative ? h('span',null,relativeMouse.captured ? t('鼠标已捕获 · Esc 退出','Mouse captured · Esc to exit') : t('点击画面捕获鼠标','Click to capture mouse'))
                  : pointer === undefined ? null : h('span', { className: 'kvmflow-screen-readout' }, `${pointer.x.toFixed(3)}, ${pointer.y.toFixed(3)}`),
                h('span', null, interrupted ? t('正在恢复视频', 'Reconnecting') : videoLive ? t('实时', 'LIVE') + (videoFps === undefined ? '' : ` · ${videoFps} fps`) : polling ? t('截图轮询', 'Snapshot polling') :
                  frame ? t(`单帧 · ${formatTime(frame.capturedAt)}`, `Still · ${formatTime(frame.capturedAt)}`) :
                    !live ? t('已暂停', 'Paused') : videoError ? t('未连接', 'Disconnected') : t('连接中', 'Connecting')),
                focused ? h('span', { className: 'kvmflow-screen-focus' }, t('键盘已接管 · 按 Tab 退出', 'Keyboard captured · Tab to leave')) : null,
              ),
              deviceId === '' ? null : h('div', { className: 'kvmflow-actions', style: { marginTop: '10px' } },
                ...visiblePresets.map(entry => h(Btn, {
                  key: `preset-${entry.label}`,
                  onClick: () => shortcut(entry.keys),
                  disabled: keyboardLocked,
                  title: t(`发送 ${entry.label}`, `Send ${entry.label}`),
                }, entry.label)),
                ...customShortcuts.map(entry => h(Btn, {
                  key: `custom-${entry.label}`,
                  onClick: () => shortcut(entry.keys),
                  disabled: keyboardLocked,
                  title: t(`发送 ${entry.label}`, `Send ${entry.label}`),
                }, entry.label)),
                h(Btn, {
                  onClick: () => { setShortcutError(''); setShortcutOpen(true); },
                  disabled: keyboardLocked,
                  title: t('添加快捷键', 'Add a shortcut'),
                  'aria-label': t('添加快捷键', 'Add a shortcut'),
                }, '+'),
              ),
              frameError === '' || videoLive ? null : h('div', { className: 'kvmflow-notice err', style: { marginTop: '10px', marginBottom: 0 } },
                h('span', { className: 'kvmflow-notice-msg' }, h(Glyph, { name: 'bug', size: 15 }), h('span', null, frameError)),
                manualFrame || unrecorded ? null : h(Btn, { small: true, icon: 'refresh', onClick: () => { void capture(); } }, t('重试截图', 'Retry snapshot')),
              ),
              videoError === '' || videoLive ? null : h('div', { className: 'kvmflow-notice', style: { marginTop: '10px', marginBottom: 0 } },
                h('span', null, polling ? t(`已回退到截图轮询，实时视频不可用 · ${videoError}`, `Using snapshot polling · ${videoError}`) :
                  (isGl || isNano) && /CERT_CHANGED|certificate|证书|self.signed/i.test(videoError)
                    ? t('请在「设备 → 编辑 → 高级设置」中核对证书。', 'Verify the certificate under Devices → Edit → Advanced.')
                    : t(`实时视频不可用：${videoError}`, `Live video unavailable: ${videoError}`)),
                h('span', { className: 'kvmflow-actions' },
                  !isNano && typeof RTCPeerConnection === 'undefined' ? null : h(Btn, { icon: 'refresh', onClick: retry }, t('重试视频', 'Retry video')),
                ),
              ),

              h('div', { className: 'kvmflow-row', style: { marginTop: '8px' } },
                h('input', {
                  className: 'kvmflow-input',
                  style: { flex: '1 1 auto' },
                  key: privateInput ? 'private' : 'normal',
                  type: privateInput ? 'password' : 'text',
                  autoComplete: 'off',
                  value: text,
                  disabled: keyboardLocked,
                  placeholder: privateInput ? t('隐私输入 · 不保存历史', 'Private input · no history') : isNano ? t('输入 ASCII 文本（美式键盘布局）','Type ASCII text using a US keyboard layout') : isGl ? t('输入 ASCII 文本（GLKVM 键盘布局）', 'Type ASCII text using the GLKVM keymap') : t('输入 ASCII 文本（Linkr 文本通道，↑/↓ 翻历史）', 'Type ASCII text (Linkr text channel, ↑/↓ for history)'),
                  onChange: (event: any) => { setText(event.target.value); setHistoryCursor(-1); },
                  onKeyDown: (event: any) => {
                    if (event.key === 'Enter') {
                      typeText();
                    } else if (!unrecorded && event.key === 'ArrowUp' && textHistory.length > 0) {
                      event.preventDefault();
                      const next = Math.min(textHistory.length - 1, historyCursor + 1);
                      setHistoryCursor(next);
                      setText(textHistory[next]);
                    } else if (!unrecorded && event.key === 'ArrowDown' && historyCursor >= 0) {
                      event.preventDefault();
                      const next = historyCursor - 1;
                      setHistoryCursor(next);
                      setText(next < 0 ? '' : textHistory[next]);
                    }
                  },
                }),
                h(Btn, { kind: 'primary', icon: 'send', onClick: typeText, disabled: keyboardLocked || text === '' || deviceId === '' }, t('输入', 'Type')),
                h(Btn, {
                  icon: 'history',
                  onClick: () => setHistoryOpen((open: boolean) => !open),
                  disabled: unrecorded || textHistory.length === 0,
                  'aria-expanded': historyOpen,
                  title: t('展开/收起输入历史', 'Toggle text input history'),
                }, textHistory.length === 0 ? t('历史', 'History') : t(`历史 (${textHistory.length})`, `History (${textHistory.length})`)),
              ),
              !unrecorded && historyOpen && textHistory.length > 0 ? h('div', { className: 'kvmflow-history-panel', 'aria-label': t('输入历史', 'Text history') },
                h('div', { className: 'kvmflow-history-head' },
                  h('span', null, t(`历史输入（${textHistory.length}）· 点击命令填入输入框`, `Text history (${textHistory.length}) · click a command to fill`)),
                  h(ConfirmButton, {
                    small: true,
                    kind: 'danger',
                    confirmTitle: t('清空输入历史', 'Clear text history'),
                    confirmLabel: t(`确定要清空全部 ${textHistory.length} 条历史输入吗？`, `Clear all ${textHistory.length} saved text entries?`),
                    confirmAction: t('清空', 'Clear'),
                    cancelLabel: t('取消', 'Cancel'),
                    onConfirm: () => {
                      setTextHistory([]);
                      setHistoryCursor(-1);
                      setHistoryOpen(false);
                      void rpc('history.clear').catch(() => {});
                    },
                  }, t('清空全部', 'Clear all')),
                ),
                h('div', { className: 'kvmflow-history-list' }, textHistory.map((item: string) => h('div', { key: item, className: 'kvmflow-history-row' },
                  h('button', {
                    type: 'button',
                    className: 'kvmflow-history-text',
                    title: item,
                    onClick: () => { setText(item); setHistoryCursor(-1); },
                  }, item),
                  h(Btn, {
                    small: true,
                    disabled: deviceId === '',
                    title: t('直接发送', 'Send now'),
                    'aria-label': t(`发送 ${item}`, `Send ${item}`),
                    onClick: () => sendTextValue(item),
                  }, t('发送', 'Send')),
                  h(Btn, {
                    small: true,
                    kind: 'danger',
                    title: t('删除此条', 'Remove entry'),
                    'aria-label': t(`删除 ${item}`, `Remove ${item}`),
                    onClick: () => {
                      const next = textHistory.filter((entry: string) => entry !== item);
                      setTextHistory(next);
                      if (next.length === 0) setHistoryOpen(false);
                      void rpc('history.remove', { text: item }).then((value: any) => {
                        if (Array.isArray(value?.items)) setTextHistory(value.items);
                      }).catch(() => {});
                    },
                  }, t('删除', 'Delete')),
                ))),
              ) : null,
            ),
            h(Modal, {
              open: shortcutOpen,
              title: t('自定义快捷键', 'Custom shortcuts'),
              subtitle: t('按下一次要发送的按键（单个键或组合键）即保存；设置只保存在本机浏览器。', 'Press the key or chord once to send later; it is saved immediately. Settings stay in this browser.'),
              onClose: closeShortcutDialog,
              dismissOnEscape: false,
              footer: h(Btn, { onClick: closeShortcutDialog }, t('关闭', 'Close')),
            },
              !shortcutManual ? h('div', { className: 'kvmflow-col' },
                h('div', {
                  ref: captureRef,
                  className: 'kvmflow-capture',
                  tabIndex: 0,
                  role: 'button',
                  autoFocus: true,
                  'aria-label': t('按键捕获区，请按下要保存的按键', 'Key capture area: press the chord to save'),
                  onKeyDown: captureKeyDown,
                  onKeyUp: captureKeyUp,
                  onBlur: () => setHeldModifiers([]),
                },
                  heldModifiers.length === 0
                    ? h('span', { className: 'kvmflow-capture-hint' }, t('请按下按键…', 'Press the keys now…'))
                    : h('span', { className: 'kvmflow-capture-keys' }, `${formatShortcutKeys(orderModifiers(heldModifiers))} + …`),
                ),
                h('div', { className: 'kvmflow-hint' },
                  t('按住修饰键再按一个键即可保存，例如按住 Ctrl 和 Shift 再按 Esc。个别组合会被浏览器抢先（如 Cmd+W），可改用手动输入。',
                    'Hold the modifiers, then press one key: hold Ctrl and Shift, then press Esc. A few chords are taken by the browser (e.g. Cmd+W); use manual entry for those.'),
                ),
                h('button', { type: 'button', className: 'kf-link', onClick: () => setShortcutManual(true) }, t('改用手动输入', 'Enter manually')),
              ) : h('div', { className: 'kvmflow-col' },
                h(Field, { label: t('按键组合', 'Key chord'), hint: t('用 + 连接：Ctrl、Shift、Alt、Win、Esc、Del、Enter、Tab、F1–F24、字母或数字。', 'Join with +: Ctrl, Shift, Alt, Win, Esc, Del, Enter, Tab, F1-F24, a letter or digit.') },
                  h('input', {
                    className: 'kvmflow-input',
                    value: shortcutKeys,
                    placeholder: 'Ctrl+Shift+Esc',
                    autoFocus: true,
                    onChange: (event: any) => { setShortcutKeys(event.target.value); setShortcutError(''); },
                    onKeyDown: (event: any) => { if (event.key === 'Enter') addManualShortcut(); },
                  }),
                ),
                h('div', { className: 'kvmflow-actions' },
                  h(Btn, { onClick: () => { setShortcutManual(false); setShortcutError(''); } }, t('改为按键捕获', 'Capture keys')),
                  h(Btn, { kind: 'primary', onClick: addManualShortcut, disabled: shortcutKeys.trim() === '' }, t('添加', 'Add')),
                ),
              ),
              h(Field, { label: t('按钮名称（可选）', 'Button label (optional)'), hint: t('留空则用按键组合作为名称。', 'Empty uses the chord as the label.') },
                h('input', {
                  className: 'kvmflow-input',
                  value: shortcutLabel,
                  placeholder: parseShortcutKeys(shortcutKeys) === undefined ? '' : formatShortcutKeys(parseShortcutKeys(shortcutKeys) as string[]),
                  onChange: (event: any) => setShortcutLabel(event.target.value),
                }),
              ),
              shortcutError === '' ? null : h('div', { className: 'kvmflow-hint', style: { color: 'var(--dsw-alias-state-error-primary)' } }, shortcutError),
              h('div', { className: 'kvmflow-split' }),
              h('div', { className: 'kvmflow-row', style: { justifyContent: 'space-between' } },
                h('span', { className: 'kvmflow-wf-list-title' }, t('预设快捷键', 'Preset shortcuts'), h('span', { className: 'kvmflow-hint' }, ` ${visiblePresets.length}/${DEFAULT_SHORTCUTS.length}`)),
                h(Btn, {
                  small: true,
                  disabled: hiddenPresets.length === 0,
                  title: t('把隐藏的预设快捷键全部恢复', 'Bring back every hidden preset'),
                  onClick: () => {
                    saveHiddenPresets([]);
                    shared.notify(t('已恢复默认预设快捷键。', 'Default preset shortcuts restored.'), 'ok');
                  },
                }, t('恢复默认预设', 'Restore defaults')),
              ),
              h('div', { className: 'kvmflow-col' }, DEFAULT_SHORTCUTS.map(entry => {
                const hidden = hiddenPresets.includes(entry.label);
                return h('div', { key: `preset-${entry.label}`, className: 'kvmflow-preset-row' },
                  h('span', { className: cn('kvmflow-mono', hidden ? 'kvmflow-muted' : '') }, `${entry.label}  ·  ${formatShortcutKeys(entry.keys)}`),
                  hidden
                    ? h('span', { className: 'kvmflow-hint' }, t('已隐藏', 'hidden'))
                    : h(Btn, {
                      small: true,
                      kind: 'danger',
                      'aria-label': t(`隐藏预设 ${entry.label}`, `Hide preset ${entry.label}`),
                      onClick: () => saveHiddenPresets([...hiddenPresets, entry.label]),
                    }, t('删除', 'Delete')),
                );
              })),
              h('div', { className: 'kvmflow-row', style: { justifyContent: 'space-between' } },
                h('span', { className: 'kvmflow-wf-list-title' }, t('自定义快捷键', 'Custom shortcuts'), h('span', { className: 'kvmflow-hint' }, ` ${customShortcuts.length}`)),
                customShortcuts.length === 0 ? null : h(ConfirmButton, {
                  small: true,
                  kind: 'danger',
                  confirmTitle: t('清空自定义快捷键', 'Clear custom shortcuts'),
                  confirmLabel: t(`确定要删除全部 ${customShortcuts.length} 个自定义快捷键吗？`, `Delete all ${customShortcuts.length} custom shortcuts?`),
                  confirmAction: t('清空', 'Clear'),
                  cancelLabel: t('取消', 'Cancel'),
                  onConfirm: () => saveCustomShortcuts([]),
                }, t('清空', 'Clear')),
              ),
              customShortcuts.length === 0
                ? h('div', { className: 'kvmflow-hint' }, t('还没有自定义快捷键。按下按键即可添加。', 'No custom shortcuts yet. Press a chord to add one.'))
                : h('div', { className: 'kvmflow-col' }, customShortcuts.map(entry => h('div', { key: entry.label, className: 'kvmflow-custom-row' },
                  h('span', { className: 'kvmflow-mono' }, `${entry.label}  ·  ${formatShortcutKeys(entry.keys)}`),
                  h(Btn, {
                    kind: 'danger',
                    small: true,
                    'aria-label': t(`删除自定义 ${entry.label}`, `Delete custom ${entry.label}`),
                    onClick: () => saveCustomShortcuts(customShortcuts.filter(other => other.label !== entry.label)),
                  }, t('删除', 'Delete')),
                ))),
            ),
            h(Card, { icon: 'detailed', title: t('键鼠操作日志', 'Input log') },
              h(CardActions, null,
                h(Btn, {
                  small: true, onClick: () => setNewestFirst(value => !value),
                  title: newestFirst ? t('最新操作显示在底部', 'Show newest at the bottom') : t('最新操作显示在顶部', 'Show newest at the top'),
                }, newestFirst ? t('切为正序', 'Oldest first') : t('切为倒序', 'Newest first')),
                h(Btn, { small: true, icon: 'trash', onClick: () => shared.setLogs([]), disabled: logs.length === 0 }, t('清空', 'Clear')),
              ),
              logs.length === 0
                ? h('div', { className: 'kvmflow-hint' }, t('尚无操作。', 'No actions yet.'))
                : h('div', { className: 'kvmflow-log', ref: inputLogRef }, inputRows.map((entry, index) => h('div', { key: index, className: cn('kvmflow-log-row', entry.kind === 'err' ? 'err' : entry.kind === 'warn' ? 'warn' : '') },
                  h('span', { className: 'kvmflow-log-time' }, formatTime(entry.at)),
                  h('span', null, entry.message),
                ))),
            ),
          ),
          h('div', null,
            cuaCard,
            recordingCard,
            device ? h(Card, { className:'kvmflow-hardware', icon:'monitor', title:hardwareTitle, subtitle:deviceInfo?.firmware || '—' },
              videoSettings,
              h('dl',{className:'kvmflow-kv'}, ...deviceRows.map(([label,value]) =>
                h(React.Fragment, {key:label}, h('dt',null,label), h('dd',null,value)))),
              isLinkr ? h(React.Fragment,null,
                h('div',{className:'kvmflow-row'},
                  h('label',{className:'kvmflow-row'},
                    h('input',{type:'checkbox',checked:nativeEnabled,disabled:videoLocked,
                      onChange:(event:any)=>{
                        const enabled = event.target.checked;
                        setNativeEnabled(enabled);
                        try { window.localStorage.setItem('kvmflow.linkrInput.'+deviceId,enabled?'auto':'http'); } catch { /* optional */ }
                      }}),
                    t('优先实时键鼠','Prefer live input')),
                  nativeEnabled && !videoLocked && videoLive && !liveInputAvailable && !interrupted && inputState !== 'connecting' && inputState !== 'recovering'
                    ? h(Btn,{small:true,icon:'refresh',onClick:sendLive ? ()=>setVideoRevision(v=>v+1) : retryInput ?? retry},
                      sendLive ? t('刷新状态','Refresh status') : retryInput ? t('重连键鼠','Reconnect input') : t('重新协商视频','Renegotiate video')) : null),
                h('div',{className:'kvmflow-hint'},inputHint),
              ) : null,
              isNano ? h(React.Fragment,null,
                !relative && h('label',{className:'kvmflow-row'},
                  h('input',{type:'checkbox', checked:followMouse && !videoLocked, disabled:videoLocked || videoBusy || !videoLive,
                    onChange:(e:any)=>setFollowMouse(e.target.checked)}),
                  t('鼠标跟随移动（仅手动预览）','Follow pointer (manual preview only)')),
                h('div',{className:'kvmflow-hint'},t('录制和执行共用 MJPEG。切换编码可能中断其他观看端。','Recording and playback share MJPEG. Switching codecs can interrupt other viewers.')),
              ) : null,
              isGl && hardware?.mouse && relative && !canChangeMouse ? h('div', { className: 'kvmflow-hint' }, t('请在 GLKVM 控制台选择绝对鼠标模式后再点击画面。', 'Select absolute mouse mode in GLKVM before clicking the screen.')) : null,
              relative && canChangeMouse ? h('div',{className:'kvmflow-hint'},t('相对移动用于手动预览。录制和执行前请切回绝对坐标。','Relative movement is for manual preview. Switch to absolute before recording or playback.')) : null,
              ocrAvailable ? h(Btn, {
                small: true, disabled: !!busy, onClick: async () => {
                  const result = await runRpc(t('设备文字识别', 'On-device OCR'), 'screen.ocr', { deviceId });
                  if (result) setOcrText(result.text || t('没有识别到文字', 'No text detected'));
                },
              }, t('识别屏幕文字', 'Read screen text')) : null,
              ocrText && ocrAvailable ? h('pre', { className: 'kvmflow-pre' }, ocrText) : null,
            ) : null,
            h(Card, { icon: 'document', title: t('设备与数据', 'Device and data') },
              h('dl', { className: 'kvmflow-kv' },
                h('dt', null, t('设备', 'Device')), h('dd', null, device?.name ?? '—'),
                h('dt', null, t('地址', 'Origin')), h('dd', { className: 'kvmflow-mono' }, device?.baseUrl ?? '—'),
                h('dt', null, t('数据目录', 'Data dir')), h('dd', { className: 'kvmflow-mono' }, state.dataDir ?? '—'),
                h('dt', null, t('驱动', 'Driver')), h('dd', null, device ? hardwareNames[device.driver] : '—'),
              ),
            ),
          ),
        );
      }

      function RecorderTab(shared: any): any {
        const { state, runRpc, rpc, refresh, busy, t, notify, setBusy } = shared;
        const active = state.activeRecording;
        const recordings: any[] = state.recordings ?? [];
        const [selectedId, setSelectedId] = useState('');
        const [detail, setDetail] = useState(undefined);
        const [included, setIncluded] = useState([] as string[]);
        const loadToken = useRef(0);
        const [loading, setLoading] = useState(false);
        const [editing, setEditing] = useState(undefined);
        const [draftStatus, setDraftStatus] = useState(undefined as undefined | { id: string; progress: any });
        const [draftRunning, setDraftRunning] = useState(false);
        const [cancelling, setCancelling] = useState(false);
        const [preflightRunning, setPreflightRunning] = useState(false);
        const [selectionDirty, setSelectionDirty] = useState(false);
        const draftEpoch = useRef(0);
        const lastMode = useRef('smart' as 'smart' | 'sequence');
        const adoptStatus = (id: string, value: any): boolean => {
          if (!value || typeof value !== 'object' || typeof value.phase !== 'string') return false;
          if (value.reason === 'NO_DRAFT' && !value.items) return false;
          setDraftStatus({ id, progress: value });
          return true;
        };
        const fetchDraftStatus = useCallback(async (id: string): Promise<any> => {
          if (id === '') return undefined;
          try {
            const value = await rpc('record.draftStatus', { id });
            if (value && typeof value.phase === 'string' && !(value.reason === 'NO_DRAFT' && !value.items)) {
              setDraftStatus({ id, progress: value });
              return value;
            }
          } catch {
            // Older Hosts may not have persisted progress yet; keep what is shown.
          }
          return undefined;
        }, [rpc]);
        const liveStatus = state.drafts?.[selectedId];
        const fallbackStatus = liveStatus?.reason === 'NO_DRAFT' && !liveStatus.items ? undefined : liveStatus;
        const selected = (detail?.id === selectedId ? detail : undefined) ?? (active !== undefined && active.id === selectedId ? { id: active.id, name: active.name, status: 'recording', events: [], steps: [], createdAt: active.startedAt } : undefined);
        const status = selectionDirty ? undefined : (draftStatus?.id === selectedId ? draftStatus.progress : (fallbackStatus ?? selected?.draft));
        useEffect(() => {
          if (shared.recordDraft.reviewId) {
            setSelectedId(shared.recordDraft.reviewId);
            shared.setRecordDraft((draft: any) => ({ ...draft, reviewId: '' }));
          } else if (active !== undefined) {
            setSelectedId(active.id);
          } else if (selectedId === '' && recordings.length > 0) {
            setSelectedId(recordings[0].id);
          }
        }, [active?.id, recordings.length]);
        const load = useCallback(async (id: string, keepSelection = false) => {
          const token = ++loadToken.current;
          if (id === '') { setDetail(undefined); return; }
          setLoading(true);
          try {
            const value = await rpc('record.get', { id });
            if (loadToken.current !== token) return;
            const candidates = value.candidates ?? [];
            setDetail({ ...value.recording, candidates });
            if (!keepSelection) {
              setIncluded(value.recording.review?.ids ?? candidates.map((step: any) => step.id));
              setSelectionDirty(false);
            }
          } catch (error: any) {
            notify(error.message ?? String(error), 'err');
          } finally {
            setLoading(false);
          }
        }, [rpc, notify]);
        useEffect(() => {
          setDraftStatus(undefined);
          setSelectionDirty(false);
          setDraftRunning(false);
          setPreflightRunning(false);
          setCancelling(false);
          if (selectedId !== '') void fetchDraftStatus(selectedId);
        }, [selectedId, fetchDraftStatus]);
        useEffect(() => {
          void load(selectedId);
          if (selectedId === '') return undefined;
          const timer = setInterval(() => {
            if (active !== undefined && active.id === selectedId) void load(selectedId);
          }, 2500);
          return () => clearInterval(timer);
        }, [selectedId, active?.id, load]);
        const working = arranging(status) || draftRunning;
        useEffect(() => {
          if (selectedId === '' || !working) return undefined;
          const timer = setInterval(() => { void fetchDraftStatus(selectedId); }, 700);
          return () => clearInterval(timer);
        }, [selectedId, working, fetchDraftStatus]);
        const saveStep = async (): Promise<void> => {
          if (editing === undefined) return;
          const value = await runRpc(t('保存步骤', 'Save step'), 'record.updateStep', {
            recordingId: selectedId,
            stepId: editing.id,
            name: editing.name,
            description: editing.description,
          });
          if (value !== undefined) {
            setEditing(undefined);
            await load(selectedId, true);
            await refresh();
          }
        };
        const removeRecording = async (): Promise<void> => {
          if (selectedId === '') return;
          const value = await runRpc(t('删除录制', 'Delete recording'), 'record.delete', { id: selectedId });
          if (value !== undefined) {
            notify(t('录制已删除。', 'Recording removed.'), 'ok');
            setSelectedId('');
            setDetail(undefined);
            await refresh();
          }
        };
        const runDraft = async (recording: any, mode: 'smart' | 'sequence', retryStepId?: string): Promise<void> => {
          const id = recording.id;
          const epoch = ++draftEpoch.current;
          lastMode.current = mode;
          setDraftRunning(true);
          setBusy(t('正在生成草稿', 'Generating draft'));
          try {
            const value = await rpc('record.draft', { id, mode, ...(retryStepId === undefined ? {} : { retryStepId }) });
            if (epoch !== draftEpoch.current) return;
            if (value && typeof value === 'object') {
              const summary = value.summary && typeof value.summary === 'object'
                ? value.summary
                : (typeof value.phase === 'string' ? value : undefined);
              if (typeof value.id === 'string' && value.id !== '') {
                if (summary !== undefined) adoptStatus(id, summary);
                await refresh();
                if (summary === undefined) {
                  const latest = await fetchDraftStatus(id);
                  if (latest === undefined) adoptStatus(id, { ...(status ?? {}), phase: 'ready', automatic: false, workflowId: value.id });
                }
                notify(t('已生成新草稿，尚未执行。', 'New draft created. No playback started.'), 'ok');
                return;
              }
              if (summary !== undefined) {
                adoptStatus(id, summary);
                await refresh();
                notify(t('编排尚未完成，进度已保留；可补充证据或继续编排。', 'Drafting is not finished; progress is saved. Add evidence or continue.'), 'warn');
                return;
              }
            }
            await refresh();
            await fetchDraftStatus(id);
          } catch (error: any) {
            if (epoch !== draftEpoch.current) return;
            notify(error?.message ?? String(error), 'err');
            await refresh();
            await fetchDraftStatus(id);
          } finally {
            if (epoch === draftEpoch.current) {
              setDraftRunning(false);
              setBusy('');
            }
          }
        };
        const continueDraft = async (recording: any, current: any): Promise<void> => {
          if (recording === undefined || draftRunning || arranging(current)) return;
          await runDraft(recording, current?.mode === 'sequence' ? 'sequence' : current?.mode === 'smart' ? 'smart' : lastMode.current);
        };
        const retryStep = async (recording: any, item: any): Promise<void> => {
          if (recording === undefined || draftRunning) return;
          await runDraft(recording, status?.mode === 'sequence' ? 'sequence' : status?.mode === 'smart' ? 'smart' : lastMode.current, item.stepId);
        };
        const supplementStep = async (recording: any, item: any, values: Record<string, string>): Promise<void> => {
          if (recording === undefined || draftRunning || busy !== '') return;
          const value = await runRpc(t('保存补证', 'Save evidence'), 'record.supplement', {
            id: recording.id, stepId: item.stepId, ...values,
          });
          if (value === undefined) return;
          const progress = value.summary && typeof value.summary === 'object' ? value.summary : value;
          adoptStatus(recording.id, progress);
          await refresh();
          await runDraft(recording, progress?.mode === 'sequence' ? 'sequence' : progress?.mode === 'smart' ? 'smart' : lastMode.current, item.stepId);
        };
        const cancelDraft = async (id: string): Promise<void> => {
          if (id === '' || cancelling) return;
          setCancelling(true);
          try {
            const value = await rpc('record.cancelDraft', { id });
            if (value && typeof value.phase === 'string') {
              adoptStatus(id, value);
              if (value.reason === 'CANCELLED') {
                draftEpoch.current += 1;
                setDraftRunning(false);
                setBusy('');
              }
            }
            notify(value?.reason === 'CANCELLED'
              ? t('已取消编排，已就绪的进度已保留。可继续编排。', 'Drafting cancelled; ready progress was kept for continuation.')
              : t('已请求取消编排。', 'Cancellation requested.'), 'warn');
            await refresh();
            await fetchDraftStatus(id);
          } catch (error: any) {
            notify(error?.message ?? String(error), 'err');
            await fetchDraftStatus(id);
          } finally {
            setCancelling(false);
          }
        };
        const askAi = async (recording: any, mode: 'smart' | 'sequence' | 'session' = 'smart'): Promise<void> => {
          const result = await runRpc(t('保存审阅', 'Save review'), 'record.review', { id: recording.id, ids: included });
          if (!result) return;
          if (mode === 'session') {
            const prompt = recordingWorkflowPrompt(result.recording);
            await shared.handPrompt(
              prompt,
              t('已填好草稿生成提示，检查后点击发送。', 'Review and send the prepared workflow prompt.'),
              t('无法自动创建会话，提示词已显示在下方，请手动复制。', 'Could not open a session automatically; copy the prompt shown below.'),
            );
            return;
          }
          lastMode.current = mode;
          setSelectionDirty(false);
          setDraftStatus(undefined);
          setPreflightRunning(true);
          let preflight: any;
          try {
            preflight = await rpc('record.preflight', { id: recording.id, mode });
          } catch (error: any) {
            notify(error?.message ?? String(error), 'err');
            return;
          } finally {
            setPreflightRunning(false);
          }
          if (preflight && typeof preflight.phase === 'string') {
            const items = Array.isArray(preflight.items) ? preflight.items : [];
            const blocked = items.some((item: any) => Boolean(item?.reason));
            if (preflight.phase === 'failed' || (preflight.phase === 'review' && blocked)) {
              adoptStatus(recording.id, preflight);
              await refresh();
              await fetchDraftStatus(recording.id);
              notify(blocked
                ? t('预检发现需补充的步骤，尚未调用模型。请补证或继续编排其余步骤。', 'Preflight found steps needing evidence; no model was called. Add evidence or continue the remaining steps.')
                : t('预检未通过，尚未调用模型。请检查后重试。', 'Preflight did not pass; no model was called. Check and retry.'), 'warn');
              return;
            }
          }
          await runDraft(recording, mode);
        };
        const draftId = status?.workflowId ?? selected?.ai?.workflowId ?? selected?.draft?.workflowId;
        const busyDrafting = arranging(status) || draftRunning;
        const showContinue = status !== undefined && !arranging(status) && (status.phase === 'review' || status.phase === 'failed');
        const disabled = !!busy || loading || !included.length || arranging(status) || draftRunning || preflightRunning;
        const [preview, setPreview] = useState(undefined as undefined | { path: string; label: string });
        const recordingBase = selected === undefined ? '' : `recordings/${selected.id}/`;
        const openShot = (path: string | undefined, label: string): void => {
          if (typeof path === 'string' && path !== '') setPreview({ path, label });
        };
        const shotSrc = (path: string | undefined): string | undefined => (typeof path === 'string' && path !== '' && selected !== undefined ? `${recordingBase}${path}` : undefined);
        const describeEvent = (event: any): string => {
          const raw = Array.isArray(event) ? event : [];
          if (raw[0] === 'mouse_abs') return `${raw[2] >= 0 ? '' : ''}x=${Number(raw[2]).toFixed(3)}, y=${Number(raw[3]).toFixed(3)}${raw[1] ? ` · button ${raw[1]}` : ''}`;
          if (raw[0] === 'mouse_rel') return `Δx=${raw[2]}, Δy=${raw[3]}${raw[1] ? ` · button ${raw[1]}` : ''}`;
          if (raw[0] === 'keyboard') return `${raw[1]} ${raw[2] ? '↓' : '↑'}`;
          if (raw[0] === 'text') return `“${String(raw[1]).replace(/\n/g, '↵')}”`;
          if (raw[0] === 'delay') return `${raw[1]} ms`;
          return JSON.stringify(raw);
        };
        const eventKind = (event: any): { icon: string; label: string } => {
          const kind = Array.isArray(event) ? event[0] : '';
          if (kind === 'mouse_abs' || kind === 'mouse_rel') return { icon: 'target', label: t('鼠标', 'Mouse') };
          if (kind === 'keyboard') return { icon: 'keyboard', label: t('按键', 'Key') };
          if (kind === 'text') return { icon: 'send', label: t('文本', 'Text') };
          if (kind === 'delay') return { icon: 'pause', label: t('延迟', 'Delay') };
          return { icon: 'info', label: String(kind || '?') };
        };
        return h('div', { className: 'kvmflow-rec' },
          h('div', { className: 'kvmflow-rec-side' },
            h(Card, { icon: 'files', title: t('录制列表', 'Recordings'), subtitle: `${recordings.length}` },
              recordings.length === 0
                ? h(Empty, null, t('还没有录制。在“实时画面”中开始录制。', 'No recordings yet. Start one from the Live screen.'))
                : h('div', { className: 'kvmflow-col' }, recordings.map((recording: any) => h('div', {
                  key: recording.id,
                  role: 'button',
                  tabIndex: 0,
                  className: cn('kvmflow-rec-list-item', recording.id === selectedId ? 'selected' : ''),
                  onClick: () => setSelectedId(recording.id),
                  onKeyDown: (event: any) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelectedId(recording.id); } },
                },
                  h('div', { className: 'kvmflow-rec-list-main' },
                    h('div', { className: 'kvmflow-rec-list-name' }, recording.name),
                    h('div', { className: 'kvmflow-hint' },
                      recording.origin === 'kvm-cua'
                        ? h('span', { className: 'kvmflow-pill brand', style: { marginRight: '6px', fontSize: '10px' } }, t('CUA 录制', 'CUA recording'))
                        : null,
                      `${t('事件', 'events')} ${recording.eventCount} · ${t('步骤', 'steps')} ${recording.stepCount}`),
                    h('div', { className: 'kvmflow-hint' }, formatDateTime(recording.updatedAt)),
                  ),
                  h(Pill, { tone: recording.status === 'recording' ? 'warn' : '' }, recording.status),
                ))),
            ),
          ),
          h(Card, {
            icon: 'document',
            title: selected === undefined ? t('录制详情', 'Recording detail') : selected.name,
            subtitle: selected === undefined ? t('未选择', 'none') : selected.status,
            actions: selected === undefined ? undefined : [
              draftId && state.workflows.some((flow: any) => flow.id === draftId)
                ? h(Btn, { small: true, icon: 'workflow', onClick: () => {
                  shared.setWorkflowDraft((draft: any) => ({ ...draft, id: draftId }));
                  shared.setTab('workflows');
                } }, t('打开草稿', 'Open draft')) : null,
              selected.status === 'recording' ? null : h(ConfirmButton, {
                kind: 'danger',
                small: true,
                disabled: !!busy || arranging(status) || draftRunning || preflightRunning,
                confirmTitle: t('删除录制', 'Delete recording'),
                confirmLabel: t(`确定要删除录制“${selected.name}”吗？`, `Delete recording "${selected.name}"?`),
                confirmDetail: t('录制的 HID 事件流、人工步骤以及所有截图都会永久删除。', 'All recorded HID events, steps, and screenshots will be permanently deleted.'),
                confirmAction: t('删除', 'Delete'),
                cancelLabel: t('取消', 'Cancel'),
                onConfirm: () => { void removeRecording(); },
              }, t('删除', 'Delete')),
            ],
          },
            selected === undefined
              ? h(Empty, null, t('选择左侧的一条录制查看步骤和事件截图。', 'Select a recording on the left to inspect steps and screenshots.'))
              : h('div', { className: 'kvmflow-col' },
                h('div', { className: 'kvmflow-kv' },
                  h('dt', null, t('ID', 'ID')), h('dd', { className: 'kvmflow-mono' }, selected.id),
                  h('dt', null, t('模式', 'Mode')), h('dd', null,
                    selected.origin === 'kvm-cua'
                      ? t('后台 KVM CUA 录制（需审阅）', 'Background KVM CUA recording (requires review)')
                      : selected.mode === 'ai' ? t('AI 智能录制', 'AI smart') : t('人工录制', 'Manual')),
                  h('dt', null, t('说明', 'Description')), h('dd', null, selected.description || '—'),
                  h('dt', null, t('开始', 'Started')), h('dd', null, formatDateTime(selected.createdAt)),
                  h('dt', null, t('事件', 'Events')), h('dd', null, String(selected.events?.length ?? 0)),
                ),
                selected.origin === 'kvm-cua' || selected.reviewRequired === true
                  ? h('div', { className: 'kvmflow-hint' },
                    t('后台 KVM CUA 录制包含动作与观察片段，需要人工审阅后再生成草稿；不会自动验收或执行。',
                      'Background KVM CUA recordings contain action and observation evidence. Review them before drafting; they are not accepted or executed automatically.'))
                  : null,
                selected.status === 'stopped' ? h('div', { className: 'kvmflow-actions' },
                  h(Btn, { kind:'primary', icon:'sparkles', disabled, onClick: () => {
                    if (showContinue) void continueDraft(selected, status);
                    else void askAi(selected);
                  } },
                    preflightRunning
                      ? t('正在预检…', 'Checking steps…')
                      : busyDrafting
                        ? t('正在生成草稿','Generating draft')
                        : showContinue
                          ? (status?.reason === 'PREFLIGHT'
                            ? t('继续编排其余步骤', 'Continue remaining steps')
                            : t('继续编排工作流', 'Continue drafting'))
                          : t('智能编排工作流','Arrange workflow with AI')),
                  busyDrafting ? h(Btn, {
                    kind: 'danger', icon: 'stop', disabled: cancelling,
                    onClick: () => { void cancelDraft(selectedId); },
                  }, cancelling ? t('正在取消…', 'Cancelling…') : t('取消编排', 'Cancel drafting')) : null,
                  h('select', { className:'kvmflow-select kvmflow-inline-select', value:'', disabled,
                    'aria-label': t('更多生成方式','More drafting options'), onChange:(event:any)=>{
                      const mode = event.target.value;
                      if (mode === 'sequence' || mode === 'session') void askAi(selected,mode);
                    } },
                    h('option', { value:'', disabled:true }, t('更多','More')),
                    h('option', { value:'sequence' }, t('按原始顺序生成草稿','Draft in recorded order')),
                    h('option', { value:'session' }, t('使用独立 DSH 会话生成','Draft in a separate DSH session'))),
                  h('span', { className:'kvmflow-hint' }, t(`仅使用勾选的 ${included.length} 步`, `Only ${included.length} selected steps`))) : null,
                h(ArrangementSummary, { status, t, steps: selected.candidates, hideItems: true }),
                h(DraftReviewItems, {
                  items: status?.items,
                  steps: selected.candidates,
                  t,
                  busy,
                  onSupplement: (item: any, values: Record<string, string>) => { void supplementStep(selected, item, values); },
                  onRetry: (item: any) => { void retryStep(selected, item); },
                  onSession: () => { void askAi(selected, 'session'); },
                }),
                h(ObservationSummary, { stats: selected.observation, t }),
                selected.ai === undefined ? null : h('div', { className: 'kvmflow-col' },
                  h('div', { className: 'kvmflow-kv' },
                    h('dt', null, t('AI 目标', 'AI goal')), h('dd', null, selected.ai.goal || '—'),
                    ...(selected.ai.routeHint ? [
                      h('dt', { key: 'route-k' }, t('操作路线', 'Route')), h('dd', { key: 'route-v' }, selected.ai.routeHint),
                    ] : []),
                    ...(selected.ai.expected ? [
                      h('dt', { key: 'exp-k' }, t('预期结果', 'Expected')), h('dd', { key: 'exp-v' }, selected.ai.expected),
                    ] : []),
                    ...(selected.ai.outcome ? [
                      h('dt', { key: 'out-k' }, t('结果', 'Outcome')), h('dd', { key: 'out-v' }, selected.ai.outcome),
                    ] : []),
                    ...(selected.ai.workflowId ? [
                      h('dt', { key: 'wf-k' }, t('工作流', 'Workflow')), h('dd', { key: 'wf-v', className: 'kvmflow-mono' }, selected.ai.workflowId),
                    ] : []),
                  ),
                  Array.isArray(selected.ai.log) && selected.ai.log.length > 0
                    ? h('div', { className: 'kvmflow-smart-log' }, selected.ai.log.slice(-40).map((entry: any, index: number) => h('div', { key: `${entry.at}-${index}`, className: cn('kvmflow-smart-entry', entry.kind) },
                      h('span', { className: 'kvmflow-smart-entry-kind' }, entry.kind),
                      h('span', { className: 'kvmflow-smart-entry-text' }, entry.text),
                    )))
                    : null,
                ),
                h('div', { className: 'kvmflow-split' }),
                selected.status !== 'stopped' ? null : h('div', { className: 'kvmflow-col' },
                  h('div', { className: 'kvmflow-section-title' }, t('关键步骤', 'Key steps'), ' · ', included.length, '/', selected.candidates.length),
                  h('div', { className: 'kvmflow-hint' }, t('取消勾选试错和无关操作。原始事件与截图仍保留在下方。', 'Uncheck detours. The original events and evidence remain below.')),
                  selected.candidates.length === 0 ? h(Empty, null, t('没有可复用的输入事件。', 'No actionable input recorded.')) : null,
                  ...selected.candidates.map((step: any, index: number) => h('div', { className: 'kvmflow-step', key: step.id },
                    h('label', { className: 'kvmflow-step-head' },
                      h('input', { type: 'checkbox', checked: included.includes(step.id), onChange: () => {
                        setSelectionDirty(true);
                        setIncluded((items: string[]) => items.includes(step.id) ? items.filter(id => id !== step.id) : [...items, step.id]);
                      } }),
                      h('span', { className: 'kvmflow-step-name' }, step.name || t(`操作 ${index + 1}`, `Action ${index + 1}`)),
                      h('span', { className: 'kvmflow-hint' }, step.source === 'ai' ? 'AI' : t('人工', 'Manual'), ` · #${step.startSeq}–${step.endSeq}`)),
                    step.description ? h('div', { className: 'kvmflow-muted' }, step.description) : null,
                    step.proposal ? h('div', { className: 'kvmflow-hint' },
                      t('建议步骤 · ', 'Proposed step · '),
                      (step.proposal.actions ?? [step.proposal]).map((item: any) => item.type === 'text'
                        ? `${item.target} ← ${item.text}` : item.target ?? item.key ?? item.keys?.join(' + ')).join(' → ')) :
                      step.activity?.clicks ? h('div', { className: 'kvmflow-hint' }, t('需根据操作前画面确认目标', 'Identify the target from the before image')) : null,
                    h('div', { className: 'kvmflow-thumb-row' }, ...['before', 'after'].filter(side => step[side]).map(side => {
                      const path = shotSrc(step[side]);
                      const label = side === 'before' ? t('步骤前', 'Before') : t('步骤后', 'After');
                      return h(ClickableShot, { key: side, shared, path, label, className: 'kvmflow-thumb kvmflow-clickable-thumb', onOpen: () => openShot(path, label) });
                    })),
                  )),
                ),
                h('div', { className: 'kvmflow-section-title kvmflow-inline-icon' }, icon('star', 14), t(`原始步骤（${selected.steps?.length ?? 0}）`, `Original steps (${selected.steps?.length ?? 0})`)),
                (selected.steps ?? []).length === 0
                  ? h('div', { className: 'kvmflow-hint' }, t('尚未标记步骤。', 'No steps marked.'))
                  : h('div', { className: 'kvmflow-steps' }, (selected.steps ?? []).map((step: any) => h('div', { key: step.id, className: 'kvmflow-step' },
                    h('div', { className: 'kvmflow-step-head' },
                      h('div', { className: 'kvmflow-step-name' }, step.name, step.source === 'ai' ? h('span', { className: 'kvmflow-pill brand', style: { marginLeft: '6px', fontSize: '10px' } }, 'AI') : null),
                      h('div', { className: 'kvmflow-actions' },
                        h('span', { className: 'kvmflow-hint' }, step.endSeq < step.startSeq ? t('无输入', 'No input') : `#${step.startSeq}–${step.endSeq}`),
                        h(Btn, { small: true, icon: 'tune', onClick: () => setEditing({ ...step }) }, t('编辑', 'Edit')),
                      ),
                    ),
                    step.description ? h('div', { className: 'kvmflow-step-body' }, h('div', { className: 'kvmflow-muted' }, step.description)) : null,
                    h('div', { className: 'kvmflow-thumb-row' },
                      h(ClickableShot, { shared, path: shotSrc(step.before), label: t('步骤前', 'before'), className: 'kvmflow-thumb kvmflow-clickable-thumb', onOpen: () => openShot(shotSrc(step.before), t('步骤前', 'before')) }),
                      h(ClickableShot, { shared, path: shotSrc(step.after), label: t('步骤后', 'after'), className: 'kvmflow-thumb kvmflow-clickable-thumb', onOpen: () => openShot(shotSrc(step.after), t('步骤后', 'after')) }),
                    ),
                  ))),
                editing === undefined ? null : h('div', { className: 'kvmflow-step' },
                  h(Field, { label: t('步骤名称', 'Step name') },
                    h('input', { className: 'kvmflow-input', value: editing.name ?? '', onChange: (event: any) => setEditing({ ...editing, name: event.target.value }) }),
                  ),
                  h(Field, { label: t('步骤描述', 'Step description') },
                    h('textarea', { className: 'kvmflow-input kvmflow-textarea compact', value: editing.description ?? '', onChange: (event: any) => setEditing({ ...editing, description: event.target.value }) }),
                  ),
                  h('div', { className: 'kvmflow-actions' },
                    h(Btn, { kind: 'primary', icon: 'check', onClick: () => { void saveStep(); }, disabled: busy !== '' }, t('保存步骤', 'Save step')),
                    h(Btn, { onClick: () => setEditing(undefined) }, t('取消', 'Cancel')),
                  ),
                ),
                h('div', { className: 'kvmflow-split' }),
                h('div', { className: 'kvmflow-section-title kvmflow-inline-icon' }, icon('detailed', 14), t(`事件流（${selected.events?.length ?? 0}）`, `Events (${selected.events?.length ?? 0})`)),
                (selected.events ?? []).length === 0
                  ? h('div', { className: 'kvmflow-hint' }, t('尚无事件。', 'No events yet.'))
                  : h('div', { className: 'kvmflow-events' }, [...(selected.events ?? [])].reverse().map((entry: any) => {
                    const kind = eventKind(entry.event);
                    return h('div', { key: entry.seq, className: 'kvmflow-event-row' },
                      h('span', { className: 'kvmflow-event-seq' }, `#${entry.seq} ${formatTime(entry.at)}`),
                      h('span', { className: 'kvmflow-event-kind' }, icon(kind.icon as any, 13), kind.label),
                      h('span', { className: 'kvmflow-event-data', title: JSON.stringify(entry.event) }, describeEvent(entry.event)),
                      h('div', { className: 'kvmflow-event-shots' },
                        ...([['before', t('操作前', 'before')], ['after', t('操作后', 'after')]] as const).map(([side, label]) => {
                          const path = shotSrc(entry[side]);
                          return path === undefined
                            ? h('span', { key: side, className: 'kvmflow-thumb-empty', title: t('无截图', 'No screenshot') })
                            : h(ClickableShot, { key: `${entry.seq}-${side}`, shared, path, label, className: 'kvmflow-event-shot', onOpen: () => openShot(path, label) });
                        }),
                      ),
                    );
                  })),
              ),
          ),
          h(Modal, {
            open: preview !== undefined,
            wide: true,
            title: preview?.label ?? t('截图', 'Screenshot'),
            onClose: () => setPreview(undefined),
          }, preview === undefined ? null : h(ImageViewer, { shared, path: preview.path, label: preview.label })),
        );
      }

      function WorkflowsTab(shared: any): any {
        const { state, runRpc, rpc, refresh, busy, t, notify, setTab } = shared;
        const workflows: any[] = state.workflows ?? [];
        const draft = shared.workflowDraft;
        const setDraft = shared.setWorkflowDraft;
        const selectedId: string = draft.id !== '' && workflows.some((entry: any) => entry.id === draft.id) ? draft.id : (workflows[0]?.id ?? '');
        const setSelectedId = useCallback((id: string) => setDraft((current: any) => ({ ...current, id })), [setDraft]);
        const [filter, setFilter] = useState('');
        const [dirty, setDirty] = useState(false);
        const [listOpen, setListOpen] = useState(true);
        const [pendingSwitchId, setPendingSwitchId] = useState('');
        const [composeOpen, setComposeOpen] = useState(false);
        const [composeName, setComposeName] = useState('');
        const [composeMode, setComposeMode] = useState('subflow');
        const [composeItems, setComposeItems] = useState([]);
        const [editorPrefill, setEditorPrefill] = useState(undefined);
        const [orderTick, setOrderTick] = useState(0);
        const [dragWfId, setDragWfId] = useState('');
        const [dropTarget, setDropTarget] = useState(undefined as undefined | { id: string; after: boolean });
        // User-defined stable order (new ids appended). Selecting or editing never reorders.
        const readOrder = (): string[] => {
          try {
            const raw = JSON.parse(window.localStorage.getItem('kvmflow.workflowOrder') ?? '[]');
            return Array.isArray(raw) ? raw.filter((id: unknown) => typeof id === 'string') : [];
          } catch { return []; }
        };
        const orderedWorkflows = (() => {
          const order = readOrder();
          const byId = new Map(workflows.map((entry: any) => [entry.id, entry] as [string, any]));
          const result: any[] = [];
          for (const id of order) {
            const entry = byId.get(id);
            if (entry !== undefined) { result.push(entry); byId.delete(id); }
          }
          for (const entry of workflows) if (byId.has(entry.id)) result.push(entry);
          return result;
        })();
        const reorderWorkflows = (draggedId: string, targetId: string, after: boolean): void => {
          const ids = orderedWorkflows.map((entry: any) => entry.id).filter((id: string) => id !== draggedId);
          const at = ids.indexOf(targetId);
          if (at < 0) return;
          ids.splice(after ? at + 1 : at, 0, draggedId);
          try { window.localStorage.setItem('kvmflow.workflowOrder', JSON.stringify(ids)); } catch { /* ignore */ }
          setOrderTick((value: number) => value + 1);
        };
        const importInputRef = useRef(null);
        useEffect(() => {
          const request = shared.runPrefill;
          if (request === undefined || request === null) return;
          setEditorPrefill(request);
          setSelectedId(request.targetWorkflowId);
          setListOpen(true);
          shared.setRunPrefill(undefined);
        }, [shared.runPrefill]);
        const importYamlFile = async (file: File | undefined): Promise<void> => {
          if (file === undefined) return;
          let text = '';
          try {
            text = await file.text();
          } catch (error: any) {
            notify(error?.message ?? t('无法读取所选文件。', 'Could not read the selected file.'), 'err');
            return;
          }
          if (text.trim() === '') {
            notify(t('所选 YAML 文件为空。', 'The selected YAML file is empty.'), 'warn');
            return;
          }
          const value = await runRpc(t('导入工作流', 'Import workflow'), 'flow.save', { yaml: text });
          if (value !== undefined) {
            setDirty(false);
            await refresh();
            setSelectedId(value.document.id);
            notify(t(`已导入工作流“${value.document.name}”。`, `Imported workflow "${value.document.name}".`), 'ok');
          }
        };
        const select = (id: string): void => {
          if (id === selectedId) return;
          if (dirty) {
            setPendingSwitchId(id);
            return;
          }
          setSelectedId(id);
        };
        const validWorkflows = workflows.filter((entry: any) => !entry.error && !entry.fixed);
        const openCompose = (): void => {
          setComposeName(t('组合工作流', 'Composed workflow'));
          setComposeMode('subflow');
          setComposeItems(selectedId !== '' && validWorkflows.some((w: any) => w.id === selectedId)
            ? [{ key: `${Date.now()}-0`, workflowId: selectedId, onFailure: 'pause' }]
            : []);
          setComposeOpen(true);
        };
        const addComposeItem = (workflowId: string): void => {
          setComposeItems((list: any[]) => [...list, { key: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, workflowId, onFailure: 'pause' }]);
        };
        const moveComposeItem = (index: number, delta: number): void => {
          setComposeItems((list: any[]) => {
            const target = index + delta;
            if (target < 0 || target >= list.length) return list;
            const next = [...list];
            const [moved] = next.splice(index, 1);
            next.splice(target, 0, moved);
            return next;
          });
        };
        const submitCompose = async (): Promise<void> => {
          if (composeItems.length === 0) return;
          const value = await runRpc(t('组合工作流', 'Compose workflows'), 'flow.compose', {
            name: composeName.trim() || t('组合工作流', 'Composed workflow'),
            deviceId: shared.deviceId || undefined,
            mode: composeMode,
            items: composeItems.map((item: any) => ({ workflowId: item.workflowId, onFailure: item.onFailure })),
          });
          if (value !== undefined) {
            setComposeOpen(false);
            setDirty(false);
            await refresh();
            setSelectedId(value.document.id);
            notify(
              composeMode === 'subflow'
                ? t('已生成引用编排大工作流。', 'Composed workflow created (subflow chain).')
                : t('已展平合并为独立大工作流。', 'Workflows merged into one standalone graph.'),
              'ok',
            );
          }
        };
        const create = async (): Promise<void> => {
          const value = await runRpc(t('新建工作流', 'Create workflow'), 'workflow.create', { name: t('新工作流', 'New workflow'), deviceId: shared.deviceId || undefined });
          if (value !== undefined) {
            await refresh();
            setSelectedId(value.document.id);
            notify(t('已创建工作流：先判断画面，再在画布上接着搭建。', 'Workflow created: it checks the screen first; build on from there.'), 'ok');
          }
        };
        const remove = async (id: string): Promise<void> => {
          const value = await runRpc(t('删除工作流', 'Delete workflow'), 'workflow.delete', { id });
          if (value !== undefined) {
            notify(t('工作流已删除。', 'Workflow removed.'), 'ok');
            if (id === selectedId) setSelectedId('');
            await refresh();
          }
        };
        const activeRun = state.activeRun ?? undefined;
        const runDisabledReason = shared.deviceId === ''
          ? t('先选择 KVM 设备', 'Select a KVM device first')
          : activeRun !== undefined && activeRun !== null
            ? t('已有执行进行中', 'A run is already active')
            : state.activeRecording?.deviceId === shared.deviceId ? t('请先停止此设备的录制', 'Stop recording this device first') : undefined;
        const onRun = async (inputs: Record<string, unknown>, options?: { startNode?: string; strictReplay?: boolean; expected?: string; autoHot?: boolean }): Promise<boolean> => {
          const value = await runRpc(t('启动执行', 'Start run'), 'run.start', {
            workflowId: selectedId,
            deviceId: shared.deviceId,
            inputs,
            ...(options?.autoHot ? { autoHot: true } : {}),
            ...(options?.strictReplay ? { strictReplay: true, expected: options.expected } : {}),
            ...(options?.startNode === undefined ? {} : { startNode: options.startNode }),
          });
          if (value !== undefined) {
            shared.rememberRunInputs(selectedId, value.run.id, inputs);
            notify(
              value.run.status === 'armed'
                ? t('已就绪：现在按下目标机电源键。', 'Armed: press the target power button now.')
                : t('执行已启动。', 'Run started.'),
              'ok',
              { label: t('查看执行', 'Supervise run'), onClick: () => setTab('runs') },
            );
            await refresh();
            return true;
          }
          return false;
        };
        const askAi = async (doc: any): Promise<void> => {
          const prompt = [
            `请编辑 KVMFlow 工作流 ${doc.id}（当前名称：${doc.name}）。`,
            '先调用 kvmflow_flow_catalog 了解节点类型，再用 kvmflow_workflow_get 读取当前图和问题列表。',
            '用 kvmflow_flow_patch 做小步修改（add_node / update_node / connect / remove_node），不要整篇重写；画面不确定的地方用 vision_classify 或 if 分支，等待用 wait_until，视觉轮询可开启 limits.smartWait，失败要有 error 出口或 human 节点，所有路径都要到达 end。',
            '必要时用 kvmflow_node_test 在目标机上单独验证关键节点。完成后总结你改了哪些节点和连线。',
            '如果最近的运行卡住过，先用 kvmflow_run_status 看 trace 和日志定位原因；为关键结果添加明确的画面核验，结果不明时不重复提交，点击用 target 和 context 唯一定位，不要通过调整固定坐标来修复，可变值改为 inputs。',
            '',
            '我的修改目标：',
          ].join('\n');
          await shared.handPrompt(
            prompt,
            t('编辑提示已填入新会话，请点击发送。', 'Send the prepared editing prompt in the new session.'),
            t('无法自动创建会话，提示词已显示在下方，请手动复制。', 'Could not open a session automatically; copy the prompt shown below.'),
          );
        };
        const needle = filter.trim().toLowerCase();
        const visible = orderedWorkflows.filter((entry: any) => needle === '' || `${entry.name} ${entry.id} ${entry.description ?? ''}`.toLowerCase().includes(needle));
        const Editor = flowUi.FlowEditor;
        return h('div', { className: cn('kvmflow-wf', listOpen ? '' : 'collapsed') },
          h('aside', { className: 'kvmflow-wf-list', 'aria-label': t('工作流列表', 'Workflows') },
            h('div', { className: 'kvmflow-wf-list-head' },
              h('span', { className: 'kvmflow-wf-list-title kvmflow-inline-icon' }, icon('workflow', 15), t('工作流', 'Workflows'), h('span', { className: 'kvmflow-hint' }, ` ${workflows.length}`)),
              h('button', { type: 'button', className: 'kvmflow-icon-btn kvmflow-icon-btn-sm', onClick: () => setListOpen(false), title: t('收起列表', 'Collapse the list'), 'aria-label': t('收起列表', 'Collapse the list') }, icon('back', 14)),
            ),
            h('div', { className: 'kvmflow-actions' },
              h(Btn, { kind: 'primary', small: true, icon: 'plus', onClick: () => { void create(); }, disabled: busy !== '' }, t('新建', 'New')),
              h(Btn, { small: true, icon: 'download', onClick: () => importInputRef.current?.click(), disabled: busy !== '', title: t('从本地选择 YAML 文件导入工作流', 'Import a workflow from a local YAML file') }, t('导入', 'Import')),
              validWorkflows.length >= 1 ? h(Btn, { small: true, icon: 'layers', onClick: openCompose, disabled: busy !== '', title: t('将多个工作流按顺序组合成一个大工作流', 'Combine multiple workflows in order into one') }, t('组合', 'Compose')) : null,
              h('input', {
                ref: importInputRef,
                type: 'file',
                accept: '.yaml,.yml,text/yaml,text/plain',
                style: { display: 'none' },
                'aria-label': t('选择要导入的 YAML 文件', 'Choose a YAML file to import'),
                onChange: (event: any) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  void importYamlFile(file);
                },
              }),
            ),
            workflows.length > 4 ? h('div', { className: 'kvmflow-search' }, icon('search', 13), h('input', { className: 'kvmflow-input', placeholder: t('搜索工作流…', 'Search workflows…'), value: filter, onChange: (event: any) => setFilter(event.target.value) })) : null,
            workflows.length === 0
              ? h('div', { className: 'kvmflow-wf-empty' },
                h('p', null, t('还没有工作流。', 'No workflows yet.')),
                h('p', { className: 'kvmflow-hint' }, t('新建一个空白工作流在画布上搭建，或者先在“实时画面”录一遍操作，让 AI 生成。', 'Create one and build it on the canvas, or record a run-through from the Live screen and let the agent generate it.')),
                h(Btn, { small: true, icon: 'record', onClick: () => setTab('live') }, t('去录制', 'Go record')),
              )
              : h('div', { className: 'kvmflow-wf-items' }, visible.map((entry: any) => h('div', {
                key: entry.id,
                role: 'button',
                tabIndex: 0,
                className: cn(
                  'kvmflow-wf-item',
                  entry.id === selectedId ? 'selected' : '',
                  entry.error ? 'invalid' : '',
                  dragWfId === entry.id ? 'dragging' : '',
                  dropTarget?.id === entry.id && dragWfId !== entry.id ? (dropTarget.after ? 'drop-after' : 'drop-before') : '',
                ),
                draggable: true,
                onDragStart: (event: any) => { setDragWfId(entry.id); event.dataTransfer.effectAllowed = 'move'; try { event.dataTransfer.setData('text/plain', entry.id); } catch { /* ignore */ } },
                onDragEnd: () => { setDragWfId(''); setDropTarget(undefined); },
                onDragOver: (event: any) => {
                  if (dragWfId === '' || dragWfId === entry.id) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  const rect = event.currentTarget.getBoundingClientRect();
                  const after = event.clientY > rect.top + rect.height / 2;
                  if (dropTarget?.id !== entry.id || dropTarget.after !== after) setDropTarget({ id: entry.id, after });
                },
                onDrop: (event: any) => {
                  event.preventDefault();
                  const dragged = dragWfId || event.dataTransfer.getData('text/plain');
                  if (dragged !== '' && dragged !== entry.id) reorderWorkflows(dragged, entry.id, dropTarget?.after ?? false);
                  setDragWfId('');
                  setDropTarget(undefined);
                },
                onClick: () => select(entry.id),
                onKeyDown: (event: any) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(entry.id); } },
              },
                h('span', { className: 'kvmflow-wf-handle', title: t('拖动调整顺序', 'Drag to reorder'), 'aria-hidden': true }, icon('grip', 12)),
                h('div', { className: 'kvmflow-wf-item-name' },
                  activeRun?.workflowId === entry.id ? h('span', { className: 'kvmflow-dot on', title: t('执行中', 'running') }) : null,
                  h('span', null, entry.name),
                ),
                entry.error
                  ? h('div', { className: 'kvmflow-wf-item-meta err' }, entry.error)
                  : h('div', { className: 'kvmflow-wf-item-meta' },
                    t(`${entry.stepCount} 个节点`, `${entry.stepCount} nodes`),
                    (entry.branchCount ?? 0) > 0 ? ` · ${t(`${entry.branchCount} 个分支`, `${entry.branchCount} branches`)}` : '',
                    entry.fixed ? t(' · 固定版本', ' · Fixed') : '',
                    entry.hasBios ? ' · BIOS' : '',
                    (entry.issueCount ?? 0) > 0 ? h('span', { className: 'kvmflow-wf-issues' }, ` · ${t(`${entry.issueCount} 个问题`, `${entry.issueCount} issues`)}`) : null,
                  ),
                h('div', { className: 'kvmflow-wf-item-foot' },
                  h('span', { className: 'kvmflow-hint' }, formatDateTime(entry.updatedAt)),
                  entry.id === selectedId ? h(ConfirmButton, {
                    kind: 'danger',
                    small: true,
                    disabled: busy !== '',
                    confirmTitle: t('删除工作流', 'Delete workflow'),
                    confirmLabel: t(`确定要删除工作流“${entry.name}”吗？`, `Delete workflow "${entry.name}"?`),
                    confirmDetail: t('该工作流的 YAML、画布布局及参考图资产将被永久删除。', 'Its YAML, canvas layout, and reference assets will be permanently deleted.'),
                    confirmAction: t('删除', 'Delete'),
                    cancelLabel: t('取消', 'Cancel'),
                    onConfirm: () => { void remove(entry.id); },
                  }, t('删除', 'Delete')) : null,
                ),
              ))),
          ),
          h('section', { className: 'kvmflow-wf-main' },
            selectedId === ''
              ? h(Empty, null, t('从左侧选择或新建工作流。', 'Select or create a workflow on the left.'))
              : h(Editor, {
                key: selectedId, settingsModel: executionRoute(state.settings ?? {}).model, repairModel: state.settings?.repairModel,
                leading: listOpen ? undefined : h('button', {
                  type: 'button',
                  className: 'kvmflow-icon-btn kvmflow-icon-btn-sm',
                  onClick: () => setListOpen(true),
                  title: t('展开工作流列表', 'Show the workflow list'),
                  'aria-label': t('展开工作流列表', 'Show the workflow list'),
                }, icon('right', 14)),
                rpc,
                t,
                workflowId: selectedId,
                workflows: workflows.filter((entry: any) => !entry.error && !entry.fixed).map((entry: any) => ({ id: entry.id, name: entry.name })),
                deviceId: shared.deviceId,
                run: activeRun?.workflowId === selectedId ? activeRun : undefined,
                hotEdit: activeRun?.awaiting?.hot && (activeRun.workflowId === selectedId ||
                  activeRun.awaiting.hot.candidates.some((c: any) => c.id === selectedId))
                  ? { nodeId: activeRun.awaiting.nodeId, back: () => {
                    setDraft((d: any) => ({ ...d, hotChoice: { pause: activeRun.awaiting.hot.id, id: selectedId } }));
                    setTab('runs');
                  } } : undefined,
                compact: shared.compact === true,
                runDisabledReason,
                ...(shared.lastRunInputs.has(selectedId) ? { lastInputs: shared.lastRunInputs.get(selectedId).inputs } : {}),
                ...(editorPrefill !== undefined && editorPrefill.workflowId === selectedId ? { runPrefill: editorPrefill } : {}),
                notify,
                onRun,
                onFork: async () => {
                  const copy = await runRpc(t('复制为草稿', 'Copy to draft'), 'flow.fork', { id: selectedId });
                  if (copy) { await refresh(); setSelectedId(copy.document.id); }
                },
                onAskAi: (doc: any) => { void askAi(doc); },
                onDelete: () => { void remove(selectedId); },
                onSaved: () => { void refresh(); },
                onDirtyChange: setDirty,
                renderThumb: (path: string | undefined, label: string) => h(ImageThumb, { key: `${path}-${label}`, shared, path, label }),
              }),
          ),
          h(Modal, {
            open: pendingSwitchId !== '',
            title: t('放弃未保存的修改？', 'Discard unsaved edits?'),
            onClose: () => setPendingSwitchId(''),
            footer: h(React.Fragment, null,
              h(Btn, { onClick: () => setPendingSwitchId('') }, t('继续编辑', 'Keep editing')),
              h(Btn, {
                kind: 'danger',
                onClick: () => {
                  const target = pendingSwitchId;
                  setPendingSwitchId('');
                  setDirty(false);
                  setSelectedId(target);
                },
              }, t('放弃并切换', 'Discard & switch')),
            ),
          },
            h('p', { className: 'kvmflow-modal-msg' }, t('当前工作流还有未保存的修改（可能存在错误未能自动保存），切换将会丢失这些更改。', 'The current workflow has unsaved changes (possibly blocked by errors). Switching will discard them.')),
          ),
          h(Modal, {
            open: composeOpen,
            wide: true,
            title: t('组合多个工作流', 'Compose workflows'),
            subtitle: t('自由搭配多个工作流的顺序，合并生成一个新的大工作流。', 'Pick workflows in any order and combine them into one new workflow.'),
            onClose: () => setComposeOpen(false),
            footer: h(React.Fragment, null,
              h('span', { className: 'kvmflow-hint', style: { marginRight: 'auto' } },
                t(`已编排 ${composeItems.length} 个环节`, `${composeItems.length} stage${composeItems.length === 1 ? '' : 's'} selected`),
              ),
              h(Btn, { onClick: () => setComposeOpen(false) }, t('取消', 'Cancel')),
              h(Btn, { kind: 'primary', icon: 'layers', disabled: busy !== '' || composeItems.length === 0, onClick: () => { void submitCompose(); } }, t('生成大工作流', 'Create composed workflow')),
            ),
          },
            h(Field, { label: t('新工作流名称', 'New workflow name') },
              h('input', { className: 'kvmflow-input', value: composeName, placeholder: t('例如：装机全流程（BIOS → OOBE → 打印机）', 'e.g. Full setup (BIOS -> OOBE -> Printer)'), onChange: (event: any) => setComposeName(event.target.value) }),
            ),
            h('div', { className: 'kvmflow-compose-modes', role: 'radiogroup', 'aria-label': t('组合模式', 'Compose mode') },
              h('button', {
                type: 'button',
                role: 'radio',
                'aria-checked': composeMode === 'subflow',
                className: cn('kvmflow-compose-mode', composeMode === 'subflow' ? 'on' : ''),
                onClick: () => setComposeMode('subflow'),
              },
                h('span', { className: 'kvmflow-compose-mode-title' }, t('引用编排（Subflow）', 'Subflow chain')),
                h('span', { className: 'kvmflow-hint' }, t('每个工作流占一个节点，画布清爽；原工作流改动后自动同步。', 'One subflow node per stage; compact canvas, stays synced with child edits.')),
              ),
              h('button', {
                type: 'button',
                role: 'radio',
                'aria-checked': composeMode === 'inline',
                className: cn('kvmflow-compose-mode', composeMode === 'inline' ? 'on' : ''),
                onClick: () => setComposeMode('inline'),
              },
                h('span', { className: 'kvmflow-compose-mode-title' }, t('展平合并（独立大图）', 'Inline merge')),
                h('span', { className: 'kvmflow-hint' }, t('把所有节点合进同一张画布，互相独立，可自由跨段增删分支。', 'Flattens every node into one standalone graph you can freely rewire.')),
              ),
            ),
            h('div', { className: 'kvmflow-compose-grid' },
              h('div', { className: 'kvmflow-compose-col' },
                h('div', { className: 'kvmflow-compose-col-head' },
                  h('span', null, t('可选工作流', 'Available workflows')),
                  h('span', null, String(validWorkflows.length)),
                ),
                validWorkflows.length === 0
                  ? h('div', { className: 'kvmflow-hint' }, t('没有可用的工作流。', 'No valid workflows available.'))
                  : validWorkflows.map((wf: any) => h('div', { key: wf.id, className: 'kvmflow-compose-item' },
                    h('div', { className: 'kvmflow-compose-item-info' },
                      h('div', { className: 'kvmflow-compose-item-name' }, wf.name),
                      h('div', { className: 'kvmflow-hint' }, t(`${wf.stepCount} 个节点`, `${wf.stepCount} nodes`)),
                    ),
                    h(Btn, { small: true, icon: 'plus', onClick: () => addComposeItem(wf.id) }, t('加入', 'Add')),
                  )),
              ),
              h('div', { className: 'kvmflow-compose-col' },
                h('div', { className: 'kvmflow-compose-col-head' },
                  h('span', null, t('执行顺序（可重复加入）', 'Execution order (repeats allowed)')),
                  composeItems.length > 0 ? h('button', { type: 'button', className: 'kf-link', onClick: () => setComposeItems([]) }, t('清空', 'Clear')) : null,
                ),
                composeItems.length === 0
                  ? h('div', { className: 'kvmflow-hint', style: { padding: '16px 4px', textAlign: 'center' } }, t('点击左侧“+ 加入”按顺序编排。', 'Click "+ Add" on the left to build the sequence.'))
                  : composeItems.map((item: any, index: number) => {
                    const wf = validWorkflows.find((entry: any) => entry.id === item.workflowId);
                    return h('div', { key: item.key, className: 'kvmflow-compose-item kvmflow-compose-selected' },
                      h('div', { className: 'kvmflow-compose-selected-top' },
                        h('span', { className: 'kvmflow-compose-index' }, String(index + 1)),
                        h('div', { className: 'kvmflow-compose-item-info' },
                          h('div', { className: 'kvmflow-compose-item-name' }, wf?.name ?? item.workflowId),
                        ),
                        h(Btn, { small: true, iconOnly: true, disabled: index === 0, onClick: () => moveComposeItem(index, -1), title: t('上移', 'Move up'), 'aria-label': t('上移', 'Move up') }, h('span', { className: 'kf-flip-up' }, icon('down', 12))),
                        h(Btn, { small: true, iconOnly: true, disabled: index === composeItems.length - 1, onClick: () => moveComposeItem(index, 1), title: t('下移', 'Move down'), 'aria-label': t('下移', 'Move down') }, icon('down', 12)),
                        h(Btn, { small: true, kind: 'danger', iconOnly: true, onClick: () => setComposeItems((list: any[]) => list.filter((_: any, i: number) => i !== index)), title: t('移除', 'Remove'), 'aria-label': t('移除', 'Remove') }, icon('close', 12)),
                      ),
                      h('div', { className: 'kvmflow-row', style: { justifyContent: 'space-between' } },
                        h('span', { className: 'kvmflow-hint' }, t('该段失败时：', 'On stage failure:')),
                        h('select', {
                          className: 'kvmflow-select kvmflow-inline-select',
                          style: { height: '24px', fontSize: '11px' },
                          value: item.onFailure,
                          onChange: (event: any) => setComposeItems((list: any[]) => list.map((entry: any, i: number) => (i === index ? { ...entry, onFailure: event.target.value } : entry))),
                        },
                          h('option', { value: 'pause' }, t('暂停等待人工', 'Pause for operator')),
                          h('option', { value: 'continue' }, t('忽略并进入下一段', 'Continue to next stage')),
                          h('option', { value: 'abort' }, t('中止整个流程', 'Abort the whole run')),
                        ),
                      ),
                    );
                  }),
              ),
            ),
          ),
        );
      }

      const CONTROL_LABELS: Record<string, [string, string]> = {
        resume: ['继续', 'Resume'],
        retry: ['重试此节点', 'Retry node'],
        skip: ['跳过（走主路径）', 'Skip (main path)'],
        continue: ['跳过（走主路径）', 'Skip (main path)'],
        finish: ['在此结束', 'Finish here'],
        abort: ['中止执行', 'Abort'],
        confirm_bios: ['确认已进入 BIOS', 'Confirm BIOS'],
        pause: ['暂停', 'Pause'],
      };

      function RunPreview(shared: any): any {
        const { state, deviceId: id, rpc, t, setTab, setDeviceId } = shared;
        const device = (state.devices ?? []).find((entry: any) => entry.id === id);
        // Opening history should never start a connection to the previous target.
        const [live, setLive] = useState(shared.running === true);
        const { screenRef, videoRef, videoLive, mjpeg, videoError, retry, frame, frameError, capture, polling } =
          useDevicePreview(device, live, rpc, t, shared.reportDeviceHealth, {
            log:shared.log,
            sharedVideo: device?.driver === 'linkr' && shared.linkPreview?.deviceId === id ? shared.linkPreview : undefined,
          });
        const openLive = () => { setDeviceId(id); setTab('live'); };
        if (!device) return null;
        const label = live ? t('暂停', 'Pause') : t('查看实时画面', 'Start preview');
        const unavailable = !!videoError && !polling;
        return h(Card, {
          icon: 'monitor',
          title: t('实时画面', 'Live screen'),
          subtitle: device.name,
          actions: [
            live && (polling || unavailable) ? h(Btn, { small: true, iconOnly: true, icon: 'camera', onClick: () => { void capture(); }, title: t('获取单帧', 'Get still'), 'aria-label': t('获取单帧', 'Get still') }) : null,
            live && videoError && typeof RTCPeerConnection !== 'undefined' ? h(Btn, { small: true, icon: 'refresh', onClick: retry }, t('重试视频', 'Retry video')) : null,
            h(Btn, { small: true, iconOnly: live, icon: live ? 'pause' : 'play', onClick: () => setLive((value: boolean) => !value), title: label, 'aria-label': label }, live ? null : label),
            h(Btn, { small: true, iconOnly: true, icon: 'external', onClick: openLive, title: t('打开大屏实时画面', 'Open the live screen tab'), 'aria-label': t('打开大屏实时画面', 'Open the live screen tab') }),
          ],
        },
          h('div', { ref: screenRef },
            mjpeg ? h('img', { ...mjpeg, className:'kvmflow-preview', alt:t('实时画面','Live screen'), onClick:openLive })
              : videoLive ? h('video', { ref: videoRef, className: 'kvmflow-preview', autoPlay: true, muted: true, playsInline: true, onClick: openLive, title: t('点击打开实时画面页', 'Open live screen') })
              : frame ? h('img', {
                className: 'kvmflow-preview', src: `data:${frame.mediaType};base64,${frame.data}`,
                alt: t('目标机画面', 'Target screen'), onClick: openLive,
                title: t('点击打开实时画面页', 'Open live screen'),
              }) : live ? h('div', { className: 'kvmflow-preview kvmflow-screen-empty' },
                frameError || videoError || t('正在获取画面…', 'Loading screen…')) : null,
            frame && !polling ? h('span', { className: 'kvmflow-hint' }, t('单帧', 'Still') + ' · ' + formatTime(frame.capturedAt)) : null,
          ),
        );
      }

      function RepairChanges({changes,t}:any) {
        return h('div',{className:'kvmflow-col'},...changes.map((change:any,i:number)=>{
          const path = change.kind==='prepare';
          const previous = change.previous ?? [];
          // Older single-stage proposals stored their new target in "after".
          const stages = change.stages ?? [{ ...change, target:change.after, readyNext:0 }];
          const title = !path ? (change.kind==='check' ? t('结果校验','Result check') : t('控件范围','Target context'))
            : !previous.length ? t('新增条件分支','New branch') : !stages.length
              ? t('移除准备路径','Remove preparation') : t('调整准备路径','Change preparation');
          const describe = (items:any[]) => [...items.map(s=>s.target),change.before].join(' → ');
          return h('div',{key:i,className:'kvmflow-step'},
            h('div',{className:'kvmflow-step-name'},change.node,' · ',title),
            path ? h('div',{className:'kvmflow-col'},
              h('div',{className:'kvmflow-muted'},t('原路径 · ','Before · '),describe(previous)),
              h('strong',null,t('新路径 · ','After · '),describe(stages)),
              ...stages.map((stage:any,j:number)=>h('div',{key:j},
                h('strong',null,j+1,'. ',stage.target,' · ',stage.context),
                h('div',null,t('满足时跳至 ','When ready, go to '),stage.readyNext ? stages[stage.readyNext-1]?.target : change.before,' · ',stage.ready),
                h('div',null,t('仅在此时点击 · ','Click only when · '),stage.needed))),
              stages.length ? h('div',{className:'kvmflow-muted'},t('看不清状态时暂停，准备完成后重新核验。','Pause when unclear. Verify the result before continuing.')) : null)
            : h('div',null,h('div',{className:'kvmflow-muted'},change.before || '—'),h('div',null,'→ ',change.after)));
        }));
      }

      function ApplyRepair({ shared, current, onRun, ticket, workflowId, disabled }: any) {
        const { t, runRpc, refresh, busy } = shared;
        const hot = current.awaiting?.hot;
        if (!hot || hot.ai === 'pending' || current.status !== 'paused') return null;
        const label = t('应用并继续', 'Apply and continue');
        return h('div', { className: 'kvmflow-actions' },
          h(Btn, { kind: 'primary', icon: 'play', disabled: !!busy || !!disabled, onClick: async () => {
            const selection = ticket ? { ticket } : { workflowId };
            const value = await runRpc(label, 'run.repair.apply', { id: current.id, pause: hot.id, ...selection });
            if (value) { onRun(value.run); await refresh(); }
          } }, label),
          h('span', { className: 'kvmflow-hint' }, hot.mode === 'verify'
            ? t('仅重新核验已发送的操作。通过后继续，并开启本次后续 AI 热修复。', 'Recheck without resending. Continue on success and enable AI hot repair for this run.')
            : t('从暂停处继续操作设备，并开启本次后续 AI 热修复。', 'Continue on the device with AI hot repair enabled for this run.')));
      }

      function RepairAssist({ shared, current, evidence, node, onRun, monitor }: any) {
        const { t, rpc, refresh } = shared;
        const [opened,setOpened] = useState(false);
        const [hint,setHint] = useState('');
        const [proposal,setProposal] = useState(undefined);
        const [waiting,setWaiting] = useState(false);
        const [error,setError] = useState('');
        const [candidate,setCandidate] = useState('');
        const hot = monitor && current.status === 'paused' ? current.awaiting?.hot : undefined;
        const delegate = async (stop: boolean) => {
          const value = await shared.runRpc(t('AI 热修复', 'AI hot repair'), stop ? 'run.hot.stop' : 'run.hot.ai', {
            id: current.id, pause: hot.id, ...(!stop && hint.trim() ? { hint: hint.trim() } : {}),
          });
          if (value) {
            onRun(value.run);
            setOpened(false);
            setHint('');
            setProposal(undefined);
            await refresh();
          }
        };
        const canDelegate = hot?.ai === 'available' || (hot?.guided && !hot.ai && hint.trim());
        const automatic = canDelegate && !proposal?.ticket ? h(Btn, { kind: 'primary', icon: 'sparkles',
          disabled: !!shared.busy || waiting, onClick: () => void delegate(false) },
          t('AI 热修复并继续', 'AI repair and continue')) : null;
        const request = async (save: boolean) => {
          if (waiting) return;
          setWaiting(true);
          setError('');
          try {
            if (!save) {
              setProposal(undefined);
              setProposal(await rpc('run.repair.preview', {id:current.id,hint:hint.trim()}));
            } else {
              const result = await rpc('run.repair.save', {id:current.id,ticket:proposal.ticket});
              setCandidate(result.id);
              if (current.awaiting?.hot) shared.setWorkflowDraft((d: any) => ({
                ...d, hotChoice: { pause: current.awaiting.hot.id, id: result.id },
              }));
              setHint('');
              setProposal(undefined);
              await refresh();
            }
          } catch (e:any) {
            setError(e.message || t('分析失败，请重试。','Analysis failed. Try again.'));
            setProposal(undefined);
          } finally { setWaiting(false); }
        };
        if (hot?.ai === 'pending') return h('div', { className: 'kvmflow-smart-banner', role: 'status' },
          t('符合条件时将自动继续执行。你可以随时接管。', 'The run will continue automatically if the edit is eligible. You can take over.'),
          h(Btn, { disabled: !!shared.busy, onClick: () => void delegate(true) }, t('取消热修复，保持暂停', 'Cancel repair and stay paused')));
        if (candidate) return h('div',{className:'kvmflow-smart-banner ok',role:'status'},
          current.awaiting?.hot && current.status === 'paused'
            ? t('已另存草稿。可在上方修复预览中直接应用。', 'Draft saved. You can apply it from the preview above.')
            : t('修复草稿已另存，原工作流未变。请审阅后从头严格试跑。','Repair saved separately. Review it before a new strict trial.'),
          h(Btn,{kind:'primary',icon:'workflow',onClick:()=>{
            shared.setWorkflowDraft((d:any)=>({...d,id:candidate}));
            shared.setTab('workflows');
          }},t('打开修复草稿','Open repair draft')));
        if (!opened) return h('div',{className:'kvmflow-actions'},
          automatic,
          h(Btn,{kind:automatic ? undefined : 'primary',icon:automatic ? undefined : 'sparkles',onClick:()=>setOpened(true)},
            automatic ? t('补充说明或仅预览', 'Add guidance or preview') : t('AI 辅助修复','AI-assisted repair')),
          h('span',{className:'kvmflow-hint'},automatic
            ? t('本次运行后续遇阻也会自动处理。视觉模型可查看当前画面、调整窗口或导航、修正定位和核验，并继续操作设备。', 'For the rest of this run, the vision model can use the current screen to adjust window layout or navigation, correct targeting or checks and continue on the device.')
            : t('预览改动，不操作设备','Preview changes without device input')));
        return h('div',{className:'kvmflow-smart-banner'},
          h('div',{className:'kvmflow-smart-title'},t('AI 辅助修复','AI-assisted repair'),' · ',node),
          evidence && current.status !== 'paused' ? h(ImageThumb,{shared,path:evidence,label:t('失败画面','Failure frame')}) : null,
          h('textarea',{className:'kvmflow-input kvmflow-textarea compact',value:hint,maxLength:1000,disabled:waiting,
            'aria-label':t('补充修复说明','Repair guidance'),
            placeholder:t('可选。例如，左侧导航被折叠，找不到入口时先最大化窗口。','Optional. For example, maximize the window if the navigation is collapsed.'),
            onChange:(event:any)=>{setHint(event.target.value);setProposal(undefined);}}),
          h('div',{className:'kvmflow-hint'}, t('仅预览时使用失败原因、节点摘要和补充说明。AI 热修复会另取当前画面交给视觉模型。请勿填写密码。','Preview uses the failure, step summary and guidance. AI hot repair also sends a fresh screen to the vision model. Do not enter credentials.')),
          proposal ? h('div',{className:'kvmflow-col'},
            proposal.corrected ? h('div',{className:'kvmflow-hint'},t('模型已根据校验反馈修正方案。','The model revised its proposal after validation.')) : null,
            h('strong',null,proposal.reason),
            h(RepairChanges,{changes:proposal.changes,t}),
            proposal.ticket ? hot
              ? h(ApplyRepair, { shared, current, onRun, ticket: proposal.ticket, disabled: waiting })
              : h('div',{className:'kvmflow-hint'},t('仅另存新草稿，不覆盖、重试或继续当前执行。','Saves a new draft only. The current run stays unchanged.')) :
              h('span',null,t('未找到可安全应用的修改。','No safe edits were identified.'))) : null,
          error ? h('div',{role:'alert',className:'kvmflow-notice err'},error) : null,
          h('div',{className:'kvmflow-actions'},
            automatic,
            h(Btn,{kind:automatic || (hot && proposal?.ticket) ? undefined : 'primary',icon:automatic ? undefined : 'sparkles',disabled:waiting || !!shared.busy,onClick:()=>void request(!!proposal?.ticket)},
              waiting ? t('处理中…','Working…') : proposal?.ticket
                ? hot ? t('仅另存草稿','Save draft only') : t('确认并另存修复草稿','Confirm and save repair draft')
                : t('分析并预览','Analyze and preview')),
            h(Btn,{disabled:waiting,onClick:()=>{setOpened(false);setProposal(undefined);setHint('');setError('');}},t('取消','Cancel'))));
      }

      function repairSelection(current: any, choice: any) {
        const hot = current.awaiting?.hot;
        if (hot && choice?.pause === hot.id && (choice.id === current.workflowId ||
            hot.candidates.some((c: any) => c.id === choice.id))) return choice.id;
        return hot?.candidates.at(-1)?.id ?? current.workflowId;
      }

      function HotRetry({ shared, current, onRun }: any) {
        const { t, busy, runRpc, refresh } = shared;
        const hot = current.awaiting.hot;
        const scope = { id: current.id, pause: hot.id };
        const [plan, setPlan] = useState(undefined);
        const selected = repairSelection(current, shared.workflowDraft.hotChoice);
        const copy = selected !== current.workflowId;
        const edit = async () => {
          const draft = copy ? { id: selected } : await runRpc(t('创建编辑副本', 'Create edit copy'), 'run.hot.edit', scope);
          if (!draft) return;
          await refresh();
          shared.setWorkflowDraft((d: any) => ({ ...d, id: draft.id }));
          shared.setTab('workflows');
        };
        const title = hot.mode === 'verify' ? t('重新核验', 'Recheck result')
          : hot.mode === 'edge' ? t('从已选出口继续', 'Continue from the selected port') : t('从暂停点继续', 'Continue from pause');
        const describe = (fields: any) => {
          const { config, next, verify } = fields;
          const lines = [config?.target, config?.context, config?.labels?.ready, config?.labels?.needed,
            verify?.prompt, config?.key, config?.keys?.join?.(' + '),
            next && Object.entries(next).map(([port, to]) => port + ' → ' + to).join(' · ')].filter(Boolean);
          return lines.length ? lines.join(' · ') : fields.name || fields.type || Object.keys(fields).join(' · ');
        };
        const apply = async () => {
          const result = await runRpc(title, 'run.hot.apply', { ...scope, ticket: plan.ticket });
          setPlan(undefined);
          if (result) { onRun(result.run); await refresh(); }
        };
        return h('div', { className: 'kvmflow-col' },
          hot.candidates.length ? h('select', {
            className: 'kvmflow-input', value: selected, disabled: !!busy,
            'aria-label': t('热重试版本', 'Retry version'), onChange: (event: any) => {
              const id = event.target.value;
              shared.setWorkflowDraft((d: any) => ({ ...d, hotChoice: { pause: hot.id, id } }));
            },
          }, h('option', { value: current.workflowId }, t('当前工作流 · 已保存', 'Current workflow · saved')),
          hot.candidates.map((c: any) => h('option', { key: c.id, value: c.id }, c.name))) : null,
          h('div', { className: 'kvmflow-actions' },
            h(Btn, { icon: 'workflow', disabled: !!busy, onClick: edit }, copy ? t('编辑草稿', 'Edit draft') : t('热修改副本', 'Edit a copy')),
            h(Btn, { icon: 'refresh', disabled: !!busy, onClick: async () => {
              setPlan(await runRpc(title, 'run.hot.preview', { ...scope, workflowId: selected }));
            } }, hot.mode === 'verify' ? t('预览重新核验', 'Preview recheck') : t('预览热重试', 'Preview retry'))),
          h(Modal, {
            open: !!plan, wide: true, title, subtitle: plan?.workflow,
            onClose: () => setPlan(undefined),
            footer: h('div', { className: 'kvmflow-actions' },
              h(Btn, { onClick: () => setPlan(undefined) }, t('取消', 'Cancel')),
              h(Btn, { kind: 'primary', disabled: !!busy, onClick: apply },
                hot.mode === 'verify' ? t('核验通过后继续', 'Continue if verified') : t('确认并继续执行', 'Confirm and continue'))),
          }, plan ? h('div', { className: 'kvmflow-col' },
            h('strong', null, title, ' · ', plan.name, ' · ', plan.entry),
            h('div', null, hot.mode === 'verify'
              ? t('只用新画面核验已发送的操作。通过后继续，未通过则保持暂停。', 'Recheck on a fresh screen without resending input. Stay paused if it fails.')
              : hot.mode === 'edge'
                ? t('沿原出口继续，不重复上一步。', 'Follow the original port without replaying the step.') + ' · ' + hot.port
                : t('从这里重新观察，保留已完成的步骤和变量。', 'Observe again from here and keep completed steps and variables.')),
            h('div', { className: 'kvmflow-hint' }, t('继续后会操作真实设备。本次转为调试，固定版本前需从头严格试跑。', 'Continuing controls the real device. This debug run requires a full strict trial before publishing.')),
            plan.view && plan.changes.length ? h(flowUi.RunGraph, {
              rpc: shared.rpc, t, workflowId: plan.workflowId, run: current, height: 245,
              preview: { view: plan.view, changedNodes: plan.changes.map((c: any) => c.id) },
              selectedNodeId: plan.entry,
            }) : null,
            !plan.changes.length ? h('div', null, t('节点和连线没有改动。', 'No node or connection changes.')) :
              plan.changes.map((change: any) => h('div', { key: change.id, className: 'kvmflow-step' },
                h('strong', null, !change.before ? t('新增', 'Added') : !change.after ? t('移除', 'Removed') : t('修改', 'Changed'), ' · ', change.name || change.id),
                [change.before, change.after].map((fields: any, index: number) => fields ? h('details', { key: index },
                  h('summary', null, index ? t('新', 'New') : t('原', 'Old'), ' · ', describe(fields)),
                  h('pre', { className: 'kvmflow-hint', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } },
                    JSON.stringify(fields, null, 2))) : null)))) : null));
      }

      /** Keep the newest edit visible even when rechecking finishes between two polls. */
      function RepairProgress({ current, t, choice, shared, onRun, monitor }: any) {
        const change = current.hotChanges?.at(-1);
        const pause = current.status === 'paused' ? current.awaiting : undefined;
        const candidate = pause?.hot ? repairSelection(current, choice) : current.workflowId;
        const repair = current.repairs?.find((item: any) => item.candidateId === candidate);
        const proposed = candidate !== current.workflowId && pause?.hot?.candidates.find((d: any) => d.id === candidate);
        const applied = candidate && change?.to === candidate && (change.automatic || change.reviewedRepair);
        if (!repair?.changes?.length || (!applied && !proposed)) return null;
        const passed = applied && current.trace?.some((step: any) => step.workflowId === candidate &&
          step.nodeId === change.entry && step.at >= change.at && ['ok', 'retried'].includes(step.status));
        const blocked = applied && !passed && !!pause;
        const preparing = change?.entry !== change?.nodeId;
        const pendingStep = current.steps?.find((step:any) => step.id === current.currentNodeId)?.name;
        const verifying = applied && change.mode === 'verify';
        const label = !applied ? t('草稿待确认，尚未应用', 'Draft awaiting approval')
          : preparing ? blocked ? t('前置检查暂停', 'Prerequisite paused') :
            t('已加入条件判断', 'Conditional step added') + (pendingStep ? ' · ' + pendingStep : '')
          : passed ? verifying ? t('核验通过，已自动继续', 'Verified and continued') : t('定位成功，已自动继续', 'Located and continued')
          : blocked ? verifying ? t('新条件未通过，已暂停', 'New check failed. Paused.') : t('重新定位未成功，已暂停', 'Target not located. Paused.')
          : current.status !== 'running' ? t('已应用修复', 'Repair applied')
          : verifying ? t('正在用新画面核验，不重复输入', 'Checking a fresh screen without resending input')
          : t('正在按原目标重新定位', 'Locating the original target again');
        return h('div', { role: 'status', className: cn('kvmflow-smart-banner', !applied || blocked ? 'warn' : passed ? 'ok' : '') },
          h('div', { className: 'kvmflow-smart-title' }, icon('sparkles', 14),
            applied ? change.automatic ? t('AI 已自动应用', 'AI repair applied') : t('修复已应用', 'Repair applied')
              : t('AI 修复预览', 'AI repair preview'), ' · ', label),
          h(RepairChanges, { t, changes: repair.changes }),
          monitor && proposed?.repairDigest ? h(ApplyRepair, { shared, current, onRun, workflowId: candidate }) : null,
          blocked ? h('span', { className: 'kvmflow-hint' },
            t('请核对当前画面。本步不会再自动重试。', 'Check the current screen. This step will not retry automatically.')) : null);
      }

      function RunsTab(shared: any): any {
        const { state, runRpc, rpc, refresh, busy, t } = shared;
        const [run, setRun] = useState(state.activeRun ?? undefined);
        const [selectedRunId, setSelectedRunId] = useState('');
        const [pollError, setPollError] = useState('');
        const [focusNode, setFocusNode] = useState(undefined);
        const [jumpNode, setJumpNode] = useState('');
        const [traceFilter, setTraceFilter] = useState('');
        const pollVersion = useRef(0);
        const refreshRun = useCallback(async (): Promise<void> => {
          const id = selectedRunId || state.activeRun?.id;
          const version = ++pollVersion.current;
          try {
            const value = await rpc('run.get', id === undefined || id === '' ? {} : { id });
            if (version !== pollVersion.current) return;
            if (value.run !== null && value.run !== undefined) setRun(value.run);
            setPollError('');
          } catch (error: any) {
            if (version === pollVersion.current) setPollError(error?.message ?? String(error));
          }
        }, [rpc, selectedRunId, state.activeRun?.id]);
        useEffect(() => {
          if (state.activeRun !== undefined && state.activeRun !== null && (run === undefined || run.id !== state.activeRun.id)) {
            setSelectedRunId('');
            setRun(state.activeRun);
          }
        }, [state.activeRun?.id]);
        const terminal = run !== undefined && ['succeeded', 'failed', 'aborted'].includes(run.status);
        useEffect(() => {
          let live = true;
          let timer: ReturnType<typeof setTimeout>;
          const poll = async () => {
            await refreshRun();
            if (live && !terminal) timer = setTimeout(poll, 1000);
          };
          void poll();
          return () => { live = false; clearTimeout(timer); pollVersion.current++; };
        }, [refreshRun, terminal]);
        const control = async (action: string, extra: any = {}): Promise<void> => {
          if (run === undefined) return;
          const value = await runRpc(t('执行控制', 'Run control'), 'run.control', { id: run.id, action, ...extra });
          if (value !== undefined) {
            setRun(value.run);
            await refresh();
          }
        };
        const deleteHistoryRun = async (id: string): Promise<void> => {
          const value = await runRpc(t('清理执行记录', 'Delete run'), 'run.delete', { id });
          if (value !== undefined) {
            if (selectedRunId === id) setSelectedRunId('');
            if (run?.id === id) { setRun(undefined); setFocusNode(undefined); }
            shared.notify(t('已清理该执行记录与截图。', 'Run record and screenshots removed.'), 'ok');
            await refresh();
          }
        };
        const clearHistoryRuns = async (): Promise<void> => {
          const value = await runRpc(t('清空历史执行', 'Clear run history'), 'run.clear');
          if (value !== undefined) {
            if (state.activeRun === undefined || state.activeRun === null) {
              setSelectedRunId('');
              setRun(undefined);
              setFocusNode(undefined);
            }
            shared.notify(t(`已清理 ${value.removed ?? 0} 条历史执行记录。`, `Removed ${value.removed ?? 0} run record(s).`), 'ok');
            await refresh();
          }
        };
        const current = run ?? state.activeRun;
        const awaiting = current?.status === 'paused' ? current.awaiting : undefined;
        const autoRepairing = awaiting?.hot?.ai === 'pending';
        const analysisSeconds = awaiting?.analysisAt && awaiting.analysis === 'analyzing'
          ? Math.max(0, Math.floor((Date.now() - awaiting.analysisAt) / 1000)) : undefined;
        const waitSeconds = awaiting?.analysisAt && awaiting.analysis === 'scheduled'
          ? Math.max(0, Math.ceil((awaiting.analysisAt - Date.now()) / 1000)) : undefined;
        const failure = current?.awaiting;
        const repairable = current?.schema === 2 && current.id?.startsWith('run-') && (
          current.status === 'failed' || (['paused','aborted'].includes(current.status) && failure?.nodeId &&
            ((failure.kind === 'failure' && !failure.actions?.includes('resume')) || failure.kind === 'unrouted' ||
              failure.options?.some((item:any)=>item.name==='relocate' ||
                (failure.operatorOnly && item.name==='recheck' && failure.nodeId.startsWith('inspect_'))))));
        const actions: string[] = (awaiting?.actions ?? []).filter((action: string) => action !== 'route');
        const live = current !== undefined && !['succeeded', 'failed', 'aborted'].includes(current.status);
        const monitor = live && current.id === state.activeRun?.id;
        const canPause = live && (current.status === 'running' || current.status === 'armed') && awaiting === undefined;
        const trace: any[] = current?.trace ?? [];
        const graphRun = current?.schema === 2;
        const nodeName = (id: string): string => (current?.steps ?? []).find((step: any) => step.id === id)?.name ?? id;
        const focusTrace = focusNode === undefined ? undefined : [...trace].reverse().find((entry: any) => entry.nodeId === focusNode);
        const awaitingShot: string | undefined = awaiting?.evidence;
        const RunGraph = flowUi.RunGraph;
        const portName = (port: string): string => ({ next: t('下一步', 'next'), error: t('出错', 'error'), true: t('是', 'true'), false: t('否', 'false'), ok: t('满足', 'ok'), timeout: t('超时', 'timeout'), body: t('循环体', 'body'), done: t('结束循环', 'done'), found: t('找到', 'found'), not_found: t('未找到', 'not found'), unknown: t('无法识别', 'unknown'), default: t('其他', 'default'), success: t('成功', 'success'), failure: t('失败', 'failure') } as Record<string, string>)[port] ?? port;
        return h('div', { className: 'kvmflow-grid two' },
          h('div', null,
            h(Card, {
              icon: 'play',
              title: current === undefined ? t('执行状态', 'Run status') : current.workflowName,
              subtitle: current === undefined ? t('暂无执行', 'none') : `${current.id} · ${formatDateTime(current.createdAt)}`,
            },
              h(CardActions, null,
                current === undefined ? null : autoRepairing
                  ? h(StatusPill, { tone: 'brand' }, t('AI 热修复中', 'AI repairing'))
                  : h(StatusPill, { tone: statusTone(current.status) }, statusLabel(t, current.status)),
                current === undefined || autoRepairing ? null : h('span', { className: 'kvmflow-hint' }, current.phase,
                  current.status === 'running' && current.observation?.pendingSince
                    ? ' · ' + t('等待视觉模型', 'Waiting for vision') + ' ' + Math.max(0, Math.floor((Date.now() - current.observation.pendingSince) / 1000)) + 's' : ''),
                live && !autoRepairing && current?.autoHot ? h(Pill, { tone: 'brand' }, t('AI 热修复已开启', 'AI hot repair enabled')) : null,
                current?.hotChanges?.length ? h(Pill, { tone: 'warn' }, t('热调试', 'Debug'), ' · ', current.hotChanges.length) :
                current?.route ? h(Pill, { tone: 'brand' }, current.route.fixed ? t('固定版本', 'Fixed') : t('严格试跑', 'Strict trial'), ' · ', current.route.digest.slice(0, 8)) : null,
                h('span', { style: { flex: '1 1 auto' } }),
                current !== undefined && !live ? h(Btn, {
                  icon: 'refresh',
                  onClick: () => shared.requestRerun(current),
                  title: t('用上一次的输入重新打开执行表单', 'Reopen the run form prefilled with the last inputs'),
                }, t('再次执行', 'Run again')) : null,
                canPause ? h(Btn, { icon: 'pause', onClick: () => { void control('pause'); }, disabled: !!busy || current.pauseRequested }, current.pauseRequested ? t('等待步骤结束', 'Pausing after step') : t('暂停', 'Pause')) : null,
                live ? h(Btn, { kind: 'danger', icon: 'stop', onClick: () => { void control('abort'); }, disabled: busy !== '' }, t('中止', 'Abort')) : null,
              ),
              pollError === '' ? null : h('div', { className: 'kvmflow-notice err' }, pollError),
              current === undefined
                ? h(Empty, null, t('还没有执行记录。在“工作流”页打开一个工作流并点击“执行”。', 'No runs yet. Open a workflow on the Workflows tab and press Run.'))
                : h('div', { className: 'kvmflow-col' },
                  graphRun ? h(RunGraph, {
                    key: current.id,
                    rpc,
                    t,
                    workflowId: current.workflowId,
                    run: current,
                    height: shared.compact ? 300 : 380,
                    ...(focusNode === undefined ? {} : { selectedNodeId: focusNode }),
                    onSelectNode: (id: string | undefined) => setFocusNode(id),
                  }) : null,
                  h(RepairProgress, { current, t, choice: shared.workflowDraft.hotChoice, shared, onRun: setRun, monitor }),
                  current.route ? h('div', { className: 'kvmflow-step' },
                    h('div', { className: 'kvmflow-step-name' }, t('最终画面核验', 'Final screen check')),
                    h('div', null, current.route.expected),
                    current.route.verification ? h('div', { className: 'kvmflow-actions' },
                      h(ImageThumb, { shared, path: current.route.verification.shot, label: t('结果', 'Result') }),
                      h('span', null, current.route.verification.reason)) : null,
                    !live && !current.hotChanges?.length && !current.route.fixed && current.status === 'succeeded' && current.route.verification?.passed ? h(ConfirmButton, {
                      kind: 'primary', disabled: !!busy, confirmTitle: t('固定已验证路线', 'Publish verified route'),
                      confirmLabel: t('确认已审阅整张图和允许的分支？', 'Have you reviewed the graph and all allowed branches?'),
                      confirmDetail: t('仅本次走过的路径已实测。固定版本将保留子流程和引用图片，原稿仍可编辑。', 'Only the observed path was tested. This freezes subflows and images and keeps the draft editable.'),
                      confirmAction: t('固定版本', 'Publish'), cancelLabel: t('取消', 'Cancel'),
                      onConfirm: async () => {
                        const result = await runRpc(t('固定版本', 'Publish version'), 'flow.publish', { runId: current.id });
                        if (result) {
                          await refresh();
                          shared.setWorkflowDraft((draft: any) => ({ ...draft, id: result.document.id }));
                          shared.setTab('workflows');
                        }
                      },
                    }, t('固定此版本', 'Publish this version')) : null,
                  ) : null,
                  current.hotChanges?.length && !live ? h('div', { className: 'kvmflow-hint' },
                    t('本次为热调试。固定版本前请从头严格试跑。', 'Debug run. Run a full strict trial before publishing.')) : null,
                  current.status === 'armed' ? h('div', { className: 'kvmflow-awaiting' },
                    h('div', { className: 'kvmflow-awaiting-title' }, t('现在按下目标机电源键', 'Press the target power button now')),
                    h('div', { className: 'kvmflow-hint' }, t(`正在每 ${current.bios?.intervalMs ?? 1200}ms 按一次 ${current.bios?.hotkey ?? 'F2'}，检测到画面后自动开始。`, `Tapping ${current.bios?.hotkey ?? 'F2'} every ${current.bios?.intervalMs ?? 1200}ms; the graph starts once video appears.`)),
                  ) : null,
                  awaiting ? h('div', { className: cn('kvmflow-awaiting', awaiting.kind === 'human' ? 'human' : 'attention') },
                    h('div', { className: 'kvmflow-awaiting-title' },
                      awaiting.actions?.includes('resume') && awaiting.hot ? t('已在节点前暂停', 'Paused before step') :
                      awaiting.hot?.ai === 'pending' ? awaiting.analysis === 'analyzing'
                        ? t('AI 正在热修复', 'AI repair in progress') : t('等待 AI 热修复', 'AI repair scheduled') :
                      awaiting.analysis === 'scheduled' ? t('已暂停，等待 AI 分析', 'Paused, analysis scheduled')
                        : awaiting.analysis === 'analyzing' ? t('AI 正在分析阻塞原因', 'Analyzing the failure')
                        : awaiting.analysis === 'ready' ? t('修复草稿已生成，当前执行保持暂停', 'Repair draft ready. This run remains paused.')
                        : awaiting.analysis === 'none' ? t('未找到可自动修复的改动', 'No safe repair identified')
                        : awaiting.analysis === 'failed' ? t('自动分析未完成，可补充说明重试', 'Analysis failed. Add guidance and retry.')
                        : awaiting.kind === 'human' ? t('需要你选择下一步', 'Your decision is needed')
                        : awaiting.kind === 'unrouted' ? t('流程走到了未连接的出口', 'The run reached an unconnected port')
                          : awaiting.kind === 'bios_confirm' ? t('请确认已进入 BIOS', 'Confirm the target is in BIOS')
                            : t('需要人工介入', 'Intervention needed'),
                      awaiting.nodeId ? h('span', { className: 'kvmflow-hint' }, ` · ${nodeName(awaiting.nodeId)}`) : null,
                      analysisSeconds !== undefined ? h('span', { className: 'kvmflow-hint' }, ' · ', analysisSeconds, 's') : null,
                      waitSeconds !== undefined ? h('span', { className: 'kvmflow-hint' }, ' · ', waitSeconds, 's') : null,
                    ),
                    h('div', { className: 'kvmflow-awaiting-msg' }, awaiting.message),
                    awaiting.analysisMessage ? h('div', {className:'kvmflow-hint'}, awaiting.analysisMessage) : null,
                    awaitingShot !== undefined ? h('div', { className: 'kvmflow-thumb-row' }, h(ImageThumb, { shared, path: awaitingShot, label: t('当前画面', 'screen') })) : null,
                    monitor && awaiting.hot ? h(HotRetry, { key: awaiting.hot.id, shared, current, onRun: setRun }) : null,
                    (awaiting.options ?? []).length === 0 ? null : h('div', { className: 'kvmflow-actions' },
                      (awaiting.options ?? []).map((option: any, index: number) => h(Btn, { key: option.name, kind: index === 0 ? 'primary' : undefined, icon: index === 0 ? 'check' : undefined, onClick: () => { void control('choose', { option: option.name }); }, disabled: busy !== '' }, awaiting.operatorOnly && option.name === 'confirmCoordinates' ? t('仅本次允许坐标操作', 'Allow coordinates once') :
                        awaiting.operatorOnly && option.name === 'relocate' ? t('重新定位', 'Locate again') : option.label ?? option.name)),
                    ),
                    (awaiting.routes ?? []).length === 0 ? null : h('div', { className: 'kvmflow-actions' },
                      h('span', { className: 'kvmflow-hint' }, t('改走：', 'Route via:')),
                      (awaiting.routes ?? []).map((port: string) => h(Btn, { key: port, onClick: () => { void control('route', { port }); }, disabled: busy !== '' }, portName(port))),
                    ),
                    !awaiting.jumpTargets?.length ? null : h('div', { className: 'kvmflow-actions' },
                      h('span', { className: 'kvmflow-hint' }, t('跳到节点：', 'Jump to node:')),
                      h('select', {
                        className: 'kvmflow-input',
                        style: { width: 'auto', maxWidth: '280px', height: 'var(--kvmflow-control-h)' },
                        value: jumpNode,
                        onChange: (event: any) => setJumpNode(event.target.value),
                        'aria-label': t('选择要跳转的节点', 'Choose a node to jump to'),
                      },
                        h('option', { value: '' }, t('选择节点…', 'Choose a node…')),
                        (awaiting.jumpTargets ?? []).map((step: any) => h('option', { key: step.id, value: step.id }, `${step.name} · ${step.id}`)),
                      ),
                      h(Btn, { disabled: busy !== '' || !awaiting.jumpTargets?.some((step: any) => step.id === jumpNode), onClick: () => { void control('jump', { nodeId: jumpNode }); } }, t('跳转', 'Jump')),
                    ),
                    h('div', { className: 'kvmflow-actions' }, actions.map(action => h(Btn, {
                      key: action,
                      kind: action === 'abort' ? 'danger' : action === 'confirm_bios' || action === 'retry' || action === 'resume' ? 'primary' : undefined,
                      onClick: () => { void control(action); },
                      disabled: busy !== '',
                    }, t(...(CONTROL_LABELS[action] ?? [action, action]) as [string, string])))),
                    h('div', { className: 'kvmflow-hint' },
                      awaiting.hot ? (awaiting.hot.mode === 'verify'
                        ? t('输入已发送。重新核验只检查新画面，不重复输入。', 'Input sent. Recheck uses a fresh screen without sending it again.')
                        : t('保存后可在这里预览修改。原有继续操作仍使用暂停前的版本。', 'Preview saved edits here. Other controls continue on the previous version.'))
                      : awaiting.operatorOnly ? t('请先核对当前画面。若需要修改路线，请中止并编辑草稿。', 'Review the current screen. Abort and edit a draft to change the route.') : awaiting.kind === 'human'
                        ? t('这是工作流设置的人工确认节点，请根据目标机画面选择下一步。', 'This workflow stopped at a manual confirmation node; choose the next step that matches the target screen.')
                        : current.route ? t('严格模式不允许跳步、改道或自动重试。', 'Strict replay prevents jumps, rerouting and automatic retries.') : t('重试：重跑此节点 · 跳过：走主路径 · 也可跳到任意节点或中止', 'Retry reruns this node · Skip takes the main path · Jump to any node or abort')),
                  ) : null,
                  !live && current.disposition === 'uncertain' ? h('div', { className: 'kvmflow-notice err' }, t('执行结果不确定，请先核对目标机，避免重复操作。', 'Uncertain result. Inspect the target before repeating any action.')) : null,
                  current.disposition === 'noop' ? h('div', { className: 'kvmflow-hint' }, t('已满足条件，无需操作。', 'Already satisfied. No action needed.')) : null,
                  !awaiting && current.reason && current.status !== 'succeeded' ? h('div', { className: 'kvmflow-notice err', style: { marginBottom: 0 } }, failure?.message || current.reason) : null,
                  repairable ? h(RepairAssist,{key:[current.id,current.status,current.visits,failure?.nodeId,awaiting?.hot?.id].join(':'),shared,current,monitor,onRun:setRun,
                    node:nodeName(failure?.nodeId ?? current.currentNodeId),evidence:failure?.evidence ?? trace.at(-1)?.after}) : null,
                  current.status === 'succeeded' && current.outputs !== undefined ? h('div', { className: 'kvmflow-notice ok', style: { marginBottom: 0 } }, `${t('输出', 'Outputs')}: ${JSON.stringify(current.outputs)}`) : null,
                  h(ObservationSummary, { stats: current.observation, t }),
                  graphRun ? h('div', { className: 'kvmflow-run-stats' },
                    h('span', null, t(`节点访问 ${current.visits ?? 0}`, `${current.visits ?? 0} node visits`)),
                    h('span', null, t(`视觉判断 ${current.visionCalls ?? 0}`, `${current.visionCalls ?? 0} vision decisions`)),
                    Object.keys(current.vars ?? {}).length === 0 ? null : h('span', { className: 'kvmflow-mono', title: JSON.stringify(current.vars, null, 2) }, `vars ${JSON.stringify(current.vars).slice(0, 80)}`),
                  ) : null,
                  (current.repairs ?? []).length === 0 ? null : h('div', { className: 'kvmflow-notice ok', style: { marginBottom: 0, flexDirection: 'column', alignItems: 'stretch' } },
                    h('div', null, t('AI 修复记录', 'AI repair history')),
                    ...current.repairs.slice(-3).map((repair: any, index: number) => h('div', { key: index, className: 'kvmflow-actions' },
                      current.hotChanges?.some((change:any) => change.automatic && change.to === repair.candidateId)
                        ? h(Pill,{tone:'ok'},t('已自动应用','Applied automatically')) : null,
                      h('span', {className:'kvmflow-hint'}, `${formatTime(repair.at)} · ${repair.summary}`),
                      repair.changes ? h('details', {className:'kvmflow-advanced'},
                        h('summary',null,t('查看改动','Review changes')),h(RepairChanges,{changes:repair.changes,t})) : null,
                      repair.candidateId ? h(Btn,{small:true,onClick:()=>{
                        shared.setWorkflowDraft((d:any)=>({...d,id:repair.candidateId}));
                        shared.setTab('workflows');
                      }},t('打开修复草稿','Open repair draft')) : null)),
                  ),
                  focusTrace !== undefined ? h('div', { className: 'kvmflow-trace-focus' },
                    h('div', { className: 'kvmflow-step-head' },
                      h('div', { className: 'kvmflow-step-name' }, nodeName(focusTrace.nodeId)),
                      h(Btn, { small: true, onClick: () => setFocusNode(undefined) }, t('关闭', 'Close')),
                    ),
                    focusTrace.reason ? h('div', { className: 'kvmflow-muted' }, focusTrace.reason) : null,
                    focusTrace.output === undefined ? null : h('pre', { className: 'kvmflow-pre' }, JSON.stringify(focusTrace.output, null, 2)),
                    h('div', { className: 'kvmflow-thumb-row' },
                      focusTrace.before ? h(ImageThumb, { shared, path: focusTrace.before, label: t('操作前', 'before') }) : null,
                      focusTrace.after ? h(ImageThumb, { shared, path: focusTrace.after, label: t('画面', 'screen') }) : null,
                    ),
                  ) : null,
                  graphRun ? h('div', null,
                    h('div', { className: 'kvmflow-trace-toolbar' },
                      h('div', { className: 'kvmflow-section-title' }, traceFilter.trim() === '' ? t(`执行轨迹（${trace.length}）`, `Trace (${trace.length})`) : t(`匹配 ${trace.filter((entry: any) => `${entry.nodeId} ${entry.port ?? ''} ${entry.reason ?? ''} ${nodeName(entry.nodeId)}`.toLowerCase().includes(traceFilter.trim().toLowerCase())).length} / ${trace.length}`, `${trace.filter((entry: any) => `${entry.nodeId} ${entry.port ?? ''} ${entry.reason ?? ''} ${nodeName(entry.nodeId)}`.toLowerCase().includes(traceFilter.trim().toLowerCase())).length} / ${trace.length} matched`)),
                      trace.length === 0 ? null : h('input', {
                        className: 'kvmflow-input kvmflow-trace-filter',
                        placeholder: t('筛选轨迹…', 'Filter trace…'),
                        value: traceFilter,
                        onChange: (event: any) => setTraceFilter(event.target.value),
                        'aria-label': t('筛选执行轨迹', 'Filter trace'),
                      }),
                    ),
                    trace.length === 0
                      ? h('div', { className: 'kvmflow-hint' }, live ? t('等待第一个节点…', 'Waiting for the first node…') : '—')
                      : (() => {
                        const needle = traceFilter.trim().toLowerCase();
                        const visibleTrace = [...trace].reverse().filter((entry: any) => needle === '' || `${entry.nodeId} ${entry.port ?? ''} ${entry.reason ?? ''} ${nodeName(entry.nodeId)}`.toLowerCase().includes(needle));
                        if (visibleTrace.length === 0) return h('div', { className: 'kvmflow-hint' }, t('没有匹配的轨迹。', 'No matching trace entries.'));
                        return h('ol', { className: 'kvmflow-trace' }, visibleTrace.slice(0, 120).map((entry: any) => h('li', {
                        key: entry.seq,
                        className: cn('kvmflow-trace-row', entry.status, entry.nodeId === focusNode ? 'focus' : ''),
                        style: entry.depth > 0 ? { paddingLeft: `${8 + entry.depth * 14}px` } : undefined,
                        onClick: () => setFocusNode(entry.nodeId),
                      },
                        h('span', { className: 'kvmflow-trace-seq' }, `#${entry.seq}`),
                        h('span', { className: 'kvmflow-trace-node' }, entry.depth > 0 ? `↳ ${entry.nodeId}` : nodeName(entry.nodeId)),
                        entry.port ? h('span', { className: cn('kvmflow-trace-port', entry.port === 'error' ? 'err' : '') }, `→ ${portName(entry.port)}`) : h('span', { className: 'kvmflow-trace-port' }, t('结束', 'end')),
                        h('span', { className: 'kvmflow-trace-reason', title: entry.reason }, entry.reason ?? ''),
                        h('span', { className: 'kvmflow-trace-time' }, `${formatTime(entry.at)} · ${entry.durationMs}ms`),
                      )));
                      })(),
                  ) : h('div', { className: 'kvmflow-steps' }, (current.steps ?? []).map((step: any) => h('div', { key: step.id, className: cn('kvmflow-step', step.status) },
                    h('div', { className: 'kvmflow-step-head' },
                      h('div', { className: 'kvmflow-step-name' }, `${step.index + 1}. ${step.name}`),
                      h(StepStatus, { status: step.status, t }),
                    ),
                    step.verify ? h('div', { className: 'kvmflow-step-body' }, h('div', { className: 'kvmflow-muted' }, `${step.verify.mode}: ${step.verify.reason}`)) : null,
                    h('div', { className: 'kvmflow-thumb-row' },
                      h(ImageThumb, { shared, path: step.before, label: t('操作前', 'before') }),
                      h(ImageThumb, { shared, path: step.after, label: t('操作后', 'after') }),
                    ),
                  ))),
                ),
            ),
          ),
          h('div', null,
            h(RunPreview, { ...shared, key: [current?.deviceId ?? shared.deviceId, current?.id, monitor].join(':'), deviceId: current?.deviceId ?? shared.deviceId, running: monitor }),
            h(Card, { icon: 'detailed', title: t('执行日志', 'Run log'), subtitle: `${current?.log?.length ?? 0}` },
              current === undefined
                ? h('div', { className: 'kvmflow-hint' }, '—')
                : h('div', { className: 'kvmflow-log' }, (current.log ?? []).slice(-80).reverse().map((entry: any, index: number) => h('div', { key: index, className: cn('kvmflow-log-row', entry.level === 'error' ? 'err' : entry.level === 'warn' ? 'warn' : '') },
                  h('span', { className: 'kvmflow-log-time' }, formatTime(entry.at)),
                  h('span', null, entry.message),
                ))),
            ),
            h(Card, {
              icon: 'versions',
              title: t('历史执行', 'Recent runs'),
              subtitle: `${state.recentRuns?.length ?? 0}`,
              actions: (state.recentRuns ?? []).some((entry: any) => entry.id !== state.activeRun?.id) ? [
                h(ConfirmButton, {
                  small: true,
                  kind: 'danger',
                  disabled: busy !== '',
                  confirmTitle: t('清空历史执行', 'Clear run history'),
                  confirmLabel: t('确定要清理所有已结束的历史执行记录和截图吗？', 'Remove all finished run records and screenshots?'),
                  confirmDetail: state.activeRun ? t('当前正在运行的执行不会被删除。', 'The currently active run will be kept.') : undefined,
                  confirmAction: t('清空', 'Clear'),
                  cancelLabel: t('取消', 'Cancel'),
                  onConfirm: () => { void clearHistoryRuns(); },
                }, t('清空', 'Clear')),
              ] : undefined,
            },
              (state.recentRuns ?? []).length === 0
                ? h('div', { className: 'kvmflow-hint' }, t('暂无历史。', 'No history.'))
                : h('div', { className: 'kvmflow-col' }, (state.recentRuns ?? []).map((entry: any) => {
                  const isActive = entry.id === state.activeRun?.id;
                  return h('div', {
                    key: entry.id,
                    role: 'button',
                    tabIndex: 0,
                    className: cn('kvmflow-device', 'kvmflow-run-item', entry.id === current?.id ? 'selected' : ''),
                    style: { cursor: 'pointer' },
                    onClick: () => { setSelectedRunId(entry.id); setFocusNode(undefined); void rpc('run.get', { id: entry.id }).then((value: any) => { if (value.run !== null) setRun(value.run); }); },
                  },
                    h('div', null,
                      h('div', { className: 'kvmflow-device-name' }, entry.workflowName),
                      h('div', { className: 'kvmflow-hint' }, `${formatDateTime(entry.createdAt)}${entry.reason ? ` · ${entry.reason}` : ''}`),
                    ),
                    h('div', { className: 'kvmflow-actions' },
                      h(Pill, { tone: statusTone(entry.status) }, statusLabel(t, entry.status)),
                      isActive ? null : h(Btn, { small: true, onClick: () => shared.requestRerun(entry) }, t('重复执行', 'Run again')),
                      isActive ? null : h(ConfirmButton, {
                        small: true,
                        kind: 'danger',
                        disabled: busy !== '',
                        confirmTitle: t('清理执行记录', 'Delete run record'),
                        confirmLabel: t(`确定要清理“${entry.workflowName}”的这次执行记录吗？`, `Delete this run of "${entry.workflowName}"?`),
                        confirmDetail: t('该次执行的日志、轨迹与截图都会从磁盘移除。', 'Its log, trace, and screenshots will be removed from disk.'),
                        confirmAction: t('清理', 'Delete'),
                        cancelLabel: t('取消', 'Cancel'),
                        onConfirm: () => { void deleteHistoryRun(entry.id); },
                      }, t('清理', 'Delete')),
                    ),
                  );
                })),
            ),
          ),
        );
      }

      const RIGHT_TAB_ID = 'dsh-kvmflow/sidebar';
      const RIGHT_TAB_KIND = 'kvmflow';

      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: 'kvmflow',
      }, Panel));
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: 'kvmflow',
        order: 5,
        label: () => 'KVMFlow',
      }, Icon));

      // Dockable companion tab: the same panel, sized for the right column, so a
      // human can drive the KVM while the conversation stays visible.
      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: RIGHT_TAB_ID,
        kind: RIGHT_TAB_KIND,
        priority: 'extension',
        title: () => 'KVMFlow',
        guide: [{
          id: 'kvmflow.live',
          order: 40,
          title: (): string => 'KVMFlow',
          description: (): string => tr('录制、编排和执行 IP-KVM 工作流', 'Record, author and run IP-KVM workflows'),
          icon: Icon,
        }],
      }), 'kvmflow: right tab type');
      ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: RIGHT_TAB_ID,
      }, function KvmflowSidebarTab(): any {
        return h(Panel, { compact: true });
      }));
      ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab.title',
        key: RIGHT_TAB_ID,
      }, function KvmflowSidebarTabTitle(): any {
        return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, h(Icon, { size: 16 }), h('span', null, 'KVMFlow'));
      }));

    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs'],
      apply,
    };
}
