import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeHost, run } from './support/flow-harness.mjs';
import { normalizeFlow } from '../dist/host/flow/normalize.js';
import { pointPreview } from '../dist/host/model.js';
import { jpegSize } from '../dist/host/image.js';
import { desktop } from './support/jpeg.mjs';

const ok = { type: 'end', config: { result: 'success' } };
const stop = { type: 'end', config: { result: 'failure' } };
const verify = { mode: 'vision', prompt: 'Details for {{inputs.app}}', settleMs: 0, timeoutSec: 1, pollMs: 2000 };
const config = { target: 'Details', context: 'Installed apps, exact row {{inputs.app}}' };
const options = { inputs: { app: 'Demo' } };
const found = (x, y) => ({ found: true, x, y, reason: 'one Details button' });
const press = fake => fake.sent.flat().filter(e => e[0] === 'mouse_abs' && e[1] > 0);
const graph = (patch = {}, limits = {}) => ({
  version: 2, name: 'Inspect one app', start: 'open', limits,
  nodes: {
    open: { type: 'click', config, verify, retry: { times: 3 }, next: { next: 'ok', error: 'stop' }, ...patch },
    ok, stop,
  },
});

test('target click disregards old positions, corrects a wrong row before HID and maps the fresh point once', async () => {
  const raw = graph({ config: { ...config, x: .9, y: .8, space: 'target', button: 'right' } });
  const normalized = normalizeFlow(raw, { fallbackId: 'click' }).document;
  assert.deepEqual(normalized.nodes.open.config, { ...config, button: 'right', count: 1 });
  const fake = fakeHost({
    screens: ['many rows', 'details'],
    viewMapping: { left: .25, top: 0, right: .75, bottom: 1 },
    locate: ({ context, correction }) => {
      assert.equal(context, 'Installed apps, exact row Demo');
      if (correction) assert.match(correction, /wrong row/);
      return found(.625, correction ? .4 : .3);
    },
    confirmPoint: ({ y }) => ({ confirmed: y === .4, reason: 'wrong row' }),
    check: ({ condition }, frame) => ({ passed: condition === 'Details for Demo' && frame === 'details', reason: frame, raw: 'PASS' }),
  });
  const { state, promise } = run(raw, fake, options);
  assert.equal((await promise).result, 'success');
  assert.deepEqual(press(fake), [['mouse_abs', 2, .75, .4, 0, 0]]);
  assert.equal(state.visionCalls, 5);
  assert.equal(state.trace[0].status, 'retried');
});

test('a window moving during either model call invalidates the point and triggers bounded localization', async () => {
  for (const phase of ['locate', 'confirm']) {
    const fake = fakeHost({
      screens: ['left', 'right', 'details'],
      locate: (_, frame) => {
        if (phase === 'locate') fake.setScreen(1);
        return found(frame === 'left' ? .2 : .7, .45);
      },
      confirmPoint: () => {
        if (phase === 'confirm') fake.setScreen(1);
        return { confirmed: true };
      },
    });
    assert.equal((await run(graph(), fake, options).promise).result, 'success');
    assert.deepEqual(press(fake).map(e => e[2]), [.7]);
    assert.equal(fake.visionCalls.filter(([name]) => name === 'locate').length, 2);
  }
});

test('re-localization revalidates the precondition if the active window changed', async () => {
  const fake = fakeHost({
    screens: ['expected window', 'different app'],
    locate: () => { fake.setScreen(1); return found(.2, .3); },
    check: (_, frame) => ({ passed: frame === 'expected window', reason: frame, raw: 'PASS' }),
  });
  const { promise } = run(graph({ precondition: { ...verify, prompt: 'Installed apps' } }), fake, options);
  assert.equal((await promise).result, 'failure');
  assert.equal(fake.sent.length, 0);
  assert.equal(fake.visionCalls.filter(([name]) => name === 'check').length, 2);
});

