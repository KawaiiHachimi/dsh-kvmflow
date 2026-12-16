// Renders the bundled client in jsdom against a fake Host: the Workflows tab
// must show the canvas with nodes, edit through the inspector, autosave, and
// the Runs tab must show the run graph, trace and decision buttons.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');

const dom = new JSDOM('<!doctype html><html><body><div id="root" style="width:1400px;height:900px"></div></body></html>', { url: 'http://127.0.0.1:60595/', pretendToBeVisual: true });
const g = globalThis;
g.window = dom.window;
g.document = dom.window.document;
Object.defineProperty(g, 'navigator', { value: dom.window.navigator, configurable: true });
for (const key of ['HTMLElement', 'Element', 'Node', 'MouseEvent', 'KeyboardEvent', 'Event', 'getComputedStyle', 'DOMMatrixReadOnly']) {
  if (dom.window[key] !== undefined) g[key] = dom.window[key];
}
g.IS_REACT_ACT_ENVIRONMENT = true;
g.requestAnimationFrame = callback => setTimeout(() => callback(Date.now()), 16);
g.cancelAnimationFrame = id => clearTimeout(id);
class ResizeObserver { observe() {} unobserve() {} disconnect() {} }
g.ResizeObserver = ResizeObserver;
dom.window.ResizeObserver = ResizeObserver;
class DOMMatrix { constructor() { this.m22 = 1; this.a = 1; this.d = 1; } }
g.DOMMatrixReadOnly = DOMMatrix;
dom.window.DOMMatrixReadOnly = DOMMatrix;
dom.window.HTMLElement.prototype.getBoundingClientRect = function () { return { x: 0, y: 0, top: 0, left: 0, width: 1200, height: 700, right: 1200, bottom: 700 }; };
dom.window.confirm = () => true;

const React = require('react');
const ReactDOM = require('react-dom');
const { createRoot } = require('react-dom/client');
const jsx = require('react/jsx-runtime');
const { act } = React;

// A real Store + FlowService behind the fake RPC, so the client talks to the same validation.
const { observationStats } = await import('../dist/host/observation.js');
const { Store } = await import('../dist/host/store.js');
const { snapshotRoute } = await import('../dist/host/flow/route.js');
const { keySteps, review } = await import('../dist/host/review.js');
const { FlowService } = await import('../dist/host/flow/service.js');
const dataDir = mkdtempSync(join(tmpdir(), 'kvmflow-ui-'));
const store = new Store({ dataDir });
store.initSync();
const flows = new FlowService(store);
const created = await flows.create({ name: 'OOBE graph' });
const workflowId = created.document.id;

