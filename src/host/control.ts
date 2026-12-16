import { StoreError } from './store.js';

type Owner = 'recording' | 'run' | 'test' | 'panel' | 'agent' | 'native' | 'display';

/** Claim synchronously, before the first asynchronous device operation. */
export class DeviceControl {
  private readonly owners = new Map<string, { kind: Owner; count: number; paused?: () => boolean; onManual?: () => void }>();

  acquire(id: string, kind: Owner, paused?: () => boolean, onManual?: () => void): () => void {
    const owner = this.owners.get(id);
    if (owner && !(owner.kind === kind && (kind === 'panel' || kind === 'agent'))) {
      throw new StoreError('DEVICE_BUSY', `Device is in use by ${owner.kind}. Finish it before starting ${kind}.`);
    }
    const claim = owner ?? { kind, count: 0, paused, onManual };
    claim.count++;
    this.owners.set(id, claim);
    return () => {
      if (--claim.count === 0) this.owners.delete(id);
    };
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