test('ambiguous, blocked, missing, invalid and unconfirmed matches never click or use stale coordinates', async () => {
  for (const [locate, count, confirm] of [
    [{ found: false, ambiguous: true, reason: 'two identical rows' }, 1, 0],
    [{ found: false, reason: 'missing' }, 2, 0],
    [found(.02, .4), 2, 0],
    [found(.5, NaN), 2, 0],
    [found(.5, .4), 2, 2],
  ]) {
    const fake = fakeHost({
      locate, viewMapping: { left: .1, top: 0, right: .9, bottom: 1 },
      confirmPoint: () => ({ confirmed: false, reason: 'blocked' }),
    });
    const { promise } = run(graph(), fake, options);
    assert.equal((await promise).result, 'failure');
    assert.equal(fake.sent.length, 0);
    assert.equal(fake.visionCalls.filter(([name]) => name === 'locate').length, count);
    assert.equal(fake.visionCalls.filter(([name]) => name === 'confirm').length, confirm);
  }
});

test('manual re-locate re-observes and never lets a choice authorize a guessed position', async () => {
  let ready = false;
  const fake = fakeHost({
    locate: () => ready ? found(.6, .4) : { found: false, ambiguous: true, reason: 'ambiguous' },
    decisions: [request => {
      assert.equal(request.operatorOnly, true);
      assert.deepEqual(request.options, [{ name: 'relocate' }]);
      ready = true;
      return { action: 'choose', option: 'relocate' };
    }],
  });
  const { promise } = run(graph({ next: { next: 'ok' } }), fake, options);
  assert.equal((await promise).result, 'success');
  assert.equal(press(fake).length, 1);
});

test('missing, empty or secret row qualifiers and postconditions fail closed before the first model call', async () => {
  for (const opts of [{}, { inputs: { app: '  ' } }, { ...options, secretInputs: ['app'] }]) {
    const fake = fakeHost();
    const { promise } = run(graph(), fake, opts);
    assert.equal((await promise).result, 'failure');
    assert.equal(fake.visionCalls.length, 0);
    assert.equal(fake.sent.length, 0);
  }
  for (const spec of [undefined, { mode: 'none' }, { mode: 'change' }, { mode: 'image', image: 'x.jpg', maxByteDelta: 100 }]) {
    const result = normalizeFlow(graph({ verify: spec }), { fallbackId: 'check' });
    assert.ok(result.issues.some(issue => issue.message.includes('target click')));
  }
});

test('postcondition failure or uncertain HID delivery stops without replay, jump, repair or an error loop', async () => {
  for (const deliveryError of [false, true]) {
    const fake = fakeHost({ screens: ['rows', 'unrelated dialog'], check: () => ({ passed: false, reason: 'unexpected' }) });
    if (deliveryError) {
      const send = fake.host.device.control;
      fake.host.device.control = async events => { await send(events); throw new Error('timeout'); };
    }
    const { promise, state } = run(graph({ next: { next: 'ok', error: 'open' } }), fake, options);
    await assert.rejects(promise, /unconfirmed|uncertain/);
    assert.equal(press(fake).length, 1);
    assert.equal(fake.asked.length, 0);
    assert.equal(state.trace[0].status, 'failed');
    assert.equal(state.trace[0].target, undefined, 'the error edge was not followed');
    assert.ok(state.trace[0].before);
    if (!deliveryError) assert.ok(state.trace[0].after);
  }
});

test('a legacy locator binding is resolved again at click time after a window has moved', async () => {
  const raw = graph({ config: { x: '{{nodes.find.output.x}}', y: '{{nodes.find.output.y}}' } });
  raw.start = 'find';
  raw.nodes.find = { type: 'locate', config, next: { found: 'open', not_found: 'stop' } };
  const fake = fakeHost({
    screens: ['old', 'new', 'details'],
    locate: (_, frame) => { fake.setScreen(1); return found(frame === 'old' ? .1 : .7, .4); },
  });
  assert.equal((await run(raw, fake, options).promise).result, 'success');
  assert.deepEqual(press(fake).map(e => e[2]), [.7]);
  assert.deepEqual(fake.asked, []);
});

