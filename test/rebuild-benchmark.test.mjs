// To compare an archived build, run this same test with KVMFLOW_BASELINE
// pointing at the exported 4b454d0 checkout (dist + test/support + dependencies).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {desktop} from './support/jpeg.mjs';

const baseline=process.env.KVMFLOW_BASELINE;
const root=baseline?pathToFileURL(resolve(baseline)+'/'):new URL('../',import.meta.url);
const load=path=>import(new URL(path,root));
const {Store}=await load('dist/host/store.js');
const {PanelAgent}=await load('dist/host/panel-agent.js');
const {keySteps,summarizeSteps}=await load('dist/host/review.js');
const {fakeHost,run}=await load('test/support/flow-harness.mjs');

test('same four CUA actions: compare evidence requests and ordered authoring results',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'kvmflow-benchmark-'));
  const store=new Store({dataDir});store.initSync();
  const id='rec-benchmark';
  const device=await store.addDevice({name:'fake',baseUrl:'http://offline.invalid',token:'fixture'});
  const rec={id,deviceId:device.id,name:'Navigation',mode:'manual',status:'stopped',createdAt:1,updatedAt:2,steps:[],events:[]};
  const names=['Preferences','Sidebar','Display','Details'];
  const frames=await Promise.all(Array.from({length:5},async(_,i)=>store.saveRecordingShot(id,await desktop(88,{button:i*10}),'screen'+i)));
  for(const [i,target] of names.entries()) {
    const startSeq=rec.events.length+1;
    const batch=[['mouse_abs',0,.35,.55,0,0],['mouse_abs',1,.35,.55,0,0],['delay',50],['mouse_abs',0,.35,.55,0,0]];
    for(const [pos,event] of batch.entries()) rec.events.push({seq:rec.events.length+1,event,source:'ai',at:i*2000,
      ...(pos===0?{before:frames[i]}:{}),...(pos===3?{after:frames[i+1]}:{})});
    // Old CUA saved only the event batch; the new recorder also preserves its intent and observation.
    if(!baseline) rec.steps.push({id:'s'+i,source:'ai',name:target,createdAt:i*2000,startSeq,endSeq:rec.events.length,
      before:frames[i],after:frames[i+1],semantic:{version:1,action:'click',target,context:'Window',kind:'demonstration'},
      observed:{text:target+' open',shot:frames[i+1]}});
  }
  const steps=keySteps(rec);
  rec.review={ids:steps.map(step=>step.id),at:3};
  await store.saveRecording(rec);
  const proposed=new Map(summarizeSteps(rec,steps).map(step=>[step.id,step.proposal]));
  let requests=0;
  const services={attachments:{saveImage:async()=>({attachmentId:'synthetic',width:640,height:360,mediaType:'image/jpeg'})},
    agentDefaultModel:{currentSelection:()=>({provider:'fake',model:'offline'})},
    llm:{async *stream(){const name=names[Math.floor(requests++/2)];yield {type:'text-delta',text:JSON.stringify({target:name,context:'Window',expect:name+' open'})};}}};
  const panel=new PanelAgent({store,ctx:{get:key=>services[key]}},async(name,args)=>{
    assert.equal(name,'workflow_generate');
    assert.deepEqual(args.steps.map(s=>s.target??s.action?.target??proposed.get(s.stepId)?.target),names);
    assert.deepEqual(args.steps.map(s=>s.verify.prompt),names.map(n=>n+' open'));
    return {id:'wf-test'};
  });
  t.after(async()=>{panel.dispose();assert.equal(dirname(dataDir),resolve(tmpdir()));await rm(dataDir,{recursive:true,force:true});});
  const result=await panel.draft(id,'sequence');
  assert.equal(result.id,'wf-test');
  const proposals=[...proposed.values()].filter(Boolean).length;
  t.diagnostic(JSON.stringify({version:baseline?'4b454d0':'candidate',actions:names.length,requests,proposals}));
  assert.equal(requests,baseline?8:0);
  assert.equal(proposals,baseline?0:4);
});

test('same disabled result: controlled clock, same approved action and same non-success',async t=>{
  let waited=0;
  const now=Date.now();
  t.mock.method(Date,'now',()=>now+waited);
  const fake=fakeHost({screens:['menu','disabled'],check:()=>({passed:false,blocked:true,reason:'button disabled',raw:'FAIL'})});
  fake.host.sleep=async ms=>{waited+=ms;};
  const doc={version:2,name:'Region',limits:{smartWait:true},start:'choose',nodes:{
    choose:{type:'click',config:{target:'Region'},verify:{mode:'vision',prompt:'Continue enabled'},next:{next:'done'}},
    done:{type:'end',config:{result:'success'}}}};
  await assert.rejects(run(doc,fake).promise,/unconfirmed/i);
  assert.equal(fake.sent.length,1);
  t.diagnostic(JSON.stringify({version:baseline?'4b454d0':'candidate',waitedMs:waited,sends:fake.sent.length,checks:fake.visionCalls.filter(([kind])=>kind==='check').length}));
  assert.ok(baseline?waited>=12000:waited<6000);
});
