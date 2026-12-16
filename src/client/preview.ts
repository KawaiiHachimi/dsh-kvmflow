import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { linkrInput } from './linkr-input';
import { createLinkrChannel, linkrHeartbeat, manageLinkrInput, type InputState } from './linkr-peer';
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
  log?: (kind:'info'|'warn',message:string)=>void;
  // The read-only run monitor can borrow an existing Linkr video track.
  sharedVideo?: { stream?: MediaStream; interrupted: boolean; error: string; retry: () => void };
}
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
function useVisible(container: React.RefObject<HTMLElement>, deviceId: string, grace: boolean) {
  const [visible, setVisible] = useState(false);
  const [retained,setRetained] = useState(false);
  useEffect(() => {
    const element = container.current;
    if (!deviceId || !element) return;
    let intersecting = typeof IntersectionObserver === 'undefined';
    let timer:ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      const shown=intersecting && !document.hidden;
      setVisible(shown);
      if (shown || !grace) {
        clearTimeout(timer);
        timer=undefined;
        setRetained(shown && grace);
      } else timer ??= setTimeout(()=>setRetained(false),5000);
    };
    const observer = intersecting ? undefined : new IntersectionObserver(entries => {
      intersecting = entries.some(entry => entry.isIntersecting);
      update();
    });
    observer?.observe(element);
    document.addEventListener('visibilitychange', update);
    update();
    return () => {
      clearTimeout(timer);
      observer?.disconnect();
      document.removeEventListener('visibilitychange', update);
    };
  }, [container, deviceId, grace]);
  return {visible,retained:grace && retained};
}

