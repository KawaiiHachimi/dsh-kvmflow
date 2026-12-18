// Offline evidence preflight, bounded model concurrency, progress persistence,
// supplements, cancellation and resume for panel drafts. No device is touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/host/store.js';
import { Recorder } from '../dist/host/recorder.js';
import { SmartRecorder } from '../dist/host/smart.js';
import { Runner } from '../dist/host/runner.js';
import { FlowService } from '../dist/host/flow/service.js';
import { handleRpc } from '../dist/host/rpc.js';
import { registerTools } from '../dist/host/tools.js';
import { PanelAgent } from '../dist/host/panel-agent.js';
import { clickEvents } from '../dist/host/linkr.js';
import { keySteps } from '../dist/host/review.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function setup(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'kvmflow-draft-'));
  const store = new Store({ dataDir });
  store.initSync();
  const device = await store.addDevice({ name: 'draft-fixture', baseUrl: 'http://draft-fixture.invalid', token: 'fixture' });
  const services = {
    attachments: { saveImage: async ({ data }) => ({ attachmentId: 'img', width: 640, height: 360, mediaType: 'image/jpeg', bytes: data.length }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock' }) },
    llm: { async *stream() { yield { type: 'text-delta', text: '{}' }; } },
  };
  const tools = new Map();
  const ctx = { get: key => services[key], tools: { register: definition => tools.set(definition.name, definition.execute) } };
  const client = { async snapshot() { return { data: Buffer.from([255, 216, 255, 217]), capturedAt: Date.now() }; }, async control() {} };
  const clientFor = () => client;
  const recorder = new Recorder({ store, clientFor });
  const smart = new SmartRecorder({ store, recorder });
  const runner = new Runner({ ctx, store, clientFor, controls: recorder.controls });
  const flows = new FlowService(store);
  const deps = { ctx, store, recorder, smart, runner, flows, clientFor };
  deps.panel = new PanelAgent(deps, registerTools(deps));
  t.after(() => {
    deps.panel.dispose();
    smart.dispose();
    recorder.dispose();
    runner.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const rpc = (name, args) => handleRpc(deps, name, args);
  return { dataDir, store, device, services, client, deps, rpc, flows, runner };
}

async function seedRecording(store, id, { count = 44, missingBefore = [], scrolls = [] } = {}) {
  const { desktop } = await import('./support/jpeg.mjs');
  const beforeData = await desktop(86);
  const afterData = await desktop(89, { button: 1 });
  const before = await store.saveRecordingShot(id, beforeData, 'before');
  const after = await store.saveRecordingShot(id, afterData, 'after');
  const events = [];
  const steps = [];
  let seq = 1;
  const base = Date.now() - 100_000;
  for (let index = 1; index <= count; index += 1) {
    const startSeq = seq;
    const pattern = scrolls.includes(index)
      ? [['mouse_abs', 0, 0.5, 0.5, 0, 0], ['mouse_abs', 0, 0.5, 0.5, 4, 0], ['mouse_abs', 0, 0.5, 0.5, 4, 0]]
      : clickEvents(0.35, 0.55, 1, 1);
    for (const [position, event] of pattern.entries()) {
      events.push({
        seq: seq++,
        at: base + index * 100 + position,
        event,
        source: 'ai',
        ...(position === 0 && !missingBefore.includes(index) ? { before } : {}),
        ...(position === pattern.length - 1 ? { after } : {}),
      });
    }
    steps.push({
      id: `mark-${index}`,
      name: `Step ${index}`,
      description: `Step ${index} result visible`,
      startSeq,
      endSeq: seq - 1,
      source: 'ai',
      ...(missingBefore.includes(index) ? {} : { before }),
      after,
      createdAt: base + index,
    });
  }
  const recording = {
    id,
    name: 'Synthetic reviewed steps',
    status: 'stopped',
    mode: 'ai',
    deviceId: store.defaultDeviceId(),
    createdAt: base,
    updatedAt: Date.now(),
    events,
    steps,
    review: { ids: [], at: Date.now() },
  };
  const reviewed = keySteps(recording);
  recording.review = { ids: reviewed.map(step => step.id), at: Date.now() };
  await store.saveRecording(recording);
  return { id, recording, stepIds: reviewed.map(step => step.id), before, after };
}

function scriptedTargets(services) {
  const state = { calls: 0, active: 0, maxActive: 0, delay: 12 };
  services.llm.stream = async function* () {
    state.calls += 1;
    state.active += 1;
    state.maxActive = Math.max(state.maxActive, state.active);
    try {
      await wait(state.delay);
    } finally {
      state.active -= 1;
    }
    yield { type: 'text-delta', text: JSON.stringify({ target: 'Row control', context: 'Fixture window' }) };
  };
  return state;
}

test('44-step preflight finds missing before frames and a manual scroll offline before any model call', async t => {
  const { store, services, rpc, dataDir } = await setup(t);
  const fixture = await seedRecording(store, 'draft-44', { count: 44, missingBefore: [5, 16], scrolls: [21] });
  const state = scriptedTargets(services);

  assert.deepEqual((await rpc('record.draftStatus', { id: fixture.id })).value,
    { phase: 'review', automatic: false, reason: 'NO_DRAFT' });

  const preflight = await rpc('record.preflight', { id: fixture.id });
  assert.equal(preflight.ok, true, JSON.stringify(preflight.error));
  const progress = preflight.value;
  assert.equal(progress.phase, 'review');
  assert.equal(progress.reason, 'PREFLIGHT');
  assert.equal(progress.total, 44);
  assert.equal(progress.items.length, 44);
  assert.equal(state.calls, 0, 'preflight must not call a model');
  assert.deepEqual(progress.items.map(item => item.index), Array.from({ length: 44 }, (_, i) => i + 1));
  assert.equal(progress.items[4].reason, 'BEFORE_REQUIRED');
  assert.equal(progress.items[15].reason, 'BEFORE_REQUIRED');
  assert.equal(progress.items[20].reason, 'SCROLL_REQUIRED');
  assert.equal(progress.items.filter(item => item.reason !== undefined).length, 3);
  assert.ok(progress.items.filter((_, index) => ![4, 15, 20].includes(index)).every(item => item.status === 'pending'));
  assert.ok(!progress.workflowId);

  const panelState = await rpc('state', {});
  assert.equal(panelState.ok, true);
  assert.equal(panelState.value.drafts[fixture.id].items.length, 44);
  const persisted = JSON.parse(readFileSync(join(dataDir, 'recordings', fixture.id, 'draft.json'), 'utf8'));
  assert.equal(persisted.progress.items.length, 44);

  // A secret supplement is rejected and never written to progress.
  const secret = await rpc('record.supplement', { id: fixture.id, stepId: fixture.stepIds[4], expect: 'password hunter2' });
  assert.equal(secret.ok, false);
  assert.equal(secret.error.code, 'kvmflow/PRIVATE_INPUT');
  assert.ok(!readFileSync(join(dataDir, 'recordings', fixture.id, 'draft.json'), 'utf8').includes('hunter2'));

  // Untouched processable steps run three at a time; blocked steps stay pending.
  const draft = await rpc('record.draft', { id: fixture.id });
  assert.equal(draft.ok, true, JSON.stringify(draft.error));
  assert.ok(draft.value.summary, 'incomplete draft returns a progress summary and saves no graph');
  assert.equal(draft.value.id, undefined);
  assert.equal(state.calls, 41);
  assert.equal(state.maxActive, 3);
  assert.equal(draft.value.summary.phase, 'review');
  assert.equal(draft.value.summary.reason, 'BEFORE_REQUIRED');
  assert.equal(draft.value.summary.completed, 41);
  assert.equal(draft.value.summary.items.filter(item => item.status === 'ready').length, 41);
  assert.equal(draft.value.summary.items[4].reason, 'BEFORE_REQUIRED');
  assert.equal(draft.value.summary.items[15].reason, 'BEFORE_REQUIRED');
  assert.equal(draft.value.summary.items[20].reason, 'SCROLL_REQUIRED');
  assert.equal((await store.listWorkflows()).length, 0, 'incomplete drafting cannot save an executable graph');

  const offered = await rpc('record.supplement', {
    id: fixture.id, stepId: fixture.stepIds[4], target: 'Dialog button 5', context: 'Fixture dialog',
  });
  assert.equal(offered.ok, true, JSON.stringify(offered.error));
  assert.equal(state.calls, 41, 'supplement is saved without calling a model');
  assert.equal(offered.value.items[4].reason, undefined);
  assert.equal(offered.value.items[4].target, 'Dialog button 5');
  const scroll = await rpc('record.supplement', {
    id: fixture.id, stepId: fixture.stepIds[20], area: 'Fixture results list', until: 'Row 21 visible', context: 'Fixture window',
  });
  assert.equal(scroll.ok, true, JSON.stringify(scroll.error));
  assert.equal(scroll.value.items[20].reason, undefined);
  await rpc('record.supplement', {
    id: fixture.id, stepId: fixture.stepIds[15], target: 'Dialog button 16', context: 'Fixture dialog',
  });

  // Retrying the supplemented steps reuses all unaffected cached steps. Only
  // the changed steps and their directly dependent neighbours need evidence.
  state.calls = 0; state.maxActive = 0;
  const resumed = await rpc('record.draft', { id: fixture.id, retryStepId: fixture.stepIds[4] });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.error));
  assert.equal(resumed.value.id, undefined);
  assert.equal(resumed.value.summary.items.filter(item=>item.status==='pending').length,2,'other pending steps stay pending');
  for (const index of [15,20]) {
    const retried = await rpc('record.draft', { id: fixture.id, retryStepId: fixture.stepIds[index] });
    assert.equal(retried.ok, true, JSON.stringify(retried.error));
    assert.equal(retried.value.summary.items.find(item=>item.stepId===fixture.stepIds[index]).status,'ready');
  }
  state.calls = 0;
  const final = await rpc('record.draft', { id: fixture.id });
  assert.equal(final.ok, true, JSON.stringify(final.error));
  const compiled = final.value;
  assert.ok(compiled.id, 'all resolved steps now compile through shared workflow_generate: '+JSON.stringify(compiled.summary));
  assert.equal(state.calls, 0, 'independent click neighbours do not consume supplemented fields');
  assert.ok(state.maxActive <= 3);
  assert.equal(compiled.summary.reused, 44);
  assert.equal(compiled.summary.phase, 'ready');
  assert.equal(compiled.summary.items.filter(item => item.status === 'ready').length, 44);
  assert.equal((await store.listWorkflows()).length, 2, 'individual successful drafts and the cached final compile each persist their result');
  const doc = await store.loadFlow(compiled.id);
  const scrollNode = Object.values(doc.nodes).find(node => node.type === 'scroll');
  assert.equal(scrollNode.config.area, 'Fixture results list');
  assert.equal(scrollNode.config.until, 'Row 21 visible');
  assert.ok(scrollNode.config.wheelY > 0);
  assert.ok(scrollNode.config.maxScrolls >= 1 && scrollNode.config.maxScrolls <= 12);
  assert.equal(scrollNode.verify.mode, 'none');

  // Re-reviewing the very same step content changes timestamps, not hashes.
  // The existing generated draft did not change; a later review is a distinct
  // source snapshot and must not reuse a projection tied to a stale timestamp.
  const reviewedAgain = await rpc('record.review', { id: fixture.id, ids: fixture.stepIds });
  assert.equal(reviewedAgain.ok, true, JSON.stringify(reviewedAgain.error));
  const afterReview = await rpc('record.draftStatus', { id: fixture.id });
  assert.equal(afterReview.value.reason, 'NO_DRAFT');
  state.calls = 0;
  const again = await rpc('record.draft', { id: fixture.id });
  assert.equal(again.ok, true, JSON.stringify(again.error));
  assert.ok(again.value.id);
  assert.equal(state.calls, 0, 'step content fingerprints survive review timestamps');
  assert.equal(again.value.summary.reused, 44);
  assert.equal((await store.listWorkflows()).length, 3, 're-generating after review adds a new workflow without re-running model calls');
});

test('editing narration invalidates status and a cancelled work item can be retried alone',async t=>{
  const {store,services,rpc}=await setup(t);
  const {id,stepIds}=await seedRecording(store,'draft-stale',{count:2});
  const state=scriptedTargets(services);
  const gate=Promise.withResolvers(), started=Promise.withResolvers();
  const original=services.llm.stream;
  let first=true;
  services.llm.stream=async function*(...args){
    if(first){first=false;started.resolve();await gate.promise;return;}
    yield* original.apply(this,args);
  };
  const running=rpc('record.draft',{id});
  await started.promise;
  const cancelled=await rpc('record.cancelDraft',{id});
  assert.equal(cancelled.value.items.some(i=>i.reason==='CANCELLED'),true);
  gate.resolve();
  await running;
  state.calls=0;
  const only=await rpc('record.draft',{id,retryStepId:stepIds[0]});
  assert.equal(state.calls,1,'retrying one item cannot start other pending calls');
  assert.equal(only.value.id,undefined);
  const before=await rpc('record.draftStatus',{id});
  assert.equal(before.value.reason,'NEEDS_REVIEW');
  const saved=await store.getRecording(id);
  const previousUpdatedAt=saved.updatedAt;
  const updated=await rpc('record.updateStep',{id,recordingId:id,stepId:stepIds[0],name:saved.steps[0].name,description:'Changed from screen'});
  assert.equal(updated.ok,true,JSON.stringify(updated.error));
  const stale=await rpc('record.draftStatus',{id});
  assert.equal(stale.value.reason,'NO_DRAFT');
  assert.equal(stale.value.workflowId,undefined);
  const renamed=await rpc('record.get',{id});
  assert.equal(renamed.value.candidates[0].description,'Changed from screen');
  assert.equal(renamed.value.recording.review.ids[0],stepIds[0],'narration edit keeps reviewed range ids');
  assert.notEqual((await store.getRecording(id)).updatedAt,previousUpdatedAt,'saved narration has a new timestamp');
});

test('cancelDraft aborts in-flight model calls and a later draft resumes from the persisted progress', async t => {
  const { store, services, rpc, dataDir } = await setup(t);
  const fixture = await seedRecording(store, 'draft-cancel', { count: 2 });
  const state = scriptedTargets(services);
  const entered = Promise.withResolvers();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let active = 0;
  services.llm.stream = async function* () {
    state.calls += 1;
    active += 1;
    if (state.calls >= 2) entered.resolve();
    await gate;
    active -= 1;
    yield { type: 'text-delta', text: JSON.stringify({ target: 'Row control', context: 'Fixture window' }) };
  };
  const running = rpc('record.draft', { id: fixture.id });
  await entered.promise;
  const cancelled = await rpc('record.cancelDraft', { id: fixture.id });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled.error));
  assert.equal(cancelled.value.reason, 'CANCELLED');
  assert.equal(cancelled.value.phase, 'review');
  assert.ok(cancelled.value.items.every(item => item.status !== 'running'));
  release();
  const result = await running;
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.value.id, undefined);
  assert.equal(result.value.summary.reason, 'CANCELLED');
  assert.equal((await store.listWorkflows()).length, 0);
  const persisted = JSON.parse(readFileSync(join(dataDir, 'recordings', fixture.id, 'draft.json'), 'utf8'));
  assert.equal(persisted.progress.reason, 'CANCELLED');
  assert.ok(active <= 0);

  state.calls = 0; state.active = 0; state.maxActive = 0;
  const resumed = await rpc('record.draft', { id: fixture.id });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.error));
  assert.ok(resumed.value.id);
  assert.equal(state.calls, 2);
  assert.equal((await store.listWorkflows()).length, 1);
  const status = await rpc('record.draftStatus', { id: fixture.id });
  assert.equal(status.value.phase, 'ready');
  assert.equal(status.value.items.length, 2);

  state.calls = 0;
  const retried = await rpc('record.draft', { id: fixture.id, retryStepId: fixture.stepIds[0] });
  assert.equal(retried.ok, true, JSON.stringify(retried.error));
  assert.ok(retried.value.id, JSON.stringify(retried.value.summary));
  assert.equal(state.calls, 1, 'one explicit retry recomputes only the requested step');
  assert.equal(retried.value.summary.reused, 1, 'the other step is reused from the persistent cache');

  state.calls = 0;
  const cached = await rpc('record.draft', { id: fixture.id });
  assert.equal(cached.ok, true, JSON.stringify(cached.error));
  assert.ok(cached.value.id);
  assert.equal(state.calls, 0, 'a checkpoint restart reuses every valid per-step result');
  assert.equal(cached.value.summary.reused, 2);
});

