import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { NanoKvmClient } from '../dist/host/nanokvm.js';
import { GlKvmClient } from '../dist/host/glkvm.js';
import { LinkrWebSession } from '../dist/host/session.js';
import { DeviceControl } from '../dist/host/control.js';
import { handleRpc } from '../dist/host/rpc.js';

test('Linkr reads the hardware modes and sets only known EDID and bitrate presets',async()=>{
  const web = new LinkrWebSession('https://example.invalid','fixture','fixture');
  const writes=[];
  web.request=async(path,init)=>{
    if (init.method==='POST') return writes.push([path,JSON.parse(init.body)]);
    return ({'/api/video/edid':{edid_mode:0},'/api/video/quality':{bitrate_mode:2}})[path];
  };
  assert.deepEqual((await web.videoInfo()).videoSettings.map(s=>[s.key,s.current]),[['quality','2'],['edid','0']]);
  await web.setVideo('quality','1');
  await web.setVideo('edid','4');
  await assert.rejects(web.setVideo('edid','0'));
  await assert.rejects(web.setVideo('fps','60'));
  assert.deepEqual(writes,[['/api/video/quality',{bitrate_mode:1}],['/api/video/edid',{edid_mode:4}]]);
});

test('GLKVM revalidates values against current firmware limits and available resolutions',async()=>{
  const stream={
    features:{quality:true,h264:true,zero_delay:true,resolution:true},
    limits:{h264_bitrate:{min:500,max:8000},desired_fps:{min:1,max:60},available_resolutions:['1280x720','1920x1080']},
    params:{quality:80,h264_bitrate:4000,desired_fps:30,resolution:'1920x1080',zero_delay:false},
  };
  const writes=[];
  const gl=new GlKvmClient({get:async p=>p==='streamer'?stream:{},setStream:async(...args)=>writes.push(args)});
  const data=await gl.capabilities();
  assert.equal(data.videoSettings.length,5);
  await gl.setVideo('resolution','1280x720');
  await gl.setVideo('zeroDelay','true');
  await gl.setVideo('fps','60');
  await gl.setVideo('bitrate','8000');
  stream.limits.h264_bitrate.max=4000;
  stream.features.quality=false;
  for (const [key,value] of [['quality','80'],['bitrate','8000'],['resolution','1280x720&desired_fps=5'],['fps','90'],['zeroDelay','yes']])
    await assert.rejects(gl.setVideo(key,value));
  assert.deepEqual(writes,[['resolution','1280x720'],['zero_delay','true'],['desired_fps','60'],['h264_bitrate','8000']]);
});

test('GLKVM display presets keep the listed resolution and Hz together and reject arbitrary or stale EDID input',async()=>{
  const data='00FFFFFFFFFFFF00'+'00'.repeat(119)+'06';
  const writes=[];
  let list=[{name:'1920×1080 / 60 Hz',edid:data},{name:'bad',edid:'invalid'}];
  const gl=new GlKvmClient({
    get:async path=>path==='upgrade/get_edid'?{edid:data.toLowerCase()}:{},
    edidList:async()=>list,applyEdid:async hex=>writes.push(hex),
  });
  const result=await gl.capabilities();
  const [preset]=result.videoSettings;
  assert.equal(preset.key,'edid');
  assert.deepEqual(preset.choices,[preset.current]);
  assert.equal(preset.labels[preset.current],list[0].name);
  assert.ok(!JSON.stringify(result).includes(data));
  await assert.rejects(gl.setVideo('edid',data));
  await gl.setVideo('edid',preset.current);
  list=[];
  await assert.rejects(gl.setVideo('edid',preset.current));
  assert.deepEqual(writes,[data]);
});

function nano(t,overrides={}) {
  const writes=[], stream=new PassThrough();
  const client=new NanoKvmClient({
    get:async path=>({'vm/hardware':{version:'Pro'},'vm/info':{application:'1.2.15'},'vm/edid':{edid:'E18-4K30FPS'}})[path],
    configure:async(...args)=>writes.push(args),stream:async()=>stream,dispose:()=>stream.destroy(),...overrides,
  });
  t.after(()=>client.dispose());
  const controls=new DeviceControl();
  const deps={recorder:{controls},store:{getDevice:id=>({id,driver:'nanokvm',username:'fixture',password:'fixture'})},clientFor:()=>client};
  return {client,writes,controls,rpc:(method,args)=>handleRpc(deps,method,{deviceId:'pro',...args})};
}

