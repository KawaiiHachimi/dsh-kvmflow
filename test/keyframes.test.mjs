import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeHost, run } from './support/flow-harness.mjs';
import { normalizeFlow, flowToYaml } from '../dist/host/flow/normalize.js';
import { portsForNode } from '../dist/host/flow/schema.js';
import { keySteps, summarizeSteps } from '../dist/host/review.js';
import { clickEvents, keyChord } from '../dist/host/linkr.js';
import { classifyWithVision } from '../dist/host/model.js';

const ok = { type: 'end', config: { result: 'success' } };
const fail = { type: 'end', config: { result: 'failure' } };
const verify = { mode: 'vision', prompt: 'Demo settings page', settleMs: 0, pollMs: 1500, timeoutSec: 1 };
const nav = target => ({ type: 'click', target, context: 'Demo', navigation: true });
const point = { found: true, x: .45, y: .4, navigation: true, simple: true, reason: 'one clear menu' };
const task = (actions, extra = {}) => ({ type: 'task', config: { actions }, verify, next: { next: 'ok', error: 'fail' }, ...extra });
const graph = (start, more = {}, limits = {}) => ({
  version: 2, name: 'Fixture', start: 'start', limits: { smartWait: true, ...limits }, nodes: { start, ...more, ok, fail },
});
const normalize = doc => normalizeFlow(doc, { fallbackId: 'demo' });
const calls = fake => fake.visionCalls.map(call => call[0]);

test('same two inputs and final evidence, menu navigation halves vision calls on two display mappings', async () => {
  const click = (target, prompt, next) => ({ type: 'click', config: { target, context: 'Demo' }, verify: { ...verify, prompt }, next: { next } });
  for (const viewMapping of [undefined, { left: .25, top: 0, right: .75, bottom: 1 }]) {
    const setup = { screens: ['desktop', 'menu', 'settings'], locate: point, viewMapping };
    const baseline = fakeHost(setup), compact = fakeHost(setup);
    const classic = run(graph(click('Menu', 'Menu opened', 'more'), { more: click('Settings', verify.prompt, 'ok') }), baseline);
    const reduced = run(graph(task([nav('Menu'), nav('Settings')])), compact);
    assert.equal((await classic.promise).result, 'success');
    assert.equal((await reduced.promise).result, 'success');
    assert.deepEqual(baseline.sent, compact.sent);
    assert.equal(compact.sent.length, 2);
    assert.deepEqual([classic.state.visionCalls, reduced.state.visionCalls], [6, 3]);
    assert.deepEqual(calls(compact), ['locate', 'locate', 'check']);
    assert.ok(compact.snapshots < baseline.snapshots);
    assert.deepEqual(reduced.state.trace[0].output.actions, ['click', 'click']);
    assert.ok(reduced.state.trace[0].before && reduced.state.trace[0].after);
  }
});

test('navigation fast path needs both opt-in and unique low-risk evidence on an unchanged frame', async () => {
  for (const [config, match] of [
    [{ target: 'OK' }, point], [nav('Settings'), { ...point, simple: false }],
    [nav('Delete'), { ...point, navigation: false }], [{ ...nav('Menu'), count: 2 }, point],
  ]) {
    const fake = fakeHost({ locate: match });
    await run(graph({ type: 'click', config, verify, next: { next: 'ok' } }), fake).promise;
    assert.deepEqual(calls(fake), ['locate', 'confirm', 'check']);
  }
  const fake = fakeHost({ locate: { ...point, navigation: false } });
  const { promise } = run(graph(task([nav('Submit'), nav('Continue')])), fake);
  assert.equal((await promise).result, 'failure');
  assert.equal(fake.sent.length, 0);
});

test('no replay of a partially executed task even with retries and a back edge', async () => {
  const fake = fakeHost({ locate: ({ target }) => target === 'Menu' ? point : { ambiguous: true, reason: 'two rows' } });
  const raw = task([nav('Menu'), nav('Settings')], { next: { next: 'ok', error: 'start' }, retry: { times: 4 } });
  await assert.rejects(run(graph(raw), fake).promise, /Task stopped/);
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.asked.length, 0);
  const limited = fakeHost({ locate: point });
  const capped = graph(task([nav('A'), nav('B')]), {}, { maxVisionCalls: 2 });
  assert.equal((await run(capped, limited).promise).result, 'failure');
  assert.equal(limited.sent.length, 0);
});

