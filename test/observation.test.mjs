// The real polling logic with deterministic frames, a virtual sleep and a scripted provider.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeHost, run } from './support/flow-harness.mjs';
import { observe, observationStats } from '../dist/host/observation.js';
import { askVision } from '../dist/host/model.js';
import { sha256 } from '../dist/host/image.js';

const waitGraph = smartWait => ({
  version: 2, name: 'Loading', start: 'wait', limits: { smartWait },
  nodes: {
    wait: { type: 'wait_until', config: { condition: { vision: 'Ready' }, pollMs: 300, timeoutSec: 20 }, next: { ok: 'ok', timeout: 'stop' } },
    ok: { type: 'end', config: { result: 'success' } },
    stop: { type: 'end', config: { result: 'failure' } },
  },
});

function simulate(screens, smartWait) {
  const fake = fakeHost({
    screens, advanceOnSnapshot: true,
    check: (_, screen) => ({ passed: screen === 'ready', reason: screen, raw: screen }),
  });
  const saved = [];
  fake.host.saveShot = async tag => { saved.push(tag); return tag; };
  fake.host.observation = observationStats();
  return { fake, saved, ...run(waitGraph(smartWait), fake) };
}

test('smart waiting spends one decision for ten animation frames then a stable result, legacy polling is unchanged', async () => {
  const frames = [...Array.from({ length: 10 }, (_, index) => 'frame' + index), 'ready'];
  const legacy = simulate(frames, false);
  assert.equal((await legacy.promise).result, 'success');
  assert.equal(legacy.fake.visionCalls.length, 11);
  const local = simulate(frames, true);
  assert.equal((await local.promise).result, 'success');
  assert.equal(local.fake.snapshots, 12);
  assert.equal(local.fake.host.observation.localSamples, 11);
  assert.equal(local.fake.visionCalls.length, 1);
  assert.equal(local.saved.length, 1);
  assert.equal(local.state.visionCalls, 1);
});

test('a static loading page is not success, exact duplicates reuse verdict and saved evidence', async () => {
  const { fake, saved, promise } = simulate(['loading', 'loading', 'loading', 'loading', 'ready'], true);
  assert.equal((await promise).result, 'success');
  assert.equal(fake.visionCalls.length, 2);
  assert.equal(fake.host.observation.cacheHits, 2);
  assert.equal(saved.length, 2);
  assert.equal(fake.sent.length, 0);
});

test('continuous animation gets periodic semantic checks and can time out without succeeding', async () => {
  const now = Date.now;
  let clock = now();
  Date.now = () => clock;
  try {
    const frames = Array.from({ length: 200 }, (_, i) => 'moving-' + i);
    const fake = fakeHost({ screens: frames, advanceOnSnapshot: true, check: () => ({ passed: false, reason: 'loading', raw: 'FAIL' }) });
    fake.host.sleep = async ms => { clock += ms; };
    const { promise } = run(waitGraph(true), fake);
    assert.equal((await promise).result, 'failure');
    assert.ok(fake.visionCalls.length >= 2 && fake.visionCalls.length <= 7);
    assert.ok(fake.snapshots > fake.visionCalls.length);
  } finally {
    Date.now = now;
  }
});

test('action verification samples locally and never resends the action during an animation', async () => {
  const fake = fakeHost({
    screens: ['before', 'a', 'b', 'c', 'ready'], advanceOnSnapshot: true, advanceOnInput: false,
    check: (_, screen) => ({ passed: screen === 'ready', reason: screen, raw: screen }),
  });
  const doc = waitGraph(true);
  doc.limits.actionSettleMs = 0;
  doc.nodes.wait = { type: 'key', config: { key: 'Enter' }, verify: { mode: 'vision', prompt: 'Ready' }, next: { next: 'ok' } };
  const { promise } = run(doc, fake);
  assert.equal((await promise).result, 'success');
  assert.equal(fake.visionCalls.length, 1);
  assert.equal(fake.sent.length, 1);
});

