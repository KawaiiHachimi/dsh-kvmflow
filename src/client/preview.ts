import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { linkrInput } from './linkr-input';
import { hardwareFeatures, type HardwareDriver } from '../shared/hardware';

type Translate = (zh: string, en: string) => string;
type Rpc = (method: string, params: object, signal?: AbortSignal) => Promise<any>;
interface PreviewDevice {
  id: string;
  driver: HardwareDriver;
  hasWebCredentials: boolean;
  preview?: 'video' | 'snapshot';
}

interface PreviewOptions {
  interactive?: boolean;
  foreground?: boolean;
  evidence?: boolean;
  panelRef?: React.RefObject<HTMLElement>;
  // The read-only run monitor can borrow an existing Linkr video track.
  sharedVideo?: { stream?: MediaStream; interrupted: boolean; error: string; retry: () => void };
}
type InputState = 'idle' | 'connecting' | 'recovering' | 'open' | 'unavailable' | 'closed';
interface StreamStats { codec?: string; kbps?: number; rtt?: number }

/** Resolve once the local description carries its candidates, or after a bounded wait. */
function waitForIce(pc: RTCPeerConnection, timeoutMs = 1500): Promise<void> {
  return new Promise(resolve => {
    if (pc.iceGatheringState === 'complete') { resolve(); return; }
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = (): void => { if (pc.iceGatheringState === 'complete') done(); };
    const timer = setTimeout(done, timeoutMs);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

// A docked DSH panel can stay mounted while completely outside the viewport.
function useVisible(container: React.RefObject<HTMLElement>, deviceId: string) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const element = container.current;
    if (!deviceId || !element) return;
    let intersecting = typeof IntersectionObserver === 'undefined';
    const update = () => setVisible(intersecting && !document.hidden);
    const observer = intersecting ? undefined : new IntersectionObserver(entries => {
      intersecting = entries.some(entry => entry.isIntersecting);
      update();
    });
    observer?.observe(element);
    document.addEventListener('visibilitychange', update);
    update();
    return () => {
      observer?.disconnect();
      document.removeEventListener('visibilitychange', update);
    };
  }, [container, deviceId]);
  return visible;
}

