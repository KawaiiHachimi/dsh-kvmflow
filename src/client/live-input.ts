import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { clamp01, frameToTargetPoint } from './mapping';
import { useRelativeMouse } from './relative-mouse';
import type { LiveContext } from './live-context';

/**
 * Turn pointer and keyboard events on the KVM screen into ordered HID reports.
 * Nothing here decides whether input is allowed; locked handlers are emptied by
 * the caller and every send is guarded again by `send`.
 */
export interface LiveInputOptions {
  deviceId: string;
  screenRef: RefObject<HTMLDivElement>;
  rpc: LiveContext['rpc'];
  send: (events: any[], label: string, quiet?: boolean) => Promise<boolean | void>;
  /** Whether the Linkr DataChannel carries keyboard and pointer input. */
  liveInput: boolean;
  relative: boolean;
  videoLocked: boolean;
  videoLive: boolean;
  pointerLocked: boolean;
  keyboardLocked: boolean;
  inputLocked: boolean;
  activeTab: boolean;
  previewActive: boolean;
  followMouse: boolean;
  setFollowMouse: (value: boolean) => void;
  isNano: boolean;
  dragIntervalMs: number;
  notify: LiveContext['notify'];
  mapping: any;
  /** Changes whenever a takeover, handoff or device switch should drop held keys. */
  resetKey: string;
}

