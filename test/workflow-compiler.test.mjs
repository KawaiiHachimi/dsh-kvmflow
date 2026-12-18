// Shared Host compiler validation: reviewed ranges, text binding, secret
// safety, fresh image evidence and review conflicts. Offline fixtures only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/host/store.js';
import { FlowService } from '../dist/host/flow/service.js';
import { normalizeFlow } from '../dist/host/flow/normalize.js';
import { forAuthoring, keySteps } from '../dist/host/review.js';
import { generateWorkflow, validateGeneratedDocument } from '../dist/host/workflow-compiler.js';

function setup(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'kvmflow-compiler-'));
  const store = new Store({ dataDir });
  store.initSync();
  const flows = new FlowService(store);
  const linked = [];
  const smart = { async linkDraft(recordingId, workflowId) { linked.push([recordingId, workflowId]); } };
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return { store, flows, smart, linked, ctx: {} };
}

async function saveRecording(store, overrides = {}) {
  const id = overrides.id ?? 'rec-1';
  const events = overrides.events ?? [
    { seq: 1, at: 1, event: ['mouse_abs', 1, 0.2, 0.3, 0, 0], clickTarget: { target: 'Open', context: 'Window' }, source: 'human' },
    { seq: 2, at: 2, event: ['mouse_abs', 0, 0.2, 0.3, 0, 0], source: 'human' },
  ];
  const steps = overrides.steps ?? [
    { id: 'st-1', name: 'Open', startSeq: 1, endSeq: 2, source: 'human', createdAt: 1 },
  ];
  await store.saveRecording({
    id,
    name: 'Fixture recording',
    deviceId: 'dev-fixture',
    mode: 'manual',
    status: 'stopped',
    createdAt: 1,
    updatedAt: 1,
    events,
    steps,
    ...overrides,
  });
  return await store.getRecording(id);
}

async function saveReviewed(store, overrides = {}) {
  await saveRecording(store, overrides);
  const raw = await store.getRecording(overrides.id ?? 'rec-1');
  raw.review = { ids: keySteps(raw).map(step => step.id), at: 120 };
  raw.ai = overrides.ai ?? { goal: 'Open window', expected: 'Window visible', log: [] };
  await store.saveRecording(raw);
  return await store.getRecording(raw.id);
}

function documentOf(step, inputs = {}) {
  const { document, issues } = normalizeFlow({
    version: 2,
    id: 'wf-validation',
    name: 'Validation fixture',
    start: 'step1',
    ...(Object.keys(inputs).length ? { inputs } : {}),
    nodes: {
      step1: step,
      done: { type: 'end', config: { result: 'success' } },
    },
  }, { fallbackId: 'wf-validation' });
  assert.deepEqual(issues, [], 'fixture document must normalize');
  return document;
}

async function errorOf(promise, pattern) {
  let captured;
  await assert.rejects(promise, error => {
    captured = error;
    assert.match(error.message, pattern);
    return true;
  });
  return captured;
}

test('shared validation rejects bare or unbound text and unsafe secret use', () => {
  const literal = validateGeneratedDocument(documentOf({
    type: 'text', config: { text: 'literal-value', target: 'Search' },
    verify: { mode: 'vision', prompt: 'Results visible' }, next: { next: 'done' },
  }));
  assert.ok(literal.some(issue => issue.code === 'raw-text' && issue.severity === 'error'));
  assert.ok(!JSON.stringify(literal).includes('literal-value'), 'issues never echo the typed value');

  const unbound = validateGeneratedDocument(documentOf({
    type: 'text', config: { text: '{{inputs.q}}' },
    verify: { mode: 'vision', prompt: 'Typed' }, next: { next: 'done' },
  }, { q: { type: 'string' } }));
  assert.ok(unbound.some(issue => issue.code === 'unbound-text' && issue.severity === 'error'));

  const missing = validateGeneratedDocument(documentOf({
    type: 'text', config: { text: '{{inputs.absent}}', target: 'Search' },
    verify: { mode: 'vision', prompt: 'Results visible' }, next: { next: 'done' },
  }));
  assert.ok(missing.some(issue => issue.code === 'missing-input' && issue.severity === 'error'));

  const secretDefault = validateGeneratedDocument(documentOf({
    type: 'key', config: { key: 'Enter' }, verify: { mode: 'vision', prompt: 'Submitted' },
    next: { next: 'done' },
  }, { password: { type: 'secret', default: 'fixture-secret-default' } }));
  assert.ok(secretDefault.some(issue => issue.code === 'secret-default' && issue.severity === 'error'));
  assert.ok(!JSON.stringify(secretDefault).includes('fixture-secret-default'));

  const secretInCheck = validateGeneratedDocument(documentOf({
    type: 'key', config: { key: 'Enter' },
    verify: { mode: 'vision', prompt: 'Shows {{inputs.password}}' }, next: { next: 'done' },
  }, { password: { type: 'secret' } }));
  assert.ok(secretInCheck.some(issue => issue.code === 'secret-expression' && issue.severity === 'error'));
});

