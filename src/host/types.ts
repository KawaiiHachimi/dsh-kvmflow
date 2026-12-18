import type { PanelState } from '../shared/panel.js';
import type { ObservationStats } from './observation.js';
import type { ModelPreferences } from '../shared/models.js';
import type { DeviceControlState, RecordingOrigin } from '../shared/ownership.js';
/** Shared KVMFlow Host vocabulary. */
import type { LinkrEvent } from './linkr.js';
import type { ViewMapping } from './view.js';

export type { LinkrEvent };
export type { ViewMapping };
export type { DeviceControlState, RecordingOrigin };

export interface DeviceRecord {
  id: string;
  name: string;
  driver: import('../shared/hardware.js').HardwareDriver;
  /** Optional SHA-256 pin for a trusted device certificate. */
  fingerprint?: string;
  baseUrl: string;
  token: string;
  /**
   * Web account for GLKVM or NanoKVM Pro, or for Linkr live video.
   */
  username?: string;
  /** Web-console password. Never exposed to the panel or model. */
  password?: string;
  /** Preferred preview: `video` needs web credentials, `snapshot` polls JPEG. */
  preview?: 'video' | 'snapshot';
  notes?: string;
  /**
   * The target's screen inside the captured frame when the frame is letterboxed
   * or pillarboxed, measured from arriving frames. Absent means the frame is the
   * target's screen.
   */
  viewMapping?: ViewMapping;
  createdAt: number;
  updatedAt: number;
}

export type PublicDevice = Omit<DeviceRecord, 'token' | 'password'> & {
  hasToken: boolean;
  /** Whether a web account is configured, i.e. real-time video is possible. */
  hasWebCredentials: boolean;
};

export interface RecordingEventRecord {
  /** Named intent on the first event; a CUA suggestion still needs review. */
  clickTarget?: { target: string; context?: string; navigation?: boolean };
  seq: number;
  at: number;
  event: LinkrEvent;
  /** Which side produced the input while a smart recording was active. */
  source?: 'ai' | 'human';
  before?: string;
  after?: string;
}

/** Whitelisted authoring hints only. Never a replayable action or a predicted result. */
export interface RecordingSemantic {
  /** Version of the whitelisted hint schema. Readers ignore unknown versions. */
  version: 1;
  action: 'click' | 'press_key' | 'type_text' | 'scroll' | 'drag' | 'move';
  kind: 'demonstration' | 'exploration' | 'correction';
  intent?: string;
  target?: string;
  context?: string;
  navigation?: boolean;
}

export interface RecordingStepRecord {
  id: string;
  name: string;
  description?: string;
  startSeq: number;
  endSeq: number;
  /** Which side moved the target during this step. */
  source?: 'ai' | 'human';
  before?: string;
  after?: string;
  /** An observation from the following stable screen, separate from the predicted effect. */
  observed?: { text: string; shot: string };
  semantic?: RecordingSemantic;
  createdAt: number;
}

export type RecordingMode = 'manual' | 'ai';

export type TakeoverMode = 'demo' | 'temporary' | 'private';

export type SmartRecordingStatus = 'running' | 'blocked' | 'human' | 'completed' | 'failed' | 'stopped';

export interface RecordingAiLogEntry {
  at: number;
  kind: 'start' | 'note' | 'step' | 'blocked' | 'guidance' | 'takeover' | 'handback' | 'done' | 'failed' | 'stopped' | 'workflow';
  text: string;
  workflowId?: string;
}

/** AI smart-recording context persisted alongside the recording for workflow generation. */
export interface RecordingAiContext {
  routeHint?: string;
  goal: string;
  expected?: string;
  status: SmartRecordingStatus;
  verification?: { at: number; condition: string; reason: string; shot: string };
  log: RecordingAiLogEntry[];
  workflowId?: string;
  outcome?: string;
}

export interface RecordingRecord {
  /** Background CUA is not a SmartRecording session. Older recordings omit this. */
  origin?: RecordingOrigin;
  draft?: import('./orchestration.js').DraftProgress;
  observation?: ObservationStats;
  reviewRequired?: boolean;
  review?: { ids: string[]; at: number };
  id: string;
  name: string;
  description?: string;
  deviceId?: string;
  status: 'recording' | 'stopped';
  mode?: RecordingMode;
  ai?: RecordingAiContext;
  createdAt: number;
  updatedAt: number;
  events: RecordingEventRecord[];
  steps: RecordingStepRecord[];
  /** Display labels edited on a reviewed key-step range. Evidence is separate. */
  stepAnnotations?: Record<string, { name?: string; description?: string }>;
  startShot?: string;
  error?: string;
}

export interface SmartSessionLogEntry {
  id: string;
  at: number;
  kind: 'start' | 'note' | 'step' | 'blocked' | 'guidance' | 'takeover' | 'handback' | 'done' | 'failed' | 'stopped' | 'workflow';
  text: string;
  workflowId?: string;
}

