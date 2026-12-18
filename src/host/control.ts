import { StoreError } from './store.js';
import type { ControlSource } from '../shared/ownership.js';

type Owner = 'recording' | 'run' | 'test' | 'panel' | 'agent' | 'native' | 'display';

export interface ControlClaimSnapshot {
  deviceId: string;
  kind: Owner;
  paused: boolean;
  /** Recording origin/mode hint captured when the claim was acquired. */
  source?: ControlSource;
}

/** Claim synchronously, before the first asynchronous device operation. */
export class DeviceControl {
  private readonly owners = new Map<string, { kind: Owner; count: number; paused?: () => boolean; onManual?: () => void; source?: ControlSource }>();

  acquire(id: string, kind: Owner, paused?: () => boolean, onManual?: () => void, source?: ControlSource): () => void {
    const owner = this.owners.get(id);
    if (owner && !(owner.kind === kind && (kind === 'panel' || kind === 'agent'))) {
      throw new StoreError('DEVICE_BUSY', `Device is in use by ${owner.kind}. Finish it before starting ${kind}.`);
    }
    const claim = owner ?? { kind, count: 0, paused, onManual, source };
    claim.count++;
    this.owners.set(id, claim);
    return () => {
      if (--claim.count === 0) this.owners.delete(id);
    };
  }

  /** Read-only view for state reporting; paused() is a predicate without side effects. */
  snapshot(): ControlClaimSnapshot[] {
    return [...this.owners].map(([deviceId, owner]) => ({
      deviceId,
      kind: owner.kind,
      paused: owner.paused?.() === true,
      ...(owner.source === undefined ? {} : { source: owner.source }),
    }));
  }

  /** During a workflow pause the operator can still resolve a dialog manually. */
  manualPause(id: string): (() => boolean) | undefined {
    const owner = this.owners.get(id);
    if (!owner?.paused?.()) return undefined;
    owner.onManual?.();
    return () => this.owners.get(id) === owner && owner.paused();
  }

  assertIdle(id: string): void {
    if (this.owners.has(id)) throw new StoreError('DEVICE_BUSY', 'Cannot change the connection while this device is in use.');
  }
}