test('raw recorded text and old pointer events cannot be copied into a workflow', async t => {
  const { store, flows, smart, linked, ctx } = setup(t);
  await saveRecording(store, {
    events: [{ seq: 1, at: 1, event: ['text', 'private-fixture-value'], source: 'human' }],
    steps: [{ id: 'st-1', name: 'Type', startSeq: 1, endSeq: 1, source: 'human', createdAt: 1 }],
  });
  const deps = { ctx, store, flows, smart };
  const raw = await errorOf(generateWorkflow(deps, {
    recordingId: 'rec-1', name: 'Copied range',
    steps: [{ name: 'Type', eventRange: [1, 1], verify: { mode: 'vision', prompt: 'Typed' } }],
  }), /Raw recorded text|bound/i);
  assert.ok(!raw.message.includes('private-fixture-value'));
  assert.deepEqual(await store.listWorkflows(), []);
  assert.deepEqual(linked, []);

  await errorOf(generateWorkflow(deps, {
    recordingId: 'rec-1', name: 'Copied sequence',
    steps: [{ name: 'Type', action: { type: 'sequence', events: [['text', 'private-fixture-value']] },
      verify: { mode: 'vision', prompt: 'Typed' } }],
  }), /Raw recorded text|bound/i);
  assert.deepEqual(await store.listWorkflows(), []);
  assert.deepEqual(linked, []);

  await errorOf(generateWorkflow(deps, {
    recordingId: 'rec-1', name: 'Old pointer sequence',
    steps: [{ name: 'Click', action: { type: 'sequence', events: [
      ['mouse_abs', 1, 0.5, 0.5, 0, 0], ['mouse_abs', 0, 0.5, 0.5, 0, 0],
    ] }, verify: { mode: 'vision', prompt: 'Opened' } }],
  }), /target|pointer|Recorded clicks/i);
  assert.deepEqual(await store.listWorkflows(), []);
});

test('text actions need a target and an input binding; task actions use FIELD_REQUIRED', async t => {
  const { store, flows, smart, linked, ctx } = setup(t);
  await saveRecording(store);
  const deps = { ctx, store, flows, smart };

  const unbound = await errorOf(generateWorkflow(deps, {
    recordingId: 'rec-1', name: 'Unbound',
    steps: [{ name: 'Type', action: { type: 'text', text: '{{inputs.q}}' },
      verify: { mode: 'vision', prompt: 'Typed' } }],
    inputs: { q: { type: 'string' } },
  }), /target field/i);
  assert.equal(unbound.code, 'FIELD_REQUIRED');
  assert.deepEqual(await store.listWorkflows(), []);

  const literal = await errorOf(generateWorkflow(deps, {
    recordingId: 'rec-1', name: 'Literal',
    steps: [{ name: 'Type', action: { type: 'text', text: 'literal-value', target: 'Search' },
      verify: { mode: 'vision', prompt: 'Results visible' } }],
  }), /bound to a workflow input/i);
  assert.equal(literal.code, 'FIELD_REQUIRED');
  assert.ok(!literal.message.includes('literal-value'));
  assert.deepEqual(await store.listWorkflows(), []);
  assert.deepEqual(linked, []);

  const task = await errorOf(generateWorkflow(deps, {
    recordingId: 'rec-1', name: 'Task binding',
    steps: [{ name: 'Task', action: { type: 'task', actions: [
      { type: 'key', key: 'Tab' },
      { type: 'text', text: '{{inputs.q}}' },
    ] }, verify: { mode: 'vision', prompt: 'Typed' } }],
    inputs: { q: { type: 'string' } },
  }), /target field/i);
  assert.equal(task.code, 'FIELD_REQUIRED');
  assert.deepEqual(await store.listWorkflows(), []);
});

