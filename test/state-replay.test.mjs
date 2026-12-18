import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fakeHost,run} from './support/flow-harness.mjs';
import {observationStats} from '../dist/host/observation.js';
import {composeFlows} from '../dist/host/flow/compose.js';
import {normalizeFlow} from '../dist/host/flow/normalize.js';

const end={type:'end',config:{result:'success'}};
const fail={type:'end',config:{result:'failure'}};
const click={type:'click',config:{target:'Expand sidebar',navigation:true},
  verify:{mode:'vision',prompt:'Sidebar is open'},next:{next:'end'}};
const graph={version:2,name:'Sidebar',start:'guard',limits:{smartWait:true},nodes:{
  guard:{type:'vision_classify',config:{share:true,prompt:'Check sidebar',labels:{ready:'open',needed:'collapsed'}},
    next:{ready:'end',needed:'click',unknown:'fail'}},click,end,fail,
}};

test('loading is bounded, not a fourth route or implicit approval',async()=>{
  for(const [labels,count,result] of [[['loading','ready'],0,'success'],[['loading','needed'],1,'success'],
    [['loading','loading','loading'],0,'failure'],[['unknown'],0,'failure'],[['disabled'],0,'failure']]) {
    let n=0;
    const fake=fakeHost({classify:()=>({label:labels[n++],reason:'fixture'})});
    fake.host.observation=observationStats();
    const {promise,state}=run(graph,fake);
    assert.equal((await promise).result,result);
    assert.equal(n,labels.length);
    assert.equal(fake.host.observation.loadingChecks,n-1);
    assert.equal(fake.sent.length,count);
    assert.equal(state.trace[0].port,result==='failure'?'unknown':labels.at(-1));
  }
});

test('blocked verification stops promptly without a retry, even on contradictory PASS',async()=>{
  const fake=fakeHost({check:()=>({passed:true,blocked:true,reason:'disabled',raw:'PASS'})});
  fake.host.observation=observationStats();
  await assert.rejects(run({...graph,start:'click'},fake).promise,/unconfirmed/);
  assert.equal(fake.host.observation.blockedChecks,1);
  assert.equal(fake.host.observation.inputBatches,1);
  assert.equal(fake.visionCalls.filter(([kind])=>kind==='check').length,1);
});

test('smart waits honor explicit settling times, including zero',async()=>{
  for(const ms of [0,1200]) {
    const waits=[];
    const fake=fakeHost();
    fake.host.sleep=async n=>waits.push(n);
    const custom={...click,verify:{...click.verify,settleMs:ms}};
    await run({...graph,start:'click',nodes:{...graph.nodes,click:custom}},fake).promise;
    assert.deepEqual(waits,ms?[250,ms,300]:[250,300]);
  }
});

test('a composed unguarded keyboard entry requires operator focus confirmation',async()=>{
  const first=normalizeFlow({...graph,id:'wf-first'}).document;
  const second=normalizeFlow({version:2,id:'wf-second',name:'Next',start:'key',nodes:{
    key:{type:'key',config:{key:'Enter'},next:{next:'end'}}, end}}).document;
  for(const mode of ['inline','subflow']) {
    const {document,issues}=composeFlows({id:'wf-test',name:'Two',mode,stages:[{document:first},{document:second}]});
    assert.deepEqual(issues,[]);
    const fake=fakeHost({classify:()=>({label:'ready',reason:'open'}),decisions:[{action:'abort'}],subflows:{'wf-first':first,'wf-second':second}});
    await assert.rejects(run(document,fake).promise,/aborted/);
    assert.equal(fake.asked[0].operatorOnly,true);
    assert.equal(fake.sent.length,0);
  }
});
