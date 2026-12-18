import type { Dispatch, SetStateAction } from 'react';
import type { FlowUi, Translate } from './flow/types';
import type { PanelState } from '../shared/panel';
import type { rpc } from './rpc';

export type Page = 'live'|'recorder'|'workflows'|'runs'|'devices'|'settings';
type Setter<T> = Dispatch<SetStateAction<T>>;
export type Health = 'ok'|'err';
export interface LogEntry { at:number; kind:'info'|'err'|'warn'; message:string }
export interface RunPrefill {
  token:number; workflowId:string; targetWorkflowId:string; inputs:Record<string,unknown>;
  expected?:string; startNode?:string;
}
// Keep legacy nested telemetry opaque until ported; page actions and ownership
// share the public RPC contract, not the Host device record or its credentials.
export interface Dashboard extends PanelState {
  smartSession?:any; cuaSession?:any; activeRun?:any; recentRuns:any[];
}
export interface PanelContext {
  state:Dashboard; setState:Setter<Dashboard>; flowUi:FlowUi; t:Translate; rpc:typeof rpc;
  tab:Page; setTab:(page:Page)=>void; compact:boolean;
  deviceId:string; setDeviceId:(id:string)=>void; deviceHealth:Record<string,Health>;
  probe:(id:string)=>Promise<void>; reportDeviceHealth:(id:string,status:Health)=>void;
  busy:string; setBusy:Setter<string>; refresh:()=>Promise<void>;
  log:(kind:LogEntry['kind'],message:string)=>void; logs:LogEntry[]; setLogs:Setter<LogEntry[]>;
  notify:(message:string,tone?:string,action?:{label:string;onClick:()=>void},meta?:{connection?:boolean})=>void;
  runRpc:(label:string,method:string,params?:object,meta?:{connection?:boolean})=>Promise<any>;
  workflowDraft:{id:string;hotChoice?:{id:string;pause:string}};
  setWorkflowDraft:Setter<PanelContext['workflowDraft']>;
  recordDraft:{reviewId:string;name:string;description:string;stepName:string;stepDesc:string};
  setRecordDraft:Setter<PanelContext['recordDraft']>;
  setEditorDirty:(dirty:boolean)=>void;
  handPrompt:(prompt:string,ok:string,error:string)=>Promise<void>;
  runPrefill?:RunPrefill; setRunPrefill:Setter<RunPrefill|undefined>;
  requestRerun:(summary:{id:string})=>Promise<void>;
}