test('a stale legacy approval for a raw sequence is discarded, and a missing vision budget blocks HID', async () => {
  const fake = fakeHost({
    screens: ['before', 'moved'],
    decisions: [req => {
      assert.ok(req.evidence && req.operatorOnly);
      fake.setScreen(1);
      return { action: 'choose', option: 'confirmCoordinates' };
    }],
  });
  const raw = graph({ type: 'sequence', config: { events: [['mouse_abs', 1, .2, .5, 0, 0], ['mouse_abs', 0, .2, .5, 0, 0]] } });
  assert.equal((await run(raw, fake).promise).result, 'failure');
  assert.equal(fake.sent.length, 0);
  const limited = fakeHost();
  assert.equal((await run(graph({}, { maxVisionCalls: 2 }), limited, options).promise).result, 'failure');
  assert.equal(limited.sent.length, 0);
});

test('the point inspection worker produces a temporary full-row JPEG without changing the recording', async () => {
  const data = await desktop(85, { width: 1280, height: 900 });
  const original = data.slice();
  const marked = await pointPreview(data, { x: .65, y: .98 });
  assert.deepEqual(jpegSize(marked), { width: 1280, height: 640 });
  assert.deepEqual(data, original);
});

test('compression noise does not cost another localization, and a changed button invalidates a confirmed point', async () => {
  const initial = await desktop(90);
  const noise = await desktop(85);
  const changed = await desktop(90, { button: 35 });
  for (const [last, expected] of [[initial, 1], [changed, 2]]) {
    const frames = [initial, noise, last];
    const fake = fakeHost({ locate: found(.88, .24) });
    fake.host.device.snapshot = async () => ({ data: frames.shift() ?? last });
    const { promise } = run(graph({}, { actionSettleMs: 0 }), fake, options);
    assert.equal((await promise).result, 'success');
    assert.equal(fake.visionCalls.filter(([name]) => name === 'locate').length, expected);
    assert.equal(press(fake).length, 1);
  }
});

test('similar byte size and an inconclusive verdict containing PASS cannot confirm a click', async () => {
  for (const spec of [verify, { ...verify, mode: 'image', image: 'ref.jpg', maxByteDelta: 0 }]) {
    const fake = fakeHost({
      assets: { 'ref.jpg': new Uint8Array(10) }, // same length as the synthetic screen
      check: () => ({ passed: true, reason: 'unclear', raw: 'I cannot say PASS' }),
    });
    const { promise } = run(graph({ verify: spec }), fake, options);
    await assert.rejects(promise, /unconfirmed/);
    assert.equal(press(fake).length, 1);
  }
});

test('a near miss consumes the correction attempt and a second marked point must pass before input',async()=>{
  for(const accepted of [true,false]){
    let calls=0;
    const fake=fakeHost({
      locate:()=>{calls++;return found(.62,.37);},
      confirmPoint:({x})=>x===.62 ? {confirmed:false,reason:'just below the icon',suggestion:{x:.61,y:.35}} :
        {confirmed:accepted,reason:'independent check'},
    });
    await run(graph(),fake,options).promise;
    assert.equal(calls,1);
    assert.deepEqual(fake.visionCalls.filter(c=>c[0]==='confirm'),[['confirm',.62,.37],['confirm',.61,.35]]);
    assert.deepEqual(press(fake),accepted?[['mouse_abs',1,.61,.35,0,0]]:[]);
  }
});

test('when the window moves a local correction is discarded and the original target is located again',async()=>{
  let fake;
  fake=fakeHost({screens:['left','right','done'],
    locate:(_,s)=>s==='left'?found(.4,.55):found(.7,.55),
    confirmPoint:({x})=>{
      if(x===.4){fake.setScreen(1);return {confirmed:false,suggestion:{x:.41,y:.54},reason:'nearby'};}
      return {confirmed:x===.7,reason:'verified'};
    }});
  await run(graph(),fake,options).promise;
  assert.deepEqual(press(fake),[['mouse_abs',1,.7,.55,0,0]]);
});