test('video writes are confirmed, single-owner and bounded. Stale preview polling never starts a Nano stream',async t=>{
  const {writes,rpc,controls}=nano(t);
  const info=(await rpc('device.capabilities')).value.capabilities;
  assert.equal(info.snapshotPolling,false);
  assert.equal(info.h264Preview,true);
  assert.equal(info.videoSettings.find(s=>s.key==='edid').current,'E18-4K30FPS');
  assert.equal((await rpc('screen.snapshot',{polling:true})).value.skipped,true);
  const option={key:'edid',value:'E54-1080P60FPS'};
  assert.equal((await rpc('video.set',option)).ok,false);
  for(const owner of ['recording','run','test','native']){
    const release=controls.acquire('pro',owner);
    assert.equal((await rpc('video.set',{...option,confirmed:true})).error.code,'kvmflow/DEVICE_BUSY');
    assert.equal((await rpc('screen.control',{events:[['mouse_abs',0,.1,.2,0,0]],previewMove:true})).error.code,'kvmflow/DEVICE_BUSY');
    release();
  }
  assert.equal((await rpc('video.set',{...option,confirmed:true,value:'../../invalid'})).ok,false);
  for (const [key,value] of [['quality','101'],['bitrate','999'],['bitrate','20001'],['fps','121'],['fps','1e1']])
    assert.equal((await rpc('video.set',{key,value,confirmed:true})).ok,false);
  assert.equal(writes.length,0);
  for(const [key,value] of [['edid',option.value],['quality','80'],['fps','30'],['bitrate','3000'],['bitrate','0']])
    assert.equal((await rpc('video.set',{key,value,confirmed:true})).ok,true);
  assert.deepEqual(writes,[['vm/edid',{edid:option.value}],['stream/quality',{quality:80}],['stream/fps',{fps:30}],
    ['stream/rate-control',{mode:'cbr'}],['stream/quality',{quality:3000}],['stream/rate-control',{mode:'vbr'}],['stream/quality',{quality:8000}]]);
  controls.assertIdle('pro');
  await rpc('video.set',{key:'quality',value:'87',confirmed:true});
  assert.deepEqual(writes.at(-1),['stream/quality',{quality:87}]);
});

test('Nano H.264 accepts candidates before the answer and yields its socket to MJPEG evidence',async t=>{
  const socket=Object.assign(new EventEmitter(),{
    readyState:1, close(){this.readyState=3; this.emit('close');},
    send(message,cb){
      const {event}=JSON.parse(message);
      if(event==='video-offer') {
        const send=(event,data)=>this.emit('message',Buffer.from(JSON.stringify({event,data:JSON.stringify(data)})));
        send('video-candidate',{candidate:'candidate:fixture'});
        send('video-answer',{type:'answer',sdp:'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n'});
      }
      cb?.();
    }
  });
  const {rpc,client}=nano(t,{socket:async path=>{assert.equal(path,'stream/h264/webrtc');return socket;}});
  const offer='v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\n';
  assert.equal((await rpc('rtc.offer',{offer:offer+'m=audio 9\r\n'})).ok,false);
  const response=await rpc('rtc.offer',{offer});
  assert.ok(response.ok);
  const {id,candidates}=response.value;
  assert.equal(candidates[0].candidate,'candidate:fixture');
  assert.equal((await rpc('rtc.keep',{id})).ok,true);
  await rpc('rtc.close',{id:'unrelated'});
  assert.equal(socket.readyState,1);
  const off=client.subscribeJpeg(()=>{},()=>{});
  await new Promise(r=>setImmediate(r));
  assert.equal(socket.readyState,3);
  assert.equal((await rpc('rtc.keep',{id})).ok,false);
  await assert.rejects(client.offerVideo(offer),{code:'VIDEO_BUSY'});
  off();
});
