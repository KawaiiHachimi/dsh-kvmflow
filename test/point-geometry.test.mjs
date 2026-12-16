// Synthetic frames only. No screen, device, OCR or external model is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import decode, { init as initDecoder } from '@jsquash/jpeg/decode.js';
import encode, { init as initEncoder } from '@jsquash/jpeg/encode.js';
import { inspectPoint, confirmPointWithVision } from '../dist/host/model.js';
import { ellipsisCenter, isEllipsisTarget } from '../dist/host/point-geometry.js';
import { groundClick } from '../dist/host/flow/target.js';
import { actionEvents } from '../dist/host/flow/actions.js';
import { hidPackets } from '../dist/host/glkvm.js';
import { visuallySimilar } from '../dist/host/similarity.js';
import { sha256 } from '../dist/host/image.js';

const wasm = name => ({wasmBinary:readFileSync(new URL('../dist/host/'+name, import.meta.url))});
await initDecoder(wasm('mozjpeg_dec.wasm'));
await initEncoder(wasm('mozjpeg_enc.wasm'));

const width = 2560, height = 1440;
const center = { x: 2298, y: 420 };
const pixels = point => [Math.round(point.x*(width-1)),Math.round(point.y*(height-1))];
const inkAt = (image,x,y) => image.data[(y*image.width+x)*4];
const frame = data => ({data,hash:sha256(data)});
function page({dark=false,vertical=false,second=false,diameter=4,spacing=8,rects=[],icon=true}={}) {
  const data = new Uint8ClampedArray(width*height*4);
  const rgb = new Uint32Array(data.buffer);
  const fg = dark ? 0xffefefef : 0xff282828;
  rgb.fill(dark ? 0xff222222 : 0xffeeeeee);
  function box(x,y,w,h) {
    for(let row=y;row<y+h;row++) rgb.fill(fg,row*width+x,row*width+x+w);
  }
  const menu=(x,y)=>{
    for(const n of [-1,0,1]) {
      const r=Math.floor(diameter/2);
      box(x-r+(vertical?0:n*spacing),y-r+(vertical?n*spacing:0),diameter,diameter);
    }
  };
  if(icon) menu(center.x,center.y);
  if(second) menu(center.x,center.y+48);
  for(const rect of rects) box(...rect);
  return {data,width,height};
}
const shot = async options => frame(new Uint8Array(await encode(page(options),{quality:92,progressive:false,trellis_multipass:false})));

test('icon refinement requires one isolated, equally spaced triplet in either orientation',()=>{
  for(const name of ['⋮','⋯','…','更多选项','三个点菜单','More options']) assert.ok(isEllipsisTarget(name));
  assert.equal(isEllipsisTarget('Delete'),false);
  for(const settings of [{},{vertical:true,dark:true},{spacing:6,diameter:3},{vertical:true,spacing:11,diameter:6}]){
    assert.deepEqual(ellipsisCenter(page(settings),2290,444),center);
  }
  assert.equal(ellipsisCenter(page({second:true}),2290,444),undefined);
  assert.equal(ellipsisCenter(page({icon:false}),2290,444),undefined);
  assert.equal(ellipsisCenter(page(),2120,444),undefined);
});

test('the full row and magnified detail retain all three dots, including the outer two',async()=>{
  const {data}=await shot();
  for(const raw of [{x:.898,y:.293},{x:.897,y:.293},{x:.895,y:.308}]){
    const result=await inspectPoint(data,raw,true);
    assert.deepEqual(pixels(result.inspected),[center.x,center.y]);
    const image=await decode(result.data);
    assert.equal(image.width,width);
    assert.equal(image.height,640);
    for(const dx of [-8,0,8]){
      assert.ok(inkAt(image,center.x+dx,160)<100);
      // 3x close-up is right-aligned near the right screen edge.
      const x=(center.x+dx-(width-Math.ceil(width/3)))*3+1;
      assert.ok(inkAt(image,x,324+Math.floor(316/6)*3+1)<100);
    }
  }
  const raw={x:.895,y:.308};
  assert.deepEqual((await inspectPoint(data,raw,false)).inspected,raw);
});

test('only a verified navigation row tolerates tiny distant indicators, never a change to the row or a new control',async()=>{
  const base=await shot();
  const corner=[2468,1376,12,18],caret=[766,192,2,34];
  const blink=await shot({rects:[corner,caret]});
  assert.equal(await visuallySimilar(base,blink),false);
  assert.equal(await visuallySimilar(base,blink,undefined,.293),true);
  assert.equal(await visuallySimilar(base,blink,undefined,.964),false);
  for(const opts of [{icon:false},{rects:[[180,411,4,16]]},{rects:[[988,153,70,24]]},{rects:[[2450,1370,60,32]]}]){
    assert.equal(await visuallySimilar(base,await shot(opts),undefined,.293),false);
  }
});

test('the verified menu centre reaches the simulated RM10 packet, never a model-supplied replacement point',async()=>{
  const a=await shot(),b=await shot({rects:[[2468,1376,12,18]]});
  let checks=0, approved=true;
  const ctx={get:key=>({
    agentDefaultModel:{currentSelection:()=>({provider:'test',model:'fixture'})},
    attachments:{saveImage:async()=>({attachmentId:'synthetic'})},
    llm:{async *stream(){checks++;yield {type:'text-delta',text:JSON.stringify({confirmed:approved,x:.1,y:.1,reason:'fixture'})};}}
  })[key]};
  const click=()=>groundClick({
    intent:{target:'⋮',context:'Demo row'}, navigation:true,initial:a,guard:()=>{},
    capture:async()=>b,
    vision:{locate:async()=>({found:true,navigation:true,simple:true,x:.895,y:.308,reason:'icon'}),
      confirmPoint:request=>confirmPointWithVision(ctx,request)}
  });
  const result=await click();
  assert.equal(checks,1);
  assert.deepEqual(pixels(result.point),[center.x,center.y]);
  const events=actionEvents({type:'click',...result.point,count:1,button:'left'});
  const press=events.find(e=>e[0]==='mouse_abs' && e[1]===1);
  const packet=hidPackets(press,0)[0];
  const read=pos=>(packet.readInt16BE(pos)+32768)/65535;
  assert.deepEqual(pixels({x:read(1),y:read(3)}),[center.x,center.y]);
  approved=false;
  await assert.rejects(click(),/failed inspection/);
  assert.equal(checks,3,'the exact-frame retry cannot bypass independent confirmation');
});