const calls = [];
const runRecords = new Map();
let activeRun = null;
let recentRuns = [];
let smartSession = null;
const hidEvents = [];
const device = { id: 'dev-1', name: 'Linkr', driver: 'linkr', baseUrl: 'http://x', hasToken: true, hasWebCredentials: false, createdAt: 1, updatedAt: 1 };
async function handle(method, params) {
  calls.push([method, params]);
  switch (method) {
    case 'state': return { dataDir, settings: await store.getSettings(), devices: [device], defaultDeviceId: 'dev-1', recordings: await store.listRecordings(), workflows: await store.listWorkflows(), recentRuns, ...(activeRun ? { activeRun } : {}), ...(smartSession ? { smartSession } : {}) };
    case 'flow.fork': return flows.fork(params.id);
    case 'record.get': {
      const recording = await store.getRecording(params.id);
      return { recording, candidates: keySteps(recording) };
    }
    case 'record.review': return { recording: review(await store.getRecording(params.id), params.ids) };
    case 'flow.catalog': return { nodes: flows.catalog() };
    case 'flow.get': return flows.view(params.id);
    case 'flow.save': return flows.save({ id: params.id, ...(params.yaml ? { yaml: params.yaml } : {}), ...(params.document ? { document: params.document } : {}), ...(params.layout ? { layout: params.layout } : {}) });
    case 'settings.set': return { settings: await store.saveSettings(params.settings) };
    case 'flow.layout': return flows.saveLayout(params.id, params.layout);
    case 'flow.check': return flows.check(params);
    case 'flow.compose': return flows.compose(params);
    case 'model.describe': return {supportsImage:true, efforts:[{ id:'fast', name:'Fast' }]};
    case 'model.list': return {
      models: [
        { provider: 'openai', providerName: 'OpenAI', id: 'gpt-4o', name: 'GPT-4o', supportsImage: true },
        { provider: 'deepseek', providerName: 'DeepSeek', id: 'deepseek-chat', name: 'DeepSeek Chat', supportsImage: false },
      ],
      defaultModel: { provider: 'deepseek', model: 'deepseek-chat' },
    };
    case 'run.get': return { run: runRecords.get(params.id) ?? activeRun };
    case 'run.control': calls.push(['control', params]); return { run: activeRun };
    case 'run.delete': recentRuns = recentRuns.filter(entry => entry.id !== params.id); return { removed: params.id };
    case 'run.clear': { const n = recentRuns.length; recentRuns = []; return { removed: n }; }
    case 'history.list': return { items: await store.readTextHistory(), path: store.textHistoryPath };
    case 'history.add': return { items: await store.addTextHistory(params.text) };
    case 'history.remove': return { items: await store.removeTextHistory(params.text) };
    case 'history.clear': return { items: await store.clearTextHistory() };
    case 'screen.control': hidEvents.push(params.events); return { ok: true };
    case 'smart.start': {
      smartSession = {
        id: 'smart-ui', recordingId: 'rec-ui', recordingName: params.name ?? 'AI task', deviceId: params.deviceId,
        goal: params.goal, expected: params.expected ?? '', status: 'running', createdAt: 1, updatedAt: 2,
        log: [{ id: 'log-1', at: 1, kind: 'start', text: `目标：${params.goal}` }], pendingGuidance: 0,
      };
      return { session: smartSession, recording: { id: 'rec-ui', name: smartSession.recordingName, deviceId: params.deviceId, status: 'recording', mode: 'ai', events: [], steps: [] }, prompt: '请调用 kvmflow_smart_checkin 并按目标操作。' };
    }
    case 'smart.guidance': {
      if (smartSession) smartSession = { ...smartSession, status: 'running', log: [...smartSession.log, { id: 'log-g', at: 3, kind: 'guidance', text: params.text }] };
      return { session: smartSession };
    }
    case 'smart.takeover': {
      if (smartSession) smartSession = { ...smartSession, status: 'human', takeoverMode: params.mode, controlEpoch: 3, log: [...smartSession.log, { id: 'log-t-' + smartSession.log.length, at: 4, kind: 'takeover', text: '用户手动接管目标机' }] };
      return { session: smartSession };
    }
    case 'smart.handback': {
      if (smartSession) smartSession = { ...smartSession, status: 'running', log: [...smartSession.log, { id: 'log-b', at: 5, kind: 'handback', text: '人工接管结束' }] };
      return { session: smartSession };
    }
    case 'smart.stop': {
      if (smartSession) smartSession = { ...smartSession, status: 'stopped', log: [...smartSession.log, { id: 'log-s', at: 6, kind: 'stopped', text: '用户停止了 AI 智能录制' }] };
      return { session: smartSession };
    }
    case 'smart.clear': smartSession = null; return { ok: true };
    case 'device.probe': return { probe: { reachable: false, authenticated: false, video: false } };
    case 'screen.snapshot': throw Object.assign(new Error('no signal'), { code: 'x' });
    default: return {};
  }
}
g.fetch = async (_url, init) => {
  const body = JSON.parse(init.body);
  try {
    const value = await handle(body.method, body.params);
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, value }) };
  } catch (error) {
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: false, error: { code: 'kvmflow/x', message: error.message, details: error.issues ? { issues: error.issues } : {} } }) };
  }
};

let entry;
g.window.__ModuleLoader__ = { load(value) { entry = value; } };
new Function('window', readFileSync(new URL('../dist/client/index.js', import.meta.url), 'utf8'))(g.window);
const modules = { react: React, 'react-dom': ReactDOM, 'react/jsx-runtime': jsx, 'react-dom/client': require('react-dom/client') };
const plugin = entry.factory(id => { if (!(id in modules)) throw new Error(`unexpected module ${id}`); return modules[id]; });

let Panel;
const ctx = {
  slots: { inject(_k, cb) { cb(); return () => {}; }, register(options, component) { if (options.name === 'main') Panel = component; return () => {}; } },
  locale: (() => { const snapshot = { active: 'zh' }; return { subscribe: () => () => {}, getSnapshot: () => snapshot }; })(),
  effect(fn) { fn(); return () => {}; },
  sidebarRightTabs: { register() { return () => {}; } },
  get() { return undefined; },
};
plugin.apply(ctx);

const root = createRoot(document.getElementById('root'));
const settle = async (ms = 60) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }); };
const click = async node => { await act(async () => { node.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); }); await settle(); };
const byText = (selector, text) => [...document.querySelectorAll(selector)].find(node => node.textContent.trim().includes(text));
const errors = [];
const originalError = console.error;
console.error = (...args) => { errors.push(args.map(String).join(' ')); };

