import { createElement as h, useState } from 'react';
import { Btn, Card, Glyph, IconCollapse, IconExpand, Modal, StatusPill, cn, formatTime } from './ui';
import { isFullFrameMapping } from './mapping';
import type { LiveContext } from './live-context';

interface LivePreviewProps {
  t: LiveContext['t'];
  shared: LiveContext;
  device: any;
  deviceId: string;
  wide: boolean;
  toggleWide: () => void;
  live: boolean;
  setLive: (update: (value: boolean) => boolean) => void;
  manualFrame: boolean;
  unrecorded: boolean;
  hardware: any;
  previewWidth: number;
  setPreviewWidth: (value: number) => void;
  features: any;
  isNano: boolean;
  isGl: boolean;
  nanoH264: boolean;
  protocol: any;
  videoFallback: boolean;
  videoConnecting: boolean;
  canChoose: boolean;
  chooseMode: (mode: any) => void;
  frameIntervalMs: number;
  chooseFrameInterval: (ms: number) => void;
  capture: (...args: any[]) => Promise<any>;
  still: string;
  setStill: (value: string) => void;
  videoRef: any;
  videoLive: boolean;
  mjpeg: any;
  videoSize: any;
  setVideoSize: (value: any) => void;
  applyDetected: (image: any) => void;
  mapping: any;
  screenRef: any;
  relative: boolean;
  relativeMouse: any;
  smartLocked: boolean;
  smartHuman: boolean;
  privateInput: boolean;
  smartSession: any;
  takeoverMode: string;
  requestTakeover: () => Promise<void> | void;
  busy: string;
  input: any;
  frame: any;
  frameError: string;
  polling: boolean;
  interrupted: boolean;
  videoError: string;
  retry: () => void;
  videoFps: number | undefined;
  shortcutBar: any;
  textBar: any;
}

/**
 * The live screen card: viewer toolbar, the input surface, read-only status
 * and the always-visible repair actions. Input handlers come from
 * `useLiveInput`; the card itself never decides whether input is allowed.
 */
