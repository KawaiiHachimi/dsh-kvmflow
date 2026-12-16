import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {buildSync} from 'esbuild';
import {JSDOM} from 'jsdom';
import React, {act} from 'react';
import {createRoot} from 'react-dom/client';
import {handleRpc} from '../dist/host/rpc.js';
import {DeviceControl} from '../dist/host/control.js';
import {LiveInput} from '../dist/host/live-input.js';
import {LinkrWebSession} from '../dist/host/session.js';

test('Linkr heartbeat belongs to the WHEP peer and an input rebind revokes the previous grant',async t=>{
  const device={id:'sim',driver:'linkr',username:'fixture',password:'fixture'};
  const session=new LinkrWebSession('https://example.invalid','fixture','fixture');
  const health=[],releases=[];
  const liveInput=new LiveInput(new DeviceControl(),()=>({control:async events=>releases.push(events)}));
  t.after(()=>liveInput.forget());
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    const path=new URL(url).pathname;
    if(path==='/api/account/login') return Response.json({code:0,data:{token:'fixture'}});
    if(path==='/api/rtc/whep') return Response.json({code:0,data:{answer:'m=application 9 UDP/DTLS/SCTP webrtc-datachannel',stream_id:'73'}});
    assert.equal(path,'/api/rtc/health');
    assert.equal(init.method,'POST');
    assert.equal(init.headers.Authorization,'Bearer fixture');
    health.push(JSON.parse(init.body));
    return Response.json({code:0});
  });
  const rpc=(method,args)=>handleRpc({liveInput,store:{getDevice:()=>device},sessionFor:()=>session},method,{deviceId:device.id,...args});
  const {value:{id,channel}}=await rpc('rtc.offer',{offer:'mock',input:true});
  assert.notEqual(id,'73');
  assert.ok((await rpc('rtc.keep',{id})).ok);
  assert.equal((await rpc('rtc.keep',{id:'73'})).ok,false);
  assert.equal((await rpc('rtc.rebind',{id,channel:'unrelated'})).ok,false);
  const grant=liveInput.begin(channel,device.id,[['mouse_rel',1,0,0,0,0]]);
  liveInput.ack(channel,device.id,grant.ticket);
  const rebound=await rpc('rtc.rebind',{id,channel});
  assert.ok(rebound.ok);
  assert.deepEqual(releases,[[['mouse_rel',0,0,0,0,0]]]);
  assert.throws(()=>liveInput.keep(channel,device.id),{code:'STALE_CHANNEL'});
  assert.equal((await rpc('rtc.rebind',{id,channel})).ok,false);
  liveInput.keep(rebound.value.channel,device.id);
  const readOnly=session.openVideo('81');
  assert.equal((await rpc('rtc.rebind',{id:readOnly,channel:rebound.value.channel})).ok,false);
  await rpc('rtc.close',{id});
  assert.equal((await rpc('rtc.keep',{id})).ok,false);
  assert.throws(()=>liveInput.keep(rebound.value.channel,device.id),{code:'STALE_CHANNEL'});
  assert.deepEqual(health,[{stream_id:73}]);
});

test('Linkr video keep handles absent IDs, overlapping requests, expiry and close during a POST',async t=>{
  t.mock.timers.enable({apis:['Date'],now:0});
  const session=new LinkrWebSession('https://example.invalid','fixture','fixture');
  let calls=0;
  session.request=async(path,{signal})=>{
    calls++;
    await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  };
  const old=session.openVideo();
  await session.keepVideo(old);
  assert.equal(calls,0);
  t.mock.timers.tick(180001);
  await assert.rejects(session.keepVideo(old),{code:'STALE_VIDEO'});
  const id=session.openVideo('14');
  const posts=Promise.allSettled([session.keepVideo(id),session.keepVideo(id)]);
  assert.equal(calls,1);
  session.closeVideo(id);
  assert.ok((await posts).every(r=>r.status==='rejected' && r.reason.name==='AbortError'));
});