const fill = { type: 'text', target: 'App search', context: 'Installed apps', selectAll: 'ctrl', text: '{{inputs.app}}' };
test('targeted input checks live focus before select-all and typing, without echoing the value', async () => {
  for (const focused of [false, true]) {
    const fake = fakeHost({ locate: { ...point, focused }, screens: ['list', 'focus', 'results'] });
    const node = { type: 'text', config: fill, verify, next: { next: 'ok' } };
    const { state, promise } = run(graph(node), fake, { inputs: { app: 'SyntheticName' } });
    if (focused) {
      assert.equal((await promise).result, 'success');
      assert.equal(fake.sent.length, 2);
      assert.deepEqual(fake.sent[1].slice(0, 5), keyChord(['ControlLeft', 'KeyA']));
      assert.ok(fake.sent[1].some(e => e[0] === 'text' && e[1] === 'SyntheticName'));
    } else {
      await assert.rejects(promise, /focus/);
      assert.equal(fake.sent.length, 1);
    }
    assert.ok(!JSON.stringify(state.trace).includes('SyntheticName'));
  }
});

test('task branches round-trip through v2, route through a single judgment, and unknown never infers absence', async () => {
  const node = task([fill], { config: { actions: [fill], prompt: 'Demo results', labels: { unique: 'one match', absent: 'empty list' } },
    next: { unique: 'ok', absent: 'fail', unknown: 'fail' }, verify: undefined });
  const normalized = normalize(graph(node));
  assert.deepEqual(normalized.issues, []);
  assert.deepEqual(portsForNode('task', normalized.document.nodes.start.config).map(p => p.name), ['unique', 'absent', 'unknown', 'error']);
  assert.deepEqual(normalize(flowToYaml(normalized.document)).document.nodes.start, normalized.document.nodes.start);
  for (const label of ['unique', 'invalid']) {
    const fake = fakeHost({ locate: { ...point, focused: true }, classify: () => ({ label, reason: 'list' }) });
    const { promise, state } = run(graph(node), fake, { inputs: { app: 'demo' } });
    assert.equal((await promise).result, label === 'unique' ? 'success' : 'failure');
    assert.equal(state.trace[0].port, label === 'unique' ? 'unique' : 'unknown');
    assert.deepEqual(calls(fake), ['locate', 'confirm', 'locate', 'classify']);
  }
});

test('a state observation can supply fields and a one-use exact-frame candidate, but cannot act on changed pixels', async () => {
  for (const moved of [false, true]) {
    const fake = fakeHost({
      screens: ['list', 'moved', 'details'], locate: { ...point, x: .8 },
      classify: (_frame, request) => {
        assert.equal(request.targets.unique.target, 'Details');
        if (moved) fake.setScreen(1);
        return { label: 'unique', reason: 'one row', values: { name: 'Demo' }, candidate: point };
      },
    });
    const raw = graph({ type: 'vision_classify', config: { prompt: 'Which list?', labels: { unique: 'one row' }, share: true, fields: ['name'] },
      next: { unique: 'details', unknown: 'fail' } },
      { details: { type: 'click', config: { target: 'Details' }, verify, next: { next: 'ok' } } });
    const { promise, state } = run(raw, fake);
    assert.equal((await promise).result, 'success');
    assert.equal(state.trace[0].output.values.name, 'Demo');
    assert.equal(fake.sent[0][0][2], moved ? .8 : point.x);
    assert.equal(calls(fake).filter(k => k === 'locate').length, moved ? 1 : 0);
    assert.ok(calls(fake).includes('confirm'));
  }
});

