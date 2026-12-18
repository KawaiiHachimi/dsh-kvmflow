/** Control and recording ownership vocabulary shared by the Host state and the panel. */

/**
 * Only the background KVM CUA sets an origin. Human and AI smart recordings
 * keep their existing mode values with no origin, so stored data stays
 * compatible while callers can still tell the three owners apart.
 */
export type RecordingOrigin = 'kvm-cua';

export type RecordingOwner = 'manual' | 'smart' | 'kvm-cua';

/** The single active source of control for a device. */
export type ControlSource = 'idle' | RecordingOwner | 'run' | 'test' | 'live' | 'display';

export interface DeviceControlState {
  source: ControlSource;
  deviceId?: string;
  recordingId?: string;
  /** Whether panel/direct input is admitted right now (manual, smart takeover, paused run help). */
  humanInput: boolean;
}

export interface RecordingOwnership {
  origin?: RecordingOrigin;
  mode?: 'manual' | 'ai';
  id?: string;
  deviceId?: string;
}

/**
 * Background CUA recordings deliberately keep mode:'manual' for compatibility.
 * Origin is the authoritative discriminator; never infer ownership from mode alone.
 */
export function recordingOwnerOf(recording: RecordingOwnership | undefined): RecordingOwner | undefined {
  if (recording === undefined) return undefined;
  if (recording.origin === 'kvm-cua') return 'kvm-cua';
  return recording.mode === 'ai' ? 'smart' : 'manual';
}

export function isCuaRecording(recording: RecordingOwnership | undefined): boolean {
  return recording?.origin === 'kvm-cua';
}
