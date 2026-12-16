// Offline interpreter harness. Screens stand in for JPEG bytes, with no device, model or wall-clock sleeps.
import assert from 'node:assert/strict';
import { normalizeFlow } from '../../dist/host/flow/normalize.js';
import { Interpreter } from '../../dist/host/flow/interp.js';

const jpeg = text => new Uint8Array(Buffer.from(`\xff\xd8${text}`, 'latin1'));
// Read the submitted frame even if the device has already advanced to another screen.
const screenOf = request => Buffer.from(request.data).subarray(2).toString('latin1');

function fakeHost(options = {}) {
  const screens = options.screens ?? ['screen-0'];
  let screen = 0;
  let snapshots = 0;
  const sent = [];
  const decisions = [...(options.decisions ?? [])];
  const asked = [];
  const visionCalls = [];
  const controller = new AbortController();
  const host = {
    signal: controller.signal,
    device: {
      async snapshot() {
        const current = screens[Math.min(screen, screens.length - 1)];
        snapshots += 1;
        const data = jpeg(current);
        if (options.advanceOnSnapshot === true) screen += 1;
        return { data };
      },
      async control(events) {
        sent.push(events);
        if (options.advanceOnInput !== false) screen += 1;
      },
      viewMapping: options.viewMapping,
    },
    vision: {
      async check(request) {
        visionCalls.push(['check', request.condition]);
        return options.check ? options.check(request, screenOf(request)) : { passed: true, reason: 'ok', raw: 'PASS' };
      },
      async classify(request) {
        const current = screenOf(request);
        visionCalls.push(['classify', current]);
        return options.classify ? options.classify(current, request) : { label: 'unknown', reason: 'n/a' };
      },
      async extract(request) {
        visionCalls.push(['extract']);
        return { values: Object.fromEntries(request.fields.map(field => [field, options.extracted?.[field] ?? null])) };
      },
      async confirmPoint(request) {
        visionCalls.push(['confirm', request.x, request.y]);
        return options.confirmPoint ? options.confirmPoint(request) : { confirmed: true, reason: 'on control' };
      },
      async locate(request) {
        visionCalls.push(['locate']);
        if (typeof options.locate === 'function') return options.locate(request, screenOf(request));
        return options.locate ?? { found: true, x: 0.4, y: 0.6, reason: 'found the link' };
      },
    },
    async saveShot(tag) { return `runs/test/${tag}.jpg`; },
    async readAsset(_id, relative) {
      if (options.assets?.[relative] === undefined) throw new Error(`missing asset ${relative}`);
      return options.assets[relative];
    },
    async loadSubflow(id) {
      const raw = options.subflows?.[id];
      if (raw === undefined) throw new Error(`no subflow ${id}`);
      return normalizeFlow(raw, { fallbackId: id }).document;
    },
    log() {},
    async flush() {},
    async decide(request) {
      asked.push(request);
      const next = decisions.shift();
      if (next === undefined) throw new Error(`unexpected decision request: ${request.message}`);
      return typeof next === 'function' ? next(request) : next;
    },
    async sleep() {},
    async releaseAll() {},
  };
  return { host, sent, asked, get snapshots() { return snapshots; }, visionCalls, controller, setScreen: index => { screen = index; } };
}

const freshState = () => ({ vars: {}, inputs: {}, visits: {}, trace: [], visionCalls: 0, phase: '', results: {} });

function run(raw, fake, options = {}) {
  const { document, issues } = normalizeFlow(raw, { fallbackId: 'wf-test' });
  assert.deepEqual(issues, [], 'test document must be valid');
  const state = freshState();
  state.vars = { ...document.vars };
  return { state, promise: new Interpreter(document, fake.host, state, options).run() };
}

export { fakeHost, freshState, jpeg, run };
