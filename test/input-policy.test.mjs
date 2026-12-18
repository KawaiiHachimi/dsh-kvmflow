import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Interpreter } from '../dist/host/flow/interp.js';
import { analyzeFlow } from '../dist/host/flow/graph.js';
import { normalizeFlow } from '../dist/host/flow/normalize.js';
import { fakeHost, freshState, run } from './support/flow-harness.mjs';

const verify = {mode:'vision', prompt:'The field has a masked value', pollMs:1500, timeoutSec:1};
const field = {type:'text', config:{target:'Password',text:'{{inputs.value}}'}, verify, next:{next:'done'}};
const graph = (node = field) => ({version:2, name:'Form', start:'fill', inputs:{value:{type:'secret'}}, nodes:{
  fill:node, done:{type:'end',config:{result:'success'}},
}});
const normalize = raw => normalizeFlow(raw,{fallbackId:'wf-form'}).document;
const options = {inputs:{value:'test-marker'}};

test('unsafe secret expressions are rejected before a run, including a mid-graph start', async () => {
  const withDefault = graph();
  withDefault.inputs.value.default = 'fixture';
  for (const raw of [withDefault, graph({...field,config:{text:'{{inputs.value}}'}}),
    graph({...field,config:{...field.config,submit:true}}),
    graph({...field,config:{target:'Name',text:'{{inputs["value"]}}'}}),
    graph({type:'set',config:{assign:{copy:'{{inputs.value}}'}},next:{next:'done'}}),
    graph({type:'sequence',config:{events:[['text','{{inputs.value}}']]},next:{next:'done'}})]) {
    const doc = normalize(raw);
    assert.ok(analyzeFlow(doc).some(issue=>issue.severity==='error'));
    const fake = fakeHost();
    await assert.rejects(new Interpreter(doc,fake.host,freshState(),options).run('fill'));
    assert.equal(fake.sent.length,0);
  }
});

test('a missing caret, ambiguity or composition blocks private typing after a focus click', async () => {
  for (const bad of [{focused:false},{ambiguous:true},{composing:true}]) {
    const fake = fakeHost({locate:req=>({found:true,x:.4,y:.4,navigation:true,focused:true,reason:'field',...(!req.navigation?bad:{})})});
    const {promise,state} = run(graph(),fake,options);
    await assert.rejects(promise,/Task stopped/);
    assert.equal(fake.sent.length,1);
    assert.ok(!fake.sent.flat().some(event=>event[0]==='text'));
    assert.ok(!JSON.stringify(state.trace).includes(options.inputs.value));
  }
});

test('empty form after field text cannot match ahead1, repeat, or reach password focus', async () => {
  const fake = fakeHost({screens:['name focused','empty form'],
    locate:{found:true,x:.4,y:.4,navigation:true,simple:true,focused:true,reason:'name field'},
    check:({condition})=>({passed:condition.endsWith('Name field has focus'),reason:'empty form',raw:'PASS'}),
    classify:()=>({label:'ahead1',reason:'same page'})});
  const raw=graph();
  raw.nodes.name={type:'text',config:{target:'Name',text:'example'},precondition:{mode:'vision',prompt:'Name field has focus'},
    retry:{times:2},verify:{...verify,prompt:'Name populated'},next:{next:'focus',error:'name'}};
  raw.nodes.focus={type:'click',config:{target:'Password'},verify:{...verify,prompt:'Still on account page'},next:{next:'fill'}};
  const state=freshState();
  await assert.rejects(new Interpreter(normalize(raw),fake.host,state,options).run('name'),/Task stopped|may have been delivered/);
  assert.equal(fake.sent.length,2);
  assert.ok(!fake.visionCalls.some(([kind])=>kind==='classify'));
  assert.deepEqual(state.trace.map(v=>v.nodeId),['name']);
});

test('old unbound text stays readable but sends nothing even when its prompt mentions focus', async () => {
  for (const prompt of ['Name field has focus', '光标在输入框内', 'Caret is visible', 'console is ready']) {
    const raw={version:2,name:'Legacy',start:'type',nodes:{
      type:{type:'text',config:{text:'legacy-value'},precondition:{mode:'vision',prompt},next:{next:'done'}},
      done:{type:'end',config:{result:'success'}},
    }};
    const doc=normalize(raw);
    const issues=analyzeFlow(doc);
    assert.ok(issues.some(issue=>issue.code==='unbound-text'&&issue.severity==='warning'));
    assert.ok(!issues.some(issue=>issue.severity==='error'));
    const fake=fakeHost({decisions:[{action:'abort'}],check:()=>({passed:true,reason:'focused',raw:'PASS'})});
    await assert.rejects(new Interpreter(doc,fake.host,freshState()).run(),/aborted/);
    assert.match(fake.asked[0].message,/Bind text to a named field/);
    assert.equal(fake.sent.length,0);
    assert.equal(fake.visionCalls.length,0);
  }
  const oldTask={version:2,name:'Legacy task',start:'task',inputs:{},vars:{},
    limits:{maxNodeVisits:1000,timeoutSec:7200,maxVisionCalls:400},nodes:{
    task:{type:'task',config:{actions:[{type:'text',text:'legacy-value'}]},verify:{mode:'vision',prompt:'Typed'},next:{next:'done'}},
    done:{type:'end',config:{result:'success'}},
  }};
  const fake=fakeHost({decisions:[{action:'abort'}]});
  await assert.rejects(new Interpreter(oldTask,fake.host,freshState()).run(),/aborted/);
  assert.match(fake.asked[0].message,/Bind text to a named field/);
  assert.equal(fake.sent.length,0);
});

test('a focus click never skips independent point inspection on the navigation fast path', async () => {
  let confirms=0;
  const fake=fakeHost({
    locate:{found:true,x:.4,y:.4,navigation:true,simple:true,focused:true,reason:'field'},
    confirmPoint:()=>{confirms++;return {confirmed:false,reason:'not the field'};},
    decisions:[{action:'abort'}],
  });
  const {promise}=run(graph(),fake,options);
  await assert.rejects(promise,/aborted/);
  assert.match(fake.asked[0].message,/Could not confirm|not the field/);
  assert.equal(fake.sent.length,0);
  assert.equal(confirms,2);
});
