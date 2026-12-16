type Rpc = (method: string, params: object) => Promise<any>;
type Batch = { events: unknown[]; start: number; epoch: number; mask?: number; done?: Promise<void> };

// Only intermediate positions are replaceable. A button edge, a key or a
// wheel event is a barrier, even when the Host is slower than the pointer.
function dragMask(events: unknown[]) {
  const e = events[0];
  return events.length === 1 && Array.isArray(e) && e[0] === 'mouse_abs' && e[1] > 0 && !e[4] && !e[5]
    ? e[1] as number : undefined;
}

export function linkrInput(rpc: Rpc, deviceId: string, channel: string, data: RTCDataChannel,
  connected: () => boolean, lost: () => void, interruptedMessage: string) {
  const scope = { deviceId, channel };
  let epoch = 0, closed = false, dirty = false;
  let queue = Promise.resolve();
  let pending: Batch | undefined;

  function check(batch: Batch) {
    if (closed || batch.epoch !== epoch) return false;
    if (!connected() || data.readyState !== 'open' || data.bufferedAmount > 32768 ||
        performance.now() - batch.start > 1500) throw new Error(interruptedMessage);
    return true;
  }

  async function transmit(batch: Batch) {
    if (pending === batch) pending = undefined;
    if (batch.mask !== undefined && performance.now() - batch.start > 1500) return;
    if (!check(batch)) return;
    const grant = await rpc('rtc.input', { ...scope, events: batch.events });
    dirty = true;
    for (const packet of grant.packets) {
      if (!check(batch)) return;
      if (packet.delay !== undefined) await new Promise(resolve => setTimeout(resolve, packet.delay));
      else data.send(new Uint8Array(packet.data));
    }
    if (!check(batch)) return;
    await rpc('rtc.sent', { ...scope, ticket: grant.ticket });
  }

  function send(events: unknown[]) {
    const mask = dragMask(events);
    if (mask !== undefined && pending?.mask === mask) {
      pending.events = events;
      pending.start = performance.now();
      return pending.done!;
    }
    const batch: Batch = { events, start: performance.now(), epoch, mask };
    pending = mask === undefined ? undefined : batch;
    batch.done = queue.then(() => transmit(batch));
    // An ownership denial happens before any packet is granted. A transient
    // conflict with a run/recorder must not permanently disable the channel.
    queue = batch.done.catch(error => {
      if (!closed && error?.code !== 'kvmflow/DEVICE_BUSY') lost();
    });
    return batch.done;
  }

  return {
    send,
    suspend() {
      epoch++;
      pending = undefined;
      // Serialize release after any outstanding grant. Old batches cannot
      // wake up on return, even if the tab was hidden for just one frame.
      queue = queue.then(async () => {
        if (!closed && dirty) {
          await rpc('rtc.release', scope);
          dirty = false;
        }
      }).catch(lost);
    },
    close() { closed = true; pending = undefined; },
  };
}