async function seedSemanticRecording(store, id, specs) {
  const events = [];
  const steps = [];
  let seq = 1;
  const base = Date.now() - 50_000;
  for (const [index, spec] of specs.entries()) {
    const startSeq = seq;
    for (const [position, event] of spec.events.entries()) {
      events.push({ seq: seq++, at: base + index * 100 + position, event, source: 'ai' });
    }
    steps.push({
      id: `mark-${index + 1}`,
      name: spec.name ?? `Semantic ${index + 1}`,
      description: spec.description ?? `Result ${index + 1} visible`,
      startSeq,
      endSeq: seq - 1,
      source: 'ai',
      ...(spec.semantic === undefined ? {} : { semantic: spec.semantic }),
      createdAt: base + index,
    });
  }
  const recording = {
    id,
    name: 'Synthetic semantic steps',
    status: 'stopped',
    mode: 'manual',
    origin: 'kvm-cua',
    deviceId: store.defaultDeviceId(),
    createdAt: base,
    updatedAt: Date.now(),
    events,
    steps,
    review: { ids: [], at: Date.now() },
  };
  const reviewed = keySteps(recording);
  recording.review = { ids: reviewed.map(step => step.id), at: Date.now() };
  await store.saveRecording(recording);
  return { id, recording, stepIds: reviewed.map(step => step.id) };
}