test('workflows tab renders the canvas, edits through the inspector and autosaves', async () => {
  await act(async () => { root.render(React.createElement(Panel, {})); });
  await settle(200);
  await click(byText('[role="tab"]', '工作流'));
  await settle(300);

  assert.ok(document.querySelector('.kf-editor'), 'editor mounted');
  assert.ok(document.querySelector('.react-flow'), 'React Flow mounted');
  const cards = [...document.querySelectorAll('.kf-card')];
  assert.equal(cards.length, 3, 'three starter nodes');
  assert.ok(byText('.kf-card', '起点'), 'start badge shown');
  assert.ok(document.querySelectorAll('.kf-palette-item').length >= 15, 'palette lists node types');
  assert.ok(byText('.kf-save', '已保存'));

  // Workflow settings inspector exposes the DSH vision model selector and persists selection.
  const smartWait = byText('.kf-inspector .kf-check', '智能等待').querySelector('input');
  assert.equal(smartWait.checked, false);
  await click(smartWait);
  assert.equal(document.querySelector('.kvmflow-wf-list select'), null, 'no duplicate selector in the workflow list');
  const modelSelect = document.querySelector('select[aria-label="执行视觉模型"]');
  assert.ok(modelSelect, 'vision model selector rendered in workflow settings');
  assert.equal(modelSelect.value, '');
  assert.match(modelSelect.options[0].textContent, /跟随设置/);
  assert.equal([...modelSelect.options].find(o=>o.textContent.includes('仅文本')).disabled,true);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set;
    setter.call(modelSelect, 'openai\u0000gpt-4o');
    modelSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  await settle(900);
  const withModel = await store.loadFlow(workflowId);
  assert.equal(withModel.limits.smartWait, true);

  assert.deepEqual(withModel.visionModel, { provider: 'openai', model: 'gpt-4o' }, 'visionModel persisted to YAML');

  // Selecting a node opens the node inspector; renaming it autosaves.
  await click(cards.find(card => card.textContent.includes('begin')));
  await settle(100);
  assert.ok(byText('.kf-inspector-kind', '画面判断'), 'vision_check inspector');
  const nameInput = document.querySelector('.kf-inspector .kf-field input');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
    setter.call(nameInput, '桌面就绪？');
    nameInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    nameInput.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }));
    nameInput.dispatchEvent(new dom.window.FocusEvent('blur'));
  });
  await settle(1200);
  const saved = await store.loadFlow(workflowId);
  assert.equal(saved.nodes.begin.name, '桌面就绪？', 'inspector edit was autosaved');

  // Clicking a palette item while a node is selected appends after it.
  const before = Object.keys(saved.nodes).length;
  await click([...document.querySelectorAll('.kf-palette-item')].find(item => item.textContent.includes('vision_classify')));
  await settle(1200);
  const grown = await store.loadFlow(workflowId);
  assert.equal(Object.keys(grown.nodes).length, before + 1, 'a node was added and saved');
  const classify = Object.values(grown.nodes).find(node => node.type === 'vision_classify');
  assert.ok(classify, 'vision_classify node exists');
  assert.ok(Object.values(grown.nodes.begin.next).includes(classify.id) || grown.nodes.begin.next.true === classify.id || grown.nodes.begin.next.false === classify.id, 'connected after the selected node');
  assert.ok(byText('.kf-inspector-kind', '状态判断'), 'new node selected in inspector');

  // Target clicks require a visible control and a result, with no default coordinates.
  await click(byText('.kf-palette-item', 'click'));
  assert.equal(document.querySelector('select[aria-label="点击方式"]').value, 'target');
  const edit = async (selector, value) => {
    const input = document.querySelector('.kf-inspector ' + selector);
    assert.ok(input, selector);
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, value);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      input.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }));
    });
  };
  await edit('input[placeholder*="卸载"]', '详情');
  await edit('textarea[placeholder*="已安装"]', '示例应用所在行');
  await edit('textarea[placeholder*="成功时"]', '示例应用详情页可见');
  await settle(1200);
  const clickNode = Object.values((await store.loadFlow(workflowId)).nodes).find(node => node.type === 'click');
  assert.deepEqual(clickNode.config, { target: '详情', context: '示例应用所在行', button: 'left', count: 1 });
  assert.equal(clickNode.verify.mode, 'vision');
  assert.equal(clickNode.verify.prompt, '示例应用详情页可见');

  // A task edits its fixed sub-actions in one inspector and retains a single result.
  const palette = [...document.querySelectorAll('.kf-palette details')];
  assert.equal(palette.length, 3);
  assert.equal(palette[2].open, false, 'advanced tools collapsed by default');
  await click(byText('.kf-palette-item', '任务步骤'));
  assert.ok(byText('.kf-inspector-kind', '任务步骤'));
  await edit('input[placeholder*="卸载"]', '应用菜单');
  await click(byText('.kf-inspector .kf-check', '仅导航').querySelector('input'));
  await click(byText('.kf-inspector button', '+ 输入'));
  await edit('input[placeholder*="应用搜索框"]', '搜索应用');
  await edit('textarea[placeholder*="成功时"]', '看到筛选后的应用列表');
  const textField = [...document.querySelectorAll('.kf-inspector .kf-field')].find(row => row.querySelector('.kf-field-label')?.textContent === '文本');
  assert.ok(textField);
  textField.querySelector('textarea').dataset.taskInput = 'yes';
  await edit('textarea[data-task-input]', '{{inputs.name}}');
  await settle(1100);
  const taskNode = Object.values((await store.loadFlow(workflowId)).nodes).find(node => node.type === 'task');
  assert.deepEqual(taskNode.config.actions.map(a => a.type), ['click', 'text']);
  assert.equal(taskNode.config.actions[0].navigation, true);
  assert.equal(taskNode.config.actions[1].target, '搜索应用');
  assert.equal(taskNode.verify.prompt, '看到筛选后的应用列表');
  await click(byText('.kf-inspector .kf-check', '按结果分支').querySelector('input'));
  await settle(1050);
  const taskWithBranches = Object.values((await store.loadFlow(workflowId)).nodes).find(node => node.type === 'task');
  assert.deepEqual(Object.keys(taskWithBranches.config.labels), ['found', 'absent']);
  assert.equal(taskWithBranches.verify.mode, 'none');

  // YAML view round-trips.
  await click(byText('.kf-seg button', 'YAML'));
  const yaml = document.querySelector('.kf-yaml-text').value;
  assert.match(yaml, /type: vision_classify/);

  // Export button triggers the save picker when available.
  let exportedText = '';
  dom.window.showSaveFilePicker = async opts => ({
    name: opts.suggestedName,
    async createWritable() {
      return {
        async write(data) { exportedText = data; },
        async close() {},
      };
    },
  });
  await click(byText('.kf-toolbar-actions button', '导出'));
  await settle(100);
  assert.match(exportedText, /type: vision_classify/, 'exported YAML contains edited node');

  // Import a local YAML file through the hidden file input.
  const fileInput = document.querySelector('.kvmflow-wf-list input[type="file"]');
  assert.ok(fileInput, 'hidden YAML import input rendered');
  const importedYaml = 'version: 2\nname: Imported Flow\nstart: done\nnodes:\n  done:\n    type: end\n    config:\n      result: success\n';
  await act(async () => {
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [{ name: 'imported.yaml', async text() { return importedYaml; } }],
    });
    fileInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  await settle(250);
  assert.ok((await store.listWorkflows()).some(w => w.name === 'Imported Flow'), 'imported workflow saved');

  // Compose modal: add a workflow, switch to inline mode, and generate.
  await click(byText('.kvmflow-wf-list button', '组合'));
  await settle(100);
  const composeDialog = document.querySelector('[role="dialog"]');
  assert.ok(composeDialog, 'compose modal opened');
  await click(byText('.kvmflow-compose-col button', '加入'));
  await click(byText('.kvmflow-compose-modes button', '展平合并'));
  await click(byText('.kvmflow-modal-foot button', '生成大工作流'));
  await settle(300);
  assert.equal(document.querySelector('[role="dialog"]'), null, 'compose modal closed after create');
  const all = await store.listWorkflows();
  assert.equal(all.length, 3, 'original + imported + composed workflows persisted');
});