/** Live screen and run supervision use the same transport policy and cleanup. */
export function useDevicePreview(
  device: PreviewDevice | undefined, live: boolean, rpc: Rpc, t: Translate,
  report?: (id: string, health: 'ok' | 'err') => void,
  { interactive = false, foreground = true, evidence = false, panelRef, sharedVideo, log }: PreviewOptions = {},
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
  const {visible,retained} = useVisible(retain && panelRef ? panelRef : screenRef, deviceId, live && protocol==='whep' && !sharedVideo);
  const active = live && (visible || retained) && !!deviceId && (foreground || retain);
  const inputActive = active && foreground && visible;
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
  const inputRetry = useRef<()=>void>();
  const logRef = useRef(log);
  logRef.current=log;
  const note = useCallback((zh:string,en:string,warning=false)=>{
    logRef.current?.(warning?'warn':'info','Linkr · '+t(zh,en));
  },[t]);
  const wasActive=useRef(false);
  useEffect(()=>{
    if (wasActive.current && !active && live && protocol==='whep')
      note('面板隐藏超过 5 秒，已释放视频','Panel hidden for 5 seconds. Video released');
    wasActive.current=active && !borrowed && protocol==='whep';
  },[active,borrowed,live,protocol,note]);
  const retriedLimit = useRef(false);
  const retry = useCallback(() => {
    retriedLimit.current = false;
    setFallback(false); setVideoError(''); setVideoOnly(false); setVideoRetry(v => v + 1);
  }, []);
  const chooseNano = (mode: string) => {
    if (!nanoRtc || !['mjpeg','h264'].includes(mode)) return;
    try { window.localStorage.setItem('kvmflow.nanoVideo.' + deviceId, mode); } catch { /* optional */ }
    setNanoMode(mode);
    retry();
  };
  useLayoutEffect(() => {
    if (!inputActive) input?.suspend();
  }, [inputActive, input]);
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
      retriedLimit.current = false;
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
    let receivedVideo=false;
    let videoId = '';
    let channel: RTCDataChannel | undefined;
    let inputManager: ReturnType<typeof manageLinkrInput> | undefined;
    let stopVideoKeep: (()=>void) | undefined;
    let recoverTimer: ReturnType<typeof setTimeout> | undefined;
    const wantsInput = interactive && protocol === 'whep';
    setInputState(wantsInput ? videoOnly ? 'unavailable' : 'connecting' : 'idle');
    let statsTimer: ReturnType<typeof setInterval> | undefined;
    let keep: ReturnType<typeof setInterval> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let disconnected: ReturnType<typeof setTimeout> | undefined;
    const close = () => {
      offerRequest.abort();
      clearInterval(statsTimer);
      clearTimeout(recoverTimer);
      setStreamStats({});
      stopVideoKeep?.();
      inputRetry.current=undefined;
      inputManager?.close();
      if (!inputManager && channel && channel.readyState!=='closed') channel.close();
      setInput(undefined);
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
    const fail = (error: unknown, reason?:[string,string]) => {
      if (cancelled) return;
      cancelled = true;
      if (protocol === 'nano-rtc' && !(error as any)?.code?.endsWith('VIDEO_BUSY')) {
        setFallback(true);
        close();
        return;
      }
      const limited = protocol === 'whep' && (error as any)?.code === 'kvmflow/linkr/WHEP_RATE_LIMITED';
      const recover = limited && !retriedLimit.current;
      if (protocol==='whep') {
        if (limited) note('视频协商被限流，暂用截图轮询','Video rate limited. Falling back to snapshots',true);
        else if (reason) note(...reason,true);
        else note('视频协商失败，暂用截图轮询','Video negotiation failed. Falling back to snapshots',true);
      }
      setVideoError(limited
        ? recover ? t('Linkr 限制了视频连接频率，稍后自动重试。','Linkr rate limited video. Retrying shortly.')
          : t('Linkr 仍在限制视频连接频率。','Linkr is still rate limiting video.')
        : error instanceof Error ? error.message : String(error));
      report?.(deviceId, 'err');
      close();
      if (recover) {
        retriedLimit.current = true;
        recoverTimer = setTimeout(() => {
          note('限流后自动重试视频','Retrying video after rate limiting');
          setVideoError('');
          setVideoRetry(v=>v+1);
        },8000);
      }
    };

    deadline = setTimeout(() => fail(new Error(t('视频连接超时', 'Video connection timed out')),['视频连接超时','Video connection timed out']), 15000);
    void (async () => {
      const peer = pc = new RTCPeerConnection({ iceServers: [] });
      peer.ontrack = event => {
        if (cancelled) return;
        const stream = event.streams[0] ?? new MediaStream([event.track]);
        const show = () => {
          if (cancelled) return;
          clearTimeout(deadline);
          if (protocol==='whep' && !receivedVideo) note('视频连接已建立','Video connected');
          receivedVideo=true;
          setVideoStream(stream);
          retriedLimit.current = false;
          report?.(deviceId, 'ok');
          setVideoError('');
        };
        if (event.track.muted) event.track.onunmute = show;
        else show();
        event.track.onended = () => fail(new Error(t('视频流已结束', 'Video stream ended')),['视频轨道已结束','Video track ended']);
      };
      peer.onconnectionstatechange = () => {
        if (cancelled) return;
        if (protocol === 'whep' && peer.connectionState === 'disconnected') {
          // A short ICE interruption can recover without renegotiation. Don't
          // send input against the frozen frame or start polling in parallel.
          if (!disconnected) note('网络连接中断，等待 WebRTC 恢复','WebRTC interrupted. Waiting for recovery',true);
          setInterrupted(true);
          disconnected ??= setTimeout(() => fail(new Error(t('视频连接已断开。', 'The video connection dropped.')),['视频断开超过 3 秒','Video disconnected for over 3 seconds']), 3000);
          return;
        }
        if (peer.connectionState === 'connected') {
          if (disconnected) note('WebRTC 已恢复，未重建视频','WebRTC resumed without reconnecting');
          clearTimeout(disconnected);
          disconnected = undefined;
          setInterrupted(false);
          inputManager?.attach();
        } else if (['failed', 'closed', 'disconnected'].includes(peer.connectionState)) {
          fail(new Error(t('视频连接已断开。', 'The video connection dropped.')),['WebRTC 连接失败或关闭','WebRTC connection failed or closed']);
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
          try { channel = createLinkrChannel(peer); }
          catch { /* video-only peer */ }
        }
        await peer.setLocalDescription(await peer.createOffer());
        await waitForIce(peer);
        if (cancelled) return;
        const value = await rpc('rtc.offer', { deviceId, offer: peer.localDescription?.sdp, input:!!channel },
          protocol === 'whep' ? offerRequest.signal : undefined);
        if (cancelled) {
          if (value.channel) void rpc('rtc.detach',{deviceId,channel:value.channel}).catch(()=>{});
          if (value.id) void rpc('rtc.close',{deviceId,id:value.id}).catch(()=>{});
          return;
        }
        videoId = value.id ?? '';
        if (protocol === 'nano-rtc') {
          keep = setInterval(()=>{ void rpc('rtc.keep',{deviceId,id:videoId}).catch(fail); },8000);
        } else if (videoId) {
          stopVideoKeep=linkrHeartbeat(rpc,'rtc.keep',{deviceId,id:videoId},note);
        }
        if (channel && value.channel) {
          inputManager=manageLinkrInput(peer,channel,deviceId,videoId,value.channel,rpc,note,
            t('键鼠通道已中断，请核对画面。', 'Input channel interrupted. Check the screen.'),
            (state,sender)=>{ if (!cancelled) { setInputState(state); setInput(sender); } });
          inputRetry.current=inputManager.reconnect;
        } else if (wantsInput) {
          channel?.close();
          setInputState('unavailable');
        }
        await peer.setRemoteDescription({ type: 'answer', sdp: value.answer });
        if (protocol === 'nano-rtc') {
          for (const candidate of value.candidates ?? []) {
            if (cancelled) return;
            await peer.addIceCandidate(candidate);
          }
        }
        inputManager?.attach();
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
      if (!cancelled && channel && !videoOnly && incompatible) {
        note('键鼠协商不兼容，重新协商纯视频','Input negotiation incompatible. Retrying video only',true);
        setVideoOnly(true);
        return;
      }
      fail(error);
    });
    return () => { cancelled = true; close(); };
  }, [active, protocol, features.snapshotPolling, deviceId, rpc, t, report, videoRetry, videoOnly, interactive, borrowed, note]);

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
  const polling = visible && foreground && active && features.snapshotPolling && (!protocol || !!videoError);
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
    videoStream, mjpeg, sendLive: input?.send, inputState, retryInput:inputRetry.current, inputActive, videoRetry, streamStats,
    frame, frameError, capture, polling, frameIntervalMs, chooseFrameInterval, beginInput,
  };
}