test('change_then_stable compares with the previous attachment and bounds a silent screen', async () => {
  const runSamples = frames => observe({
    waitFor: 'change_then_stable', timeoutMs: 1800,
    previousHash: sha256(Buffer.from('start')),
    snapshot: async () => ({ data: Buffer.from(frames.shift() ?? 'start') }),
    sleep: async () => {},
  });
  const changed = await runSamples(['start', 'start', 'animation', 'ready', 'ready']);
  assert.deepEqual([changed.changed, changed.stable, changed.timedOut, changed.samples], [true, true, false, 5]);
  const still = await runSamples([]);
  assert.deepEqual([still.changed, still.stable, still.timedOut, still.samples], [false, true, true, 7]);
});

test('vision metrics count provider retry streams and only explicitly reported token usage', async () => {
  let calls = 0;
  const services = {
    llm: { async *stream() {
      if (++calls === 1) {
        yield { type: 'finish', reason: { kind: 'max-tokens' }, usage: { inputTokens: 3, outputTokens: 2 } };
      } else {
        yield { type: 'text-delta', text: 'PASS' };
        if (calls === 2) {
          yield { type: 'usage', totalTokens: 7 };
          yield { type: 'finish', reason: { kind: 'stop' }, usage: { total_tokens: 7 } };
        }
      }
    } },
    attachments: { saveImage: async () => ({ attachmentId: 'test' }) },
  };
  const observation = observationStats();
  const ask = () => askVision({ get: key => services[key] }, {
    data: Buffer.from('fixture'), prompt: 'ready', model: { provider: 'test', model: 'test' }, observation,
  });
  assert.equal(await ask(), 'PASS');
  assert.equal(await ask(), 'PASS');
  assert.equal(observation.modelRequests, 3);
  assert.equal(observation.tokens, 12);
  assert.equal(observation.usageReports, 2);
});

test('cancelled Linkr snapshots do not queue behind an unrelated slow request or reorder later calls', async t => {
  const { LinkrClient } = await import('../dist/host/linkr.js');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const original = globalThis.fetch;
  const calls = [];
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async url => {
    calls.push(url);
    if (calls.length === 1) {
      entered.resolve();
      await release.promise;
    }
    return new Response(Buffer.from([255, 216, 255, 217]));
  };
  const client = new LinkrClient('http://fixture.invalid', 'fake', { minIntervalMs: 0 });
  const first = client.snapshot();
  await entered.promise;
  const abort = new AbortController();
  const pending = client.snapshot(abort.signal);
  const last = client.snapshot();
  abort.abort();
  await assert.rejects(pending, /abort/i);
  assert.equal(calls.length, 1);
  release.resolve();
  await Promise.all([first, last]);
  assert.equal(calls.length, 2);
});

test('an exhausted visual budget does not count a phantom call or send an unverifiable action', async () => {
  const fake = fakeHost();
  const graph = {
    version: 2, name: 'Bounded', limits: { maxVisionCalls: 1, actionSettleMs: 0 }, start: 'look',
    nodes: {
      look: { type: 'vision_check', config: { prompt: 'Ready' }, next: { true: 'act', false: 'fail' } },
      act: { type: 'key', config: { key: 'Enter' }, verify: { mode: 'vision', prompt: 'Done' }, next: { next: 'ok', error: 'fail' } },
      ok: { type: 'end', config: { result: 'success' } }, fail: { type: 'end', config: { result: 'failure' } },
    },
  };
  const { state, promise } = run(graph, fake);
  assert.equal((await promise).result, 'failure');
  assert.equal(state.visionCalls, 1);
  assert.equal(fake.sent.length, 0);
});