const sem = (action, extra = {}) => ({ version: 1, action, kind: 'demonstration', ...extra });

test('restart clears abandoned workers, preserves sequence mode and reuses safe field bindings', async t => {
  const {store,services,rpc,deps}=await setup(t);
  const fixture=await seedSemanticRecording(store,'draft-restart',[{
    events:[['text','fixture-entry']],semantic:sem('type_text',{target:'Search box',context:'Apps'}),
    description:'The filter contains a query',
  }]);
  const id=fixture.id;
  const state=scriptedTargets(services);
  const pre=await rpc('record.preflight',{id,mode:'sequence'});
  assert.equal(pre.value.items[0].reason,undefined);
  const saved=JSON.parse(await store.readDraftText(id));
  saved.progress.phase='evidence';
  saved.progress.items[0].status='running';
  await store.writeDraftText(id,JSON.stringify(saved));
  const recovered=new PanelAgent(deps,registerTools(deps));
  t.after(()=>recovered.dispose());
  const status=await recovered.draftStatusOf(id);
  assert.equal(status.phase,'review');
  assert.equal(status.mode,'sequence');
  assert.equal(status.items[0].status,'pending');
  const draft=await recovered.draft(id,status.mode);
  assert.equal((await store.loadFlow(draft.id)).nodes.step1.config.target,'Search box');
  assert.equal(state.calls,0);
  assert.ok(!(await store.readDraftText(id)).includes('fixture-entry'));
});

