import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

type Send = (events:unknown[], label:string, quiet:boolean) => Promise<void>;

// Manual preview only. Relative reports use movement in device-independent
// pixels. Never convert them through the frame or store a guessed target point.
export function useRelativeMouse(area:RefObject<HTMLElement>, enabled:boolean, send:Send) {
  const [captured,setCaptured] = useState(false);
  const state = useRef({active:false, buttons:0, dx:0, dy:0, frame:0, busy:false});
  const sender = useRef(send);
  useLayoutEffect(()=>{sender.current=send;},[send]);

  function takeMoves() {
    const s=state.current;
    cancelAnimationFrame(s.frame);
    s.frame=0;
    const moves:unknown[]=[];
    // USB relative reports carry signed 8-bit movement. Coalesce by sum,
    // never by replacing a delta with the last one.
    while (s.dx || s.dy) {
      const x=Math.max(-127,Math.min(127,s.dx)), y=Math.max(-127,Math.min(127,s.dy));
      moves.push(['mouse_rel',s.buttons,x,y,0,0]);
      s.dx-=x; s.dy-=y;
    }
    return moves;
  }

  function schedule() {
    const s=state.current;
    if (!s.active || s.busy || s.frame || !(s.dx || s.dy)) return;
    s.frame=requestAnimationFrame(async()=>{
      s.busy=true;
      try { await sender.current(takeMoves(),'relative move',true); }
      finally { s.busy=false; schedule(); }
    });
  }

  function report(buttons:number, y=0, x=0) {
    const s=state.current;
    if (!s.active) return;
    const events=takeMoves();
    s.buttons=buttons;
    events.push(['mouse_rel',buttons,0,0,y,x]);
    void sender.current(events,'mouse_rel '+buttons+(x || y ? ' wheel '+y+','+x : ''),false);
  }

  function stop() {
    const s=state.current;
    if (!s.active) return;
    s.dx=s.dy=0;
    cancelAnimationFrame(s.frame);
    s.frame=0;
    if (s.buttons) report(0);
    s.active=false;
    setCaptured(false);
    if (area.current && document.pointerLockElement===area.current) document.exitPointerLock();
  }

  useLayoutEffect(()=>{
    if (!enabled) return;
    const element=area.current;
    const lockChanged=()=>{
      if (document.pointerLockElement!==element) stop();
      else if (!state.current.active) document.exitPointerLock();
    };
    const outside=(e:MouseEvent)=>{
      if (!element?.contains(e.target as Node) && state.current.buttons) report(0);
    };
    document.addEventListener('pointerlockchange',lockChanged);
    window.addEventListener('blur',stop);
    window.addEventListener('mouseup',outside,true);
    return ()=>{
      document.removeEventListener('pointerlockchange',lockChanged);
      window.removeEventListener('blur',stop);
      window.removeEventListener('mouseup',outside,true);
      stop();
    };
  },[enabled,area]);

  return {
    captured, stop,
    down(event:MouseEvent) {
      const s=state.current;
      if (!enabled) return;
      if (!s.active) {
        s.active=true;
        setCaptured(true);
        // If the host denies pointer lock, limit capture to the focused area.
        try { area.current?.requestPointerLock?.()?.catch(()=>{}); } catch { /* focused area */ }
        return;
      }
      report(s.buttons | (event.button===2 ? 2 : event.button===1 ? 4 : 1));
    },
    up(event:MouseEvent) {
      const s=state.current;
      const mask=s.buttons & ~(event.button===2 ? 2 : event.button===1 ? 4 : 1);
      if (s.buttons!==mask) report(mask);
    },
    move(event:MouseEvent) {
      const s=state.current;
      if (!s.active || !enabled) return;
      // Keep the queue bounded even if a device is much slower than the mouse.
      const sum=(old:number,delta:number)=>Math.max(-1270,Math.min(1270,old+Math.round(delta || 0)));
      s.dx=sum(s.dx,event.movementX);
      s.dy=sum(s.dy,event.movementY);
      schedule();
    },
    leave() { if (document.pointerLockElement!==area.current) stop(); },
    wheel(y:number,x:number) { report(state.current.buttons,y,x); },
  };
}