// Exercise the actual React hook, with a virtual clock and no device or network.
const compiled=buildSync({entryPoints:['src/client/preview.ts'],bundle:true,platform:'node',format:'cjs',external:['react'],write:false});
const hooks={};
new Function('exports','module','require',compiled.outputFiles[0].text)(hooks,hooks,createRequire(import.meta.url));
const {useDevicePreview}=hooks.exports;

async function preview(t) {
  const dom=new JSDOM('<div id="root"></div>',{pretendToBeVisual:true,url:'https://example.invalid/'});
  const calls=[],peers=[],notes=[],sent=[];
  let intersect,current;
  const failures={};
  const device={id:'sim',driver:'linkr',preview:'video',hasWebCredentials:true};
  const globals={
    window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true,
    IntersectionObserver:class {
      constructor(fn){ intersect=v=>fn([{isIntersecting:v}]); }
      observe(){intersect(true);}
      disconnect(){}
    },
    RTCPeerConnection:class {
      iceGatheringState='complete';
      connectionState='new';
      channels=[];
      constructor(){peers.push(this);}
      addTransceiver(){}
      async createOffer(){return {sdp:'fake'};}
      async setLocalDescription(value){this.localDescription=value;}
      async setRemoteDescription(){
        this.connectionState='connected';
        this.ontrack({track:{muted:false},streams:[{}]});
      }
      createDataChannel(){
        const data={readyState:'open',bufferedAmount:0,send:packet=>sent.push(packet),close(){this.readyState='closed';}};
        this.channels.push(data);
        return data;
      }
      close(){this.connectionState='closed';}
    },
  };
  Object.assign(globalThis,globals);
  t.mock.timers.enable({apis:['setInterval','setTimeout','Date'],now:0});
  const rpc=async(method,params)=>{
    calls.push({method,params});
    if (failures[method]) {failures[method]--;throw Error('fixture');}
    if (method==='rtc.offer') return {answer:'mock',id:'lease',channel:params.input?'input':undefined};
    if (method==='rtc.rebind') return {channel:'replacement'};
    if (method==='rtc.input') return {ticket:'ticket',packets:[{data:[1]}]};
    return {};
  };
  const translate=zh=>zh;
  function Viewer({foreground=true,live=true,interactive=true,sharedVideo}){
    const panelRef=React.useRef(null);
    current=useDevicePreview(device,live,rpc,translate,undefined,{interactive,foreground,panelRef,sharedVideo,
      log:(_,msg)=>notes.push(msg)});
    return React.createElement('div',{ref:panelRef},React.createElement('div',{ref:current.screenRef}));
  }
  const root=createRoot(document.getElementById('root'));
  t.after(async()=>{
    await act(async()=>root.unmount());
    dom.window.close();
    for (const name of Object.keys(globals)) delete globalThis[name];
  });
  const render=(props={})=>act(async()=>root.render(React.createElement(Viewer,props)));
  await render();
  return {peers,notes,failures,sent,render,get state(){return current;},
    tick:ms=>act(async()=>{t.mock.timers.tick(ms);}),
    visible:show=>act(async()=>intersect(show)),
    count:method=>calls.filter(c=>c.method===method).length};
}

test('Linkr follows the 60s stream cadence and tolerates a transient 4-minute input heartbeat miss',async t=>{
  const p=await preview(t);
  const original=p.state.videoStream;
  p.failures['rtc.inputKeep']=1;
  p.failures['rtc.keep']=1;
  await p.tick(60000);
  await p.tick(5000);
  assert.equal(p.count('rtc.keep'),2);
  await p.tick(60000);
  await p.tick(60000);
  await p.tick(55000);
  assert.equal(p.count('rtc.inputKeep'),1);
  await p.tick(5000);
  assert.equal(p.count('rtc.inputKeep'),2);
  for(let i=0;i<12;i++) await p.tick(60000);
  assert.equal(p.count('rtc.keep'),17,'16 normal video heartbeats and one retry');
  assert.equal(p.count('rtc.offer'),1);
  assert.equal(p.count('rtc.rebind'),0);
  assert.equal(p.count('rtc.detach'),0);
  assert.equal(p.state.videoStream,original);
  assert.equal(p.state.inputState,'open');
  assert.ok(p.notes.some(s=>s.includes('键鼠保活恢复')));
  assert.ok(p.notes.some(s=>s.includes('视频保活恢复')));
});