/** Snapshot of the active or latest AI smart-recording session for the panel. */
export type PanelPhase = 'observe' | 'plan' | 'locate' | 'confirm' | 'send' | 'wait' | 'verify' | 'recover';
export interface SmartSessionView {
  panelPhase?: PanelPhase;
  recovery?: string;
  waitingForAgent?: boolean;
  observation?: ObservationStats;
  routeHint?: string;
  id: string;
  recordingId: string;
  recordingName: string;
  deviceId: string;
  goal: string;
  expected: string;
  status: SmartRecordingStatus;
  createdAt: number;
  updatedAt: number;
  note?: string;
  blockedReason?: string;
  log: SmartSessionLogEntry[];
  workflowId?: string;
  pendingGuidance: number;
  humanEvents?: number;
  takeoverMode?: TakeoverMode;
  controlEpoch?: number;
  error?: string;
}

export type WorkflowAction =
  | { type: 'key'; key: string; holdMs?: number; repeat?: number; intervalMs?: number }
  | { type: 'shortcut'; keys: string[]; holdMs?: number }
  | { type: 'text'; text: string; submit?: boolean; chunkSize?: number }
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; count?: number }
  | { type: 'move'; x: number; y: number }
  | { type: 'scroll'; x?: number; y?: number; wheelY: number; wheelX?: number }
  | { type: 'delay'; ms: number }
  | { type: 'sequence'; events: LinkrEvent[] };

export type VerifyMode = 'change' | 'image' | 'vision' | 'none';

export interface VerifySpec {
  mode?: VerifyMode;
  prompt?: string;
  /** Reference image path relative to the workflow asset directory. */
  image?: string;
  settleMs?: number;
  timeoutSec?: number;
  pollMs?: number;
  /** For `change`: require a changed hash (default true). */
  changed?: boolean;
  /** For `image`: allow this many bytes of difference to still count as similar (default 0 = exact hash). */
  maxByteDelta?: number;
}

export interface FailurePolicy {
  strategy: 'pause' | 'retry' | 'continue' | 'abort';
  retries?: number;
  message?: string;
}

export interface WorkflowStep {
  id: string;
  name: string;
  description?: string;
  precondition?: VerifySpec;
  action: WorkflowAction;
  verify?: VerifySpec;
  onFailure?: FailurePolicy;
}

export interface BiosPrelude {
  hotkey?: string;
  intervalMs?: number;
  timeoutSec?: number;
  requireConfirm?: boolean;
  settleSec?: number;
}

export interface WorkflowRecord {
  version: 1;
  id: string;
  name: string;
  description?: string;
  deviceId?: string;
  sourceRecording?: string;
  createdAt: number;
  updatedAt: number;
  bios?: BiosPrelude;
  variables?: Record<string, unknown>;
  steps: WorkflowStep[];
}

export interface WorkflowSummary {
  fixed?: boolean;
  id: string;
  name: string;
  description?: string;
  deviceId?: string;
  /** Node count, kept under the v1 name for older clients. */
  stepCount: number;
  version?: 2;
  branchCount?: number;
  issueCount?: number;
  upgradedFrom?: 1;
  hasBios: boolean;
  updatedAt: number;
  path: string;
  error?: string;
}

export type RunStatus =
  | 'starting'
  | 'armed'
  | 'running'
  | 'paused'
  | 'succeeded'
  | 'failed'
  | 'aborted';

export type RunStepStatus =
  | 'pending'
  | 'precheck'
  | 'acting'
  | 'verifying'
  | 'passed'
  | 'failed'
  | 'skipped'
  | 'paused';

export interface RunStepState {
  index: number;
  /** Node id in a graph run; step id in a legacy run. */
  id: string;
  name: string;
  /** Node type; absent in runs recorded before schema v2. */
  type?: string;
  status: RunStepStatus;
  /** Times the node was entered (graph runs) or attempted (legacy runs). */
  attempts: number;
  /** Port taken on the latest visit. */
  port?: string;
  /** Short summary of the latest output, for the run panel. */
  output?: unknown;
  startedAt?: number;
  endedAt?: number;
  before?: string;
  after?: string;
  verify?: {
    mode: VerifyMode;
    passed: boolean;
    reason: string;
    output?: string;
  };
  error?: string;
}

