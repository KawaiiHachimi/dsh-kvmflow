/** Shared contract. Legacy event tuples stay in target coordinate space for replay compatibility. */
import type { LinkrEvent, LinkrSnapshot } from './linkr.js';
import { hardwareFeatures, type VideoSetting } from '../shared/hardware.js';
import type { DeviceRecord } from './types.js';

export class UncertainInput extends Error {
  constructor(message = 'Input delivery is uncertain. Check the target screen before starting again.', readonly before?: string, readonly after?: string) {
    super(message);
  }
}

export interface KvmClient {
  snapshot(signal?: AbortSignal, previewWidth?: number): Promise<LinkrSnapshot>;
  /** A disposable preview poll. Never used for evidence or manual screenshots. */
  pollPreview?(): Promise<LinkrSnapshot | undefined>;
  /** A read-only preview subscription. The client owns its one device stream. */
  subscribeJpeg?(onFrame: (frame: LinkrSnapshot) => void, onError: (error: Error) => void): () => void;
  control(events: LinkrEvent[], beforeSend?: () => void): Promise<void>;
  probe(): Promise<unknown>;
  capabilities?(): Promise<KvmCapabilities>;
  readText?(signal?: AbortSignal): Promise<string>;
  openVideo?(): Promise<{ id: string; offer: string }>;
  offerVideo?(offer: string): Promise<{ id: string; answer: string; candidates: RTCIceCandidateInit[] }>;
  setVideo?(key: string, value: string): Promise<void>;
  setMouseMode?(absolute: boolean): Promise<void>;
  answerVideo?(id: string, sdp: string): Promise<void>;
  keepVideo?(id: string): void;
  closeVideo?(id: string): void;
  dispose?(): void;
}

export interface KvmCapabilities {
  model: string;
  firmware: string;
  imageVersion?: string;
  hidMode?: string;
  captureEnabled?: boolean;
  videoSettings?: VideoSetting[];
  absolute: boolean;
  mouseModes?: boolean;
  keyboard: boolean;
  mouse: boolean;
  source?: string;
  fps?: number;
  h264: boolean;
  h265: boolean;
  ocr?: string;
  preview: boolean;
}

export type ClientFor = (device: DeviceRecord) => KvmClient;

export function deviceFeatures(device: DeviceRecord) {
  return hardwareFeatures(device.driver, !!device.username?.trim() && !!device.password);
}

export async function deviceCapabilities(device: DeviceRecord, client: KvmClient) {
  const features = deviceFeatures(device);
  const status = await client.capabilities?.();
  return {
    deviceId: device.id, driver: device.driver,
    capabilities: { ...features, ...status, snapshotWidths: status?.preview ? features.snapshotWidths : [] },
  };
}

export function secureOrigin(input: unknown): string {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (raw) {
    try {
      const url = new URL(raw.includes('://') ? raw : 'https://' + raw);
      if (url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) return url.origin;
    } catch { /* report a generic validation error, never echo credentials */ }
  }
  throw new Error('This KVM requires an HTTPS origin without a path or credentials.');
}

export function normalizeFingerprint(value: unknown): string | undefined {
  if (!value) return undefined;
  const hex = String(value).replace(/[:\s]/g, '').toUpperCase();
  if (!/^[A-F0-9]{64}$/.test(hex)) throw new Error('Invalid SHA-256 certificate fingerprint');
  return hex.match(/../g)!.join(':');
}