test('one structured state reply cannot invent a route or leak unrequested fields', async () => {
  const request = { data: new Uint8Array(), labels: { found: 'one row' }, targets: { found: { target: 'More' } }, fields: ['name'], strict: true };
  let reply = 'not found';
  const services = {
    attachments: { saveImage: async () => ({ attachmentId: 'fixture' }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock' }) },
    llm: { async *stream() { yield { type: 'text-delta', text: reply }; } },
  };
  const read = () => classifyWithVision({ get: k => services[k] }, request);
  assert.equal((await read()).label, 'unknown');
  reply = JSON.stringify({ label: 'found', values: { name: 'demo', other: 'unused' }, candidate: { status: 'unique', ...point } });
  const state = await read();
  assert.deepEqual(state.values, { name: 'demo' });
  assert.equal(state.candidate.x, point.x);
});

test('scroll until uses only the observed viewport, handles no movement and enforces the scroll limit', async () => {
  const node = { type: 'scroll', config: { until: 'Demo', area: 'Apps', wheelY: 2, maxScrolls: 2 }, next: { next: 'ok', error: 'fail' } };
  for (const [screens, n, success] of [[['yes'], 0, true], [['a','yes'],1,true], [['a'],1,false], [['a','b','c','yes'],2,false]]) {
    const fake = fakeHost({ screens, viewMapping: { left: .25, top: 0, right: .75, bottom: 1 },
      locate: (req, frame) => frame === 'yes' ? point : { found: false, scrollPoint: { x: .625, y: .6 } } });
    assert.equal((await run(graph(node), fake).promise).result, success ? 'success' : 'failure');
    assert.equal(fake.sent.length, n);
    for (const events of fake.sent) assert.deepEqual(events, [['mouse_abs', 0, .75, .6, 2, 0]]);
  }
});

test('task config rejects raw coordinates, mixed sequences, intermediate submissions and unverified steps', () => {
  for (const node of [
    task([{ type: 'click', x: .1, y: .1 }]), task([{ type: 'sequence', events: [] }]),
    task([{ ...fill, submit: true }, nav('Next')]), task([{ type: 'click', target: 'Save' }, nav('Next')]),
    task([nav('Menu')], { verify: { mode: 'change' } }),
  ]) assert.ok(normalize(graph(node)).issues.length);
});

test('recorded gestures become one reviewed proposal, variable inputs stay out of the summary and gaps cannot be merged', () => {
  const events = [];
  function append(batch, clickTarget) {
    for (const [i,event] of batch.entries()) events.push({ seq: events.length + 1, event, at: 1, source: 'ai', ...(i === 0 ? { clickTarget } : {}) });
  }
  append(clickEvents(.3,.4), nav('Menu'));
  append(clickEvents(.5,.2), nav('Search'));
  append(keyChord(['ControlLeft','KeyA']));
  append([['text', 'user-specific-fixture']]);
  const recording = { steps: [], events };
  const steps = keySteps(recording);
  const summaries = summarizeSteps(recording, steps);
  assert.equal(summaries[0].proposal.type, 'task');
  assert.equal(summaries[0].proposal.actions[1].text, '{{inputs.value16}}');
  assert.equal(summaries[0].proposal.actions[1].selectAll, 'ctrl');
  assert.ok(!JSON.stringify(summaries).includes('user-specific-fixture'));
  events.splice(6, 1);
  assert.equal(summarizeSteps(recording, steps)[0].proposal, undefined);
});

test('OCR is optional scheduling evidence only. Missing, unavailable and false-positive OCR still require a screen judgment', async () => {
  const node = { type: 'wait_until', config: { condition: { vision: 'Demo list is ready' }, ocrHint: 'Demo', pollMs: 300, timeoutSec: 20 },
    next: { ok: 'ok', timeout: 'fail' } };
  for (const mode of ['no hardware', 'failed', 'early hit', 'miss']) {
    let reads = 0, calls = 0;
    const fake = fakeHost({ advanceOnSnapshot: true, screens: ['one', 'two', 'three'],
      check: () => ({ passed: ++calls === 3, reason: 'visual check', raw: calls === 3 ? 'PASS' : 'FAIL' }) });
    if (mode !== 'no hardware') fake.host.device.ocrContains = async text => {
      reads++;
      assert.equal(text, 'Demo');
      if (mode === 'failed') throw new Error('offline');
      return mode === 'early hit';
    };
    const { promise } = run(graph(node, {}, { smartWait: false }), fake);
    assert.equal((await promise).result, 'success');
    assert.equal(calls, 3);
    assert.equal(reads, ({ 'no hardware': 0, failed: 1, 'early hit': 2, miss: 4 })[mode]);
  }
});

test('explicit no action and unknown outcomes remain distinct from regular success or failure', async () => {
  for (const disposition of ['noop', 'uncertain']) {
    const fake = fakeHost();
    const { promise } = run(graph({ type: 'end', config: { result: disposition } }), fake);
    const outcome = await promise;
    assert.equal(outcome.disposition, disposition);
    assert.equal(outcome.result, disposition === 'noop' ? 'success' : 'failure');
    assert.equal(fake.sent.length, 0);
  }
});

test('a leading shortcut is checked on its own screen before the following navigation', async () => {
  const lead = { type: 'shortcut', keys: ['MetaLeft', 'KeyI'], expect: 'Settings visible' };
  const fake = fakeHost({ screens: ['Desktop', 'Settings', 'Apps'], locate: point });
  const { promise } = run(graph(task([lead, nav('Apps')])), fake);
  assert.equal((await promise).result, 'success');
  assert.deepEqual(fake.sent[0], keyChord(lead.keys));
  assert.deepEqual(calls(fake), ['check', 'locate', 'check']);
  assert.equal(fake.visionCalls[0][1], lead.expect);
  assert.ok(normalize(graph(task([{ ...lead, expect: '' }, nav('Apps')]))).issues.length);
});

test('changing or ambiguous navigation falls back to point verification or a safe stop', async () => {
  const fake = fakeHost({ screens: ['old', 'new', 'settings'], locate: (_, screen) => {
    if (screen === 'old') fake.setScreen(1);
    return { ...point, x: screen === 'old' ? .1 : .7 };
  } });
  assert.equal((await run(graph(task([nav('Settings')])), fake).promise).result, 'success');
  assert.deepEqual(calls(fake), ['locate', 'locate', 'confirm', 'check']);
  assert.equal(fake.sent[0][0][2], .7);
  const blocked = fakeHost({ locate: { ...point, ambiguous: true } });
  assert.equal((await run(graph(task([nav('Settings')])), blocked).promise).result, 'failure');
  assert.equal(blocked.sent.length, 0);
});

test('a blinking caret can return to the exact frame without a new inference, persistent changes cannot', async () => {
  const {stillCurrent} = await import('../dist/host/flow/target.js');
  const a = {hash:'a',data:new Uint8Array([1])};
  const b = {hash:'b',data:new Uint8Array([2])};
  const sleeps = [];
  const samples = [b, b, a];
  const back = await stillCurrent(a, async () => samples.shift(), undefined, async ms => sleeps.push(ms));
  assert.equal(back.match,true);
  assert.deepEqual(sleeps,[220,300]);
  const different = await stillCurrent(a, async () => b, undefined, async () => {});
  assert.equal(different.match,false);
});

test('an active composition blocks typing even when the field has keyboard focus', async () => {
  const fake = fakeHost({locate:{...point, focused:true,composing:true}});
  const node = {type:'text',config:fill,verify,next:{next:'ok'}};
  await assert.rejects(run(graph(node),fake,{inputs:{app:'demo'}}).promise,/composing/);
  assert.equal(fake.sent.length,1);
  assert.equal(fake.sent.flat().some(e=>e[0]==='text'),false);
});

test('reviewed setup gestures compile to visible three-way guards, with no bypass for an approval', async()=>{
  const { linearFlow }=await import('../dist/host/flow/convert.js');
  const draft=linearFlow({id:'fixture',name:'Example',prepare:true,nodes:[
    {id:'mode',name:'切换到英文输入法',type:'key',config:{key:'ShiftLeft'},verify:{...verify,prompt:'输入模式为英文'}},
    {id:'maximize',name:'Maximize window',type:'click',config:{target:'Maximize',context:'Editor title bar'},verify:{...verify,prompt:'Editor is maximized'}},
    {id:'commit',name:'Approve',type:'click',config:{target:'Approve',context:'Maximize dialog'},verify},
  ]});
  assert.deepEqual(draft.issues,[]);
  const doc=draft.document;
  assert.equal(doc.start,'check_mode');
  assert.equal(doc.nodes.check_mode.next.ready,'check_maximize');
  assert.equal(doc.nodes.check_maximize.next.ready,'commit');
  assert.equal(doc.nodes.check_commit,undefined);
  for (const [labels,counts] of [[['ready','ready'],1],[['needed','needed'],3],[['unknown','ready','needed'],2]]) {
    const fake=fakeHost({
      classify:()=>({label:labels.shift(),reason:'Screen state'}),
      decisions:[{action:'choose',option:'recheck'}],
    });
    const {promise}=run(doc,fake);
    assert.equal((await promise).result,'success');
    assert.equal(fake.sent.length,counts);
    assert.equal(fake.asked.length,counts===2?1:0);
  }
});

test('postcondition checks can locate the immediate next control but never skip point inspection',async()=>{
  const raw=graph({type:'shortcut',config:{keys:['MetaLeft','KeyI']},verify,next:{next:'details'}},
    {details:{type:'click',config:{...nav('Details')},verify,next:{next:'ok'}}});
  for(const moved of [false,true]) {
    const fake=fakeHost({screens:['desktop','list','new-list','details'],
      check:request=>{
        if(request.nextTarget){
          assert.equal(request.nextTarget.target,'Details');
          if(moved)fake.setScreen(2);
        }
        return {passed:true,reason:'ok',raw:'PASS',candidate:point};
      },locate:{...point,simple:false,x:.87}
    });
    assert.equal((await run(raw,fake).promise).result,'success');
    assert.equal(fake.sent.length,2);
    assert.equal(fake.sent[1][0][2],moved?.87:point.x);
    assert.equal(calls(fake).filter(x=>x==='locate').length,moved?1:0);
    assert.equal(calls(fake).filter(x=>x==='confirm').length,1);
  }
});

test('optional read-ahead cannot turn a failed, ambiguous or malformed verification into a point',async()=>{
  const {verifyWithVision}=await import('../dist/host/model.js');
  let text='';
  const deps={attachments:{saveImage:async()=>({})},llm:{async *stream(){yield {type:'text-delta',text};}}};
  const ask=()=>verifyWithVision({get:k=>deps[k]},{model:{provider:'mock',model:'mock'},data:new Uint8Array(),
    condition:'Menu visible',nextTarget:{target:'Item'}});
  const hint='POINT {"status":"unique","x":0.65,"y":0.23,"simple":true}';
  text='PASS\nMenu is visible\n'+hint;
  const ok=await ask();
  assert.equal(ok.candidate.x,.65);
  assert.equal(ok.candidate.simple,false);
  assert.equal(ok.reason,'Menu is visible');
  for(const bad of ['FAIL\nStill loading\n'+hint, 'PASS\nMenu visible\nPOINT {"status":"ambiguous","x":0.45,"y":0.45}', 'PASS\nOk\nPOINT incomplete']){
    text=bad;
    assert.equal((await ask()).candidate,undefined);
  }
});

test('a transition label with both input modes uses the destination rather than pressing Shift twice',async()=>{
  const {preparationFor}=await import('../dist/host/flow/preparation.js');
  const action={type:'key',key:'ShiftLeft'};
  const english=preparationFor(action,'切换到英文输入法','输入法指示从“中”变为“英”');
  assert.match(english.ready,/English/);
  assert.match(english.needed,/Chinese/);
  const chinese=preparationFor(action,'Change input mode','Switch from English to Chinese');
  assert.match(chinese.ready,/Chinese/);
  assert.equal(preparationFor(action,'Input mode','English or Chinese'),undefined);
});

test('generated candidate branches require an operator; an optional dialog has a positive next-state guard',async()=>{
  const {linearFlow}=await import('../dist/host/flow/convert.js');
  for(const alternative of ['skip','noop']){
    const draft=linearFlow({id:'branch',name:'branch',nodes:[
      {id:'open',type:'click',name:'Open',config:{target:'Open'},verify:{...verify,prompt:'Prompt visible'}},
      {id:'confirm',type:'click',name:'Approve',config:{target:'Approve'},verify,
        guard:{title:'Prompt',ready:'The intended document is open',needed:'The matching prompt is visible',alternative}},
    ]});
    assert.deepEqual(draft.issues,[]);
    const doc=draft.document;
    assert.match(doc.nodes.open.verify.prompt,/intended document/);
    const f=fakeHost({classify:()=>({label:'ready',reason:'Already open'}),decisions:[{action:'choose',option:'accept'}]});
    const result=await run(doc,f).promise;
    assert.equal(f.asked.length,1);
    assert.equal(f.asked[0].operatorOnly,true);
    assert.equal(f.sent.length,1);
    assert.equal(result.result,'success');
    assert.equal(result.disposition,alternative==='noop'?'noop':undefined);
  }
});

test('layout repair checks exact visibility first, only maximizes a confirmed narrow window, and pauses on ambiguity',async()=>{
  const {compileRepair}=await import('../dist/host/flow/repair.js');
  const {document}=normalize(graph(
    {type:'shortcut',config:{keys:['MetaLeft','KeyI']},verify,next:{next:'tools'}},
    {tools:{type:'click',config:nav('Tools'),verify,next:{next:'ok'}}}));
  const proposed=compileRepair(document,JSON.stringify({reason:'Hidden sidebar',edits:[
    {id:'start',verify:'Preferences opened'},{id:'tools',prepareBefore:{target:'Maximize',context:'Preferences title bar',ready:'Tools visible',needed:'Narrow window with sidebar hidden and Maximize available'}}]})).document;
  for (const [labels,expected,questions] of [[['ready'],['Tools'],0],[['needed'],['Maximize','Tools'],0],[['unknown','ready'],['Tools'],1]]){
    const clicks=[];
    const f=fakeHost({classify:()=>({label:labels.shift(),reason:'Window'}),
      decisions:[{action:'choose',option:'recheck'}],
      locate:request=>{clicks.push(request.target);return point;}});
    const result=await run(proposed,f).promise;
    assert.equal(result.result,'success');
    assert.deepEqual(clicks,expected);
    assert.equal(f.asked.length,questions);
    if(questions)assert.equal(f.asked[0].operatorOnly,true);
  }
  assert.equal(document.nodes.start.next.next,'tools');
  for(const edit of [{id:'start',action:'delete'},{id:'tools',maximizeBefore:'{{inputs.secret}}'},
    {id:'tools',verify:'{{inputs.password}}'},{id:'unknown',verify:'Anything'},{id:'ok',maximizeBefore:'Document'}]){
    assert.throws(()=>compileRepair(document,JSON.stringify({reason:'Demo',edits:[edit]})));
  }
});

test('preparation candidates reject arbitrary controls, and refuse to dispatch if navigation is not reconfirmed',async()=>{
  const {compileRepair}=await import('../dist/host/flow/repair.js');
  const {document}=normalize(graph({type:'click',config:nav('Item'),verify,next:{next:'ok'}}));
  const edit=target=>JSON.stringify({reason:'Collapsed navigation',edits:[{id:'start',prepareBefore:{
    target,context:'Active sidebar',ready:'Item is visible',needed:'Sidebar is collapsed and expander is visible'}}]});
  for(const action of ['Delete','允许','{{secret}}','Item']) assert.throws(()=>compileRepair(document,edit(action)));
  const candidate=compileRepair(document,edit('Expand')).document;
  const f=fakeHost({classify:()=>({label:'needed',reason:'Collapsed'}),locate:{...point,navigation:false},
    decisions:[{action:'abort'}]});
  await assert.rejects(run(candidate,f).promise,/aborted/i);
  assert.equal(f.sent.length,0);
});

test('repair edits for the same node combine without confusing the original target and preparation scope',async()=>{
  const {compileRepair,repairRequest}=await import('../dist/host/flow/repair.js');
  const {document}=normalize(graph({type:'shortcut',config:{keys:['MetaLeft','KeyI']},verify,next:{next:'tools'}},
    {tools:{type:'click',config:nav('Tools'),verify,next:{next:'ok'}}}));
  const request=repairRequest(document,{nodeId:'start',reason:'Narrow window',workflowId:'demo',shot:undefined},'');
  const {nodes}=JSON.parse(request.prompt.split('\n').at(-1));
  assert.deepEqual(nodes.find(n=>n.id==='start').allowed,['verify']);
  assert.deepEqual(nodes.find(n=>n.id==='tools').allowed,['verify','context','prepareBefore','pathBefore']);
  assert.deepEqual(request.tool.parameters.properties.edits.items.properties.id.enum,['start','tools']);
  const prep={target:'Expand',context:'Editor sidebar',ready:'Tools visible',needed:'Tools group is folded'};
  const checks={id:'start',verify:{mode:'vision',prompt:'Editor opened'}};
  for(const edits of [
    [{id:'tools',context:'Left group',prepareBefore:prep}],
    [{id:'tools',context:'Left group'},{id:'tools',prepareBefore:prep}],
    [{id:'tools',prepareBefore:prep},{id:'tools',context:'Left group'},{id:'tools',prepareBefore:prep}],
  ]){
    const result=compileRepair(document,JSON.stringify({reason:'Sidebar\ncollapsed',edits:[checks,...edits]}),request.ids);
    assert.equal(result.document.nodes.tools.config.context,'Demo · Left group');
    assert.equal(result.document.nodes.reveal_tools.config.context,'Editor sidebar');
    assert.equal(result.document.nodes.start.verify.prompt,'Editor opened');
    assert.equal(result.changes.length,3);
    assert.equal(result.reason,'Sidebar collapsed');
    assert.equal(document.nodes.tools.config.context,'Demo');
  }
  const fail=edits=>compileRepair(document,JSON.stringify({reason:'Test',edits}),request.ids);
  assert.throws(()=>fail([{id:'tools',context:'A'},{id:'tools',context:'B'}]),{code:'INVALID_REPAIR_CONFLICT'});
  assert.throws(()=>fail([{id:'tools',verify:{mode:'none',prompt:'Anything'}}]),{code:'INVALID_REPAIR_UNSAFE'});
  assert.throws(()=>fail([{id:'tools',prepareBefore:{...prep,target:'Submit'}}]),{code:'INVALID_REPAIR_UNSAFE'});
  assert.throws(()=>fail([{id:'tools',verify:'{{inputs.unapproved}}'}]),{code:'INVALID_REPAIR_TEMPLATE'});
});

test('repair scope and node capabilities agree and exclude unrelated actions',async()=>{
  const {repairRequest,compileRepair}=await import('../dist/host/flow/repair.js');
  const click=next=>({type:'click',config:nav('Section'),verify,next:{next}});
  const {document}=normalize(graph({type:'shortcut',config:{keys:['MetaLeft','KeyI']},verify,next:{next:'sidebar'}},
    {sidebar:click('list'), list:click('later'), later:{...click('ok'),name:'Unrelated detail'}}));
  const request=repairRequest(document,{nodeId:'start',reason:'Missing sidebar'},'');
  assert.deepEqual([...request.ids],['start','sidebar','list']);
  assert.doesNotMatch(request.prompt,/Unrelated detail/);
  assert.throws(()=>compileRepair(document,JSON.stringify({reason:'Demo',edits:[{id:'later',verify:'Changed'}]}),request.ids),
    {code:'INVALID_REPAIR_NODE'});
});

const expandStage={target:'Expand',context:'Navigation header',ready:'Navigation is open',needed:'Collapsed navigation has an expander'};
const maximizeStage={target:'Maximize',context:'Editor title bar',ready:'Editor is maximized with Restore button',needed:'Restored editor window has a Maximize button'};
const docWithTools=()=>normalize(graph(
  {type:'shortcut',config:{keys:['MetaLeft','KeyI']},verify,next:{next:'tools'}},
  {tools:{type:'click',config:nav('Tools'),verify,next:{next:'ok'}}})).document;

test('repairing a repair replaces the owned branch, retains IDs and routes failures at any helper to the business click',async()=>{
  const {compileRepair,repairRequest,failureOf}=await import('../dist/host/flow/repair.js');
  const propose=stage=>JSON.stringify({reason:'Visibility',edits:[{id:'tools',prepareBefore:stage}]});
  const original=compileRepair(docWithTools(),propose(expandStage)).document;
  const before=structuredClone(original);
  for(const nodeId of ['tools','prepare_tools','reveal_tools','inspect_tools']){
    const request=repairRequest(original,{nodeId,reason:'Cut off'},'Check window size instead');
    const {failure,nodes}=JSON.parse(request.prompt.split('\n').at(-1));
    const item=nodes.find(n=>n.id==='tools');
    assert.equal(failure.id,'tools');
    assert.equal(item.existingPath[0].target,'Expand');
    assert.ok(item.allowed.includes('prepareBefore'));
    assert.ok(item.allowed.includes('pathBefore'));
    assert.ok(!request.ids.has('reveal_tools'));
    assert.equal(nodes.find(n=>n.id==='start').next,'tools');
  }
  assert.equal(failureOf({schema:2,status:'paused',awaiting:{nodeId:'inspect_tools',kind:'human',options:[{name:'recheck'}],operatorOnly:true}}).nodeId,'inspect_tools');
  const {document,changes}=compileRepair(original,propose(maximizeStage));
  assert.equal(changes[0].previous[0].target,'Expand');
  assert.equal(changes[0].stages[0].target,'Maximize');
  assert.deepEqual(Object.keys(document.nodes),Object.keys(original.nodes));
  assert.equal(document.nodes.reveal_tools.config.target,'Maximize');
  assert.equal(document.nodes.reveal_tools.config.navigationOnly,true);
  assert.equal(document.nodes.reveal_tools.verify.prompt,maximizeStage.ready);
  assert.equal(document.nodes.prepare_tools.config.labels.needed,maximizeStage.needed);
  assert.equal(document.nodes.inspect_tools.config.operatorOnly,true);
  assert.ok(!JSON.stringify(document).includes('Navigation header'));
  assert.deepEqual(original,before);
  assert.deepEqual(document.nodes.tools,before.nodes.tools);
  assert.deepEqual(document.nodes.start,before.nodes.start);
  for(const [labels,expected] of [[['ready'],['Tools']],[['needed'],['Maximize','Tools']],[['unknown','needed'],['Maximize','Tools']]]){
    const clicks=[];
    const f=fakeHost({classify:()=>({label:labels.shift(),reason:'State'}),locate:r=>{clicks.push(r.target);return point},
      decisions:[{action:'choose',option:'recheck'}]});
    assert.equal((await run(document,f).promise).result,'success');
    assert.deepEqual(clicks,expected);
  }
});

test('repair paths can grow, reorder, take forward shortcuts, shrink or be removed without changing the business action',async()=>{
  const {compileRepair}=await import('../dist/host/flow/repair.js');
  const update=(doc,pathBefore)=>compileRepair(doc,JSON.stringify({reason:'Routes',edits:[{id:'tools',pathBefore}]})).document;
  const original=docWithTools();
  const first=update(original,[expandStage]);
  const two=update(first,[{...maximizeStage,readyNext:0},expandStage]);
  assert.equal(two.nodes.prepare_tools.next.ready,'tools');
  assert.equal(two.nodes.reveal_tools.next.next,'prepare_tools__stage2');
  for (const [labels,expected] of [[['ready'],['Tools']],[['needed','ready'],['Maximize','Tools']],[['needed','needed'],['Maximize','Expand','Tools']]]) {
    const clicks=[];
    const f=fakeHost({classify:()=>({label:labels.shift(),reason:'Check'}),locate:r=>{clicks.push(r.target);return point}});
    assert.equal((await run(two,f).promise).result,'success');
    assert.deepEqual(clicks,expected);
  }
  const reordered=update(two,[expandStage,maximizeStage]);
  assert.equal(reordered.nodes.prepare_tools.next.ready,'prepare_tools__stage2');
  assert.equal(reordered.nodes.reveal_tools__stage2.config.target,'Maximize');
  const reduced=update(reordered,[maximizeStage]);
  assert.equal(reduced.nodes.reveal_tools.next.next,'tools');
  assert.equal(reduced.nodes.prepare_tools__stage2,undefined);
  const gone=update(reduced,[]);
  assert.deepEqual(gone.nodes,original.nodes);
  assert.equal(gone.start,original.start);
  for(const path of [[{...expandStage,readyNext:1}],[{...expandStage,readyNext:3},maximizeStage],
      [expandStage,{...maximizeStage,readyNext:1}],[expandStage,{...maximizeStage,target:'Delete'}],
      [expandStage,{...maximizeStage,next:'ok'}],[expandStage,maximizeStage,expandStage,maximizeStage]]){
    assert.throws(()=>update(first,path));
  }
});

test('never take over custom guards, shared helper nodes or non-navigation actions',async()=>{
  const {compileRepair}=await import('../dist/host/flow/repair.js');
  const change=stage=>JSON.stringify({reason:'Change',edits:[{id:'tools',prepareBefore:stage}]});
  const fixture=compileRepair(docWithTools(),change(expandStage)).document;
  for(const patch of [
    n=>n.reveal_tools.config.navigationOnly=false, n=>n.inspect_tools.config.operatorOnly=false,
    n=>n.reveal_tools.next.error='ok',n=>n.start.next.error='reveal_tools',
    n=>n.prepare_tools.next.ready='ok',n=>n.tools.precondition={mode:'vision',prompt:'{{nodes.reveal_tools.output.result}}'},
  ]){
    const graph=structuredClone(fixture);
    patch(graph.nodes);
    assert.throws(()=>compileRepair(graph,change(maximizeStage)));
  }
});