export interface RunLogEntry {
  at: number;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface HotCheckpoint {
  ai?: 'available' | 'pending';
  guided?: boolean;
  id: string;
  mode: 'before' | 'verify' | 'edge';
  port?: string;
  candidates: Array<{ id: string; name: string; repairDigest?: string }>;
}

export interface RunAwaiting {
  hot?: HotCheckpoint;
  workflowId?: string;
  analysis?: 'scheduled' | 'analyzing' | 'ready' | 'none' | 'failed';
  analysisMessage?: string;
  analysisAt?: number;
  operatorOnly?: boolean;
  evidence?: string;
  kind: 'bios_confirm' | 'failure' | 'no_signal' | 'human' | 'paused' | 'unrouted';
  message: string;
  stepIndex?: number;
  /** Node the run is stopped at. */
  nodeId?: string;
  actions: string[];
  /** Nodes in the actual graph that is awaiting an operator, including a nested workflow. */
  jumpTargets?: Array<{ id: string; name: string }>;
  /** For `route`: connected ports the operator may send the run through. */
  routes?: string[];
  /** For `choose`: the options of a human node. */
  options?: Array<{ name: string; label?: string }>;
}

/** One entry of a graph run's node-visit trace. */
export interface RunTraceEntry {
  seq: number;
  at: number;
  durationMs: number;
  /** Workflow the node belongs to; differs from the run's workflow inside a subflow. */
  workflowId: string;
  depth: number;
  nodeId: string;
  nodeType: string;
  status: 'ok' | 'failed' | 'routed' | 'retried';
  port?: string;
  target?: string;
  reason?: string;
  before?: string;
  after?: string;
  output?: unknown;
}

export interface RunBiosState {
  hotkey: string;
  intervalMs: number;
  timeoutSec: number;
  requireConfirm: boolean;
  armedAt: number;
  baseline?: string;
  detectedAt?: number;
}

export interface RunRecord {
  /** Panel opt-in for this instance only. Never inherited by reruns. */
  autoHot?: boolean;
  /** A continued debug run is never evidence of a complete strict trial. */
  hotChanges?: Array<{
    at: number; from: string; to: string; nodeId: string; entry: string;
    changedNodes?: string[];
    reviewedRepair?: boolean; automatic?: boolean; mode: HotCheckpoint['mode']; digest: string; previousDigest?: string; evidence?: string;
  }>;
  pauseRequested?: boolean;
  /** Digest of the editable root at launch, for detecting stale repair requests. */
  sourceDigest?: string;
  disposition?: 'noop' | 'uncertain';
  observation?: ObservationStats;
  route?: {
    digest: string;
    expected: string;
    fixed: boolean;
    verification?: { passed: boolean; shot: string; reason: string; at: number };
  };
  id: string;
  workflowId: string;
  workflowName: string;
  deviceId: string;
  status: RunStatus;
  phase: string;
  reason?: string;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  endedAt?: number;
  currentStepIndex: number;
  steps: RunStepState[];
  log: RunLogEntry[];
  awaiting?: RunAwaiting;
  bios?: RunBiosState;
  /** Schema version of the workflow this run executes. */
  schema?: 2;
  /** Node the run started from when it was not the document's default start. */
  startNode?: string;
  currentNodeId?: string;
  /** Node-visit trace of a graph run, newest last, capped. */
  trace?: RunTraceEntry[];
  /** Variables after the latest node. Secret inputs never appear here. */
  vars?: Record<string, unknown>;
  /** Input names and whether each was provided; values stay in memory. */
  inputs?: Record<string, { provided: boolean; secret: boolean; value?: unknown }>;
  visits?: number;
  visionCalls?: number;
  outputs?: Record<string, unknown>;
  /** New repairs are separate drafts. Legacy in-place entries have no candidateId. */
  repairs?: Array<{ at: number; workflowId?: string; nodeId?: string; summary: string; ops: unknown; candidateId?: string; changes?: import('./flow/repair.js').RepairChange[] }>;
}

export interface RunSummary {
  id: string;
  workflowId: string;
  workflowName: string;
  deviceId: string;
  status: RunStatus;
  phase: string;
  reason?: string;
  createdAt: number;
  updatedAt: number;
  currentStepIndex: number;
  totalSteps: number;
}

/** Panel-wide preferences stored in settings.json. */
export interface FlowSettings extends ModelPreferences {
  /** When a run waits for a human and nobody answers in time, let the vision model pick the next step. */
  aiAutoDecide: boolean;
  /** When a run pauses, let the model patch the workflow so the next run does not hit the same problem. */
  aiAutoRepair: boolean;
  /** Seconds of silence before the AI decides. */
  aiDecideAfterSec: number;
  /** Preserve the preference of older installations when unrelated settings are saved. */
  nodeStyle?: 'border' | 'tint';
}

export const DEFAULT_SETTINGS: FlowSettings = { aiAutoDecide: false, aiAutoRepair: true, aiDecideAfterSec: 10 };

export interface RecordingSummary {
  id: string;
  name: string;
  status: string;
  eventCount: number;
  stepCount: number;
  updatedAt: number;
  mode?: RecordingMode;
  aiStatus?: SmartRecordingStatus;
  origin?: RecordingOrigin;
}

export interface ServerState extends PanelState {
  dataDir: string;
  devices: PublicDevice[];
  defaultDeviceId?: string;
  recordings: RecordingSummary[];
  activeRecording?: { id: string; deviceId?: string; name: string; eventCount: number; stepCount: number; startedAt: number; mode?: RecordingMode; aiStatus?: SmartRecordingStatus; origin?: RecordingOrigin };
  /** Current owner per busy device; devices without a claim are idle. */
  controls: Record<string, DeviceControlState>;
  smartSession?: SmartSessionView;
  workflows: WorkflowSummary[];
  activeRun?: RunRecord;
  recentRuns: RunSummary[];
  biosArmed?: boolean;
  settings?: FlowSettings;
}
