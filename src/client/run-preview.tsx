import { createElement as h, useState } from 'react';
import { Card, Btn, formatTime } from './ui';
import { useDevicePreview } from './preview';

/**
 * The live screen is part of run supervision; historical details never start a
 * device connection on their own. The operator can still opt in explicitly.
 */
export function RunPreview(props: any): any {
  const { shared, deviceId } = props;
  const { state, rpc, t, setTab, setDeviceId } = shared;
  const id = deviceId ?? shared.deviceId;
  const device = (state.devices ?? []).find((entry: any) => entry.id === id);
  // Opening history should never start a connection to the previous target.
  const [live, setLive] = useState(shared.running === true);
  const { screenRef, videoRef, videoLive, mjpeg, videoError, retry, frame, frameError, capture, polling } =
    useDevicePreview(device, live, rpc, t, shared.reportDeviceHealth, {
      log: shared.log,
      sharedVideo: device?.driver === 'linkr' && shared.linkPreview?.deviceId === id ? shared.linkPreview : undefined,
    });
  const openLive = () => { setDeviceId(id); setTab('live'); };
  if (!device) return null;
  const label = live ? t('暂停', 'Pause') : t('查看实时画面', 'Start preview');
  const unavailable = !!videoError && !polling;
  return h(Card, {
    icon: 'monitor',
    title: t('当前画面', 'Current screen'),
    subtitle: device.name,
    actions: [
      live && (polling || unavailable) ? h(Btn, { small: true, iconOnly: true, icon: 'camera', onClick: () => { void capture(); }, title: t('获取单帧', 'Get still'), 'aria-label': t('获取单帧', 'Get still') }) : null,
      live && videoError && typeof RTCPeerConnection !== 'undefined' ? h(Btn, { small: true, icon: 'refresh', onClick: retry }, t('重试视频', 'Retry video')) : null,
      h(Btn, { small: true, iconOnly: live, icon: live ? 'pause' : 'play', onClick: () => setLive((value: boolean) => !value), title: label, 'aria-label': label }, live ? null : label),
      h(Btn, { small: true, iconOnly: true, icon: 'external', onClick: openLive, title: t('打开大屏实时画面', 'Open the live screen tab'), 'aria-label': t('打开大屏实时画面', 'Open the live screen tab') }),
    ],
  },
    shared.running === true ? null : h('div', { className: 'kvmflow-hint', style: { marginBottom: 6 } },
      t('预览需要手动开启；执行暂停或中止后仍可用实时页接管。', 'Preview starts only when you ask. The Live tab remains available while a run is paused or aborted.')),
    h('div', { ref: screenRef },
      mjpeg ? h('img', { ...mjpeg, className: 'kvmflow-preview', alt: t('实时画面', 'Live screen'), onClick: openLive })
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
