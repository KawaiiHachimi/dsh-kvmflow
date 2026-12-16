import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BinaryReader } from '@bufbuild/protobuf/wire';
import { DeviceControl } from '../dist/host/control.js';
import { LiveInput } from '../dist/host/live-input.js';
import { LinkrWebSession } from '../dist/host/session.js';

test('Linkr live channel holds exclusive control from press to release, does not queue behind a recorder',async()=>{
  const controls=new DeviceControl(), releases=[];
  const live=new LiveInput(controls,()=>({control:async batch=>releases.push(batch)}));
  const device={id:'local',driver:'linkr'};
  const a=live.open(device),b=live.open(device);
  const down=[['mouse_abs',0,.25,.5,0,0],['mouse_abs',1,.25,.5,0,0]];
  for (const role of ['recording','agent','test','run','panel']){
    const unlock=controls.acquire(device.id,role);
    assert.throws(()=>live.begin(a,device.id,down),/use by/);
    unlock();
  }
  assert.throws(()=>live.begin(a,'different',down),/Reconnect/);
  assert.throws(()=>live.begin(a,device.id,[['text','demo']]),/Unsupported/);
  const grant=live.begin(a,device.id,down);
  const reader=new BinaryReader(new Uint8Array(grant.packets[0].data));
  assert.deepEqual([reader.uint32(),reader.uint32(),reader.uint32()],[2,8,1]);
  assert.deepEqual([reader.uint32(),reader.uint32(),reader.uint32(),reader.double(),reader.uint32(),reader.double()],[16,0,25,.25,33,.5]);
  assert.equal(grant.packets[1].data[2],2);
  assert.throws(()=>live.ack(a,device.id,'stale'),/Expired/);
  live.ack(a,device.id,grant.ticket);
  assert.throws(()=>live.begin(b,device.id,down),/use by/);
  assert.throws(()=>controls.acquire(device.id,'run'),/use by/);
  const up=live.begin(a,device.id,[['mouse_abs',0,.25,.5,0,0]]);
  assert.equal(up.packets[0].data[2],4);
  live.ack(a,device.id,up.ticket);
  controls.assertIdle(device.id);
  const keys=live.begin(b,device.id,[['keyboard','KeyA',true]]);
  assert.deepEqual(keys.packets[0].data.slice(0,6),[1,8,1,18,1,97]);
  await live.close(b);
  assert.deepEqual(releases,[[['keyboard','KeyA',false]]]);
  assert.throws(()=>live.begin(b,device.id,down),/Reconnect/);
  await live.close(a);
  controls.assertIdle(device.id);
});

test('Linkr info projects only display metadata',async()=>{
  const session=new LinkrWebSession('https://example.invalid','fixture','fixture');
  session.request=async path=>({
    '/api/device/version':{version:'1.6.0'},
    '/api/device/info':{model:'Linkr',sn:'must-not-appear',domain_name:'hidden'},
    '/api/mouse':{coordinate_mode:0,enable_mouse:1,send_interval:6},
  })[path];
  assert.deepEqual(await session.videoInfo(),{firmware:'1.6.0',model:'Linkr',absolute:true,mouse:true,mouseIntervalMs:6});
});

function mockLinkrWeb(t, respond) {
  const session=new LinkrWebSession('https://example.invalid','fixture','fixture');
  const offers=[];
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    const path=new URL(url).pathname;
    if (path==='/api/account/login') return Response.json({code:0,data:{token:'fixture'}});
    if (path!=='/api/rtc/whep') throw Error('unexpected path');
    const offer=JSON.parse(init.body).offer;
    offers.push({offer,at:Date.now()});
    return respond(offers.length,offer);
  });
  return {session,offers};
}

test('Linkr retries fractional WHEP cooldowns with the same SDP and spaces concurrent viewers',async t=>{
  const {session,offers}=mockLinkrWeb(t,(n,offer)=>n===1
    ? Response.json({code:-1,message:'Too many requests. Try again in 999.934081ms'})
    : Response.json({code:0,data:{answer:'answer-'+offer}}));
  const result=await Promise.all([session.whep('live'),session.whep('monitor')]);
  assert.deepEqual(result,[{answer:'answer-live'},{answer:'answer-monitor'}]);
  assert.deepEqual(offers.map(x=>x.offer),['live','live','monitor']);
  for (let i=1;i<offers.length;i++) assert.ok(offers[i].at-offers[i-1].at>=1000);
});

test('Linkr respects HTTP 429 Retry-After and never resubmits a cancelled or rejected offer',async t=>{
  const {session,offers}=mockLinkrWeb(t,n=>n===1 ? new Response('busy',{status:429,headers:{'Retry-After':'1.4'}})
    : Response.json({code:-2,message:'bad offer'},{status:400}));
  const controller=new AbortController();
  const aborted=session.whep('old',controller.signal);
  await new Promise(r=>setTimeout(r,50));
  controller.abort();
  await assert.rejects(aborted,{name:'AbortError'});
  await assert.rejects(session.whep('new'),{code:'WEB_REQUEST_FAILED'});
  assert.deepEqual(offers.map(x=>x.offer),['old','new']);
  assert.ok(offers[1].at-offers[0].at>=1400);
});

test('Linkr bounds retries for sustained WHEP limits',async t=>{
  const {session,offers}=mockLinkrWeb(t,()=>Response.json({code:429,message:'Too many requests'}));
  await assert.rejects(session.whep('limited'),{code:'WHEP_RATE_LIMITED'});
  assert.equal(offers.length,3);
});

test('Linkr switches only the mouse coordinate mode and verifies it before enabling relative HID',async()=>{
  const web=new LinkrWebSession('https://example.invalid','fixture','fixture');
  const original={coordinate_mode:0,enable_mouse:1,mouse_sense:12,wheel_mode:1,send_interval:10,move_event_ttl:24,queue_limit:4};
  const writes=[];
  let mouse=original;
  web.request=async(path,init)=>{
    assert.equal(path,'/api/mouse');
    if(init.method==='POST') {
      mouse=JSON.parse(init.body);
      writes.push(mouse);
    }
    return mouse;
  };
  await web.setMouseMode(false);
  await web.setMouseMode(false);
  await web.setMouseMode(true);
  assert.deepEqual(writes,[{...original,coordinate_mode:1},original]);
  const controls=new DeviceControl();
  const live=new LiveInput(controls,()=>({control:async()=>{}}));
  const channel=live.open({id:'linkr'});
  const grant=live.begin(channel,'linkr',[['mouse_rel',0,-3,5,0,0]]);
  const r=new BinaryReader(new Uint8Array(grant.packets[0].data));
  assert.deepEqual([r.uint32(),r.uint32(),r.uint32(),r.uint32(),r.uint32()],[2,8,1,16,0]);
  assert.deepEqual([r.uint32(),r.double(),r.uint32(),r.double(),r.uint32(),r.double(),r.uint32(),r.double()],[25,0,33,0,41,-3,49,5]);
  live.ack(channel,'linkr',grant.ticket);
  await live.close(channel);
});