export function LivePreview(props: LivePreviewProps): any {
  const {
    t, shared, device, deviceId, wide, toggleWide, live, setLive, manualFrame, unrecorded,
    hardware, previewWidth, setPreviewWidth, features, isNano, isGl, nanoH264, protocol,
    videoFallback, videoConnecting, canChoose, chooseMode, frameIntervalMs, chooseFrameInterval,
    capture, still, setStill, videoRef, videoLive, mjpeg, videoSize, setVideoSize,
    applyDetected, mapping, screenRef, relative, relativeMouse,
    smartLocked, smartHuman, privateInput, smartSession, takeoverMode, requestTakeover, busy,
    input, frame, frameError, polling, interrupted, videoError, retry, videoFps, shortcutBar, textBar,
  } = props;
  const [focused, setFocused] = useState(false);
  const inspectVideo = (element: any): void => {
    if (!element.videoWidth || !element.videoHeight) return;
    setVideoSize({ width: element.videoWidth, height: element.videoHeight });
    // WebRTC metadata can arrive before the decoder presents any pixels.
    const presented = () => {
      if (videoRef.current === element && element.srcObject) void applyDetected(element);
    };
    if (element.requestVideoFrameCallback) element.requestVideoFrameCallback(presented);
    else requestAnimationFrame(presented);
  };
  const mappingOverlay = isFullFrameMapping(mapping) ? null : h('div', {
    className: 'kvmflow-screen-target',
    'aria-hidden': true,
    style: {
      left: `${mapping.left * 100}%`,
      top: `${mapping.top * 100}%`,
      width: `${(mapping.right - mapping.left) * 100}%`,
      height: `${(mapping.bottom - mapping.top) * 100}%`,
    },
  });

  return h(Card, {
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
            canvas.getContext('2d')?.drawImage(video, 0, 0);
            setStill(canvas.toDataURL('image/jpeg', 0.95));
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
        title: !device.hasWebCredentials ? t('请在管理设备页配置 Web 账号以启用实时视频。', 'Configure web credentials in Devices to enable video.')
          : t('刷新频率只控制截图轮询，实时视频使用设备帧率。', 'The refresh setting controls polling only. Live video follows the device.'),
        'aria-label': t('预览方式', 'Preview mode'),
        onChange: (event: any) => chooseMode(event.target.value),
      },
        videoFallback ? h('option', { value: 'fallback', disabled: true }, t('截图轮询（临时）', 'Snapshot polling (temporary)')) : null,
        videoConnecting ? h('option', { value: 'connecting', disabled: true }, t('视频连接中…', 'Connecting video…')) : null,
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
          ? t('切换为标准布局（显示控制栏）', 'Switch to the standard layout with the controls beside the screen')
          : t('切换为宽屏：画面占满面板宽度，控制区移到下方', 'Switch to wide: the screen takes the whole panel width and the controls move below'),
        onClick: toggleWide,
      }, wide ? h(IconCollapse) : h(IconExpand)),
    ],
  },
    h(Modal, { open: !!still && !unrecorded, wide: true, title: t('截图', 'Snapshot'), onClose: () => setStill('') },
      still ? h('img', { className: 'kvmflow-image-full', src: still, alt: t('当前画面截图', 'Current screen snapshot') }) : null),
    deviceId === '' ? h('div', { className: 'kvmflow-screen-wrap' }, h('div', { className: 'kvmflow-screen-empty' }, t('请先添加并选择一个 KVM。', 'Add and select a KVM first.'))) : null,
    deviceId === '' ? null : h('div', {
      ref: screenRef,
      className: 'kvmflow-screen-wrap',
      tabIndex: 0,
      role: 'application',
      'aria-label': t('KVM 画面，点击可发送鼠标，聚焦后可用键盘', 'KVM screen; click for mouse and focus for keyboard'),
      onMouseMove: input.onMouseMove,
      onMouseLeave: input.onMouseLeave,
      onMouseDown: input.onMouseDown,
      onMouseUp: input.onMouseUp,
      onContextMenu: (event: any) => event.preventDefault(),
      onKeyDown: input.onKeyDown,
      onKeyUp: input.onKeyUp,
      onFocus: () => setFocused(true),
      onBlur: () => {
        relativeMouse.stop();
        setFocused(false);
        input.releasePressed();
      },
    },
      videoLive || mjpeg
        ? h('div', { className: cn('kvmflow-screen-stage', videoSize === undefined ? 'kvmflow-screen-pending' : '') },
          mjpeg ? h('img', {
            ...mjpeg, className: 'kvmflow-screen', alt: t('实时画面', 'Live screen'), draggable: false,
            onLoad: (event: any) => {
              const image = event.currentTarget;
              mjpeg.onLoad();
              if (videoSize?.width !== image.naturalWidth || videoSize?.height !== image.naturalHeight) {
                setVideoSize({ width: image.naturalWidth, height: image.naturalHeight });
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
          mappingOverlay,
        )
        : frame === undefined
        ? h('div', { className: 'kvmflow-screen-empty' }, frameError ? t('无画面信号', 'No video signal') : !live ? t('画面已暂停', 'Screen paused') :
            manualFrame ? t('视频不可用，可重试或获取单帧。', 'Video unavailable. Retry or get a still.') :
              protocol && !polling ? t('正在连接实时视频…', 'Connecting to video…') : t('正在获取画面…', 'Capturing…'))
        : h('div', { className: 'kvmflow-screen-stage' },
          h('img', {
            className: 'kvmflow-screen',
            src: `data:${frame.mediaType};base64,${frame.data}`,
            alt: t('KVM 画面', 'KVM screen'),
            draggable: false,
            onLoad: (event: any) => { void applyDetected(event.currentTarget); },
          }),
          mappingOverlay,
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
        : (frameError === '' ? (frame === undefined ? '—' : `${frame.width}×${frame.height}`) : t('无信号', 'No signal'))),
      relative ? h('span', null, relativeMouse.captured ? t('鼠标已捕获 · Esc 退出', 'Mouse captured · Esc to exit') : t('点击画面捕获鼠标', 'Click to capture mouse'))
        : null,
      h('span', null, interrupted ? t('正在恢复视频', 'Reconnecting') : videoLive ? t('实时', 'LIVE') + (videoFps === undefined ? '' : ` · ${videoFps} fps`) : polling ? t('截图轮询', 'Snapshot polling') :
        frame ? t(`单帧 · ${formatTime(frame.capturedAt)}`, `Still · ${formatTime(frame.capturedAt)}`) :
          !live ? t('已暂停', 'Paused') : videoError ? t('未连接', 'Disconnected') : t('连接中', 'Connecting')),
      focused ? h('span', { className: 'kvmflow-screen-focus' }, t('键盘已接管 · 按 Tab 退出', 'Keyboard captured · Tab to leave')) : null,
    ),
    deviceId === '' ? null : shortcutBar,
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
    deviceId === '' ? null : textBar,
  );
}
