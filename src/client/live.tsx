import * as React from 'react';
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react';
import { cn } from './ui';
import { useDevicePreview } from './preview';
import { VideoSettings } from './video-settings';
import { detectContentMapping } from './mapping';
import { useLiveInput } from './live-input';
import { LivePreview } from './live-preview';
import { LiveTextInput } from './live-text';
import { ShortcutControls } from './live-shortcuts';
import { HardwareDiagnostics } from './live-diagnostics';
import { InputLogCard } from './live-log';
import { RecordingCard } from './live-recording';
import { CuaCard } from './live-cua';
import { useSmartSession } from './live-smart';
import type { PanelContext } from './panel-context';
import { deniesHumanInput, type LiveTabBindings } from './live-context';
import liveCSS from './live.css';

/**
 * The live control tab. It owns per-device preview and hardware polling, feeds
 * the focused input hook, and lays out the preview, log and control cards.
 * Recording, input, shortcuts and diagnostics live in their own live-* modules.
 */
export function LiveTab(shared: PanelContext & LiveTabBindings): any {
  const { state, deviceId, runRpc, rpc, log, logs, t, busy } = shared;
  const activeTab = shared.activeTab !== false;
  const panelRef = shared.panelRef;
  const device = (state.devices ?? []).find((entry: any) => entry.id === deviceId);
  const isGl = device?.driver === 'glkvm';
  const isNano = device?.driver === 'nanokvm';
  const isLinkr = device?.driver === 'linkr';
  const [hardware, setHardware] = useState(undefined);
  const [videoSize, setVideoSize] = useState(undefined);
  const [linkInfo, setLinkInfo] = useState(undefined);
  const [nativeEnabled, setNativeEnabled] = useState(() => {
    try { return window.localStorage.getItem('kvmflow.linkrInput.' + deviceId) !== 'http'; } catch { return true; }
  });
  const [ocrText, setOcrText] = useState('');
  const [previewWidth, setPreviewWidth] = useState(0);
  const [still, setStill] = useState('');
  const smartSession = state?.smartSession !== undefined && state.smartSession.deviceId === deviceId ? state.smartSession : undefined;
  const cuaSession = state?.cuaSession?.deviceId === deviceId ? state.cuaSession : undefined;
  const smartLocked = smartSession !== undefined && (smartSession.status === 'running' || smartSession.status === 'blocked');
  const smartHuman = smartSession?.status === 'human';
  const cuaRunning = cuaSession?.status === 'running';
  const unrecordedTakeover = smartHuman && (smartSession.takeoverMode === 'private' || smartSession.takeoverMode === 'temporary');
  const [mode, setMode] = useState<'ai' | 'manual'>('ai');
  const [manualFinished, setManualFinished] = useState('');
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
    try { return window.localStorage.getItem('kvmflow.mouseMode.' + deviceId) === 'relative'; } catch { return false; }
  });
  const [mouseBusy, setMouseBusy] = useState(false);
  const runningHere = state.activeRun?.deviceId === deviceId;
  const recordingHere = state.activeRecording?.deviceId === deviceId;
  const recordingElsewhere = !!state.activeRecording?.deviceId && state.activeRecording.deviceId !== deviceId;
  // The Host records evidence through the public API while a recording, a
  // run or an AI session owns the device; a manual takeover still uses it.
  const videoLocked = !!deviceId && (runningHere || recordingHere || smartLocked || smartHuman || cuaRunning);
  // Direct input is admitted exactly when the Host claim does not deny it;
  // state fallbacks cover the moment before the next poll sees a new CUA/session.
  const humanInputDenied = deniesHumanInput(state, deviceId);
  const inputLocked = humanInputDenied || smartLocked || cuaRunning;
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
    shared.setLinkPreview?.({ deviceId, stream: videoStream, interrupted, error: videoError, retry });
    return () => shared.setLinkPreview?.(undefined);
  }, [deviceId, previewActive, protocol, videoStream, interrupted, videoError, retry, shared.setLinkPreview]);
  const manualFrame = !features.snapshotPolling && (!live || !!videoError);
  const videoFallback = protocol === 'whep' && !!videoError;
  const videoConnecting = protocol === 'whep' && previewActive && !videoError && !videoLive;
  const deviceInfo = isLinkr ? linkInfo : hardware;
  const localMouse = isNano || (isLinkr && !device.hasWebCredentials);
  const modeKnown = localMouse || typeof deviceInfo?.absolute === 'boolean';
  const canChangeMouse = !isGl || hardware?.mouseModes;
  const relative = localMouse ? localRelative && !videoLocked : deviceInfo?.absolute === false;
  const changeMouse = async (value: string) => {
    if (videoLocked || mouseBusy || !canChangeMouse) return;
    const absolute = value === 'absolute';
    if (localMouse) {
      setLocalRelative(!absolute);
      try { window.localStorage.setItem('kvmflow.mouseMode.' + deviceId, value); } catch { /* optional */ }
      return;
    }
    setMouseBusy(true);
    try {
      const result = await rpc('mouse.mode', { deviceId, absolute });
      if (result.deviceId !== deviceId || result.absolute !== absolute) throw new Error(t('鼠标模式未确认。', 'Mouse mode not confirmed.'));
      const setInfo = isLinkr ? setLinkInfo : setHardware;
      setInfo((old: any) => ({ ...old, absolute }));
    } catch (error: any) {
      shared.notify(error.message ?? String(error), 'err');
      setVideoRevision(v => v + 1);
    } finally { setMouseBusy(false); }
  };
  const hardwareTitle = isLinkr ? 'Linkr' : isGl ? 'GL.iNet · ' + (hardware?.model || 'GLKVM') : 'Sipeed · NanoKVM Pro';
  const hiddenPeer = isLinkr && previewActive && !inputActive;
  const keyboardLocked = hiddenPeer || inputLocked || interrupted || videoBusy || mouseBusy || hardware?.keyboard === false;
  const pointerLocked = hiddenPeer || inputLocked || interrupted || videoBusy || mouseBusy || (isNano && videoLive && !videoSize) || deviceInfo?.mouse === false ||
    (relative && (videoLocked || !canChangeMouse)) ||
    (!videoLive && (!frame || !!frameError || !polling));
  const nanoH264 = protocol === 'nano-rtc';
  const videoSettings = device && h(VideoSettings, {
    driver: device.driver, t, settings: deviceInfo?.videoSettings, needsLogin: isLinkr && !device.hasWebCredentials,
    locked: videoLocked, busy: videoBusy || mouseBusy,
    mouse: { mode: modeKnown ? (relative ? 'relative' : 'absolute') : '', available: canChangeMouse && deviceInfo?.mouse !== false, change: changeMouse },
    nano: isNano ? { h264: nanoH264, available: nanoRtc, choose: chooseNano, fallback } : undefined,
    apply: async (key: string, value: string) => {
      setVideoBusy(true);
      try {
        await rpc('video.set', { deviceId, key, value, confirmed: true });
        shared.notify(t('已发送画面设置，请核对实际信号。', 'Video setting sent. Check the live signal.'), 'ok');
        if (key === 'edid' || key === 'resolution' || isGl) {
          detected.current.size = '';
          setStill('');
          retry();
        }
        return true;
      } catch (error: any) {
        shared.notify(error.message ?? String(error), 'err');
        return false;
      } finally {
        setVideoBusy(false);
        setVideoRevision(v => v + 1);
      }
    },
  });
  const liveInputAvailable = videoLive && isLinkr && !!sendLive && modeKnown && linkInfo?.mouse !== false;
  const liveInput = liveInputAvailable && nativeEnabled && !runningHere && !smartHuman &&
    (!state.activeRecording || recordingElsewhere) && !smartLocked && !cuaRunning;
  const displaySize = videoLive ? videoSize : frame;
  const source = videoLive ? protocol === 'mjpeg' ? 'MJPEG' : ['WebRTC', streamStats.codec || (nanoH264 ? 'H.264' : '')].filter(Boolean).join(' · ')
    : polling ? t('截图轮询', 'JPEG polling') : !live ? t('已暂停', 'Paused') : videoError ? t('未连接', 'Disconnected') : t('连接中', 'Connecting');
  const inputTransport = isNano ? 'WebSocket · USB HID' : isGl ? 'WebSocket · KVMD' :
    interrupted ? t('恢复中', 'Reconnecting') : liveInput ? 'WebRTC · DataChannel' : t('公开 API · HTTP', 'Public API · HTTP');
  const currentFps = protocol === 'mjpeg' ? hardware?.fps : videoFps;
  const deviceRows: any[] = [
    [t('预览信号', 'Preview'), source],
    [t('画面尺寸', 'Resolution'), displaySize ? displaySize.width + ' × ' + displaySize.height : '—'],
    [t('视频帧率', 'Video FPS'), videoLive && currentFps !== undefined ? currentFps + ' fps' : '—'],
    [t('视频码率', 'Video bitrate'), videoLive && streamStats.kbps !== undefined ? streamStats.kbps + ' kbps' : '—'],
    [t('往返延迟', 'Round trip'), videoLive && streamStats.rtt !== undefined ? streamStats.rtt + ' ms' : '—'],
    [t('键鼠通道', 'Keyboard & mouse'), inputTransport],
    ...(isNano ? [
      [t('系统镜像', 'System image'), hardware?.imageVersion || '—'],
      [t('HDMI 采集', 'HDMI capture'), hardware?.captureEnabled === undefined ? '—' : hardware.captureEnabled ? t('已启用', 'Enabled') : t('已禁用', 'Disabled')],
      [t('USB 模式', 'USB mode'), hardware?.hidMode || '—'],
    ] : isGl ? [
      [t('输入信号', 'Source'), hardware?.source || '—'],
      [t('采集帧率', 'Capture rate'), hardware?.fps ? hardware.fps + ' fps' : '—'],
      [t('编码能力', 'Codecs'), [hardware?.h264 && 'H.264', hardware?.h265 && 'H.265'].filter(Boolean).join(' / ') || '—'],
      [t('键盘', 'Keyboard'), hardware?.keyboard === undefined ? '—' : hardware.keyboard ? t('在线', 'Online') : t('离线', 'Offline')],
      ...(hardware?.ocr ? [[t('设备 OCR', 'On-device OCR'), hardware.ocr]] : []),
    ] : []),
  ];
  const inputHint = !nativeEnabled ? t('已选择公开 API。', 'Public API selected.')
    : inputLocked ? (cuaRunning
      ? t('后台 KVM CUA 正在操作目标机，输入已锁定。', 'Background KVM CUA is driving the target; input is locked.')
      : t('AI 或工作流正在操作目标机，输入已锁定。', 'AI or a workflow is driving the target; input is locked.'))
    : videoLocked ? t('录制、接管和执行期间使用公开 API。', 'Recording, takeover and playback use the public API.')
    : !device?.hasWebCredentials ? t('实时键鼠需要 Web 账号。', 'Live input requires a web account.')
    : !live ? t('恢复视频后可使用实时键鼠。', 'Resume video to use live input.')
    : !protocol || videoFallback ? t('截图轮询时使用公开 API，恢复视频后自动切回。', 'Polling uses the public API. Live input returns with video.')
    : interrupted || videoConnecting || inputState === 'connecting' ? t('正在连接实时键鼠…', 'Connecting live input…')
    : inputState === 'recovering' ? t('实时键鼠已断开，正在自动重连。', 'Live input dropped. Reconnecting.')
    : !sendLive ? t('实时键鼠未连接，暂用公开 API。', 'Live input unavailable. Using the public API.')
    : linkInfo?.absolute === undefined ? t('未确认鼠标模式，暂用公开 API。', 'Mouse mode unknown. Using the public API.')
    : !liveInputAvailable ? t('设备鼠标已禁用。', 'The device mouse is disabled.')
    : t('文本、录制和工作流使用公开 API。', 'Text, recordings and workflows use the public API.');
  const ocrAvailable = hardware?.ocr && !smartLocked && !cuaRunning && !humanInputDenied && !unrecordedTakeover && (!state.activeRecording || recordingElsewhere) && !runningHere && previewActive;
  // The target's screen inside the frame, when the frame is letterboxed.
  const [mapping, setMapping] = useState(device?.viewMapping);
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
  useEffect(() => {
    if (!features.reportsHardware || !previewActive || mouseBusy) return;
    let active = true;
    const update = () => {
      void rpc('device.capabilities', { deviceId }).then((value: any) => {
        if (active) {
          setHardware(value.capabilities);
          shared.reportDeviceHealth?.(deviceId, 'ok');
        }
      }).catch(() => { if (active) shared.reportDeviceHealth?.(deviceId, 'err'); });
    };
    update();
    const timer = setInterval(update, 15000);
    return () => { active = false; clearInterval(timer); };
  }, [features.reportsHardware, deviceId, previewActive, videoLive, rpc, shared.reportDeviceHealth, videoRevision, mouseBusy]);
  useEffect(() => {
    if (!isLinkr || !previewActive || !device?.hasWebCredentials || videoConnecting || mouseBusy) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const update = async (first: boolean) => {
      const info = await rpc('video.status', { deviceId }).catch(() => undefined);
      if (!active) return;
      if (info?.available) setLinkInfo((previous: any) => ({ ...info, firmware: info.firmware || previous?.firmware }));
      if (first && (videoRevision || !info?.firmware || info.absolute === undefined || info?.videoSettings?.length !== 2))
        timer = setTimeout(() => void update(false), 2500);
    };
    void update(true);
    return () => { active = false; clearTimeout(timer); };
  }, [deviceId, device?.hasWebCredentials, isLinkr, previewActive, rpc, videoRevision, videoConnecting, mouseBusy]);
  useEffect(() => {
    if (!ocrText) return;
    if (!ocrAvailable) { setOcrText(''); return; }
    const timer = setTimeout(() => setOcrText(''), 30000);
    return () => clearTimeout(timer);
  }, [ocrText, ocrAvailable]);

  const smart = useSmartSession({ shared, deviceId, smartSession });
  const { smartTarget, privateInput, unrecorded } = smart;

  const send = useCallback(async (events: any[], label: string, quiet = false): Promise<boolean> => {
    if (deviceId === '') {
      shared.notify(t('请先选择设备。', 'Select a device first.'), 'warn');
      return false;
    }
    if (inputLocked) {
      if (smartLocked) {
        shared.notify(
          smartSession?.status === 'blocked'
            ? t('AI 正在等待你的处理，请先在录制面板补充提示词或点击“人工接管”。', 'AI needs your help; guide it or take over from the recording panel first.')
            : t('AI 正在操作目标机，请先在录制面板点击“人工接管”。', 'AI is driving the target; take over from the recording panel first.'),
          'warn',
        );
      } else if (cuaRunning) {
        shared.notify(t('后台 KVM CUA 正在操作目标机，请先停止再输入。', 'Background KVM CUA is driving the target; stop it before sending input.'), 'warn');
      } else {
        shared.notify(t('目标机当前由其他任务占用，输入暂不可用。', 'The target is busy with another task; input is unavailable.'), 'warn');
      }
      return false;
    }
    const done = beginInput();
    try {
      if (liveInput && !events.some(e => e[0] === 'text')) await sendLive!(events);
      else await rpc('screen.control', { deviceId, events, ...(smartHuman ? smartTarget : {}) });
      if (!quiet && !unrecorded) log('info', label);
      return true;
    } catch (error: any) {
      shared.notify(error.message ?? String(error), 'err');
      return false;
    } finally { done?.(); }
  }, [deviceId, rpc, log, shared, t, inputLocked, smartLocked, smartSession, cuaRunning, beginInput, liveInput, sendLive, smartHuman, smartTarget, unrecorded]);

  const input = useLiveInput({
    deviceId, screenRef, rpc, send, liveInput, relative, videoLocked, videoLive,
    pointerLocked, keyboardLocked, inputLocked, activeTab, previewActive, followMouse, setFollowMouse,
    isNano, dragIntervalMs: features.dragIntervalMs, notify: shared.notify, mapping,
    resetKey: `${deviceId}|${smartSession?.controlEpoch ?? ''}|${smartHuman ? 1 : 0}`,
  });

  const runOcr = async (): Promise<void> => {
    const result = await runRpc(t('设备文字识别', 'On-device OCR'), 'screen.ocr', { deviceId });
    if (result) setOcrText(result.text || t('没有识别到文字', 'No text detected'));
  };

  return h(React.Fragment, null,
    h('style', null, liveCSS),
    h('div', { className: cn('kvmflow-grid', wide ? 'wide' : 'two') },
      h('div', null,
        h(LivePreview, {
          t, shared, device, deviceId, wide, toggleWide, live, setLive, manualFrame, unrecorded,
          hardware, previewWidth, setPreviewWidth, features, isNano, isGl, nanoH264, protocol,
          videoFallback, videoConnecting, canChoose, chooseMode, frameIntervalMs, chooseFrameInterval,
          capture, still, setStill, videoRef, videoLive, mjpeg, videoSize, setVideoSize,
          applyDetected, mapping, screenRef, relative, relativeMouse: input.relativeMouse,
          smartLocked, smartHuman, privateInput, smartSession,
          takeoverMode: smart.takeoverMode, requestTakeover: smart.requestTakeover, busy,
          input, frame, frameError, polling, interrupted, videoError, retry, videoFps,
          shortcutBar: deviceId === ''
            ? null
            : h(ShortcutControls, { t, notify: shared.notify, keyboardLocked, onShortcut: input.shortcut }),
          textBar: deviceId === ''
            ? null
            : h(LiveTextInput, {
              t, rpc, notify: shared.notify, deviceId, keyboardLocked, privateInput, unrecorded, isNano, isGl,
              resetKey: `${deviceId}|${smartSession?.controlEpoch ?? ''}|${smartHuman ? 1 : 0}`,
              onSendText: input.sendTextValue,
            }),
        }),
        h(InputLogCard, { t, logs, setLogs: shared.setLogs, activeTab }),
      ),
      h('div', null,
        cuaRunning
          ? h(CuaCard, { shared, session: cuaSession, onReview: smart.openReview })
          : h(React.Fragment, null,
            cuaSession ? h(CuaCard, { shared, session: cuaSession, onReview: smart.openReview }) : null,
            h(RecordingCard, {
              shared, recording: recordingElsewhere ? undefined : state.activeRecording,
              recordingElsewhere, runningHere, smartSession, smart, manualFinished,
              onManualSaved: setManualFinished, mode, setMode, cuaRunning,
              onReview: smart.openReview,
            }),
            device ? h(HardwareDiagnostics, {
              t, device, hardware, hardwareTitle, firmware: deviceInfo?.firmware || '—', deviceRows,
              videoSettings, inputTransport, inputHint, isLinkr, isGl, isNano, videoLocked,
              videoLive, liveInputAvailable, interrupted, inputState, nativeEnabled, setNativeEnabled,
              sendLive, retryInput, retry,
              refreshVideo: () => setVideoRevision(v => v + 1),
              followMouse, setFollowMouse, videoBusy, relative, canChangeMouse,
              ocrAvailable, ocrText, onOcr: () => { void runOcr(); }, busy,
            }) : null,
          ),
      ),
    ),
  );
}
