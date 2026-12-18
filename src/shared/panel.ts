/** The JSON surface used by the panel. Never include device credentials here. */
import type { HardwareDriver } from './hardware.js';
import type { ModelPreferences } from './models.js';
import type { DeviceControlState, RecordingOwnership } from './ownership.js';

export interface PanelDevice {
  id: string; name: string; driver: HardwareDriver; baseUrl: string;
  hasWebCredentials: boolean; hasToken: boolean; username?: string; fingerprint?: string;
  notes?: string; preview?: 'video'|'snapshot';
  viewMapping?: {left:number;top:number;right:number;bottom:number};
}
export interface PanelSettings extends ModelPreferences {
  aiAutoDecide:boolean; aiAutoRepair:boolean; aiDecideAfterSec:number;
}
export interface ActiveRecording extends RecordingOwnership {
  id:string; name:string; eventCount:number; stepCount:number; startedAt:number;
}
export interface RecordSummary extends RecordingOwnership {
  id:string; name:string; status:string; eventCount:number; stepCount:number; updatedAt:number;
}
export interface PanelDraft {
  phase: 'evidence'|'planning'|'validating'|'review'|'failed'|'ready';
  mode?: 'smart'|'sequence'|'standard'; automatic:boolean; workflowId?:string;
  total?:number; completed?:number; requests?:number; reused?:number; elapsedMs?:number;
  pending?:number; steps?:number; checks?:number; merged?:number; parameters?:number; branches?:string[];
  reason?:string;
  items?: Array<{stepId:string; index:number; status:'ready'|'pending'|'review'|'failed'|'running';
    reason?:string; target?:string; context?:string; expect?:string; area?:string; until?:string}>;
}

export interface DraftEndpoints {
  'record.preflight': {id:string; mode?:'smart'|'sequence'};
  'record.draftStatus': {id:string};
  'record.cancelDraft': {id:string};
  'record.supplement': {id:string;stepId:string;target?:string;context?:string;expect?:string;area?:string;until?:string};
}
export interface PanelState {
  devices:PanelDevice[]; defaultDeviceId?:string; settings?:PanelSettings;
  controls:Record<string,DeviceControlState>; activeRecording?:ActiveRecording;
  recordings:RecordSummary[]; drafts?:Record<string,PanelDraft>;
  workflows:Array<{id:string;name:string;error?:string;fixed?:boolean}>;
  nativePlanner?:boolean;
}