test('settings persist and a node can open the run form with the correct start', async () => {
  await click(byText('[role="tab"]', '设置'));
  const settings = document.querySelector('.kvmflow-settings');
  assert.ok(settings && settings.textContent.includes('视觉模型'));
  assert.deepEqual([...byText('.kvmflow-settings-field','思考强度').querySelectorAll('option')].map(o=>o.value),['','fast']);
  assert.ok(!settings.textContent.includes('画布外观'));
  await click(settings.querySelector('input[type=checkbox]'));
  assert.equal((await store.getSettings()).aiAutoDecide, true);
  const delay = settings.querySelector('input[type=number]');
  await act(async () => {
    delay.focus();
    delay.value = '25';
    delay.blur();
  });
  await settle();
  assert.equal((await store.getSettings()).aiDecideAfterSec, 25);
  await click(byText('[role="tab"]', '工作流'));
  await click(byText('.kvmflow-wf-item', 'OOBE graph'));
  const card = byText('.kf-card', 'begin');
  assert.ok(card);
  await click(card);
  await click(byText('.kf-inspector button', '从此节点开始运行'));
  assert.equal(document.querySelector('.kf-run-form select').value, 'begin');
  assert.ok(byText('.kf-run-form .kf-hint', '视觉模型 · GPT-4o'), 'run form shows the selected model as text');
  const auto=byText('.kf-run-form label','本次允许 AI 热修复并继续').querySelector('input');
  assert.equal(auto.checked,true);
  assert.ok(byText('.kf-run-form','视觉模型会查看当前画面'));
  await click(auto);
  assert.equal(auto.checked,false);
  assert.equal(byText('.kf-run-form','视觉模型会查看当前画面'),undefined);
  assert.ok(!calls.some(([method]) => method === 'run.start'), 'opening the form does not control a device');
});

test('devices tab uses modals for add/edit and delete confirmation, and unifies control heights', async () => {
  await click(byText('[role="tab"]', '设备'));
  await settle(150);
  assert.equal(document.querySelector('[role="dialog"]'), null, 'no modal initially');
  // Open Add Device modal.
  await click(byText('button', '添加设备'));
  await settle(80);
  const addDialog = document.querySelector('[role="dialog"]');
  assert.ok(addDialog && addDialog.textContent.includes('添加 IP-KVM 设备'), 'add device modal opened');
  assert.ok(addDialog.textContent.includes('Radxa Linkr'), 'driver selector shown');
  await click(byText('.kvmflow-modal-foot button', '取消'));
  await settle(80);
  assert.equal(document.querySelector('[role="dialog"]'), null, 'add modal closed');

  // Delete uses a modal dialog portaled to document.body so canvas / container-type never clips it.
  await click(byText('.kvmflow-device button', '删除'));
  await settle(80);
  const delDialog = document.querySelector('[role="dialog"]');
  assert.ok(delDialog && delDialog.textContent.includes('确定要删除设备'), 'delete confirmation modal opened');
  assert.equal(delDialog.closest('.kvmflow-root'), null, 'modal is portaled outside .kvmflow-root');
  assert.equal(delDialog.parentElement.parentElement, document.body, 'modal backdrop is a direct child of document.body');
  await click(byText('.kvmflow-modal-foot button', '取消'));
  await settle(80);
  assert.equal(document.querySelector('[role="dialog"]'), null, 'delete modal dismissed');

  // Shared 28px control height across buttons and inline selects.
  const cssText = [...document.querySelectorAll('style')].map(el => el.textContent).join('\n');
  assert.match(cssText, /--kvmflow-control-h:\s*28px/);
  // A notice is one vertically centred row: message on the left, actions on the right.
  assert.match(cssText, /\.kvmflow-notice \{[^}]*align-items:\s*center/);
  assert.match(cssText, /\.kvmflow-notice > :first-child \{[^}]*flex:\s*1 1 auto/);
  assert.match(cssText, /\.kvmflow-notice > \.kvmflow-actions \{[^}]*flex:\s*none/);
  assert.match(cssText, /--dsh-frame-top-clearance/);
  assert.match(cssText, /\.kvmflow-inline-select\s*\{[^}]*height:\s*var\(--kvmflow-control-h\)/);
  assert.match(cssText, /\.kf-btn\s*\{[^}]*height:\s*28px/);
});

