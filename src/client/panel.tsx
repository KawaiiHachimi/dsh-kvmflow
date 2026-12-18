import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { FlowUi, Translate } from './flow/types';
import type { Dashboard, LogEntry, Page, PanelContext, RunPrefill } from './panel-context';
import { Btn, cn, statusTone, statusLabel, Notice, icon, Modal } from './ui';
import { LiveTab } from './live';
import { DevicesTab, SettingsTab } from './settings';
import { RecorderTab } from './recordings';
import { WorkflowsTab } from './workflows';
import { RunsTab } from './runs';
import { arranging } from './draft-ui';
import { rpc } from './rpc';
import CSS from './styles.css';

interface PanelHost { get?(key:'uiWorkspace'):{ startSession?: (workspace:unknown, options:object) => void } }
interface NoticeState {message:string; tone?:string; action?:{label:string;onClick:()=>void}; backend?:boolean; connection?:boolean}
function useHideTitleOnScroll(rootRef: RefObject<HTMLDivElement>, topRef: RefObject<HTMLDivElement>, ready: boolean) {
  useEffect(() => {
    const root = rootRef.current, top = topRef.current;
    if (!root || !top) return undefined;
    let hidden = false;
    const update = () => {
      const next = hidden ? root.scrollTop > 0 : root.scrollTop > 12;
      if (next === hidden) return;
      hidden = next;
      top.classList.toggle('kvmflow-title-hidden', hidden);
    };
    update();
    root.addEventListener('scroll', update, { passive: true });
    return () => root.removeEventListener('scroll', update);
  }, [ready]);
}
const tabs = [
  ['live','实时控制','Live','monitor'], ['recorder','录制库','Recordings','record'],
  ['workflows','工作流','Workflows','workflow'], ['runs','执行','Runs','play'],
] as const;

