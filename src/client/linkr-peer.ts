import { linkrInput } from './linkr-input';

export type InputState = 'idle' | 'connecting' | 'recovering' | 'open' | 'unavailable' | 'closed';
type Rpc = (method: string, params: object, signal?: AbortSignal) => Promise<any>;
type Note = (zh:string, en:string, warning?:boolean) => void;

export function createLinkrChannel(peer: RTCPeerConnection) {
  return peer.createDataChannel('chat', {protocol:'binary', ordered:true});
}

/** Only keep-alives are retried. Never retry an input or its acknowledgement. */
export function linkrHeartbeat(rpc: Rpc, method:'rtc.keep'|'rtc.inputKeep', params:object,
  note:Note, expired?:()=>void) {
  const input=method==='rtc.inputKeep';
  const interval=input ? 240000 : 60000;
  const stop=new AbortController();
  let failures=0;
  let timer=setTimeout(tick,interval);
  async function tick() {
    try {
      await rpc(method,params,AbortSignal.any([stop.signal,AbortSignal.timeout(12000)]));
      if (stop.signal.aborted) return;
      if (failures) note(input?'键鼠保活恢复':'视频保活恢复',input?'Input heartbeat restored':'Video heartbeat restored');
      failures=0;
    } catch (error:any) {
      if (stop.signal.aborted) return;
      if (++failures===1) note(input?'键鼠保活未响应':'视频保活未响应',input?'Input heartbeat failed':'Video heartbeat failed',true);
      if (input && (failures>=3 || error?.code==='kvmflow/STALE_CHANNEL')) {
        expired?.();
        return;
      }
    }
    // A failed health POST does not prove that a receiving peer has failed.
    timer=setTimeout(tick,failures===1 ? 5000 : failures===2 ? 15000 : interval);
  }
  return () => { clearTimeout(timer); stop.abort(); };
}

/** The SCTP association negotiated by WHEP can open another chat channel.
 * Losing chat or its Host grant never closes the RTCPeerConnection. */
export function manageLinkrInput(
  peer: RTCPeerConnection, first: RTCDataChannel, deviceId: string, id: string, initial: string,
  rpc: Rpc, note: Note, interrupted: string,
  update: (status:InputState, sender?:ReturnType<typeof linkrInput>)=>void,
) {
  let data=first, channel=initial;
  let sender:ReturnType<typeof linkrInput> | undefined;
  let deadline:ReturnType<typeof setTimeout>, stable:ReturnType<typeof setTimeout>, retry:ReturnType<typeof setTimeout>;
  let heartbeat:(()=>void) | undefined;
  let disposed=false, watching=false, recovering=false, attempted=false;

  function stopSender(closeData:boolean) {
    watching=false;
    clearTimeout(deadline);
    clearTimeout(stable);
    heartbeat?.();
    sender?.close();
    sender=undefined;
    data.onopen=data.onclose=data.onerror=null;
    if (closeData && data.readyState!=='closed') data.close();
  }

  function lost(reason:'data'|'grant'|'send') {
    if (disposed || recovering) return;
    stopSender(reason!=='grant');
    note(reason==='data'?'键鼠数据通道中断':reason==='grant'?'键鼠授权过期或保活连续失败':'键鼠发送未确认',
      reason==='data'?'Input channel closed':reason==='grant'?'Input lease unavailable':'Input delivery unconfirmed',true);
    // Immediately invalidate the old grant. Only neutral releases may be sent.
    void rpc('rtc.release',{deviceId,channel}).catch(()=>{});
    if (attempted) { update('closed'); return; }
    attempted=true;
    update('recovering');
    retry=setTimeout(reconnect,1200);
  }

  function attach() {
    if (!watching || disposed || recovering || sender || peer.connectionState!=='connected' || data.readyState!=='open') return;
    clearTimeout(deadline);
    const current=data;
    const source=linkrInput(rpc,deviceId,channel,current,
      ()=>peer.connectionState==='connected',()=>{ if (sender===source) lost('send'); },interrupted);
    sender=source;
    heartbeat=linkrHeartbeat(rpc,'rtc.inputKeep',{deviceId,channel},note,()=>lost('grant'));
    if (attempted) note('键鼠已恢复，视频连接保持不变','Input restored on the existing video connection');
    update('open',sender);
    stable=setTimeout(()=>{attempted=false;},15000);
  }

  function watch() {
    watching=true;
    data.onclose=data.onerror=()=>lost('data');
    data.onopen=attach;
    deadline=setTimeout(()=>lost('data'),15000);
    attach();
  }

  async function reconnect() {
    if (disposed || recovering || sender) return;
    clearTimeout(retry);
    recovering=attempted=true;
    update('recovering');
    try {
      if (id) {
        const next=await rpc('rtc.rebind',{deviceId,id,channel},AbortSignal.timeout(10000));
        if (!next?.channel) throw new Error('Missing input grant');
        channel=next.channel;
      } else {
        await rpc('rtc.release',{deviceId,channel});
      }
      if (disposed) { void rpc('rtc.detach',{deviceId,channel}).catch(()=>{}); return; }
      if (data.readyState!=='open') data=createLinkrChannel(peer);
      recovering=false;
      watch();
    } catch {
      if (disposed) return;
      recovering=false;
      stopSender(true);
      note('键鼠恢复失败，保留视频','Input recovery failed. Keeping video',true);
      update('closed');
    }
  }

  watch();
  return {
    attach, reconnect,
    close() {
      if (disposed) return;
      disposed=true;
      clearTimeout(retry);
      stopSender(true);
      void rpc('rtc.detach',{deviceId,channel}).catch(()=>{});
    },
  };
}