test('single-step retry never starts unrelated visual requests',async t=>{
  const {store,services,rpc}=await setup(t);
  const {id,stepIds}=await seedRecording(store,'draft-single',{count:4});
  const state=scriptedTargets(services);
  const result=await rpc('record.draft',{id,retryStepId:stepIds[1]});
  assert.equal(state.calls,1);
  assert.equal(result.value.summary.completed,1);
  assert.equal(result.value.id,undefined);
  assert.equal((await store.listWorkflows()).length,0);
});

test('CUA semantic target without clickTarget is a draftable click and drag is never one click', async t => {
  const { store, services, rpc } = await setup(t);
  const state = scriptedTargets(services);
  state.calls = 0;
  const singleClick = [
    ['mouse_abs', 0, 0.25, 0.5, 0, 0],
    ['mouse_abs', 1, 0.25, 0.5, 0, 0],
    ['delay', 50],
    ['mouse_abs', 0, 0.25, 0.5, 0, 0],
  ];
  const fixture = await seedSemanticRecording(store, 'draft-semantic-click', [{
    name: 'Save the form',
    description: 'Saved confirmation visible',
    events: singleClick,
    semantic: sem('click', { target: 'Save', context: 'Dialog' }),
  }]);
  const preflight = await rpc('record.preflight', { id: fixture.id });
  assert.equal(preflight.ok, true, JSON.stringify(preflight.error));
  assert.equal(preflight.value.items[0].reason, undefined);
  assert.equal(state.calls, 0);
  const draft = await rpc('record.draft', { id: fixture.id });
  assert.equal(draft.ok, true, JSON.stringify(draft.error));
  assert.ok(draft.value.id);
  assert.equal(state.calls, 0, 'semantic target needs no screenshot model call');
  const doc = await store.loadFlow(draft.value.id);
  const click = Object.values(doc.nodes).find(node => node.type === 'click');
  assert.equal(click.config.target, 'Save');
  assert.equal(click.config.context, 'Dialog');
  assert.equal(click.config.x, undefined);
  assert.equal(click.config.y, undefined);

  const dragEvents = [
    ['mouse_abs', 0, 0.1, 0.1, 0, 0],
    ['mouse_abs', 1, 0.1, 0.1, 0, 0],
    ['mouse_abs', 1, 0.2, 0.2, 0, 0],
    ['mouse_abs', 1, 0.3, 0.3, 0, 0],
    ['mouse_abs', 0, 0.3, 0.3, 0, 0],
  ];
  const mixed = await seedSemanticRecording(store, 'draft-semantic-review', [
    { events: dragEvents, semantic: sem('drag') },
    { events: dragEvents },
    { events: [...singleClick, ['mouse_abs', 0, 0.25, 0.5, 4, 0]] },
  ]);
  const review = await rpc('record.preflight', { id: mixed.id });
  assert.equal(review.ok, true, JSON.stringify(review.error));
  assert.equal(state.calls, 0);
  assert.deepEqual(review.value.items.map(item => item.reason), ['NEEDS_REVIEW', 'NEEDS_REVIEW', 'NEEDS_REVIEW']);
  const blocked = await rpc('record.draft', { id: mixed.id });
  assert.equal(blocked.ok, true, JSON.stringify(blocked.error));
  assert.equal(blocked.value.id, undefined);
  assert.equal(blocked.value.summary.reason, 'NEEDS_REVIEW');
  assert.equal((await store.listWorkflows()).length, 1, 'only the semantic click draft was saved');
});

