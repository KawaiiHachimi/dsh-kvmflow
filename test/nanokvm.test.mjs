import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { Store } from '../dist/host/store.js';
import { NanoSession } from '../dist/host/nano-transport.js';
import { NanoKvmClient } from '../dist/host/nanokvm.js';
import { jpegFrames, serveMjpeg } from '../dist/host/nano-video.js';
import { nanoReports,emptyHid } from '../dist/host/nano-hid.js';
import { deviceCapabilities, UncertainInput } from '../dist/host/device.js';
import { actionEvents } from '../dist/host/flow/actions.js';
import { keyChord, clickEvents } from '../dist/host/linkr.js';

const jpeg = Buffer.from([255,216,255,192,0,7,8,0,10,0,20,255,217]);
const part = (img=jpeg) => Buffer.concat([Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: '+img.length+'\r\n\r\n'),img,Buffer.from('\r\n')]);
const fixture={driver:'nanokvm',name:'Pro test device',baseUrl:'pro.invalid',password:'fixture-only',fingerprint:'aa'.repeat(32)};

class FixtureSocket extends EventEmitter {
  readyState=1;
  reports=[];
  send(bytes, cb) { this.reports.push([...bytes]); cb?.(); }
  ping() { queueMicrotask(()=>this.emit('pong')); }
  close() { this.readyState=3; this.emit('close'); }
  terminate(){this.close();}
}

function setup(t,board='Pro'){
  const socket=new FixtureSocket(), stream=new PassThrough(),calls=[];
  const transport={
    async get(path) {
      calls.push(path);
      return ({'vm/hardware':{version:board},'vm/info':{application:'1.2.15',image:'v1.0.15',deviceKey:'private',ips:['private']},
        'vm/hdmi/capture':{enabled:true},'hid/mode':{mode:'normal'}})[path];
    },
    async stream(){calls.push('stream');return stream;},
    async socket(){calls.push('socket');return socket;},
    dispose(){stream.destroy();},
  };
  const client=new NanoKvmClient(transport);
  t.after(()=>client.dispose());
  return {socket,client,stream,calls};
}

test('NanoKVM persists a pinned HTTPS web account, preserving the existing default and redacting credentials',async t=>{
  const dataDir=mkdtempSync(join(tmpdir(),'kvmflow-pro-'));
  t.after(()=>rmSync(dataDir,{recursive:true,force:true}));
  const store=new Store({dataDir}); store.initSync();
  const other=await store.addDevice({name:'first',baseUrl:'linkr.invalid',token:'fixture'});
  await assert.rejects(store.addDevice({...fixture,baseUrl:'http://pro.invalid'}),/HTTPS/);
  await assert.rejects(store.addDevice({...fixture,password:undefined}),/password/);
  const pro=await store.addDevice(fixture);
  assert.equal(pro.driver,'nanokvm');
  assert.equal(pro.hasToken,false);
  assert.equal(pro.hasWebCredentials,true);
  assert.equal(pro.baseUrl,'https://pro.invalid');
  assert.equal(pro.password,undefined);
  assert.equal(store.defaultDeviceId(),other.id);
  assert.equal(statSync(join(dataDir,'devices.json')).mode & 0o777,0o600);
  await assert.rejects(store.updateDevice(pro.id,{fingerprint:'bb'.repeat(32)}),/Re-enter/);
  await assert.rejects(store.updateDevice(pro.id,{driver:'linkr'}),/driver/);
  const next=new Store({dataDir});next.initSync();
  assert.equal(next.getDevice(pro.id).driver,'nanokvm');
  assert.equal(next.getDevice(pro.id).password,fixture.password);
  assert.equal(next.getDevice(pro.id).fingerprint.split(':').length,32);
});

test('NanoKVM probe and capability queries are read-only and reject an unsupported board before HID',async t=>{
  const {client,calls}=setup(t);
  const status=await client.probe();
  assert.ok(status.authenticated);
  const data=await deviceCapabilities({...fixture,id:'test',username:'fixture'},client);
  assert.equal(data.capabilities.protocol,'mjpeg');
  assert.equal(data.capabilities.hidMode,'normal');
  assert.equal(data.capabilities.source,undefined);
  assert.doesNotMatch(JSON.stringify(data),/private|fixture-only/);
  assert.ok(!calls.includes('stream')&&!calls.includes('socket'));
  const bad=setup(t,'Lite');
  await assert.rejects(bad.client.control([['keyboard','KeyA',true]]),{code:'UNSUPPORTED'});
  assert.ok(!bad.calls.includes('socket'));
});

test('NanoKVM decodes complete multipart JPEGs regardless of network chunk boundaries',async()=>{
  const pair=Buffer.concat([part(),part()]);
  for(const chunks of [[pair],Array.from(pair,x=>Buffer.from([x]))]){
    const frames=[];
    for await(const f of jpegFrames(chunks)) frames.push(f);
    assert.deepEqual(frames,[jpeg,jpeg]);
  }
  for(const chunks of [[part().subarray(0,-6)],[Buffer.from('X'.repeat(4097))],
      [Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 50000000\r\n\r\n')],[part(Buffer.from('html'))]]){
    await assert.rejects(async()=>{for await(const f of jpegFrames(chunks))assert.fail(String(f.length))},{code:'BAD_FRAME'});
  }
});

test('preview and observations share one upstream, skip an in-flight part, handle slow viewers and cancel cleanly',async t=>{
  const {client,calls,stream}=setup(t);
  const res=Object.assign(new EventEmitter(),{headersSent:false,writableNeedDrain:true,parts:[],
    writeHead(code,headers){assert.equal(code,200);assert.equal(headers['Cache-Control'],'no-store');this.headersSent=true;},
    write(chunk){this.parts.push(chunk);},destroy(){this.emit('close');}});
  serveMjpeg(res,client);
  const preview=[];
  const off=client.subscribeJpeg(f=>preview.push(f.data),()=>{});
  stream.write(part());
  await new Promise(r=>setImmediate(r));
  assert.equal(res.parts.length,0);
  res.writableNeedDrain=false;
  const controller=new AbortController();
  const cancelled=client.snapshot(controller.signal);
  controller.abort();
  await assert.rejects(cancelled,{name:'AbortError'});
  const next=client.snapshot();
  const second=Buffer.from(jpeg);second[10]=25;
  stream.write(Buffer.concat([part(),part(second)]));
  const shot=await next;
  assert.deepEqual(shot.data,second);
  assert.equal(preview.length,3);
  assert.equal(res.parts.length,6);
  assert.equal(calls.filter(x=>x==='stream').length,1);
  res.emit('close');
  off();
  const pending=client.snapshot();
  client.dispose();
  await assert.rejects(pending,{code:'CLOSED'});
});

test('NanoKVM report framing preserves held modifiers, button masks, wheel direction and a single view conversion',()=>{
  const input=actionEvents({type:'click',x:.65,y:.5},{left:.2,top:0,right:.8,bottom:1});
  const reports=nanoReports([...keyChord(['ControlLeft','KeyA']),...input,['mouse_abs',0,1,0,2,0]],emptyHid());
  const packets=reports.packets.filter(Buffer.isBuffer);
  assert.deepEqual([...packets[1]],[1,1,0,4,0,0,0,0,0]);
  assert.deepEqual([...packets[3]],[1,0,0,0,0,0,0,0,0]);
  assert.equal(packets[5][1],1);
  assert.equal(packets[5].readUInt16LE(2),Math.round(.75*32767));
  assert.equal(packets[5].readUInt16LE(4),16384);
  assert.deepEqual([...packets.at(-1)],[2,0,255,127,0,0,254]);
  const text=nanoReports([['text','Aa1!']],emptyHid()).packets.filter(Buffer.isBuffer);
  assert.deepEqual(text.map(p=>[p[1],p[3]]),[[2,4],[0,0],[0,4],[0,0],[0,30],[0,0],[2,30],[0,0]]);
  assert.throws(()=>nanoReports([['mouse_rel',0,0,0,0,1]],emptyHid()),/horizontal/);
});

test('NanoKVM rejects invalid batches before sending, rechecks ownership and sends only releases after interruption',async t=>{
  const {client,socket,calls}=setup(t);
  await assert.rejects(client.control([['keyboard','KeyA',true],['keyboard','UnknownKey',false]]),{code:'INVALID_KEY'});
  await assert.rejects(client.control([['text','不支持']]),/ASCII/);
  assert.ok(!calls.includes('socket'));
  const interrupted=client.control(clickEvents(.5,.5),()=>{
    if(socket.reports.some(p=>p[0]===2&&p[1]===1))throw Error('ownership changed');
  });
  const queued=client.control([['text','never send']]);
  await Promise.all([assert.rejects(interrupted,UncertainInput),assert.rejects(queued,UncertainInput)]);
  assert.deepEqual(socket.reports.map(p=>[p[0],p[1]]),[[2,0],[2,1],[2,0]]);
  assert.equal(socket.readyState,3);
});

test('concurrent NanoKVM logins share a single token and expired GETs retry without replaying input',async()=>{
  const s=new NanoSession({...fixture,baseUrl:'https://pro.invalid'});
  const {Readable}=await import('node:stream');
  const issued=[];
  s.request=async(path,token)=>{
    issued.push([path,token]);
    if(path==='auth/login')return Readable.from([Buffer.from(JSON.stringify({code:0,data:{token:'fixture'+issued.length}}))]);
    if(path==='vm/info' && token==='fixture1')throw Object.assign(Error('expired'),{status:401});
    return Readable.from([Buffer.from('{"code":0,"data":{"version":"Pro"}}')]);
  };
  try {
    const result=await Promise.all([s.get('vm/hardware'),s.get('vm/info')]);
    assert.equal(result[0].version,'Pro');
    assert.equal(issued.filter(([p])=>p==='auth/login').length,2);
  } finally {s.dispose();}
});