test('live tab persists ASCII commands to disk history file and shows red dot when disconnected', async () => {
  await click(byText('[role="tab"]', '实时画面'));
  await settle(200);
  // Device probe returned unreachable: top status dot must be red (err), not green (on).
  const headDot = document.querySelector('.kvmflow-device-wrap .kvmflow-dot');
  assert.ok(headDot && headDot.classList.contains('err') && !headDot.classList.contains('on'), 'disconnected device shows red dot');

  const input = document.querySelector('input[placeholder*="ASCII"]');
  assert.ok(input, 'ASCII text input rendered');
  const setVal = async val => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, val);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  };
  await setVal('ipconfig /all');
  await click(byText('button', '输入'));
  await setVal('whoami');
  await click(byText('button', '输入'));
  await settle(100);

  // Panel is collapsed by default; clicking History (2) expands it.
  assert.equal(document.querySelector('.kvmflow-history-panel'), null, 'history panel collapsed by default');
  await click(byText('button', '历史 (2)'));
  await settle(60);
  assert.ok(document.querySelector('.kvmflow-history-panel'), 'history panel expanded');

  const rows = [...document.querySelectorAll('.kvmflow-history-text')].map(el => el.textContent);
  assert.deepEqual(rows, ['whoami', 'ipconfig /all'], 'most recent command first');
  assert.deepEqual(await store.readTextHistory(), ['whoami', 'ipconfig /all'], 'persisted to text-history.txt');

  // Clicking a history row fills the input.
  await click(byText('.kvmflow-history-text', 'ipconfig /all'));
  assert.equal(input.value, 'ipconfig /all');

  // Remove one entry via the right-side Delete button.
  await click(document.querySelector('button[aria-label="删除 whoami"]'));
  await settle(80);
  assert.deepEqual([...document.querySelectorAll('.kvmflow-history-text')].map(el => el.textContent), ['ipconfig /all']);
  assert.deepEqual(await store.readTextHistory(), ['ipconfig /all']);

  // Clear all via confirmation modal.
  await click(byText('.kvmflow-history-panel button', '清空全部'));
  await settle(60);
  assert.ok(document.querySelector('[role="dialog"]'), 'clear history modal opened');
  await click(byText('.kvmflow-modal-foot button', '清空'));
  await settle(80);
  assert.equal(document.querySelector('.kvmflow-history-panel'), null, 'history panel closed after clear');
  assert.deepEqual(await store.readTextHistory(), []);
});