test('semantic and manual scroll only compile with area, direction and an until bound', async t => {
  const { store, services, rpc } = await setup(t);
  const state = scriptedTargets(services);
  state.calls = 0;
  const wheel = [['mouse_abs', 0, 0.4, 0.5, 4, 0]];
  const semantic = await seedSemanticRecording(store, 'draft-scroll', [{
    name: 'Scroll the results',
    events: wheel,
    semantic: sem('scroll', { target: 'Results list', context: 'Main window' }),
  }]);
  const preflight = await rpc('record.preflight', { id: semantic.id });
  assert.equal(preflight.ok, true, JSON.stringify(preflight.error));
  assert.equal(preflight.value.items[0].reason, 'SCROLL_REQUIRED');
  assert.equal(state.calls, 0);
  const supplied = await rpc('record.supplement', { id: semantic.id, stepId: semantic.stepIds[0], until: 'Row 12 visible' });
  assert.equal(supplied.ok, true, JSON.stringify(supplied.error));
  assert.equal(supplied.value.items[0].reason, undefined);
  const draft = await rpc('record.draft', { id: semantic.id, retryStepId: semantic.stepIds[0] });
  assert.equal(draft.ok, true, JSON.stringify(draft.error));
  assert.ok(draft.value.id);
  const doc = await store.loadFlow(draft.value.id);
  const scroll = Object.values(doc.nodes).find(node => node.type === 'scroll');
  assert.equal(scroll.config.area, 'Results list');
  assert.equal(scroll.config.until, 'Row 12 visible');
  assert.equal(scroll.config.wheelY, 4);
  assert.equal(scroll.config.wheelX, undefined);
  assert.equal(scroll.config.x, undefined);
  assert.equal(scroll.config.y, undefined);
  assert.equal(scroll.config.space, undefined);
  assert.ok(scroll.config.maxScrolls >= 1 && scroll.config.maxScrolls <= 12);

  const manual = await seedRecording(store, 'draft-manual-scroll', { count: 1, scrolls: [1] });
  const manualPreflight = await rpc('record.preflight', { id: manual.id });
  assert.equal(manualPreflight.value.items[0].reason, 'SCROLL_REQUIRED');
  const partial = await rpc('record.supplement', { id: manual.id, stepId: manual.stepIds[0], area: 'List pane' });
  assert.equal(partial.ok, true, JSON.stringify(partial.error));
  assert.equal(partial.value.items[0].reason, 'SCROLL_REQUIRED', 'until is still required');
  const complete = await rpc('record.supplement', { id: manual.id, stepId: manual.stepIds[0], until: 'Footer visible' });
  assert.equal(complete.value.items[0].reason, undefined);
  const manualDraft = await rpc('record.draft', { id: manual.id });
  assert.equal(manualDraft.ok, true, JSON.stringify(manualDraft.error));
  const manualDoc = await store.loadFlow(manualDraft.value.id);
  const manualScroll = Object.values(manualDoc.nodes).find(node => node.type === 'scroll');
  assert.equal(manualScroll.config.area, 'List pane');
  assert.equal(manualScroll.config.until, 'Footer visible');
  assert.ok(manualScroll.config.wheelY > 0);
});

