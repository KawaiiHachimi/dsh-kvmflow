// Regression tests for the performance round: cached state summaries,
// structured verification tool calls, and plain-text provider fallback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/host/store.js';
import { verifyWithVision } from '../dist/host/model.js';

test('state() uses lightweight cached recording and run summaries, including the active in-memory records', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kvmflow-state-'));
  try {
    const store = new Store({ dataDir: dir });
    store.initSync();
    const now = Date.now();
    const rec = (id, name, extra = {}) => ({
      id, name, status: 'stopped', createdAt: now, updatedAt: now, events: [], steps: [], ...extra,
    });
    await store.saveRecording(rec('rec-1', 'One', {
      mode: 'ai', ai: { goal: 'g', status: 'completed', log: [] }, events: [{ seq: 1, at: now, event: ['delay', 1] }],
    }));
    await store.saveRecording(rec('rec-2', 'Two'));
    await store.saveRun({ id: 'run-1', workflowId: 'wf-1', workflowName: 'Demo', deviceId: 'dev-1',
      status: 'succeeded', phase: 'done', createdAt: now, updatedAt: now, currentStepIndex: 0, steps: [], log: [] });

    const active = rec('rec-active', 'Live', { status: 'recording', events: [{ seq: 1, at: now, event: ['delay', 1] }], steps: [] });
    // The active recording is not written to disk; state must still include
    // its live counts from the in-memory object.
    const state = await store.state({ recording: active });
    assert.deepEqual(state.recordings.map(entry => entry.id).sort(), ['rec-1', 'rec-2', 'rec-active']);
    const listed = state.recordings.find(entry => entry.id === 'rec-1');
    assert.equal(listed.eventCount, 1);
    assert.equal(listed.mode, 'ai');
    assert.equal(listed.aiStatus, 'completed');
    assert.equal(state.recordings.find(entry => entry.id === 'rec-active').eventCount, 1);
    assert.equal(state.activeRecording.eventCount, 1);
    assert.deepEqual(state.recentRuns.map(entry => entry.id), ['run-1']);

    const renames = rec('rec-2', 'Two renamed', { mode: 'manual' });
    renames.updatedAt = now + 10;
    await store.saveRecording(renames);
    const fresh = await store.listRecordingSummaries();
    assert.equal(fresh[0].name, 'Two renamed');
    assert.equal(fresh[0].mode, 'manual');
    // The cached list still reflects an update made through getRecording after a disk rewrite.
    const reread = await store.getRecording('rec-2');
    assert.equal(reread.name, 'Two renamed');

    await store.deleteRecording('rec-1');
    assert.equal((await store.listRecordingSummaries()).some(entry => entry.id === 'rec-1'), false);

    const withoutActive = await store.listRunSummaries(30, 'run-live');
    assert.equal(withoutActive.length, 1);
    await store.deleteRun('run-1');
    assert.deepEqual(await store.listRunSummaries(30, 'run-live'), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function toolStream(response) {
  return async function* (request) {
    assert.equal(request.tools?.[0]?.name, 'verify_screen');
    const args = JSON.stringify(response);
    yield { type: 'block-start', index: 0, blockType: 'tool-call' };
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: 'verify_screen', arguments: args } };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  };
}

const deps = (stream) => ({
  get: key => ({ llm: { stream, resolveModelInfo: async () => ({ inputModalities: ['text', 'image'], reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' } }) }, attachments: { saveImage: async () => ({ attachmentId: 'a' }) } })[key],
  agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock', reasoningEffort: 'low' }) },
});

test('verification accepts a structured tool call and its optional next-control candidate', async () => {
  const ctx = deps(toolStream({ passed: true, reason: 'Menu visible', candidate: { x: 0.42, y: 0.31, reason: 'Item row' } }));
  const verdict = await verifyWithVision(ctx, {
    data: new Uint8Array([1]), model: { provider: 'mock', model: 'mock' }, condition: 'Menu visible', nextTarget: { target: 'Item' },
  });
  assert.equal(verdict.passed, true);
  assert.equal(verdict.reason, 'Menu visible');
  assert.match(verdict.raw, /^PASS/);
  assert.equal(verdict.candidate.x, 0.42);
  assert.equal(verdict.candidate.navigation, false);
});

test('verification falls back to PASS/FAIL text when a provider ignores the tool schema', async () => {
  const ctx = deps(async function* () { yield { type: 'text-delta', text: 'FAIL\nStill loading' }; yield { type: 'finish', reason: { kind: 'stop' } }; });
  const verdict = await verifyWithVision(ctx, { data: new Uint8Array([1]), model: { provider: 'mock', model: 'mock' }, condition: 'Ready' });
  assert.equal(verdict.passed, false);
  assert.equal(verdict.reason, 'Still loading');
});

// Motion tolerance: a confirmed click (not only navigation) may ignore tiny
// indicators far from the inspected row, while any change inside it still counts.
import encode from '@jsquash/jpeg/encode.js';
import { groundClick } from '../dist/host/flow/target.js';
import { visuallySimilar } from '../dist/host/similarity.js';
import { sha256 } from '../dist/host/image.js';
import { desktop } from './support/jpeg.mjs';

async function picture(marker) {
  const width = 640, height = 360;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const rect = (x, y, w, h, color) => {
    for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) data.set(color, (row * width + col) * 4);
  };
  rect(0, 0, 140, height, [234, 239, 246]);
  rect(0, 0, width, 48, [37, 93, 192]);
  rect(180, 160, 280, 44, [230, 230, 230]);
  rect(200, 240, 200, 30, [70, 80, 90]);
  if (marker === 'corner') rect(604, 4, 4, 12, [20, 20, 20]);
  if (marker === 'band') rect(300, 180, 8, 8, [10, 10, 10]);
  return new Uint8Array(await encode({ width, height, data }, { quality: 95, progressive: false, trellis_multipass: false }));
}
const frameOf = data => ({ data, hash: sha256(data) });

test('a non-navigation confirmed click tolerates a tiny corner indicator but not a change in the inspected row', async () => {
  const [base, corner, band] = await Promise.all([picture('none'), picture('corner'), picture('band')]);
  const a = frameOf(base), c = frameOf(corner), b = frameOf(band);
  const row = 0.5;
  assert.equal(await visuallySimilar(a, c, undefined, row), true, 'small far indicator is tolerated for a confirmed row');
  assert.equal(await visuallySimilar(a, c), false, 'without a row there is no tolerance');
  assert.equal(await visuallySimilar(a, b, undefined, row), false, 'a change inside the inspected row is never tolerated');

  const vision = {
    locate: async () => ({ found: true, x: 0.35, y: row, reason: 'one match' }),
    confirmPoint: async () => ({ confirmed: true, reason: 'on control' }),
  };
  const guard = () => {};
  const success = await groundClick({
    intent: { target: 'Uninstall' }, initial: a, capture: async () => c, vision, guard, signal: new AbortController().signal, sleep: async () => {},
  });
  assert.ok(Math.abs(success.point.y - row) < 1e-9);
  assert.equal(success.attempts, 1, 'the false move did not consume a retry');

  let locates = 0;
  const rechecked = await groundClick({
    intent: { target: 'Uninstall' }, initial: a, capture: async () => b, guard, signal: new AbortController().signal, sleep: async () => {},
    vision: { ...vision, locate: async () => { locates++; return { found: true, x: 0.35, y: row, reason: 'one match' }; } },
  });
  assert.equal(rechecked.attempts, 2, 'a row change forces a fresh localization instead of accepting the old point');
  assert.equal(locates, 2);
});