test('Linkr input-only recovery leaves the video, the healthy data channel and prior inputs untouched',async t=>{
  const p=await preview(t);
  const original=p.state.videoStream;
  p.failures['rtc.inputKeep']=3;
  await p.tick(240000);
  await p.tick(5000);
  await p.tick(15000);
  assert.equal(p.state.inputState,'recovering');
  await p.tick(1200);
  assert.equal(p.count('rtc.rebind'),1);
  assert.equal(p.peers[0].channels.length,1);
  assert.equal(p.state.inputState,'open');
  await p.tick(15000);
  p.failures['rtc.sent']=1;
  await act(async()=>{await assert.rejects(p.state.sendLive([['keyboard','Enter',true]]));});
  await p.tick(1200);
  assert.equal(p.sent.length,1,'uncertain delivery is never retried');
  assert.equal(p.count('screen.control'),0);
  assert.equal(p.peers[0].channels.length,2);
  assert.equal(p.count('rtc.offer'),1);
  assert.equal(p.count('rtc.close'),0);
  assert.equal(p.state.videoStream,original);
  assert.equal(p.state.inputState,'open');
});

test('Linkr hides input immediately, keeps short absences and closes on pause or prolonged hiding',async t=>{
  const p=await preview(t);
  await act(async()=>p.state.sendLive([['keyboard','ShiftLeft',true]]));
  await p.visible(false);
  assert.equal(p.state.inputActive,false);
  assert.equal(p.count('rtc.release'),1);
  await p.tick(50);
  await p.visible(true);
  await p.render({foreground:false});
  await p.render();
  assert.equal(p.count('rtc.offer'),1);
  assert.equal(p.count('rtc.close'),0);
  await p.visible(false);
  await p.tick(5000);
  assert.equal(p.count('rtc.close'),1);
  await p.tick(240000);
  assert.equal(p.count('rtc.keep'),0);
  assert.equal(p.count('rtc.inputKeep'),0);
  await p.visible(true);
  assert.equal(p.count('rtc.offer'),2);
  await p.render({live:false});
  assert.equal(p.count('rtc.close'),2);
  assert.ok(p.notes.some(s=>s.includes('隐藏超过')));
});

test('a late replacement cannot mint a new input grant after the user closes the preview',async()=>{
  const session=new LinkrWebSession('https://example.invalid','fixture','fixture');
  const id=session.openVideo('8','old');
  const release=Promise.withResolvers();
  let issued=false;
  const pending=session.replaceInput(id,'old',()=>release.promise,()=>{ issued=true;return 'new'; });
  session.dispose();
  release.resolve();
  await assert.rejects(pending,{code:'STALE_VIDEO'});
  assert.equal(issued,false);
});

test('continuous device health errors never tear down a working peer or repeat user input',async t=>{
  const p=await preview(t);
  p.failures['rtc.keep']=5;
  await p.tick(60000);
  await p.tick(5000);
  await p.tick(15000);
  await p.tick(60000);
  assert.equal(p.count('rtc.keep'),4);
  assert.equal(p.count('rtc.offer'),1);
  assert.equal(p.count('rtc.close'),0);
  assert.equal(p.count('screen.snapshot'),0);
  assert.equal(p.state.videoLive,true);
  assert.equal(p.state.inputState,'open');
  assert.deepEqual(p.sent,[]);
});

test('a lost data channel can be repaired manually without renegotiating video, even after one failed rebind',async t=>{
  const p=await preview(t);
  const video=p.state.videoStream;
  p.failures['rtc.rebind']=1;
  await act(async()=>p.peers[0].channels[0].onclose());
  await p.tick(1200);
  assert.equal(p.state.inputState,'closed');
  assert.equal(p.state.videoStream,video);
  await act(async()=>p.state.retryInput());
  assert.equal(p.state.inputState,'open');
  assert.equal(p.count('rtc.rebind'),2);
  assert.equal(p.count('rtc.offer'),1);
  assert.equal(p.state.videoStream,video);
  assert.equal(p.peers[0].channels.length,2);
  assert.equal(p.peers[0].connectionState,'connected');
});