test('smart arrangement folds an explicit field even without context and keeps distinct authorized clicks', async t => {
  const { store, services, rpc } = await setup(t);
  const click = [
    ['mouse_abs', 0, 0.3, 0.4, 0, 0],
    ['mouse_abs', 1, 0.3, 0.4, 0, 0],
    ['mouse_abs', 0, 0.3, 0.4, 0, 0],
  ];
  const text = [['text', 'Example']];
  let plans = 0;
  services.llm.stream = async function* (args) {
    if (args.tools?.[0]?.name !== 'propose_workflow') throw new Error('unexpected model call');
    plans += 1;
    yield { type: 'text-delta', text: JSON.stringify({ steps: [{ index: 1, mode: 'keep' }, { index: 2, mode: 'keep' }] }) };
  };

  const merged = await seedSemanticRecording(store, 'draft-explicit-merge', [
    { events: click, semantic: sem('click', { target: 'Search', context: 'Window', navigation: true }) },
    { events: text, semantic: sem('type_text', { target: 'Search' }), description: 'Example results visible' },
  ]);
  const first = await rpc('record.draft', { id: merged.id, mode: 'smart' });
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.equal(plans, 1);
  const mergedDoc = await store.loadFlow(first.value.id);
  const actions = Object.values(mergedDoc.nodes).filter(node => node.type === 'click' || node.type === 'text');
  assert.equal(actions.length, 1, 'the reversible focus click is absorbed into the explicit text field');
  assert.equal(actions[0].type, 'text');
  assert.equal(actions[0].config.target, 'Search');
  assert.equal(actions[0].config.context, 'Window');
  assert.equal(first.value.summary.merged, 1);

  const distinct = await seedSemanticRecording(store, 'draft-explicit-distinct', [
    { events: click, semantic: sem('click', { target: 'Search', context: 'Window', navigation: true }) },
    { events: text, semantic: sem('type_text', { target: 'Search', context: 'Dialog' }), description: 'Example results visible' },
  ]);
  const second = await rpc('record.draft', { id: distinct.id, mode: 'smart' });
  assert.equal(second.ok, true, JSON.stringify(second.error));
  const distinctDoc = await store.loadFlow(second.value.id);
  const distinctActions = Object.values(distinctDoc.nodes).filter(node => node.type === 'click' || node.type === 'text');
  assert.equal(distinctActions.length, 2, 'a click in another context remains an authorized action');
  assert.equal(distinctActions.find(node => node.type === 'click').config.context, 'Window');
  assert.equal(distinctActions.find(node => node.type === 'text').config.context, 'Dialog');

  const irreversible = await seedSemanticRecording(store, 'draft-irreversible-keep', [
    { events: click, semantic: sem('click', { target: 'Search', context: 'Window' }) },
    { events: text, semantic: sem('type_text', { target: 'Search' }), description: 'Example results visible' },
  ]);
  const third = await rpc('record.draft', { id: irreversible.id, mode: 'smart' });
  assert.equal(third.ok, true, JSON.stringify(third.error));
  const keptDoc = await store.loadFlow(third.value.id);
  const keptActions = Object.values(keptDoc.nodes).filter(node => node.type === 'click' || node.type === 'text');
  assert.equal(keptActions.length, 2, 'a click without reversible navigation is never dropped');
  assert.equal(keptActions.find(node => node.type === 'click').config.target, 'Search');
});

