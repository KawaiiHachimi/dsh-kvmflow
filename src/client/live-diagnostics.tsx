import * as React from 'react';
import { createElement as h } from 'react';
import { Btn, Card, DisclosureSummary } from './ui';
import type { LiveContext } from './live-context';

interface HardwareDiagnosticsProps {
  t: LiveContext['t'];
  device: any;
  hardware: any;
  hardwareTitle: string;
  firmware: string;
  deviceRows: any[];
  videoSettings: any;
  inputTransport: string;
  inputHint: string;
  isLinkr: boolean;
  isGl: boolean;
  isNano: boolean;
  videoLocked: boolean;
  videoLive: boolean;
  liveInputAvailable: boolean;
  interrupted: boolean;
  inputState: string;
  nativeEnabled: boolean;
  setNativeEnabled: (value: boolean) => void;
  sendLive: ((events: any[]) => Promise<void>) | undefined;
  retryInput: (() => void) | undefined;
  retry: () => void;
  refreshVideo: () => void;
  followMouse: boolean;
  setFollowMouse: (value: boolean) => void;
  videoBusy: boolean;
  relative: boolean;
  canChangeMouse: boolean;
  ocrAvailable: boolean;
  ocrText: string;
  onOcr: () => void;
  busy: string;
}

/**
 * Hardware controls stay visible because they are how a connection is
 * repaired; only the diagnostic rows (rates, source, codecs, OCR) fold away.
 */
export function HardwareDiagnostics(props: HardwareDiagnosticsProps): any {
  const {
    t, device, hardware, hardwareTitle, firmware, deviceRows, videoSettings, inputTransport,
    inputHint, isLinkr, isGl, isNano, videoLocked, videoLive, liveInputAvailable, interrupted,
    inputState, nativeEnabled, setNativeEnabled, sendLive, retryInput, retry, refreshVideo,
    followMouse, setFollowMouse, videoBusy, relative, canChangeMouse, ocrAvailable, ocrText, onOcr, busy,
  } = props;
  return h(Card, { className: 'kvmflow-hardware', icon: 'monitor', title: hardwareTitle, subtitle: firmware || '—' },
    videoSettings,
    h('div', { className: 'kvmflow-input-status' },
      h('div', { className: 'kvmflow-hint' }, `${t('键鼠通道', 'Input')} · ${inputTransport}`),
      h('div', { className: 'kvmflow-hint' }, inputHint),
    ),
    isLinkr ? h('div', { className: 'kvmflow-row' },
      h('label', { className: 'kvmflow-row' },
        h('input', {
          type: 'checkbox', checked: nativeEnabled, disabled: videoLocked,
          onChange: (event: any) => {
            const enabled = event.target.checked;
            setNativeEnabled(enabled);
            try { window.localStorage.setItem('kvmflow.linkrInput.' + device.id, enabled ? 'auto' : 'http'); } catch { /* optional */ }
          },
        }),
        t('优先实时键鼠', 'Prefer live input')),
      nativeEnabled && !videoLocked && videoLive && !liveInputAvailable && !interrupted && inputState !== 'connecting' && inputState !== 'recovering'
        ? h(Btn, {
          small: true, icon: 'refresh',
          onClick: sendLive ? refreshVideo : retryInput ?? retry,
        }, sendLive ? t('刷新状态', 'Refresh status') : retryInput ? t('重连键鼠', 'Reconnect input') : t('重新协商视频', 'Renegotiate video')) : null,
    ) : null,
    isNano ? h(React.Fragment, null,
      !relative && h('label', { className: 'kvmflow-row' },
        h('input', {
          type: 'checkbox', checked: followMouse && !videoLocked, disabled: videoLocked || videoBusy || !videoLive,
          onChange: (event: any) => setFollowMouse(event.target.checked),
        }),
        t('鼠标跟随移动（仅手动预览）', 'Follow pointer (manual preview only)')),
      h('div', { className: 'kvmflow-hint' }, t('录制和执行共用 MJPEG。切换编码可能中断其他观看端。', 'Recording and playback share MJPEG. Switching codecs can interrupt other viewers.')),
    ) : null,
    isGl && hardware?.mouse && relative && !canChangeMouse
      ? h('div', { className: 'kvmflow-hint' }, t('请在 GLKVM 控制台选择绝对鼠标模式后再点击画面。', 'Select absolute mouse mode in GLKVM before clicking the screen.'))
      : null,
    relative && canChangeMouse
      ? h('div', { className: 'kvmflow-hint' }, t('相对移动用于手动预览。录制和执行前请切回绝对坐标。', 'Relative movement is for manual preview. Switch to absolute before recording or playback.'))
      : null,
    h('details', { className: 'kvmflow-diagnostics' },
      h(DisclosureSummary, { leadingIcon: 'info' }, t('硬件诊断', 'Hardware diagnostics')),
      h('dl', { className: 'kvmflow-kv' }, ...deviceRows.map(([label, value]) =>
        h(React.Fragment, { key: label }, h('dt', null, label), h('dd', null, value)))),
      ocrAvailable ? h(Btn, { small: true, disabled: !!busy, onClick: onOcr }, t('识别屏幕文字', 'Read screen text')) : null,
      ocrText && ocrAvailable ? h('pre', { className: 'kvmflow-pre' }, ocrText) : null,
    ),
  );
}