test('standard and sequential Host drafts may reuse only a reviewed non-sensitive public search literal', async t => {
  const { store, flows, smart, linked, ctx } = setup(t);
  const recording = await saveRecording(store, {
    ai: { goal: 'Find Example results', expected: 'Example results visible', log: [] },
  });
  const job = (source = recording, mode = 'standard') => ({
    mode, source, signal: new AbortController().signal, progress: { phase: 'planning', automatic: false },
  });
  const args = {
    recordingId: recording.id, name: 'Standard search',
    steps: [{ name: 'Search', action: { type: 'text', text: 'Example', target: 'Search' },
      verify: { mode: 'vision', prompt: 'Example results visible' } }],
  };
  const deps = { ctx, store, flows, smart };
  const result = await generateWorkflow(deps, args, { job: job() });
  const saved = await store.loadFlow(result.id);
  assert.equal(saved.nodes[saved.start].config.text, 'Example');
  assert.equal(saved.nodes[saved.start].config.target, 'Search');
  assert.deepEqual(Object.keys(saved.inputs), []);

  const sequential = await generateWorkflow(deps, args, { job: job(recording, 'sequence') });
  const sequentialDoc = await store.loadFlow(sequential.id);
  assert.equal(sequentialDoc.nodes[sequentialDoc.start].config.text, 'Example');
  assert.equal(sequentialDoc.nodes[sequentialDoc.start].config.target, 'Search');

  const mismatch = await errorOf(generateWorkflow(deps, args, {
    job: job({ ...recording, ai: { goal: 'Find something', expected: 'Results visible', log: [] } }),
  }), /bound to a workflow input/i);
  assert.equal(mismatch.code, 'FIELD_REQUIRED');

  const sensitive = await errorOf(generateWorkflow(deps, args, {
    job: job({ ...recording, ai: { goal: 'Find password Example', expected: 'Example results visible', log: [] } }),
  }), /bound to a workflow input/i);
  assert.equal(sensitive.code, 'FIELD_REQUIRED');

  const agentLiteral = await errorOf(generateWorkflow(deps, args), /bound to a workflow input/i);
  assert.equal(agentLiteral.code, 'FIELD_REQUIRED');
  const nonSearch = await errorOf(generateWorkflow(deps, {
    ...args,
    steps: [{ name: 'Rename', action: { type: 'text', text: 'Example', target: 'Rename' },
      verify: { mode: 'vision', prompt: 'Example renamed' } }],
  }, { job: job() }), /bound to a workflow input/i);
  assert.equal(nonSearch.code, 'FIELD_REQUIRED', 'a literal is public only for a search field');
  const count = (await store.listWorkflows()).length;
  assert.equal(count, 2, 'only the two Host modes may save the literal draft; rejected variants do not');
  assert.deepEqual(linked, []);
});