export function useLiveInput(options: LiveInputOptions): any {
  const {
    deviceId, screenRef, rpc, send, liveInput, relative, videoLocked, videoLive,
    pointerLocked, keyboardLocked, inputLocked, activeTab, previewActive, followMouse, setFollowMouse,
    isNano, dragIntervalMs, notify, mapping, resetKey,
  } = options;
  const [pressed, setPressed] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setPressed({});
  }, [resetKey]);
  const relativeMouse = useRelativeMouse(screenRef, relative && !pointerLocked && activeTab && previewActive,
    async (...args) => { await send(...args); });

  // Measure the rendered image, never the padded/bordered wrapper, and then
  // convert the image point into the target's absolute HID space.
  const point = (event: any, useMapping = true): { x: number; y: number } => {
    const stage = event.currentTarget as any;
    const image = stage !== null && typeof stage.querySelector === 'function' ? stage.querySelector('img, video') : null;
    const rect = (image ?? stage).getBoundingClientRect();
    const frameX = clamp01((event.clientX - rect.left) / Math.max(1, rect.width));
    const frameY = clamp01((event.clientY - rect.top) / Math.max(1, rect.height));
    return frameToTargetPoint(useMapping ? mapping : undefined, frameX, frameY);
  };

  // A button pressed in the screen and released outside it would otherwise
  // stay pressed on the target, which looks like a stuck drag.
  const heldButton = useRef(0);
  const lastPoint = useRef({ x: 0.5, y: 0.5 });
  const dragAt = useRef(0);
  // Retain only the newest hover while a USB report is in flight.
  // Button down/up, scroll, recording and playback never use this path.
  const hover = useRef<{ busy: boolean; pending: boolean; timer: ReturnType<typeof setTimeout> | undefined }>({
    busy: false, pending: false, timer: undefined,
  });
  const cancelHover = (): void => {
    hover.current.pending = false;
    clearTimeout(hover.current.timer);
    hover.current.timer = undefined;
  };
  useEffect(() => cancelHover, [deviceId, followMouse, videoLocked, videoLive, pointerLocked, activeTab]);
  const scheduleHover = (): void => {
    const state = hover.current;
    if (state.busy || state.timer || !state.pending) return;
    state.timer = setTimeout(async () => {
      state.timer = undefined;
      if (!state.pending || heldButton.current) return;
      state.pending = false;
      state.busy = true;
      const { x, y } = lastPoint.current;
      try {
        await rpc('screen.control', { deviceId, events: [['mouse_abs', 0, x, y, 0, 0]], previewMove: true });
      } catch (error: any) {
        cancelHover();
        setFollowMouse(false);
        notify(error.message ?? String(error), 'err');
      } finally {
        state.busy = false;
        scheduleHover();
      }
    }, 16);
  };
  // Native listeners outlive one render, so they reach the current closure
  // through this ref instead of capturing a stale one.
  const releaseHeldRef = useRef((): void => {});
  const releaseHeld = (): void => {
    if (heldButton.current === 0) return;
    const button = heldButton.current;
    heldButton.current = 0;
    const { x, y } = lastPoint.current;
    void send([['mouse_abs', 0, x, y, 0, 0]], `release ${button} on leave`);
  };
  releaseHeldRef.current = releaseHeld;

  const onMouseDown = (event: any): void => {
    cancelHover();
    if (pointerLocked) { if (!keyboardLocked) screenRef.current?.focus(); return; }
    event.preventDefault();
    screenRef.current?.focus();
    if (relative) { relativeMouse.down(event); return; }
    const { x, y } = point(event);
    const button = event.button === 2 ? 2 : event.button === 1 ? 4 : 1;
    heldButton.current = button;
    lastPoint.current = { x, y };
    // Let the first move through immediately so a drag starts crisply;
    // later moves then coalesce to the device's request budget.
    dragAt.current = Date.now() - 200;
    void send([['mouse_abs', 0, x, y, 0, 0], ['mouse_abs', button, x, y, 0, 0]], `mouse down ${button} @ ${x.toFixed(3)},${y.toFixed(3)}`);
  };
  const onMouseUp = (event: any): void => {
    if (relative) { relativeMouse.up(event); return; }
    if (inputLocked || !heldButton.current) return;
    event.preventDefault();
    const { x, y } = point(event);
    heldButton.current = 0;
    lastPoint.current = { x, y };
    void send([['mouse_abs', 0, x, y, 0, 0]], `mouse up @ ${x.toFixed(3)},${y.toFixed(3)}`);
  };
  const onMouseMove = (event: any): void => {
    if (relative) { relativeMouse.move(event.nativeEvent); return; }
    const { x, y } = point(event);
    lastPoint.current = { x, y };
    // A drag has to reach the target while the button is held. The
    // selected driver determines the interval between drag updates.
    if (isNano && followMouse && videoLive && !videoLocked && !pointerLocked && !heldButton.current && !event.buttons) {
      hover.current.pending = true;
      scheduleHover();
    }
    if (!pointerLocked && heldButton.current !== 0) {
      const now = Date.now();
      if (now - dragAt.current >= (liveInput ? 24 : dragIntervalMs)) {
        dragAt.current = now;
        void send([['mouse_abs', heldButton.current, x, y, 0, 0]], 'drag', true);
      }
    }
  };
  const onMouseLeave = (): void => {
    relativeMouse.leave();
    cancelHover();
    releaseHeld();
  };
  // Linkr wheel steps are -20..20, where one detent is one step. Browsers
  // report pixels (100 per detent), lines, or pages, and a precision
  // trackpad reports fractions, so deltas accumulate until they reach a
  // whole step instead of being rounded away.
  const wheelAccum = useRef({ x: 0, y: 0 });
  const clampStep = (value: number): number => (Number.isFinite(value) ? Math.max(-20, Math.min(20, value)) : 0);
  const wheelDelta = (event: any): { steps: number; stepsX: number } => {
    // A browser reports positive deltaY when the user scrolls down, and
    // Linkr's positive wheelY also scrolls the target down, so the sign
    // carries through unchanged. (Verified on hardware: wheelY +3 advanced
    // an alphabetical list forward.)
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
    wheelAccum.current.y = clampStep(wheelAccum.current.y + (event.deltaY * unit) / 100);
    wheelAccum.current.x = clampStep(wheelAccum.current.x + (event.deltaX * unit) / 100);
    const steps = Math.trunc(wheelAccum.current.y);
    const stepsX = Math.trunc(wheelAccum.current.x);
    wheelAccum.current.y -= steps;
    wheelAccum.current.x -= stepsX;
    return { steps, stepsX };
  };
  // React installs `wheel` passively at its root, so preventDefault() in a
  // synthetic handler is ignored and the page scrolls. Attach the wheel
  // listener directly with passive:false; the ref keeps the closure fresh
  // without re-registering on every frame.
  const wheelHandler = useRef((_event: any): void => {});
  const wheel = (event: any): void => {
    cancelHover();
    // The page must not scroll while the pointer is over the target; the
    // gesture belongs to the remote machine.
    event.preventDefault();
    event.stopPropagation();
    if (!deviceId || pointerLocked) return;
    const { steps, stepsX: rawStepsX } = wheelDelta(event);
    const stepsX = isNano ? 0 : rawStepsX;
    if (steps === 0 && stepsX === 0) return;
    if (relative) { relativeMouse.wheel(steps, stepsX); return; }
    const { x, y } = point(event);
    void send([['mouse_abs', 0, x, y, steps, stepsX]], `wheel ${steps}${stepsX === 0 ? '' : `,${stepsX}`}`);
  };
  wheelHandler.current = wheel;
  useEffect(() => {
    const element = screenRef.current;
    if (element === null || element === undefined) return undefined;
    const listener = (event: any): void => wheelHandler.current(event);
    element.addEventListener('wheel', listener, { passive: false });
    // A press released outside the screen never reaches the element, so the
    // target would keep the button down. Window-level pointerup covers it,
    // and pointerleave covers dragging off the edge.
    const onPointerUp = (event: any): void => {
      if (heldButton.current === 0) return;
      if (typeof element.contains === 'function' && event.target !== null && element.contains(event.target)) return;
      releaseHeldRef.current();
    };
    const onPointerLeave = (): void => { releaseHeldRef.current(); };
    window.addEventListener('pointerup', onPointerUp, true);
    element.addEventListener('pointerleave', onPointerLeave);
    return () => {
      element.removeEventListener('wheel', listener);
      window.removeEventListener('pointerup', onPointerUp, true);
      element.removeEventListener('pointerleave', onPointerLeave);
    };
  }, [deviceId]);

  const onKeyDown = (event: any): void => {
    if (relative && event.code === 'Escape') { relativeMouse.stop(); return; }
    if (keyboardLocked) return;
    // Tab must move focus back out of the capture surface; forwarding it
    // would trap keyboard users inside the screen.
    if (event.key === 'Tab') return;
    if (event.repeat) { event.preventDefault(); return; }
    event.preventDefault();
    event.stopPropagation();
    setPressed(current => ({ ...current, [event.code]: true }));
    void send([['keyboard', event.code, true]], `key down ${event.code}`);
  };
  const onKeyUp = (event: any): void => {
    if (relative && event.code === 'Escape') return;
    if (keyboardLocked && !pressed[event.code]) return;
    if (event.key === 'Tab') return;
    event.preventDefault();
    event.stopPropagation();
    setPressed(current => {
      const next = { ...current };
      delete next[event.code];
      return next;
    });
    void send([['keyboard', event.code, false]], `key up ${event.code}`);
  };
  const releasePressed = (): void => {
    const codes = Object.keys(pressed);
    setPressed({});
    if (codes.length > 0) {
      void send(codes.map(code => ['keyboard', code, false]), `release ${codes.join(',')}`);
    }
  };
  const shortcut = (keys: string[]): void => {
    if (keyboardLocked) return;
    const events: any[] = keys.map(key => ['keyboard', key, true]);
    events.push(['delay', 80]);
    for (const key of [...keys].reverse()) events.push(['keyboard', key, false]);
    void send(events, `shortcut ${keys.join('+')}`);
  };
  const sendTextValue = async (raw: string): Promise<boolean> => {
    if (keyboardLocked || raw === '') return false;
    const events: any[] = [];
    for (let index = 0; index < raw.length; index += 120) events.push(['text', raw.slice(index, index + 120)]);
    return (await send(events, `text ${Math.min(raw.length, 60)}${raw.length > 60 ? '…' : ''}`)) === true;
  };

  return {
    relativeMouse,
    onMouseDown, onMouseUp, onMouseMove, onMouseLeave,
    onKeyDown, onKeyUp, releasePressed,
    shortcut, sendTextValue,
  };
}
