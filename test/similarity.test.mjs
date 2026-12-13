import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desktop } from './support/jpeg.mjs';
import { fakeHost, run } from './support/flow-harness.mjs';
import { sha256 } from '../dist/host/image.js';
import { observationStats, observe } from '../dist/host/observation.js';
import { visuallySimilar, RECHECK_MS } from '../dist/host/similarity.js';

const frame = data => ({ data, hash: sha256(data) });

test('1080p recompression is tolerated but an 80×30 button, resolution and local colour change are preserved', async () => {
  const size = { width: 1920, height: 1080 };
  const original = frame(await desktop(90, size));
  const compressed = frame(await desktop(85, size));
  assert.notEqual(original.hash, compressed.hash);
  assert.equal(await visuallySimilar(original, compressed), true);
  const button = frame(await desktop(90, { ...size, button: 10 }));
  assert.equal(await visuallySimilar(original, button), false);
  assert.equal(await visuallySimilar(original, frame(await desktop(90))), false);
  assert.equal(await visuallySimilar(original, frame(await desktop(90, { ...size, tint: 10 }))), false);
});

test('JPEG noise does not trigger change_then_stable, exact mode remains available', async () => {
  const base = frame(await desktop(90));
  const noise = await desktop(85);
  const changed = await desktop(90, { button: 50 });
  const sample = (exact, frames) => observe({
    reference: base, waitFor: 'change_then_stable', timeoutMs: 1800, exact,
    snapshot: async () => ({ data: frames.shift() ?? noise }),
    sleep: async () => {},
  });
  const result = await sample(false, [noise, noise, changed, changed]);
  assert.equal(result.hash, sha256(changed));
  assert.equal(result.samples, 4);
  assert.equal(result.timedOut, false);
  const idle = await sample(false, []);
  assert.equal(idle.timedOut, true);
  assert.equal(idle.changed, false);
  const precise = await sample(true, []);
  assert.equal(precise.changed, true);
  assert.equal(precise.samples, 2);
});

test('a failed visual wait defers near-matches, then judges the changed control on a fresh frame', async () => {
  const [a, b, c, d, done] = await Promise.all([desktop(90), desktop(85), desktop(87), desktop(89), desktop(90, { button: 32 })]);
  const frames = [a, b, c, d, done, done];
  const fake = fakeHost({ check: request => ({ passed: request.data === done, reason: 'button changed', raw: '' }) });
  fake.host.device.snapshot = async () => ({ data: frames.shift() ?? done });
  const stats = fake.host.observation = observationStats();
  const result = await run(waitGraph(), fake).promise;
  assert.equal(result.result, 'success');
  assert.equal(fake.visionCalls.length, 2);
  assert.equal(stats.deferredChecks, 2);
  assert.ok(stats.noiseMatches >= 3);
  assert.equal(stats.cacheHits, 0, 'no approximate verdicts get cached as exact');
});

function waitGraph() {
  return {
    version: 2, name: 'Check button', start: 'wait', limits: { smartWait: true },
    nodes: {
      wait: { type: 'wait_until', config: { condition: { vision: 'Enabled' }, pollMs: 500, timeoutSec: 12 }, next: { ok: 'ok', timeout: 'stop' } },
      ok: { type: 'end', config: { result: 'success' } },
      stop: { type: 'end', config: { result: 'failure' } },
    },
  };
}

test('a persistent near-match gets another real check after the time bound', async () => {
  const samples = [];
  for (let q = 85; q <= 95; q++) samples.push(await desktop(q));
  const originalNow = Date.now;
  let clock = 0;
  Date.now = () => clock;
  try {
    const checks = [];
    const fake = fakeHost({ check: () => {
      checks.push(clock);
      return { passed: checks.length === 2, raw: '', reason: 'second verdict' };
    } });
    fake.host.sleep = async ms => { clock += ms; };
    fake.host.device.snapshot = async () => ({ data: samples.shift() ?? await desktop(95) });
    const outcome = await run(waitGraph(), fake).promise;
    assert.equal(outcome.result, 'success');
    assert.equal(checks[1] - checks[0], RECHECK_MS);
  } finally {
    Date.now = originalNow;
  }
});

test('damaged JPEG data cannot suppress a changed frame', async () => {
  const reference = frame(await desktop(90));
  const malformed = reference.data.slice(0, 256);
  const stats = observationStats();
  const result = await observe({ waitFor: 'change', timeoutMs: 1000, reference, stats,
    snapshot: async () => ({ data: malformed }), sleep: async () => {} });
  assert.equal(result.changed, true);
  assert.equal(stats.pixelFallbacks, 1);
});

test('two different frames cannot share a positive decision across independent checks', async () => {
  const frames = [await desktop(90), await desktop(85)];
  let calls = 0;
  const fake = fakeHost({ check: () => ({ passed: ++calls === 1, reason: 'separate decisions', raw: '' }) });
  fake.host.device.snapshot = async () => ({ data: frames.shift() });
  const condition = { type: 'vision_check', config: { prompt: 'Ready' } };
  const graph = waitGraph(true);
  graph.nodes.wait = { ...condition, next: { true: 'second', false: 'stop' } };
  graph.nodes.second = { ...condition, next: { true: 'ok', false: 'stop' } };
  assert.equal((await run(graph, fake).promise).result, 'failure');
  assert.equal(calls, 2);
});

test('an unavailable decoder cannot turn a new screen into an unchanged one', async () => {
  const reference = frame(await desktop(90));
  const corrupted = new Uint8Array([...reference.data.slice(0, 210), 255, 217]);
  assert.equal(await visuallySimilar(reference, frame(corrupted)), undefined);
  assert.equal(await visuallySimilar(reference, frame(await desktop(85))), true);
});