test('sequential drafting folds a focus click into its explicitly bound text action', async t => {
  const { store, services, rpc } = await setup(t);
  const state = scriptedTargets(services);
  state.calls = 0;
  const click = [
    ['mouse_abs', 0, 0.3, 0.4, 0, 0],
    ['mouse_abs', 1, 0.3, 0.4, 0, 0],
    ['mouse_abs', 0, 0.3, 0.4, 0, 0],
  ];
  const fixture = await seedSemanticRecording(store, 'draft-sequence-fold', [
    { events: click, semantic: sem('click', { target: 'Search', context: 'Window', navigation: true }) },
    { events: [['text', 'Example']], semantic: sem('type_text', { target: 'Search', context: 'Window' }), description: 'Example results visible' },
  ]);
  const draft = await rpc('record.draft', { id: fixture.id, mode: 'sequence' });
  assert.equal(draft.ok, true, JSON.stringify(draft.error));
  assert.ok(draft.value.id);
  assert.equal(state.calls, 0, 'proposal fields need no model call');
  const doc = await store.loadFlow(draft.value.id);
  const actions = Object.values(doc.nodes).filter(node => node.type === 'click' || node.type === 'text');
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, 'text');
  assert.equal(actions[0].config.target, 'Search');
  assert.equal(actions[0].config.context, 'Window');
});

test('field inference follows an operator supplement on the preceding focus click', async t => {
  const { store, services, rpc } = await setup(t);
  const click = [
    ['mouse_abs', 0, 0.3, 0.4, 0, 0],
    ['mouse_abs', 1, 0.3, 0.4, 0, 0],
    ['mouse_abs', 0, 0.3, 0.4, 0, 0],
  ];
  const fixture = await seedSemanticRecording(store, 'draft-inferred-supplement', [
    { events: click, semantic: sem('click', { target: 'Old field', context: 'Window', navigation: true }) },
    { events: [['text', 'Example']], description: 'Example results visible' },
  ]);
  const preflight = await rpc('record.preflight', { id: fixture.id });
  assert.equal(preflight.ok, true, JSON.stringify(preflight.error));
  assert.equal(preflight.value.items[1].reason, undefined, 'the focus click infers a temporary field');
  const supplemented = await rpc('record.supplement', {
    id: fixture.id, stepId: fixture.stepIds[0], target: 'New field', context: 'Dialog',
  });
  assert.equal(supplemented.ok, true, JSON.stringify(supplemented.error));
  const state = scriptedTargets(services);
  state.calls = 0;
  const draft = await rpc('record.draft', { id: fixture.id, mode: 'sequence' });
  assert.equal(draft.ok, true, JSON.stringify(draft.error));
  assert.ok(draft.value.id);
  assert.equal(state.calls, 0);
  const doc = await store.loadFlow(draft.value.id);
  const actions = Object.values(doc.nodes).filter(node => node.type === 'click' || node.type === 'text');
  assert.equal(actions.length, 1, 'the click and text follow the same supplemented field');
  assert.equal(actions[0].type, 'text');
  assert.equal(actions[0].config.target, 'New field');
  assert.equal(actions[0].config.context, 'Dialog');
});