test('arrangement runs before final text validation and failed drafts never link', async t => {
  const { store, flows, smart, linked, ctx } = setup(t);
  await saveReviewed(store);
  const raw = await store.getRecording('rec-1');
  const source = forAuthoring(raw);
  const job = {
    mode: 'smart', source, signal: new AbortController().signal,
    progress: { phase: 'planning', automatic: false },
  };
  const args = {
    recordingId: raw.id, name: 'Arranged',
    steps: [{ name: 'Type', action: { type: 'text', text: 'Example' },
      verify: { mode: 'vision', prompt: 'Search shows Example' } }],
  };
  const seen = [];
  const arrange = async (ctxArg, jobArg, nodes, inputs) => {
    seen.push(nodes.map(node => ({ type: node.type, config: { ...node.config } })));
    nodes[0].config = { ...nodes[0].config, target: 'Search', text: '{{inputs.searchTerm}}' };
    inputs.searchTerm = { type: 'string', required: true, default: 'Example' };
    return nodes;
  };
  const result = await generateWorkflow({ ctx, store, flows, smart, arrange }, args, { job });
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0].config.text, 'Example', 'raw literal exists before arrange');
  const saved = await store.loadFlow(result.id);
  assert.equal(saved.nodes[saved.start].config.text, '{{inputs.searchTerm}}');
  assert.equal(saved.nodes[saved.start].config.target, 'Search');
  assert.equal(saved.inputs.searchTerm.default, 'Example');
  assert.equal(linked.length, 1, 'successful draft links back to the recording');

  await store.saveRecording({ ...raw, ai: { ...raw.ai, workflowId: undefined } });
  const fresh = await store.getRecording('rec-1');
  const freshJob = { ...job, source: forAuthoring(fresh) };
  const before = (await store.listWorkflows()).length;
  const failure = await errorOf(generateWorkflow({
    ctx, store, flows, smart,
    arrange: async (ctxArg, jobArg, nodes) => nodes,
  }, args, { job: freshJob }), /bound to a workflow input|target field/i);
  assert.equal(failure.code, 'FIELD_REQUIRED');
  assert.equal((await store.listWorkflows()).length, before, 'failed arrange validation saves nothing');
  assert.equal(linked.length, 1, 'failed arrange validation never links a draft');
});

test('image verification uses only a fresh result frame for that step', async t => {
  const { store, flows, smart, linked, ctx } = setup(t);
  const id = 'rec-image';
  const before = await store.saveRecordingShot(id, Buffer.from('before-frame'), 'before');
  const after = await store.saveRecordingShot(id, Buffer.from('after-frame'), 'after');
  await saveRecording(store, {
    id,
    events: [
      { seq: 1, at: 1, event: ['mouse_abs', 1, 0.2, 0.3, 0, 0], clickTarget: { target: 'Open', context: 'Window' }, before, source: 'human' },
      { seq: 2, at: 2, event: ['mouse_abs', 0, 0.2, 0.3, 0, 0], after, source: 'human' },
    ],
    steps: [{ id: 'st-1', name: 'Open', startSeq: 1, endSeq: 2, before, after, source: 'human', createdAt: 1 }],
  });
  const deps = { ctx, store, flows, smart };
  const result = await generateWorkflow(deps, {
    recordingId: id, name: 'Image evidence',
    steps: [{ name: 'Open', eventRange: [1, 2], target: 'Open', context: 'Window', verify: { mode: 'image' } }],
  });
  const saved = await store.loadFlow(result.id);
  const node = saved.nodes[saved.start];
  assert.equal(node.verify.mode, 'image');
  assert.ok(node.verify.image);
  assert.deepEqual(Buffer.from(await store.readWorkflowAsset(result.id, node.verify.image)), Buffer.from('after-frame'));
  assert.notDeepEqual(Buffer.from(await store.readWorkflowAsset(result.id, node.verify.image)), Buffer.from('before-frame'));

  const explicit = await errorOf(generateWorkflow(deps, {
    recordingId: id, name: 'Old frame',
    steps: [{ name: 'Open', eventRange: [1, 2], verify: { mode: 'image', image: before } }],
  }), /pre-action frame/i);
  assert.ok(explicit instanceof Error);

  const reused = await generateWorkflow(deps, {
    recordingId: id, name: 'Explicit result frame',
    steps: [{ name: 'Open', eventRange: [1, 2], verify: { mode: 'image', image: after } }],
  });
  const reusedDoc = await store.loadFlow(reused.id);
  const reusedImage = reusedDoc.nodes[reusedDoc.start].verify.image;
  assert.ok(reusedImage.startsWith('assets/'), 'a recorded result frame is copied into this workflow');
  assert.deepEqual(Buffer.from(await store.readWorkflowAsset(reused.id, reusedImage)), Buffer.from('after-frame'));
});