test('DSH disjoint cache buckets are counted once, even with cumulative reports and reasoning', async () => {
  const { recordUsage } = await import('../dist/host/model.js');
  const stats = observationStats();
  const usage = {inputTokens:100,outputTokens:20,cacheReadTokens:50,cacheWriteTokens:10,reasoningTokens:4};
  recordUsage(stats,usage);
  assert.equal(stats.tokens,180);
  recordUsage(stats,{...usage,totalTokens:180});
  assert.equal(stats.tokens,360);
  recordUsage(stats,{prompt_tokens:160,completion_tokens:20,cacheReadTokens:50});
  assert.equal(stats.tokens,540);
  assert.equal(stats.cacheReadTokens,150);
  assert.equal(stats.cacheWriteTokens,20);
  assert.equal(stats.usageReports,3);
});

test('model capabilities preserve unknowns, preflight text-only routes and use the chosen effort only where supported',async()=>{
  const { describeModel,listAvailableModels }=await import('../dist/host/model.js');
  const observation=observationStats(), requests=[];
  let saved=0;
  const services={
    agentDefaultModel:{currentSelection:()=>({provider:'mock',model:'photo',reasoningEffort:'low'})},
    llm:{
      listProviders:()=>[{id:'mock'}],
      listModels:()=>[{id:'unknown'},{id:'text',inputModalities:['text']}],
      resolveModelInfo:async (_provider,model)=>({
        inputModalities:model==='text'?['text']:['text','image'],
        reasoning:{efforts:[{id:'low',name:'Fast'}]},context:{contextWindow:4096}
      }),
      imageRequestPricing:()=>({priceImages:()=>[{visualTokens:28}]}),
      async *stream(args){requests.push(args);yield {type:'text-delta',text:'ok'};yield {type:'usage',usage:{totalTokens:56}};},
    },
    attachments:{saveImage:async()=>{saved++;return {attachmentId:'demo'};}},
  };
  const ctx={get:k=>services[k]};
  const list=await listAvailableModels(ctx);
  assert.deepEqual(list.models.map(m=>m.supportsImage),[undefined,false]);
  const info=await describeModel(ctx);
  assert.deepEqual(info.efforts,[{id:'low',name:'Fast'}]);
  assert.equal(info.contextWindow,4096);
  const request={data:new Uint8Array([1]),prompt:'test',observation};
  await assert.rejects(askVision(ctx,{...request,model:{provider:'mock',model:'text'}}),/仅支持文本/);
  assert.equal(saved,0);
  await askVision(ctx,request);
  await askVision(ctx,{...request,reasoningEffort:'unknown'});
  assert.deepEqual(requests.map(r=>r.reasoningEffort),['low',undefined]);
  assert.equal(observation.estimatedImageTokens,56);
  assert.equal(observation.tokens,112);
  assert.equal(observation.pricedImages,2);
});

test('pending Linkr preview yields to input without canceling evidence or reordering controls', async t => {
  const { LinkrClient } = await import('../dist/host/linkr.js');
  const entered = Promise.withResolvers(), release=Promise.withResolvers();
  const original=globalThis.fetch, calls=[];
  t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async(url,opts)=>{
    if(url.endsWith('/control')){
      calls.push(JSON.parse(opts.body).events[0][2]);
      return new Response('{"code":0}');
    }
    calls.push('snapshot');
    if(calls.length===1){entered.resolve();await release.promise;}
    return new Response(Buffer.from([255,216,255,217]));
  };
  const client=new LinkrClient('http://fixture.invalid','fake',{minIntervalMs:0});
  const first=client.snapshot();
  await entered.promise;
  const poll=client.pollPreview();
  const down=client.control([['keyboard','ShiftLeft',true]]);
  const up=client.control([['keyboard','ShiftLeft',false]]);
  const evidence=client.snapshot();
  assert.equal(await poll,undefined);
  release.resolve();
  await Promise.all([first,down,up,evidence]);
  assert.deepEqual(calls,['snapshot',true,false,'snapshot']);
});