test('runs tab shows the run graph, trace and decision buttons', async () => {
  const doc = await store.loadFlow(workflowId);
  activeRun = {
    observation: { ...observationStats(), snapshots: 12, localSamples: 11, modelRequests: 1 },
    id: 'run-1', workflowId, workflowName: doc.name, deviceId: 'dev-1', status: 'paused', phase: 'awaiting operator', schema: 2,
    createdAt: Date.now(), updatedAt: Date.now(), currentStepIndex: 0, currentNodeId: 'begin', visits: 2, visionCalls: 1,
    steps: Object.values(doc.nodes).map((node, index) => ({ index, id: node.id, name: node.name, type: node.type, status: 'pending', attempts: 0 })),
    trace: [{ seq: 1, at: Date.now(), durationMs: 900, workflowId, depth: 0, nodeId: 'begin', nodeType: 'vision_check', status: 'ok', port: 'false', target: 'wait', reason: 'still loading' }],
    log: [{ at: Date.now(), level: 'warn', message: 'needs a human' }],
    awaiting: { kind: 'human', message: '请选择', nodeId: 'begin', actions: ['abort'], options: [{ name: 'continue' }, { name: 'stop', label: '停止' }], routes: ['true'] },
    vars: {},
  };
  recentRuns = [
    { id: 'run-old', workflowId, workflowName: '旧记录', deviceId: 'dev-1', status: 'succeeded', phase: 'done', createdAt: Date.now() - 10_000, updatedAt: Date.now() - 5000, currentStepIndex: 0, totalSteps: 2 },
  ];
  await click(byText('[role="tab"]', '执行'));
  await settle(400);
  assert.ok(document.querySelector('.kf-run-graph .react-flow'), 'run graph rendered');
  assert.ok(byText('summary', '截图 12 · 发给会话 0 · 视觉请求 1'));
  assert.ok(byText('.kvmflow-run-stats', '视觉模型 Token 未上报'));
  assert.ok(document.querySelector('.kf-card.kf-run-paused, .kf-card.kf-awaiting'), 'current node highlighted');
  const follow = document.querySelector('.kf-run-graph .react-flow__controls .kf-follow');
  assert.ok(follow, 'follow-current-step eye control rendered under the zoom controls');
  assert.equal(follow.getAttribute('aria-pressed'), 'true', 'following is on by default');
  await click(follow);
  assert.equal(follow.getAttribute('aria-pressed'), 'false', 'clicking the eye stops following');
  assert.ok(byText('.kvmflow-trace-row', 'still loading'), 'trace row shown');
  assert.ok(byText('.kvmflow-awaiting-title', '需要你选择下一步'));
  await click(byText('.kvmflow-awaiting button', '停止'));
  const control = calls.find(([method]) => method === 'control');
  assert.deepEqual(control[1], { id: 'run-1', action: 'choose', option: 'stop' });

  // Delete one finished history run via modal confirmation.
  await click(byText('.kvmflow-device button', '清理'));
  await settle(80);
  const confirm = document.querySelector('[role="dialog"]');
  assert.ok(confirm && confirm.textContent.includes('旧记录'), 'delete run modal opened');
  await click(byText('.kvmflow-modal-foot button', '清理'));
  await settle(150);
  assert.equal(recentRuns.length, 0, 'finished run deleted');
});

test('live tab: the + button adds a custom shortcut, which sends its chord and can be deleted', async () => {
  await click(byText('[role="tab"]', '实时画面'));
  await settle(200);
  const row = () => [...document.querySelectorAll('.kvmflow-card .kvmflow-actions button')].map(button => button.textContent.trim());
  assert.ok(row().includes('+'), 'the row ends with a + button');

  // `Ctrl+Alt+Del` also contains a '+', so match the add button exactly.
  await click([...document.querySelectorAll('.kvmflow-actions button')].find(button => button.textContent.trim() === '+'));
  await settle(80);
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog && dialog.textContent.includes('自定义快捷键'), 'shortcut dialog opened');

  // The dialog captures real key presses: hold Ctrl+Shift, then press Escape.
  const capture = dialog.querySelector('.kvmflow-capture');
  assert.ok(capture, 'key capture area rendered');
  const press = async (code, key) => {
    await act(async () => {
      capture.dispatchEvent(new dom.window.KeyboardEvent('keydown', { code, key, bubbles: true, cancelable: true }));
    });
  };
  await press('ControlLeft', 'Control');
  await press('ShiftLeft', 'Shift');
  await settle(60);
  assert.match(document.querySelector('.kvmflow-capture-keys').textContent, /Ctrl\+Shift/, 'held modifiers preview while pressing');
  await press('Escape', 'Escape');
  await settle(80);
  assert.equal(document.querySelector('[role="dialog"]'), null, 'dialog closes as soon as the chord is pressed');
  assert.ok(row().includes('Ctrl+Shift+Esc'), 'new shortcut button rendered with the derived label');
  assert.equal(JSON.parse(dom.window.localStorage.getItem('kvmflow.shortcuts'))[0].label, 'Ctrl+Shift+Esc');

  // Clicking the new button sends the chord to the target.
  hidEvents.length = 0;
  await click([...document.querySelectorAll('.kvmflow-card .kvmflow-actions button')].find(button => button.textContent.trim() === 'Ctrl+Shift+Esc'));
  await settle(120);
  const sent = hidEvents.flat().filter(event => event[0] === 'keyboard');
  assert.deepEqual(sent.filter(event => event[2] === true).map(event => event[1]), ['ControlLeft', 'ShiftLeft', 'Escape']);

  // Deleting it removes both the button and the stored entry.
  await click([...document.querySelectorAll('.kvmflow-actions button')].find(button => button.textContent.trim() === '+'));
  await settle(80);
  await click(document.querySelector('button[aria-label="删除自定义 Ctrl+Shift+Esc"]'));
  await settle(80);
  assert.equal(row().includes('Ctrl+Shift+Esc'), false, 'shortcut button removed');
  assert.deepEqual(JSON.parse(dom.window.localStorage.getItem('kvmflow.shortcuts')), []);

  // Presets are listed and can be hidden, then restored in one click.
  assert.ok(row().includes('Ctrl+Alt+Del'), 'built-in preset starts visible');
  await click(document.querySelector('button[aria-label="隐藏预设 Ctrl+Alt+Del"]'));
  await settle(80);
  assert.equal(row().includes('Ctrl+Alt+Del'), false, 'hidden preset leaves the row');
  assert.deepEqual(JSON.parse(dom.window.localStorage.getItem('kvmflow.shortcuts.hidden')), ['Ctrl+Alt+Del']);
  assert.ok(document.querySelector('.kvmflow-preset-row.kvmflow-muted, .kvmflow-modal').textContent.includes('已隐藏'), 'hidden preset is marked in the dialog');

  // Adding beyond the old 12-item limit keeps every earlier shortcut.
  for (let index = 1; index <= 13; index += 1) {
    await click([...document.querySelectorAll('.kvmflow-actions button')].find(button => button.textContent.trim() === '+'));
    await settle(40);
    const area = document.querySelector('.kvmflow-capture');
    await act(async () => {
      area.dispatchEvent(new dom.window.KeyboardEvent('keydown', { code: `F${index + 12}`, key: `F${index + 12}`, bubbles: true, cancelable: true }));
    });
    await settle(50);
  }
  const stored = JSON.parse(dom.window.localStorage.getItem('kvmflow.shortcuts'));
  assert.equal(stored.length, 13, 'all thirteen shortcuts kept');
  assert.equal(stored[0].label, 'F13', 'the first one is still there, nothing was squeezed out');
  assert.ok(row().includes('F13') && row().includes('F25'), 'every shortcut is rendered in the row');

  await click([...document.querySelectorAll('.kvmflow-actions button')].find(button => button.textContent.trim() === '+'));
  await settle(40);
  await click(byText('.kvmflow-modal button', '恢复默认预设'));
  await settle(80);
  assert.ok(row().includes('Ctrl+Alt+Del'), 'restore defaults brings the preset back');
  assert.deepEqual(JSON.parse(dom.window.localStorage.getItem('kvmflow.shortcuts.hidden')), []);
});