test('image verification rejects a missing or other step result frame instead of borrowing a before frame', async t => {
  const { store, flows, smart, linked, ctx } = setup(t);
  const id = 'rec-image-missing';
  const before = await store.saveRecordingShot(id, Buffer.from('before-frame'), 'before');
  const later = await store.saveRecordingShot(id, Buffer.from('later-step-frame'), 'after');
  await saveRecording(store, {
    id,
    events: [
      { seq: 1, at: 1, event: ['mouse_abs', 1, 0.2, 0.3, 0, 0], clickTarget: { target: 'First', context: 'Window' }, before, source: 'human' },
      { seq: 2, at: 2, event: ['mouse_abs', 0, 0.2, 0.3, 0, 0], source: 'human' },
      { seq: 3, at: 3, event: ['mouse_abs', 1, 0.4, 0.5, 0, 0], clickTarget: { target: 'Second', context: 'Window' }, source: 'human' },
      { seq: 4, at: 4, event: ['mouse_abs', 0, 0.4, 0.5, 0, 0], after: later, source: 'human' },
    ],
    steps: [
      { id: 'st-1', name: 'First', startSeq: 1, endSeq: 2, before, source: 'human', createdAt: 1 },
      { id: 'st-2', name: 'Second', startSeq: 3, endSeq: 4, after: later, source: 'human', createdAt: 2 },
    ],
  });
  const deps = { ctx, store, flows, smart };
  await errorOf(generateWorkflow(deps, {
    recordingId: id, name: 'Missing result',
    steps: [{ name: 'First', eventRange: [1, 2], verify: { mode: 'image' } }],
  }), /fresh result frame|pre-action/i);
  await errorOf(generateWorkflow(deps, {
    recordingId: id, name: 'Other step frame',
    steps: [{ name: 'First', eventRange: [1, 2], verify: { mode: 'image', image: later } }],
  }), /result frame|another recorded frame/i);
  assert.deepEqual(await store.listWorkflows(), []);
  assert.deepEqual(linked, []);
});

test('stale reviews cannot save, and a review saved during persistence removes the new draft', async t => {
  const { store, flows, smart, linked, ctx } = setup(t);
  await saveReviewed(store);
  const raw = await store.getRecording('rec-1');
  const jobFor = (source = forAuthoring(raw)) => ({
    mode: 'sequence',
    source,
    signal: new AbortController().signal,
    progress: { phase: 'planning', automatic: false },
  });
  const args = {
    recordingId: raw.id, name: 'Conflict',
    steps: [{ name: 'Key', action: { type: 'key', key: 'Tab' },
      verify: { mode: 'vision', prompt: 'Next screen' } }],
  };

  const beforeSave = await errorOf(generateWorkflow({
    ctx, store, flows, smart,
    arrange: async (ctxArg, jobArg, nodes) => {
      const latest = await store.getRecording(raw.id);
      await store.saveRecording({ ...latest, review: { ids: [], at: 999 } });
      return nodes;
    },
  }, args, {
    job: { ...jobFor(), mode: 'smart' },
  }), /Review changed|审阅已改变/);
  assert.equal(beforeSave.code, 'STALE_REVIEW');
  assert.deepEqual(await store.listWorkflows(), []);
  assert.deepEqual(linked, []);

  // Restore the reviewed selection before checking the persistence race.
  const current = await store.getRecording(raw.id);
  await store.saveRecording({ ...current, review: raw.review, ai: raw.ai });
  const restored = await store.getRecording(raw.id);
  const racingFlows = {
    async save(input) {
      const view = await flows.save(input);
      const latest = await store.getRecording(raw.id);
      await store.saveRecording({ ...latest, review: { ids: [], at: 1000 } });
      return view;
    },
  };
  const afterSave = await errorOf(generateWorkflow({
    ctx, store, flows: racingFlows, smart,
  }, args, { job: jobFor(forAuthoring(restored)) }), /Review changed|审阅已改变/);
  assert.equal(afterSave.code, 'STALE_REVIEW');
  assert.deepEqual(await store.listWorkflows(), [], 'the workflow saved before the conflicting review is removed');
  assert.deepEqual(linked, [], 'a stale draft never links to the recording');
});
