// Small, hand-authored v2 graphs against synthetic screens. These test the
// interpreter's contracts, not the accuracy of a vision model or AI authoring.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeHost, run } from './support/flow-harness.mjs';

const ok = { type: 'end', config: { result: 'success' } };
const stop = { type: 'end', config: { result: 'failure' } };
const absent = 'Installed apps has finished loading, the query is XXX and no matching application remains';

test('replay: wait locally for stillness, then verify the result even on a stable error screen', async () => {
  const animation = Array.from({ length: 10 }, (_, i) => `spinner-${i}`);
  for (const [pending, last, result] of [
    [animation, 'absent', 'success'],
    [animation, 'error', 'failure'],
    [['loading', 'loading'], 'loading', 'failure'],
  ]) {
    const fake = fakeHost({
      screens: [...pending, last], advanceOnSnapshot: true,
      check: (_, frame) => ({ passed: frame === 'absent', reason: frame, raw: frame }),
    });
    const { promise } = run({
      version: 2, name: 'Verify the list', start: 'settle',
      nodes: {
        settle: { type: 'wait_until', config: { condition: { change: false }, pollMs: 500, timeoutSec: 30 }, next: { ok: 'verify', timeout: 'stop' } },
        verify: { type: 'vision_check', config: { prompt: absent }, next: { true: 'ok', false: 'stop' } },
        ok, stop,
      },
    }, fake);
    assert.equal((await promise).result, result);
    assert.deepEqual(fake.visionCalls, [['check', absent]]);
    assert.ok(fake.snapshots > pending.length);
    assert.equal(fake.sent.length, 0);
  }
});

// Start at the Settings results for XXX. Only a unique match can reach the
// confirmation. The model may locate the button but cannot choose another route.
const settings = {
  version: 2, name: 'Settings confirmation', start: 'inspect', limits: { autoRecover: false },
  nodes: {
    inspect: {
      type: 'vision_classify',
      config: { prompt: 'Check the XXX results in Settings. Treat loading or multiple matches as unknown.', labels: { absent, unique: 'Loaded list with one exact XXX match and the expected publisher' } },
      next: { absent: 'already', unique: 'approve', unknown: 'stop' },
    },
    approve: { type: 'human', config: { message: 'Confirm removal of XXX?', options: ['yes', 'cancel'] }, next: { yes: 'find', cancel: 'stop' } },
    find: { type: 'locate', config: { target: 'Uninstall confirmation for XXX from the expected publisher in Settings' }, next: { found: 'submit', not_found: 'stop' } },
    submit: { type: 'click', config: { x: '{{nodes.find.output.x}}', y: '{{nodes.find.output.y}}' }, next: { next: 'verify' } },
    verify: { type: 'vision_check', config: { prompt: absent }, next: { true: 'ok', false: 'stop' } },
    already: { type: 'end', config: { result: 'success', reason: 'already absent' } },
    ok, stop,
  },
};

function replay(first, last, locate, option = 'yes') {
  const fake = fakeHost({
    screens: [first, last], locate, decisions: [{ action: 'choose', option }],
    classify: frame => ({ label: frame, reason: frame }),
    check: (_, frame) => ({ passed: frame === 'absent', reason: frame, raw: frame }),
  });
  return { ...run(settings, fake), fake };
}

test('replay: different positions on two simulated machines follow the same approved path', async () => {
  for (const [x, y] of [[0.41, 0.66], [0.73, 0.52]]) {
    const { promise, state, fake } = replay('unique', 'absent', { found: true, x, y });
    assert.equal((await promise).result, 'success');
    assert.deepEqual(state.trace.map(entry => entry.nodeId), ['inspect', 'approve', 'find', 'submit', 'verify', 'ok']);
    assert.equal(fake.sent.length, 1);
    assert.equal(fake.visionCalls.filter(([name]) => name === 'locate').length, 1, 'fresh identical frame can reuse the candidate');
    assert.equal(fake.visionCalls.filter(([name]) => name === 'confirm').length, 1, 'the point must still be inspected');
    const press = fake.sent[0].find(event => event[0] === 'mouse_abs' && event[1] === 1);
    assert.deepEqual(press.slice(2, 4), [x, y]);
  }
});

test('replay: no blind input on absence, ambiguity, refusal or failed location, no repeat on uncertain result', async () => {
  const already = replay('absent');
  assert.equal((await already.promise).reason, 'already absent');
  assert.equal(already.fake.sent.length, 0);
  for (const args of [['multiple'], ['loading'], ['unique', 'absent', undefined, 'cancel'], ['unique', 'absent', { found: false }]]) {
    const { promise, fake } = replay(...args);
    assert.equal((await promise).result, 'failure');
    assert.equal(fake.sent.length, 0);
  }
  const uncertain = replay('unique', 'loading');
  assert.equal((await uncertain.promise).result, 'failure');
  assert.equal(uncertain.fake.sent.length, 1);
});