test('rerun loads the selected historical record and asks for missing secrets', async () => {
  const id = 'wf-rerun';
  await flows.save({ id, document: { version: 2, name: 'Rerun fixture', start: 'begin',
    inputs: { label: { type: 'string' }, enabled: { type: 'boolean', required: true }, password: { type: 'secret', required: true } },
    nodes: { begin: { type: 'key', config: { key: 'Enter' }, next: { next: 'done' } }, done: { type: 'end', config: { result: 'success' } } },
  } });
  activeRun = null;
  const summary = { id: 'archived', workflowId: id, workflowName: 'Rerun fixture', deviceId: 'dev-1',
    status: 'succeeded', phase: 'done', createdAt: 1, updatedAt: 2, currentStepIndex: 1, totalSteps: 2 };
  recentRuns = [summary];
  runRecords.set(summary.id, { ...summary, startNode: 'done', inputs: { label: { value: 'original' },
    enabled: { value: false }, password: { provided: true, secret: true } }, steps: [], trace: [], log: [] });
  await click(byText('button', '刷新'));
  await click(byText('[role="tab"]', '执行'));
  await click(byText('button', '重复执行'));
  await settle(200);
  const form = document.querySelector('.kf-run-form');
  assert.ok(form);
  assert.equal(form.querySelector('select').value, 'done');
  assert.equal(form.querySelector('input[type=text]').value, 'original');
  assert.equal(form.querySelectorAll('select')[1].value, 'false');
  assert.equal(form.querySelector('input[type=password]').value, '');
  assert.equal(byText('.kf-run-form button', '开始执行').disabled, true);
  assert.ok(!calls.some(([method]) => method === 'run.start'));
});