/** Live screen and run supervision use the same transport policy and cleanup. */
export function useDevicePreview(
  device: PreviewDevice | undefined, live: boolean, rpc: Rpc, t: Translate,
  report?: (id: string, health: 'ok' | 'err') => void,
  { interactive = false, foreground = true, evidence = false, panelRef, sharedVideo }: PreviewOptions = {},
) {
  const deviceId = device?.id ?? '';
  const features = hardwareFeatures(device?.driver ?? 'linkr', !!device?.hasWebCredentials);
  const screenRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [preferred, setPreferred] = useState(device?.preview ?? 'video');
  const canChoose = !!features.protocol && features.snapshotPolling && typeof RTCPeerConnection !== 'undefined';
  const [nanoMode, setNanoMode] = useState(() => {
    try { if (window.localStorage.getItem('kvmflow.nanoVideo.' + deviceId) === 'mjpeg') return 'mjpeg'; } catch { /* optional */ }
    return 'h264';
  });
  const [fallback, setFallback] = useState(false);
  const nanoRtc = features.h264Preview && interactive && !evidence && typeof RTCPeerConnection !== 'undefined';
  // The Pro has one encoder. Recording, runs and fresh evidence share MJPEG.
  // Ignore stale polling preferences on either of the streaming-only drivers.
  const protocol = sharedVideo ? 'whep' : nanoRtc && nanoMode === 'h264' && !fallback ? 'nano-rtc'
    : features.snapshotPolling && (!canChoose || preferred === 'snapshot') ? null : features.protocol;
  // A hidden internal tab is not a hidden DSH panel. Keep only interactive
  // Linkr video alive across our own tabs. Never poll JPEGs in the background.
  const retain = interactive && protocol === 'whep';
  const visible = useVisible(retain && panelRef ? panelRef : screenRef, deviceId);
  const active = live && visible && !!deviceId && (foreground || retain);
  const borrowed = !!sharedVideo;
  const [localStream, setVideoStream] = useState<MediaStream>();
  const videoStream = borrowed ? sharedVideo.stream : localStream;
  const [localError, setVideoError] = useState('');
  const videoError = borrowed ? active ? sharedVideo.error : '' : localError;
  const [videoRetry, setVideoRetry] = useState(0);
  const [interrupted, setInterrupted] = useState(false);
  const [videoFps, setVideoFps] = useState<number>();
  const [streamStats, setStreamStats] = useState<StreamStats>({});
  const [input, setInput] = useState<ReturnType<typeof linkrInput>>();
  const [inputState, setInputState] = useState<InputState>('idle');
  const [videoOnly, setVideoOnly] = useState(false);
  const recovered = useRef(false);
  const retriedLimit = useRef(false);
  const retry = useCallback(() => {
    recovered.current = retriedLimit.current = false;
    setFallback(false); setVideoError(''); setVideoOnly(false); setVideoRetry(v => v + 1);
  }, []);
  const chooseNano = (mode: string) => {
    if (!nanoRtc || !['mjpeg','h264'].includes(mode)) return;
    try { window.localStorage.setItem('kvmflow.nanoVideo.' + deviceId, mode); } catch { /* optional */ }
    setNanoMode(mode);
    retry();
  };
  useLayoutEffect(() => {
    if (!foreground || !active) input?.suspend();
  }, [foreground, active, input]);
  const [readyImage, setReadyImage] = useState('');
  const jpegActive = active && protocol === 'mjpeg' && !videoError;
  const jpegUrl = jpegActive ? new URL('kvmflow/mjpeg?deviceId=' + encodeURIComponent(deviceId) + '&v=' + videoRetry, document.baseURI).toString() : '';
  const jpegReady = jpegActive && readyImage === jpegUrl;
  const jpegRef = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    const image = jpegRef.current;
    if (!image || !jpegUrl) return;
    if (!image.hasAttribute('src')) image.src = jpegUrl;
    // Removing a multipart <img> from the DOM alone leaves Chromium downloading
    // indefinitely. Cancel the request before negotiating the next encoder.
    return () => { image.removeAttribute('src'); };
  }, [jpegUrl]);
  const mjpeg = jpegActive ? {
    key: jpegUrl,
    ref: jpegRef,
    src: jpegUrl,
    onLoad: () => {
      if (!jpegReady) { setReadyImage(jpegUrl); report?.(deviceId, 'ok'); }
    },
    onError: () => {
      setReadyImage('');
      setVideoError(t('MJPEG 视频流中断。', 'MJPEG stream interrupted.'));
    },
  } : undefined;
  const videoLive = !!(active && protocol && (protocol === 'mjpeg' ? jpegActive && jpegReady : videoStream));
  useEffect(() => {
    if (!jpegActive) { setReadyImage(''); return; }
    if (jpegReady) return;
    const timer = setTimeout(() => setVideoError(t('等待 MJPEG 画面超时。', 'MJPEG stream timed out.')), 15000);
    return () => clearTimeout(timer);
  }, [jpegActive, jpegReady, jpegUrl, t]);
  useEffect(() => {
    const element = videoRef.current;
    if (element) element.srcObject = videoStream ?? null;
    return () => { if (element) element.srcObject = null; };
  }, [videoStream, videoLive]);
  useEffect(() => {
    const video = videoRef.current;
    setVideoFps(undefined);
    if (!foreground || !videoLive || !video?.getVideoPlaybackQuality) return;
    const displayed = () => {
      const { totalVideoFrames, droppedVideoFrames } = video.getVideoPlaybackQuality();
      return totalVideoFrames - droppedVideoFrames;
    };
    let count = displayed(), at = performance.now();
    const timer = setInterval(() => {
      const current = displayed(), now = performance.now();
      if (current >= count && now > at) setVideoFps(Math.round(1000 * (current - count) / (now - at)));
      count = current;
      at = now;
    }, 1500);
    return () => clearInterval(timer);
  }, [videoLive, videoStream, foreground]);
  useEffect(() => {
    setVideoError('');
    setInterrupted(false);
    if (!active || !protocol || borrowed) {
      setVideoOnly(false);
      recovered.current = retriedLimit.current = false;
      setInputState('idle');
    }
    if (!active || borrowed || protocol === 'mjpeg') return;
    if (!protocol) {
      if (!features.snapshotPolling) setVideoError(t('请先在设备页配置登录账号。', 'Configure device credentials first.'));
      return;
    }
    if (typeof RTCPeerConnection === 'undefined') {
      setVideoError(t('当前浏览器不支持 WebRTC。', 'This browser has no WebRTC support.'));
      return;
    }
    let cancelled = false;
    const offerRequest = new AbortController();
    let pc: RTCPeerConnection | undefined;
    let videoId = '';
    let inputId = '';
    let channel: RTCDataChannel | undefined;
    let sender: ReturnType<typeof linkrInput> | undefined;
    let inputKeep: ReturnType<typeof setInterval> | undefined;
    let inputDeadline: ReturnType<typeof setTimeout> | undefined;
    let recoverTimer: ReturnType<typeof setTimeout> | undefined;
    let stableTimer: ReturnType<typeof setTimeout> | undefined;
    const wantsInput = interactive && protocol === 'whep';
    setInputState(wantsInput ? videoOnly ? 'unavailable' : 'connecting' : 'idle');
    let statsTimer: ReturnType<typeof setInterval> | undefined;
    const detach = () => {
      clearInterval(inputKeep);
      clearTimeout(inputDeadline);
      clearTimeout(stableTimer);
      sender?.close();
      sender = undefined;
      setInput(undefined);
      if (inputId) void rpc('rtc.detach', {deviceId, channel:inputId}).catch(() => {});
      inputId = '';
      if (channel) {
        channel.onopen = channel.onclose = channel.onerror = null;
        if (channel.readyState !== 'closed') channel.close();
      }
    };
    const lost = () => {
      if (cancelled || !inputId) return;
      detach();
      // One retry per interruption, including a channel lost during open.
      // Rearm only after sustained success to avoid a reconnect loop.
      if (!recovered.current) {
        setInputState('recovering');
        recovered.current = true;
        recoverTimer = setTimeout(() => {
          if (!cancelled) setVideoRetry(v => v + 1);
        }, 1200);
      } else setInputState('closed');
    };
    let keep: ReturnType<typeof setInterval> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let disconnected: ReturnType<typeof setTimeout> | undefined;
    const close = () => {
      offerRequest.abort();
      clearInterval(statsTimer);
      clearTimeout(recoverTimer);
      setStreamStats({});
      detach();
      clearInterval(keep);
      clearTimeout(deadline);
      clearTimeout(disconnected);
      setInterrupted(false);
      if (videoId) {
        void rpc('rtc.close', { deviceId, id: videoId }).catch(() => {});
        videoId = '';
      }
      pc?.close();
      setVideoStream(undefined);
    };
    const fail = (error: unknown) => {
      if (cancelled) return;
      cancelled = true;
      if (protocol === 'nano-rtc' && !(error as any)?.code?.endsWith('VIDEO_BUSY')) {
        setFallback(true);
        close();
        return;
      }
      const limited = protocol === 'whep' && (error as any)?.code === 'kvmflow/linkr/WHEP_RATE_LIMITED';
      const recover = limited && !retriedLimit.current;
      setVideoError(limited
        ? recover ? t('Linkr 限制了视频连接频率，稍后自动重试。','Linkr rate limited video. Retrying shortly.')
          : t('Linkr 仍在限制视频连接频率。','Linkr is still rate limiting video.')
        : error instanceof Error ? error.message : String(error));
      report?.(deviceId, 'err');
      close();
      if (recover) {
        retriedLimit.current = true;
        recoverTimer = setTimeout(() => {
          setVideoError('');
          setVideoRetry(v=>v+1);
        },8000);
      }
    };
    let attach = () => {};
    deadline = setTimeout(() => fail(new Error(t('视频连接超时', 'Video connection timed out'))), 15000);
    void (async () => {
      const peer = pc = new RTCPeerConnection({ iceServers: [] });
      peer.ontrack = event => {
        if (cancelled) return;
        const stream = event.streams[0] ?? new MediaStream([event.track]);
        const show = () => {
          if (cancelled) return;
          clearTimeout(deadline);
          setVideoStream(stream);
          retriedLimit.current = false;
          report?.(deviceId, 'ok');
          setVideoError('');
        };
        if (event.track.muted) event.track.onunmute = show;
        else show();
        event.track.onended = () => fail(new Error(t('视频流已结束', 'Video stream ended')));
      };
      peer.onconnectionstatechange = () => {
        if (cancelled) return;
        if (protocol === 'whep' && peer.connectionState === 'disconnected') {
          // A short ICE interruption can recover without renegotiation. Don't
          // send input against the frozen frame or start polling in parallel.
          setInterrupted(true);
          disconnected ??= setTimeout(() => fail(new Error(t('视频连接已断开。', 'The video connection dropped.'))), 3000);
          return;
        }
        if (peer.connectionState === 'connected') {
          clearTimeout(disconnected);
          disconnected = undefined;
          setInterrupted(false);
          if (channel?.readyState === 'open') attach();
        } else if (['failed', 'closed', 'disconnected'].includes(peer.connectionState)) {
          fail(new Error(t('视频连接已断开。', 'The video connection dropped.')));
        }
      };
      if (protocol === 'janus') {
        const video = await rpc('rtc.open', { deviceId });
        if (cancelled) { await rpc('rtc.close', { deviceId, id: video.id }); return; }
        videoId = video.id;
        await peer.setRemoteDescription({ type: 'offer', sdp: video.offer });
        await peer.setLocalDescription(await peer.createAnswer());
        await waitForIce(peer);
        if (cancelled) return;
        await rpc('rtc.answer', { deviceId, id: videoId, sdp: peer.localDescription?.sdp });
        if (cancelled) return;
        keep = setInterval(() => {
          void rpc('rtc.keep', { deviceId, id: videoId }).catch(fail);
        }, 12000);
      } else {
        const transceiver = peer.addTransceiver('video', { direction: 'recvonly' });
        if (protocol === 'nano-rtc' && transceiver?.setCodecPreferences && typeof RTCRtpReceiver !== 'undefined') {
          const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs.filter(codec=>codec.mimeType.toLowerCase()==='video/h264');
          if (!codecs?.length) throw new Error('H.264 unavailable');
          transceiver.setCodecPreferences(codecs);
        }
        // No input channel for the read-only run monitor. Preserve WHEP
        // video on hosts/firmware which cannot negotiate data channels.
        if (wantsInput && !videoOnly && peer.createDataChannel) {
          try { channel = peer.createDataChannel('chat', {protocol:'binary', ordered:true}); }
          catch { /* video-only peer */ }
        }
        await peer.setLocalDescription(await peer.createOffer());
        await waitForIce(peer);
        if (cancelled) return;
        const value = await rpc('rtc.offer', { deviceId, offer: peer.localDescription?.sdp, input:!!channel },
          protocol === 'whep' ? offerRequest.signal : undefined);
        if (protocol === 'nano-rtc') {
          if (cancelled) { await rpc('rtc.close',{deviceId,id:value.id}); return; }
          videoId = value.id;
          keep = setInterval(()=>{ void rpc('rtc.keep',{deviceId,id:videoId}).catch(fail); },8000);
        }
        inputId = value.channel ?? '';
        if (cancelled) { detach(); return; }
        if (channel && inputId) {
          const data = channel;
          const id = inputId;
          data.onclose = data.onerror = lost;
          attach = () => {
            if (cancelled || !inputId || sender || peer.connectionState !== 'connected' || data.readyState !== 'open') return;
            clearTimeout(inputDeadline);
            inputKeep = setInterval(() => {
              void rpc('rtc.inputKeep', { deviceId, channel: id }).catch(lost);
            }, 240000);
            sender = linkrInput(rpc, deviceId, id, data, () => peer.connectionState === 'connected', lost,
              t('键鼠通道已中断，请核对画面。', 'Input channel interrupted. Check the screen.'));
            setInput(sender);
            setInputState('open');
            stableTimer = setTimeout(()=>{ recovered.current = false; },15000);
          };
          data.onopen = attach;
          inputDeadline = setTimeout(lost, 15000);
        } else if (wantsInput) {
          detach();
          setInputState('unavailable');
        }
        await peer.setRemoteDescription({ type: 'answer', sdp: value.answer });
        if (protocol === 'nano-rtc') {
          for (const candidate of value.candidates ?? []) {
            if (cancelled) return;
            await peer.addIceCandidate(candidate);
          }
        }
        attach();
      }
      if (cancelled || !interactive || !peer.getStats) return;
      let previous: { bytes:number; at:number } | undefined;
      let decoded = 0, lastFrame = Date.now();
      statsTimer = setInterval(async () => {
        const stats = await peer.getStats().catch(() => undefined);
        if (!stats || cancelled) return;
        const next: StreamStats = {};
        stats.forEach(entry => {
          if (entry.type === 'inbound-rtp' && entry.kind === 'video') {
            if (protocol === 'nano-rtc' && entry.framesDecoded > decoded) {
              decoded = entry.framesDecoded;
              lastFrame = Date.now();
            }
            next.codec = stats.get(entry.codecId)?.mimeType?.split('/')[1];
            if (previous && entry.timestamp > previous.at && entry.bytesReceived >= previous.bytes)
              next.kbps = Math.round(8 * (entry.bytesReceived - previous.bytes) / (entry.timestamp - previous.at));
            previous = {bytes:entry.bytesReceived,at:entry.timestamp};
          }
          if (entry.type === 'candidate-pair' && entry.nominated && Number.isFinite(entry.currentRoundTripTime))
            next.rtt = Math.round(1000 * entry.currentRoundTripTime);
        });
        if (protocol === 'nano-rtc' && Date.now()-lastFrame > (decoded ? 6500 : 15000)) {
          fail(new Error('H.264 stalled'));
          return;
        }
        setStreamStats(next);
      }, 3000);
    })().catch(error => {
      // Only drop the data channel on a negotiation incompatibility. A
      // throttled, offline or unauthorized peer must not get a second offer.
      const incompatible = ['NotSupportedError','InvalidAccessError','OperationError','RTCError'].includes(error?.name) ||
        (error?.code === 'kvmflow/linkr/WEB_REQUEST_FAILED' && /sdp|data.?channel|sctp|unsupported/i.test(error.message));
      if (!cancelled && channel && !videoOnly && incompatible) { setVideoOnly(true); return; }
      fail(error);
    });
    return () => { cancelled = true; close(); };
  }, [active, protocol, features.snapshotPolling, deviceId, rpc, t, report, videoRetry, videoOnly, interactive, borrowed]);

  const [frame, setFrame] = useState<{ width: number; height: number; bytes: number; mediaType: string; data: string; capturedAt: number }>();
  const [frameError, setFrameError] = useState('');
  const [frameIntervalMs, setIntervalMs] = useState(() => {
    try {
      const value = Number(window.localStorage.getItem('kvmflow.frameIntervalMs.' + deviceId) ?? window.localStorage.getItem('kvmflow.frameIntervalMs'));
      if ([500, 700, 1100, 2000].includes(value)) return value;
    } catch { /* optional preference */ }
    return 1100;
  });
  const backoff = useRef(0);
  const strikes = useRef(0);
  const request = useRef<AbortController>();
  const chooseFrameInterval = (ms: number) => {
    setIntervalMs(ms);
    backoff.current = strikes.current = 0;
    try { window.localStorage.setItem('kvmflow.frameIntervalMs.' + deviceId, String(ms)); } catch { /* optional preference */ }
  };
  const pendingInputs = useRef(0);
  const afterInput = useRef<() => void>();
  const capture = useCallback(async (width?: number, separate = false, poll = false) => {
    if (!deviceId || document.hidden || request.current || Date.now() < backoff.current) return;
    const controller = request.current = new AbortController();
    try {
      const value = await rpc('screen.snapshot', { deviceId, ...(width ? { previewWidth: width } : {}), ...(poll ? { polling:true } : {}) }, controller.signal);
      if (controller.signal.aborted || value.skipped || (poll && pendingInputs.current)) return;
      if (!separate) setFrame(value);
      setFrameError('');
      report?.(deviceId, 'ok');
      strikes.current = 0;
      return value;
    } catch (error: any) {
      if (controller.signal.aborted) return;
      setFrameError(error.message ?? String(error));
      report?.(deviceId, 'err');
      if (error.code?.includes('RATE_LIMITED')) {
        strikes.current = Math.min(3, strikes.current + 1);
        backoff.current = Date.now() + 1000 * 2 ** strikes.current;
      }
    } finally {
      if (request.current === controller) request.current = undefined;
    }
  }, [deviceId, rpc, report]);
  // Only Linkr can fall back to periodic stills.
  const polling = foreground && active && features.snapshotPolling && (!protocol || !!videoError);
  const beginInput = useCallback(() => {
    if (!polling) return;
    pendingInputs.current++;
    return () => {
      if (--pendingInputs.current === 0) afterInput.current?.();
    };
  }, [polling]);
  useEffect(() => {
    if (videoLive || !foreground) { setFrame(undefined); setFrameError(''); }
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const schedule = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(tick, ms);
    };
    const tick = () => {
      if (stopped || pendingInputs.current) return;
      if (!document.hidden) void capture(undefined, false, true);
      schedule(frameIntervalMs);
    };
    if (polling) {
      // Coalesce bursts and refresh on release instead of missing a whole
      // periodic interval. The host still enforces spacing and 429 backoff.
      afterInput.current = () => schedule(Math.max(60, backoff.current - Date.now()));
      tick();
    }
    return () => {
      stopped = true;
      clearTimeout(timer);
      afterInput.current = undefined;
      request.current?.abort();
      request.current = undefined;
    };
  }, [polling, videoLive, capture, frameIntervalMs, visible, foreground]);
  const chooseMode = (preview: 'snapshot' | 'video') => {
    if (!canChoose) return;
    if (preview === 'video' && preferred === 'video' && videoError) { retry(); return; }
    setPreferred(preview);
    setFrameError('');
    setVideoError('');
    void rpc('device.update', { id: deviceId, preview }).catch(() => {});
  };
  return {
    features, active, screenRef, videoRef, videoLive, videoFps, interrupted: sharedVideo?.interrupted ?? interrupted, videoError, retry: sharedVideo?.retry ?? retry, protocol, canChoose, chooseMode,
    nanoRtc, chooseNano, fallback,
    videoStream, mjpeg, sendLive: input?.send, inputState, videoRetry, streamStats,
    frame, frameError, capture, polling, frameIntervalMs, chooseFrameInterval, beginInput,
  };
}