export function Panel({ ctx, flowUi, t, compact = false }: {ctx:PanelHost; flowUi:FlowUi; t:Translate; compact?:boolean}) {
  const [state, setState] = useState<Dashboard>();
  const [loadError, setLoadError] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  useHideTitleOnScroll(rootRef, topRef, state !== undefined);
  const [tab, navigate] = useState<Page>('live');
  const [editorDirty, setEditorDirty] = useState(false);
  const [destination, setDestination] = useState<Page>();
  const setTab = useCallback((page:Page) => {
    if (tab === 'workflows' && page !== tab && editorDirty) setDestination(page);
    else navigate(page);
  }, [tab, editorDirty]);
  useEffect(() => {
    if (!editorDirty) return;
    const protect = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', protect);
    return () => window.removeEventListener('beforeunload', protect);
  }, [editorDirty]);
  const [deviceId, setDeviceIdState] = useState(() => {
    try { return window.localStorage.getItem('kvmflow.deviceId') ?? ''; } catch { return ''; }
  });
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState<NoticeState>();
  const [workflowDraft,setWorkflowDraft] = useState<PanelContext['workflowDraft']>({id:''});
  const [runPrefill,setRunPrefill] = useState<RunPrefill>();
  const [recordDraft, setRecordDraft] = useState({ reviewId: '', name: '', description: '', stepName: '', stepDesc: '' });
  const [promptFallback, setPromptFallback] = useState('');
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [linkPreview, setLinkPreview] = useState(undefined);
  const [deviceHealth, setDeviceHealth] = useState({});
  // Stable container used to tell a retained Linkr preview that the DSH
  // panel itself is still on screen, even while another internal tab is
  // showing instead of the Live tab.
  const tabPanelRef = useRef<HTMLDivElement>(null);
  const reportDeviceHealth = useCallback((id: string, status: 'ok' | 'err') => {
    if (id === '') return;
    setDeviceHealth((current: Record<string, 'ok' | 'err'>) => (current[id] === status ? current : { ...current, [id]: status }));
    // A reconnected device invalidates its connection errors: drop them automatically.
    if (status === 'ok') setNotice((current) => (current?.connection === true && (current.tone === 'err' || current.tone === 'warn') ? undefined : current));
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
  const firstLoad = useRef(true);
  const refreshEpoch = useRef(0);
  const selected = useRef(deviceId);
  selected.current = deviceId;
  const refresh = useCallback(async () => {
    const epoch = ++refreshEpoch.current;
    try {
      const next = await rpc('state');
      if (epoch !== refreshEpoch.current) return;
      setLoadError('');
      setNotice((current) => (current?.backend === true ? undefined : current));
      if (firstLoad.current && !next.devices.length) navigate('devices');
      firstLoad.current = false;
      setState(next);
      if (!next.devices.some(device => device.id === selected.current)) setDeviceId(next.defaultDeviceId ?? '');
    } catch (error: any) {
      if (epoch !== refreshEpoch.current) return;
      // Keep the reason visible: the first `state` call decides whether the
      // whole panel can render at all, and the polling retry below heals a
      // transient failure without the user reloading the page.
      setLoadError(error?.message ?? String(error));
      setNotice({ message: error?.message ?? String(error), tone: 'err', backend: true });
    }
  }, [setDeviceId]);
  const smartBusy = !!state?.activeRun || Object.values(state?.drafts ?? {}).some(arranging) ||
    (state?.smartSession && ['running', 'blocked', 'human'].includes(state.smartSession.status)) ||
    state?.cuaSession?.status === 'running';
  // Do not overlap background polls. Manual refreshes supersede stale replies.
  useEffect(() => {
    let disposed = false;
    let timer:ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (!document.hidden) await refresh();
      if (!disposed) timer = setTimeout(poll, smartBusy ? 1000 : 4000);
    };
    const resume = () => { if (!document.hidden) void refresh(); };
    void poll();
    document.addEventListener('visibilitychange', resume);
    return () => { disposed = true; clearTimeout(timer); document.removeEventListener('visibilitychange',resume); };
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
    if (!state?.workflows.some(entry => entry.id === run.workflowId && !entry.error)) {
      notify(t('原工作流已删除或无法读取，无法再次执行。','The original workflow is missing or invalid. Cannot rerun it.'),'warn');
      return;
    }
    const fromRecord = Object.fromEntries(Object.entries(run.inputs ?? {})
      .filter(([, spec]: [string, any]) => spec && spec.secret !== true && spec.value !== undefined && spec.value !== null && spec.value !== '')
      .map(([name, spec]: [string, any]) => [name, spec.value]));
    setRunPrefill({
      token: Date.now(),
      workflowId: run.workflowId,
      targetWorkflowId: run.workflowId,
      inputs: fromRecord,
      ...(run.startNode ? { startNode: run.startNode } : {}),
      ...(run.route ? { expected: run.route.expected } : {}),
    });
    setTab('workflows');
  }, [runRpc, t, state?.workflows, notify, setTab]);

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
  if (!state) return <div className="kvmflow-root"><style>{CSS}</style>
    {loadError ? <div className="kvmflow-card" role="alert">
      <strong>{t('无法连接 KVMFlow 后端','Cannot reach KVMFlow')}</strong>
      <p>{loadError}</p><Btn icon="refresh" onClick={refresh}>{t('立即重试','Retry now')}</Btn>
    </div> : <div role="status">{t('正在加载 KVMFlow…','Loading KVMFlow…')}</div>}
  </div>;
  const shared:PanelContext = {
    flowUi, state, setState, tab, setTab, deviceId, deviceHealth, setDeviceId, busy, setBusy, notify, log, logs, setLogs,
    refresh, rpc, runRpc, t, workflowDraft, setWorkflowDraft, recordDraft, setRecordDraft, handPrompt, probe,
    reportDeviceHealth, compact, runPrefill, setRunPrefill, requestRerun, setEditorDirty,
  };
  const device = state.devices.find(entry => entry.id === deviceId);
  const health = deviceHealth[deviceId];
  const healthLabel = !device ? t('未选择设备','No device selected') : health === 'ok' ? t('已连接','Connected') :
    health === 'err' ? t('无法连接','Disconnected') : t('正在检查连接','Checking connection');
  const run = state.activeRun;
  const recording = state.activeRecording;
  const retainLive = tab === 'live' || device?.driver === 'linkr';
  const utility = tab === 'devices' || tab === 'settings';
  const selectedTab = tabs.findIndex(([id]) => id === tab);
  return <div ref={rootRef} className={cn('kvmflow-root',compact && 'compact')}>
    <style>{CSS}</style><style>{flowUi.CSS}</style>
    <div ref={topRef} className="kvmflow-top">
      <header className="kvmflow-head">
      <div className="kvmflow-title-row">
        <h1 className="kvmflow-title">KVMFlow</h1>
        {run && <button type="button" className={cn('kvmflow-pill kvmflow-pill-btn',statusTone(run.status),run.awaiting && 'attention')}
          onClick={()=>setTab('runs')} title={t('查看执行','Open run')}>
          {run.awaiting?.hot?.ai === 'pending' ? t('AI 热修复中','AI repairing') : run.awaiting ? t('等待处理','Needs you') : statusLabel(t,run.status)} · {run.workflowName}
        </button>}
        {recording && <button type="button" className="kvmflow-pill kvmflow-pill-btn warn" onClick={()=>{
          if (recording.deviceId) setDeviceId(recording.deviceId);
          setTab('live');
        }}><span className="kvmflow-dot err kvmflow-rec-dot" />{recording.origin==='kvm-cua' ? t('后台录制中','CUA recording') :
          recording.mode==='ai' ? t('AI 录制中','AI recording') : t('录制中','Recording')} · {recording.name}</button>}
      </div>
      <div className="kvmflow-head-right">
        <span className="kvmflow-device-wrap">
          <span className={cn('kvmflow-dot', health==='ok' ? 'on' : health==='err' ? 'err' : '')} title={healthLabel} role="img" aria-label={healthLabel}/>
          <select className="kvmflow-select kvmflow-device-select" value={deviceId} aria-label={t('选择设备','Select device')}
            title={device ? `${device.name} — ${device.baseUrl}` : ''} onChange={event=>setDeviceId(event.currentTarget.value)}>
            <option value="">{t('选择 KVM 设备…','Select a KVM device…')}</option>
            {state.devices.map(entry=><option key={entry.id} value={entry.id}>{entry.name} — {entry.baseUrl}</option>)}
          </select>
        </span>
        {([['devices','tune',t('管理设备','Manage devices')],['settings','gear',t('设置','Settings')]] as const).map(([id,glyph,label])=>
          <button key={id} className="kvmflow-icon-btn" type="button" aria-label={label} title={label} aria-pressed={tab===id}
            onClick={()=>setTab(tab===id?'live':id)}>{icon(glyph)}</button>)}
        <button type="button" className="kvmflow-icon-btn" disabled={!!busy} title={t('刷新设备状态与工作流','Refresh devices and workflows')}
          aria-label={t('刷新','Refresh')} onClick={()=>void refresh()}>{icon('refresh')}</button>
      </div>
      </header>
      <nav className="kvmflow-tabs" role="tablist" aria-label="KVMFlow" onKeyDown={event=>{
        const keys = ['ArrowRight','ArrowLeft','Home','End'];
        if (!keys.includes(event.key)) return;
        event.preventDefault();
        const n=tabs.length;
        const index=event.key==='Home'?0:event.key==='End'?n-1:(Math.max(0,selectedTab)+(event.key==='ArrowRight'?1:-1)+n)%n;
        setTab(tabs[index][0]);
        event.currentTarget.querySelectorAll('button')[index]?.focus();
      }}>
        {tabs.map(([id,zh,en,glyph],index)=><button key={id} type="button" role="tab" id={`kvmflow-tab-${id}`}
          tabIndex={Math.max(0,selectedTab)===index?0:-1} aria-selected={tab===id} aria-controls="kvmflow-tabpanel"
          className={cn('kvmflow-tab',tab===id && 'active')} onClick={()=>setTab(id)}>{icon(glyph)}<span>{t(zh,en)}</span></button>)}
      </nav>
    </div>
    {busy && <div className="kvmflow-busy" role="status"><span className="kvmflow-spinner"/>{busy}</div>}
    <Notice {...notice} dismissLabel={t('关闭提示','Dismiss notice')} onClose={()=>setNotice(undefined)}/>
    {promptFallback && <div className="kvmflow-card">
      <div className="kvmflow-card-title">{t('复制这段提示词给 AI','Copy this prompt to the agent')}
        <Btn small icon="down" onClick={()=>setPromptFallback('')}>{t('收起','Hide')}</Btn>
      </div>
      <textarea className="kvmflow-textarea compact" readOnly value={promptFallback} onFocus={event=>event.currentTarget.select()}/>
    </div>}
    <div role={utility?'region':'tabpanel'} id="kvmflow-tabpanel" ref={tabPanelRef}
      aria-labelledby={utility?undefined:`kvmflow-tab-${tab}`} aria-label={utility ? tab==='devices'?t('管理设备','Manage devices'):t('设置','Settings') : undefined}>
      {retainLive && <div key="live-pane" hidden={tab!=='live'} style={{display:tab==='live'?undefined:'none'}}>
        <LiveTab {...shared} key={deviceId} activeTab={tab==='live'} panelRef={tabPanelRef} setLinkPreview={setLinkPreview}/>
      </div>}
      {tab==='devices' && <DevicesTab {...shared}/>}
      {tab==='recorder' && <RecorderTab {...shared}/>}
      {tab==='workflows' && <WorkflowsTab {...shared}/>}
      {tab==='runs' && <RunsTab {...shared} linkPreview={linkPreview}/>}
      {tab==='settings' && <SettingsTab {...shared}/>}
    </div>
    <Modal open={!!destination} title={t('有未保存的修改','Unsaved changes')} onClose={()=>setDestination(undefined)}
      footer={<><Btn onClick={()=>setDestination(undefined)}>{t('继续编辑','Keep editing')}</Btn>
        <Btn kind="danger" onClick={()=>{setEditorDirty(false);navigate(destination!);setDestination(undefined);}}>{t('放弃并离开','Discard and leave')}</Btn></>}>
      {t('离开将放弃未保存的画布或 YAML 修改。','Leaving discards unsaved canvas or YAML edits.')}
    </Modal>
  </div>;
}