test('a failed arrangement keeps ready step evidence so a later draft can continue without repeating vision', async t => {
  const { store, services, rpc } = await setup(t);
  const fixture = await seedRecording(store, 'draft-plan-resume', { count: 1 });
  const raw = await store.getRecording(fixture.id);
  raw.steps[0].description = '';
  await store.saveRecording(raw);
  let plans = 0;
  let vision = 0;
  services.llm.stream = async function* (args) {
    const prompt = args.messages?.[0]?.content?.[0]?.text ?? '';
    if (args.tools?.[0]?.name === 'propose_workflow') {
      plans += 1;
      yield {
        type: 'text-delta',
        text: JSON.stringify(plans === 1
          ? { steps: [{ index: 1, mode: 'keep', action: { type: 'key', key: 'Enter' } }] }
          : { steps: [{ index: 1, mode: 'keep' }] }),
      };
      return;
    }
    vision += 1;
    yield {
      type: 'text-delta',
      text: JSON.stringify(prompt.startsWith('Describe the CURRENT')
        ? { name: 'Select row', expect: 'Row selected' }
        : { target: 'Row control', context: 'Fixture window' }),
    };
  };

  const first = await rpc('record.draft', { id: fixture.id, mode: 'smart' });
  assert.equal(first.ok, false, 'an invalid plan is still an error');
  assert.equal(first.error.code, 'kvmflow/INVALID_PLAN');
  assert.equal(plans, 1);
  assert.equal(vision, 2, 'one locate call and one result-description call completed the step');
  assert.equal((await store.listWorkflows()).length, 0);
  const persisted = JSON.parse(await store.readDraftText(fixture.id));
  assert.equal(persisted.progress.phase, 'failed');
  assert.equal(persisted.progress.items[0].status, 'ready');

  const resumed = await rpc('record.draft', { id: fixture.id, mode: 'smart' });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.error));
  assert.ok(resumed.value.id);
  assert.equal(plans, 2);
  assert.equal(vision, 2, 'the ready step result was reused from the persisted cache');
  assert.equal(resumed.value.summary.reused, 1);
  const doc = await store.loadFlow(resumed.value.id);
  const click = Object.values(doc.nodes).find(node => node.type === 'click');
  assert.equal(click.config.target, 'Row control');
  assert.equal(click.config.context, 'Fixture window');
  assert.equal(click.verify.prompt, 'Row selected');
});

test('unchanged preflight and transient running status do not rewrite persisted progress', async t => {
  const { store, services, rpc } = await setup(t);
  let writes = 0;
  const write = store.writeDraftText.bind(store);
  store.writeDraftText = async (id, text) => { writes += 1; return write(id, text); };

  const fixture = await seedSemanticRecording(store, 'draft-write-once', [{
    events: [['text', 'fixture-entry']],
    semantic: sem('type_text', { target: 'Search box', context: 'Apps' }),
    description: 'The filter contains a query',
  }]);
  assert.equal((await rpc('record.preflight', { id: fixture.id })).ok, true);
  assert.equal(writes, 1);
  assert.equal((await rpc('record.preflight', { id: fixture.id })).ok, true);
  assert.equal(writes, 1, 'a preflight with the same progress does not rewrite the file');

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const entered = Promise.withResolvers();
  services.llm.stream = async function* () {
    entered.resolve();
    await gate;
    yield { type: 'text-delta', text: JSON.stringify({ target: 'Row control', context: 'Fixture window' }) };
  };
  const gated = await seedRecording(store, 'draft-running-pending', { count: 1 });
  writes = 0;
  const running = rpc('record.draft', { id: gated.id, mode: 'sequence' });
  await entered.promise;
  const live = await rpc('record.draftStatus', { id: gated.id });
  assert.equal(live.value.items[0].status, 'running');
  const during = JSON.parse(await store.readDraftText(gated.id));
  assert.equal(during.progress.items[0].status, 'pending', 'the transient running flag is not durable progress');
  release();
  const done = await running;
  assert.equal(done.ok, true, JSON.stringify(done.error));
  assert.ok(done.value.id);
  assert.ok(writes < 6, `expected coalesced state writes, got ${writes}`);
  const after = JSON.parse(await store.readDraftText(gated.id));
  assert.equal(after.progress.items[0].status, 'ready');
});