test('live tab AI smart recording starts, guides, takes over/hands back, and stops', async () => {
  smartSession = null;
  await click(byText('[role="tab"]', '实时画面'));
  await click(byText('.kvmflow-mode-tab', 'AI 智能录制'));
  const nameInput = [...document.querySelectorAll('.kvmflow-card input')].find(input => (input.getAttribute('placeholder') ?? '').includes('关闭系统自动更新'));
  const goalArea = [...document.querySelectorAll('.kvmflow-card textarea')].find(input => (input.getAttribute('placeholder') ?? '').includes('用一句话描述'));
  const expectedArea = [...document.querySelectorAll('.kvmflow-card textarea')].find(input => (input.getAttribute('placeholder') ?? '').includes('完成后画面'));
  assert.ok(nameInput && goalArea && expectedArea, 'AI form rendered');
  const setField = async (el, value) => {
    await act(async () => {
      const proto = el.tagName === 'TEXTAREA' ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
      el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  };
  await setField(nameInput, 'UI 智能录制');
  await setField(goalArea, '关闭自动更新');
  await setField(expectedArea, '系统设置显示自动更新已关闭');
  await click(byText('.kvmflow-card button', '开始 AI 智能录制'));
  await settle(120);
  const startCall = calls.find(([method]) => method === 'smart.start');
  assert.ok(startCall, 'smart.start called');
  assert.equal(startCall[1].goal, '关闭自动更新');
  assert.equal(startCall[1].expected, '系统设置显示自动更新已关闭');
  assert.ok(document.querySelector('.kvmflow-screen-overlay'), 'screen locked while AI drives');
  assert.ok(byText('.kvmflow-card', 'AI 执行中'));

  const guideArea = [...document.querySelectorAll('.kvmflow-card textarea')].find(input => (input.getAttribute('placeholder') ?? '').includes('告诉 AI'));
  await setField(guideArea, '不要登录 Apple ID');
  await click(byText('.kvmflow-card button', '发送并继续'));
  await settle(120);
  assert.ok(calls.some(([method, params]) => method === 'smart.guidance' && params.text === '不要登录 Apple ID'));

  await click(byText('button', '人工接管'));
  await settle(120);
  assert.ok(calls.some(([method]) => method === 'smart.takeover'));
  assert.equal(document.querySelector('.kvmflow-screen-overlay'), null, 'screen unlocked in takeover');
  assert.ok(byText('.kvmflow-card', '你已接管目标机'));
  const liveText = document.querySelector('input[placeholder*="Linkr 文本通道"]');
  assert.equal(liveText.disabled, false, 'live input enabled during takeover');

  const noteInput = [...document.querySelectorAll('.kvmflow-card input')].find(input => (input.getAttribute('placeholder') ?? '').includes('已关闭自动更新'));
  await setField(noteInput, '已关闭自动更新');
  await click(byText('.kvmflow-card button', '交还 AI 继续'));
  await settle(120);
  assert.ok(calls.some(([method, params]) => method === 'smart.handback' && params.note === '已关闭自动更新'));
  assert.ok(document.querySelector('.kvmflow-screen-overlay'), 'screen locked again after handback');

  const mode = document.querySelector('select[aria-label="接管方式"]');
  await act(async () => {
    mode.value = 'private';
    mode.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  await click(byText('.kvmflow-card button', '人工接管'));
  await settle(120);
  const privateInput = document.querySelector('input[placeholder*="隐私输入"]');
  assert.equal(privateInput.type, 'password');
  assert.ok(!document.querySelector('input[placeholder*="已关闭自动更新"]'));
  const offset = calls.length;
  await setField(privateInput, 'fixture-private');
  await click(byText('button', '输入'));
  await settle(80);
  assert.ok(calls.slice(offset).some(([method, args]) => method === 'screen.control' && args.recordingId === 'rec-ui' && args.controlEpoch === 3));
  assert.ok(!calls.slice(offset).some(([method]) => method === 'history.add'));
  await click(byText('.kvmflow-card button', '停止录制'));
  await settle(120);
  assert.ok(calls.some(([method]) => method === 'smart.stop'));
  assert.ok(byText('.kvmflow-card', 'AI 录制已停止'));
  await click(byText('.kvmflow-card button', '关闭'));
  await settle(120);
  assert.ok(document.querySelector('.kvmflow-mode-tabs'), 'back to recording mode chooser');
});

test('reviewing two key steps can exclude a detour without discarding recording data', async () => {
  await store.saveRecording({ id: 'rec-test', status: 'stopped', name: 'Review fixture', createdAt: 1, steps: [],
    events: [{ seq: 1, at: 1, event: ['text', 'detour'] }, { seq: 2, at: 3000, event: ['text', 'keep'] }] });
  await click(byText('button', '刷新'));
  await click(byText('[role="tab"]', '录制'));
  await settle(120);
  const boxes = document.querySelectorAll('.kvmflow-rec input[type=checkbox]');
  assert.equal(boxes.length, 2);
  await click(boxes[0]);
  await click(byText('button', '按选择生成草稿'));
  assert.deepEqual(calls.find(([method]) => method === 'record.review')[1].ids, ['range-2-2']);
  assert.equal((await store.getRecording('rec-test')).events.length, 2);
});

test('strict trials require a final condition, fixed versions open read-only and can be forked', async () => {
  const id = await store.saveFixed(await snapshotRoute(store, 'wf-rerun', 'Desktop visible'), 'run-ui');
  await click(byText('button', '刷新'));
  await click(byText('[role="tab"]', '工作流'));
  await click(byText('.kvmflow-wf-item', '固定版本'));
  await settle(120);
  assert.ok(byText('.kf-save', '只读'));
  assert.equal(document.querySelector('.kf-palette'), null);
  await click(byText('.kf-toolbar-actions button', '执行'));
  assert.equal(document.querySelector('.kf-run-form select').disabled, true);
  assert.ok(byText('.kf-run-form', 'Desktop visible'));
  assert.equal(byText('.kf-run-form label','本次允许 AI 热修复并继续'),undefined);
  await click(byText('.kf-toolbar-actions button', '复制为草稿'));
  await settle(120);
  assert.ok(calls.some(([method, params]) => method === 'flow.fork' && params.id === id));
  assert.ok(document.querySelector('.kf-palette'));
  await click(byText('.kf-toolbar-actions button', '执行'));
  await click(document.querySelector('.kf-run-form input[type=checkbox]'));
  assert.ok(document.querySelector('.kf-run-form input[aria-label="最终画面条件"]'));
  assert.equal(document.querySelector('.kf-run-form select').disabled, true);
  assert.equal(byText('.kf-run-form button', '开始执行').disabled, true);
});

test('no React errors were logged', async () => {
  console.error = originalError;
  const relevant = errors.filter(message => !/act\(|not wrapped in act/.test(message));
  await act(async () => root.unmount());
  assert.deepEqual(relevant, []);
  rmSync(dataDir, { recursive: true, force: true });
});
