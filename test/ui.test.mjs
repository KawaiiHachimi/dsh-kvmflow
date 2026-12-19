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
const initialLayout = structuredClone(created.graph.layout);
initialLayout.nodes.begin = {x: 99, y: 123};
await flows.saveLayout(workflowId,initialLayout);
let pendingLayout;

const calls = [];
const runRecords = new Map();
let activeRun = null;
let recentRuns = [];
let smartSession = null;
let cuaSession = null;
const hidEvents = [];
const device = { id: 'dev-1', name: 'Linkr', driver: 'linkr', baseUrl: 'http://x', hasToken: true, hasWebCredentials: false, createdAt: 1, updatedAt: 1 };
const panelDevices = [device];
let hardware;
let videoFails = false;
let linkrAbsolute = true;
let activeRecording;
let controls = {};
let waitingVideo;
let draftStates = {};
let preflightResult;
let cancelResult;
let draftHandler;
let screenControlFailure=false;
let historyMutationFailure=false;
async function handle(method, params) {
  calls.push([method, params]);
  switch (method) {
    case 'state': return { dataDir, controls, nativePlanner: true, activeRecording, drafts: draftStates, settings: await store.getSettings(), devices: panelDevices, defaultDeviceId: 'dev-1', recordings: await store.listRecordings(), workflows: await store.listWorkflows(), recentRuns, ...(activeRun ? { activeRun } : {}), ...(smartSession ? { smartSession } : {}), cuaSession };
    case 'flow.fork': return flows.fork(params.id);
    case 'record.get': {
      const recording = await store.getRecording(params.id);
      return { recording, candidates: keySteps(recording) };
    }
    case 'record.draft': return draftHandler ? await draftHandler(params) : {};
    case 'record.preflight': return preflightResult ?? { phase: 'review', automatic: false, reason: 'PREFLIGHT', total: 0, items: [] };
    case 'record.draftStatus': return draftStates[params.id] ?? { phase: 'review', automatic: false, reason: 'NO_DRAFT' };
    case 'record.supplement': return preflightResult ?? { phase: 'review', automatic: false, reason: 'PREFLIGHT', items: [] };
    case 'record.cancelDraft': return cancelResult ?? { phase: 'review', automatic: false, reason: 'CANCELLED', items: [] };
    case 'record.review': return { recording: review(await store.getRecording(params.id), params.ids) };
    case 'flow.catalog': return { nodes: flows.catalog() };
    case 'flow.get': return flows.view(params.id);
    case 'flow.save': return flows.save({ id: params.id, ...(params.yaml ? { yaml: params.yaml } : {}), ...(params.document ? { document: params.document } : {}), ...(params.layout ? { layout: params.layout } : {}), ...(Number.isFinite(params.expectedUpdatedAt)?{expectedUpdatedAt:params.expectedUpdatedAt}:{}) });
    case 'settings.set': return { settings: await store.saveSettings(params.settings) };
    case 'flow.layout': return flows.saveLayout(params.id, params.layout);
    case 'flow.check': if (pendingLayout) await pendingLayout.promise; return flows.check(params);
    case 'flow.compose': return flows.compose(params);
    case 'model.describe': return {supportsImage:true, efforts:params.model==='planner'?[{id:'deep',name:'Deep'}]:[{ id:'fast', name:'Fast' }]};
    case 'model.list': return {
      models: [
        { provider: 'openai', providerName: 'OpenAI', id: 'gpt-4o', name: 'GPT-4o', supportsImage: true },
        { provider: 'demo', providerName: 'Demo', id: 'planner', name: 'Planner Vision', supportsImage: true },
        { provider: 'deepseek', providerName: 'DeepSeek', id: 'deepseek-chat', name: 'DeepSeek Chat', supportsImage: false },
      ],
      defaultModel: { provider: 'deepseek', model: 'deepseek-chat' },
    };
    case 'run.get': return { run: runRecords.get(params.id) ?? activeRun };
    case 'run.repair.preview': return {ticket:'reviewed',reason:'Navigation collapsed',changes:[
      {node:'Open',kind:'check',before:'Window and navigation',after:'Window visible'},
      {node:'Select',kind:'prepare',before:'Apps',after:'最大化',previous:[{target:'展开侧栏'}],
        stages:[{target:'最大化',context:'Preferences title bar',ready:'目标窗口已最大化',needed:'窗口未最大化',readyNext:0}]}]};
    case 'run.repair.save': return {id:workflowId};
    case 'run.repair.apply': return {run:{...activeRun,autoHot:true,awaiting:undefined,status:'running'}};
    case 'run.hot.preview': return {ticket:'once',workflowId,view:await flows.view(workflowId),workflow:'Reviewed',entry:'begin',changes:[
      {id:'begin',name:'Test step',before:{verify:{prompt:'Old result'}},after:{verify:{prompt:'New result'}}}]};
    case 'run.hot.apply': return {run:activeRun};
    case 'run.hot.ai':
    case 'run.hot.stop': {
      activeRun.awaiting.hot.ai=method==='run.hot.ai'?'pending':undefined;
      return {run:{...activeRun}};
    }
    case 'run.control': calls.push(['control', params]); return { run: activeRun };
    case 'run.delete': recentRuns = recentRuns.filter(entry => entry.id !== params.id); return { removed: params.id };
    case 'run.clear': { const n = recentRuns.length; recentRuns = []; return { removed: n }; }
    case 'history.list': return { items: await store.readTextHistory(), path: store.textHistoryPath };
    case 'screen.control': if(screenControlFailure) throw Error('input transport unavailable'); hidEvents.push(params.events); return { ok: true };
    case 'history.add': return { items: await store.addTextHistory(params.text) };
    case 'history.remove': if(historyMutationFailure) throw Error('history storage unavailable'); return { items: await store.removeTextHistory(params.text) };
    case 'history.clear': if(historyMutationFailure) throw Error('history storage unavailable'); return { items: await store.clearTextHistory() };
    case 'smart.start': {
      smartSession = {
        id: 'smart-ui', recordingId: 'rec-ui', recordingName: params.name ?? 'AI task', deviceId: params.deviceId,
        goal: params.goal, expected: params.expected ?? '', status: 'running', createdAt: 1, updatedAt: 2, panelPhase: 'locate',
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
    case 'cua.start': cuaSession = { id: 'cua-1', recordingId: 'rec-cua', recordingName: params.name ?? '后台 KVM CUA', deviceId: params.deviceId, goal: params.goal, expected: params.expected ?? '', status: 'running', actions: 0, createdAt: Date.now(), updatedAt: Date.now(), log: [{ at: Date.now(), kind: 'action', text: '开始后台 KVM CUA' }], observation: { modelRequests: 1, tokens: 12 } }; return { session: cuaSession };
    case 'cua.stop': if (cuaSession) cuaSession = { ...cuaSession, status: 'stopped' }; return { session: cuaSession };
    case 'cua.clear': cuaSession = null; return { session: null };
    case 'device.probe': return { probe: { reachable: false, authenticated: false, video: false } };
    case 'device.capabilities': return { capabilities: hardware };
    case 'rtc.open':
      if (waitingVideo) return waitingVideo.promise;
      if (videoFails) throw Error('Janus unavailable');
      return { id: 'mock-video', offer: 'fixture' };
    case 'rtc.offer':
      if (videoFails === 'limited') throw Object.assign(Error('limited'),{code:'kvmflow/linkr/WHEP_RATE_LIMITED'});
      if (videoFails) throw Error('WHEP unavailable');
      return { answer: 'fixture',channel:params.input?'demo-channel':undefined, ...(params.deviceId==='nano-rtc'?{id:'pro-peer'}:{}) };
    case 'mouse.mode': linkrAbsolute=params.absolute; return {deviceId:params.deviceId,absolute:linkrAbsolute};
    case 'video.status': return {available:true,firmware:'1.6.0',absolute:linkrAbsolute,mouse:true,videoSettings:[{key:'quality',choices:['1','2','3'],current:'1'}]};
    case 'rtc.input': return {ticket:'fixture',packets:[{data:[1,2,3]}]};
    case 'screen.snapshot':
      if (params.deviceId === 'dev-video') return { width: 200, height: 160, data: 'AQ==', mediaType: 'image/jpeg', bytes: 1, capturedAt: Date.now() };
      if (params.deviceId === 'dev-gl') return { width: 960, height: 540, data: '', mediaType: 'image/jpeg', bytes: 0, capturedAt: Date.now() };
      throw Object.assign(new Error('no signal'), { code: 'x' });
    default: return {};
  }
}
g.fetch = async (_url, init) => {
  const body = JSON.parse(init.body);
  try {
    const value = await handle(body.method, body.params);
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, value }) };
  } catch (error) {
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: false, error: { code: error.code ?? 'kvmflow/x', message: error.message, details: error.issues ? { issues: error.issues } : {} } }) };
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
const doubleClick = async node => {
  await click(node);
  await click(node);
  await act(async () => { node.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true })); });
  await settle();
};
const pressKey = async (node, key) => {
  await act(async () => { node.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
  await settle();
};
const byText = (selector, text) => [...document.querySelectorAll(selector)].find(node => node.textContent.trim().includes(text));
const errors = [];
const originalError = console.error;
console.error = (...args) => { errors.push(args.map(String).join(' ')); };

test('workflows tab renders the canvas, edits through the inspector and autosaves', async () => {
  await act(async () => { root.render(React.createElement(Panel, {})); });
  await settle(200);
  assert.deepEqual([...document.querySelectorAll('.kvmflow-tabs > button')].map(b=>b.textContent), ['实时控制','录制库','工作流','执行']);
  assert.ok(document.querySelector('button[aria-label="管理设备"]'));
  assert.ok(document.querySelector('button[aria-label="设置"]'));
  assert.equal(document.querySelector('.kvmflow-tab-badge'),null);
  await click(byText('[role="tab"]', '工作流'));
  await settle(300);

  assert.ok(document.querySelector('.kf-editor'), 'editor mounted');
  assert.ok(document.querySelector('.kf-workspace .react-flow'), 'canvas is the default view');
  assert.equal(document.querySelectorAll('.kf-workspace .react-flow__node').length,3);
  assert.deepEqual([...document.querySelectorAll('.kf-seg [role="tab"]')].map(b=>b.textContent),['画布','YAML']);
  assert.equal(document.querySelector('.kf-seg [aria-selected=true]').textContent,'画布');
  assert.ok(document.querySelectorAll('.kf-palette-item').length >= 15);
  assert.equal(document.querySelector('.kvmflow-wf-list details,.kf-more,.kf-menu'),null);
  for(const label of ['新建','导入','组合']) assert.ok(byText('.kvmflow-wf-list button',label));
  for(const label of ['导出','AI 编辑','自动排版']) assert.ok(byText('.kf-toolbar-actions button',label));
  const previousCalls=calls.length;
  await click(byText('.kf-toolbar-actions button','自动排版'));
  await settle(400);
  assert.ok(calls.slice(previousCalls).some(([method])=>method==='flow.check'));
  assert.ok(calls.slice(previousCalls).some(([method,params])=>method==='flow.layout' && Object.keys(params.layout.nodes).length===3));
  const arranged = (await flows.view(workflowId)).graph.layout.nodes.begin;
  assert.notDeepEqual(arranged,initialLayout.nodes.begin);
  await click(document.querySelector('.kf-toolbar-actions button[aria-label="撤销"]'));
  await settle(400);
  assert.deepEqual((await flows.view(workflowId)).graph.layout.nodes.begin,initialLayout.nodes.begin);
  await click(document.querySelector('.kf-toolbar-actions button[aria-label="重做"]'));
  await settle(400);
  assert.deepEqual((await flows.view(workflowId)).graph.layout.nodes.begin,arranged);
  assert.ok(!calls.slice(previousCalls).some(([method])=>method==='flow.save'),'layout history never replaces the document');
  assert.ok(!calls.slice(previousCalls).some(([method])=>['run.start','flow.testNode','screen.control'].includes(method)));
  assert.ok(byText('.kf-save','已保存'));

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
  await click(document.querySelector('.kf-workspace .react-flow__node[data-id="begin"]'));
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

  // A single click only selects a palette item; it must not mutate the canvas.
  const before = Object.keys(saved.nodes).length;
  const canvasCount = () => document.querySelectorAll('.kf-workspace .react-flow__node').length;
  const insertCalls = calls.length;
  const classifyItem = [...document.querySelectorAll('.kf-palette-item')].find(item => item.textContent.includes('vision_classify'));
  await click(classifyItem);
  assert.equal(classifyItem.getAttribute('aria-pressed'), 'true');
  assert.equal(canvasCount(), before);
  assert.ok(byText('.kf-palette-hint', '只放置，不连线'));
  await settle(950);
  const wroteGraph = () => calls.slice(insertCalls).some(([method]) => method === 'flow.save' || method === 'flow.layout');
  assert.equal(wroteGraph(), false, 'selection does not enqueue an autosave');
  // Both ordinary outputs of begin are occupied. An end cannot forward to the old target.
  const endItem = byText('.kf-palette-item', '结束');
  await doubleClick(endItem);
  assert.ok(byText('.kvmflow-notice', '插入会断开已有连线'));
  assert.equal(canvasCount(), before);
  await settle(950);
  assert.equal(wroteGraph(), false, 'a rejected insertion cannot change saved edges or layout');
  assert.deepEqual((await store.loadFlow(workflowId)).nodes, saved.nodes);

  // Dropping a terminal node is safe: it does not splice the selected node's connections.
  const data = new Map();
  const transfer = { setData: (key, value) => data.set(key, value), getData: key => data.get(key) ?? '' };
  const drag = async (node, type) => act(async () => {
    const event = new dom.window.MouseEvent(type, {bubbles:true, cancelable:true, clientX:640, clientY:300});
    Object.defineProperty(event, 'dataTransfer', {value:transfer});
    node.dispatchEvent(event);
  });
  await drag(endItem, 'dragstart');
  await drag(document.querySelector('.kf-canvas'), 'drop');
  await settle(950);
  const dropped = await store.loadFlow(workflowId);
  assert.equal(Object.keys(dropped.nodes).length, before + 1);
  assert.deepEqual(dropped.nodes.begin.next, saved.nodes.begin.next);
  await doubleClick(classifyItem);
  assert.ok(byText('.kvmflow-notice', '选中节点没有可用出口'));
  assert.equal(canvasCount(), before + 1);
  await click(document.querySelector('.kf-toolbar-actions button[aria-label="撤销"]'));
  await settle(450);
  await click(document.querySelector('.kf-workspace .react-flow__node[data-id="begin"]'));
  // Double-clicking inserts; with a canvas node selected, it appends after it.
  await doubleClick(classifyItem);
  assert.equal(classifyItem.getAttribute('aria-pressed'), 'false');
  await settle(1200);
  const grown = await store.loadFlow(workflowId);
  assert.equal(Object.keys(grown.nodes).length, before + 1, 'a node was added and saved');
  const classify = Object.values(grown.nodes).find(node => node.type === 'vision_classify');
  assert.ok(classify, 'vision_classify node exists');
  assert.ok(Object.values(classify.next).includes(saved.nodes.begin.next.true), 'insertion keeps the previous successor');
  assert.ok(Object.values(grown.nodes.begin.next).includes(classify.id) || grown.nodes.begin.next.true === classify.id || grown.nodes.begin.next.false === classify.id, 'connected after the selected node');
  assert.ok(byText('.kf-inspector-kind', '状态判断'), 'new node selected in inspector');

  // Target clicks require a visible control and a result, with no default coordinates.
  await doubleClick(byText('.kf-palette-item', 'click'));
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
  const taskItem = byText('.kf-palette-item', '任务步骤');
  await click(taskItem);
  assert.equal(taskItem.getAttribute('aria-pressed'), 'true');
  await pressKey(taskItem, 'Enter');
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

  // YAML opens directly, flushes canvas edits, and keeps an unapplied draft visible.
  pendingLayout = Promise.withResolvers();
  await click(byText('.kf-toolbar-actions button','自动排版'));
  await click(byText('.kf-seg button', 'YAML'));
  await settle(150);
  const yamlArea = document.querySelector('.kf-yaml-text');
  assert.ok(yamlArea, 'YAML editor opened from the toolbar');
  assert.match(yamlArea.value, /type: vision_classify/);
  assert.equal(yamlArea.wrap, 'off');
  const key = async (key, modifiers={}) => {
    const event = new dom.window.KeyboardEvent('keydown', { key, bubbles:true, cancelable:true, ...modifiers });
    await act(async()=>{ yamlArea.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  const setYaml = async value => act(async()=>{
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value').set.call(yamlArea,value);
    yamlArea.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
  });
  const source = yamlArea.value;
  const highlighted = document.querySelector('.kf-yaml-highlight');
  assert.equal(highlighted.getAttribute('aria-hidden'),'true');
  assert.equal(highlighted.textContent,source,'highlighting must preserve source byte for byte');
  assert.ok(highlighted.querySelector('.kf-token-key'));
  const colored = [
    'name: "中文 # not a comment" # note',
    'flags: [true, false, null, -1.5]',
    'input: "{{inputs.query}}"',
    'description: |',
    '  key: # block text',
    '- text: |2-',
    '    indented: # still literal',
    '  target: input',
    'next: {ok: done, error: fail}',
    'example: "<img src=x>"',
    'unfinished: "typing',
    '',
  ].join('\n');
  await setYaml(colored);
  assert.equal(highlighted.textContent,colored);
  assert.deepEqual([...highlighted.querySelectorAll('.kf-token-comment')].map(n=>n.textContent),['# note']);
  assert.equal(highlighted.querySelector('.kf-token-template').textContent,'{{inputs.query}}');
  assert.equal(highlighted.querySelectorAll('.kf-token-literal').length,4);
  assert.ok([...highlighted.querySelectorAll('.kf-token-key')].some(n=>n.textContent==='error'));
  assert.ok([...highlighted.querySelectorAll('.kf-token-key')].some(n=>n.textContent==='target'));
  assert.equal(highlighted.querySelector('img'),null,'source text is never markup');
  await act(async()=>yamlArea.dispatchEvent(new dom.window.CompositionEvent('compositionstart',{bubbles:true})));
  assert.ok(document.querySelector('.kf-yaml-body.composing'));
  await act(async()=>yamlArea.dispatchEvent(new dom.window.CompositionEvent('compositionend',{bubbles:true})));
  assert.equal(document.querySelector('.kf-yaml-body.composing'),null);
  await setYaml(source);
  await setYaml(source+'\n# unsaved');
  await act(async()=>pendingLayout.resolve());
  pendingLayout=undefined;
  await settle();
  assert.equal(document.querySelector('.kf-yaml-text').value,source+'\n# unsaved','a late layout cannot close the editor or discard edits');
  await setYaml(source);
  assert.equal(document.querySelector('.kf-yaml-gutter > div').firstChild.textContent.split('\n').length, source.split('\n').length);
  await act(async()=>{yamlArea.scrollTop=100;yamlArea.scrollLeft=18;yamlArea.dispatchEvent(new dom.window.Event('scroll'));});
  assert.equal(document.querySelector('.kf-yaml-gutter > div').style.transform, 'translateY(-100px)');
  assert.equal(highlighted.style.transform,'translate(-18px, -100px)');
  await act(async()=>yamlArea.focus());
  await key('g',{ctrlKey:true});
  const jump=document.querySelector('.kf-yaml-status input');
  assert.ok(jump);
  jump.value='2';
  await click(byText('.kf-yaml-status button','跳转'));
  assert.equal(yamlArea.selectionStart,source.indexOf('\n')+1);
  assert.ok(byText('.kf-yaml-status button','行 2，列 1'));
  await setYaml('nodes:\n  begin:\n');
  yamlArea.setSelectionRange(0,yamlArea.value.length);
  assert.ok(await key('Tab'));
  assert.equal(yamlArea.value,'  nodes:\n    begin:\n');
  assert.ok(await key('Tab',{shiftKey:true}));
  assert.equal(yamlArea.value,'nodes:\n  begin:\n');
  yamlArea.setSelectionRange(6,6);
  assert.ok(await key('Enter'));
  assert.equal(yamlArea.value,'nodes:\n  \n  begin:\n');
  await key('Escape');
  assert.equal(await key('Tab'),false,'keyboard users can leave the editor');
  await setYaml('version: 2\nnodes: false');
  await key('s',{ctrlKey:true});
  await settle(180);
  assert.ok(document.querySelector('.kf-yaml [role=alert]'),'an invalid draft shows a validation error');
  await setYaml(source);
  assert.equal(document.querySelector('.kf-yaml [role=alert]'),null,'returning to saved text clears stale errors');
  assert.ok(byText('.kf-save','已保存'));
  await setYaml(source+'\n# applied');
  const beforeApply=calls.length;
  assert.ok(await key('s',{metaKey:true}));
  await settle(180);
  assert.equal(calls.slice(beforeApply).filter(([method])=>method==='flow.save').length,1);
  assert.ok(!calls.slice(beforeApply).some(([method])=>method==='run.start'));
  assert.ok(byText('.kf-save','已保存'));
  const draftYaml = yamlArea.value + '\n# unapplied';
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set.call(yamlArea, draftYaml);
    yamlArea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  await settle();
  assert.ok(byText('.kf-save', '未保存'), 'YAML draft is reported as unsaved');
  await click(document.querySelector('button[aria-label="管理设备"]'));
  assert.ok(byText('[role=dialog]','未保存的修改'));
  await click(byText('.kvmflow-modal-foot button','继续编辑'));
  assert.equal(document.querySelector('.kf-yaml-text').value,draftYaml);
  await click(byText('.kf-seg button', '画布'));
  assert.ok(document.querySelector('.kf-yaml'), 'dirty YAML is not discarded by a view switch');
  assert.ok(byText('.kf-banner.warn', '请先应用或放弃 YAML 修改'));
  await click(byText('.kf-yaml-actions button', '放弃修改'));
  assert.ok(byText('.kf-save', '已保存'), 'discarding the YAML draft clears the dirty state');
  await click(byText('.kf-seg button', '画布'));
  assert.ok(document.querySelector('.kf-workspace .react-flow'), 'back on the canvas');

  // Another session edits the file while this editor has an unapplied YAML draft.
  await click(byText('.kf-seg button', 'YAML'));
  await settle(100);
  const conflictArea = document.querySelector('.kf-yaml-text');
  const localYaml = conflictArea.value.replace(/^name:.*$/m, 'name: Local unsaved conflict');
  assert.notEqual(localYaml, conflictArea.value);
  await act(async()=>{
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value').set.call(conflictArea,localYaml);
    conflictArea.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
  });
  const beforeExternal = await flows.view(workflowId);
  const externalDoc = structuredClone(beforeExternal.document);
  externalDoc.name = 'OOBE graph · external';
  await flows.save({ id: workflowId, document: externalDoc, expectedUpdatedAt: beforeExternal.document.updatedAt });
  await click(document.querySelector('button[aria-label="刷新"]'));
  await settle(100);
  assert.ok(document.querySelector('.kf-conflict'), 'a dirty external change is reported, not overwritten');
  assert.equal(conflictArea.value, localYaml, 'local draft survives discovery of the conflict');
  await act(async()=>{conflictArea.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'s',ctrlKey:true,bubbles:true,cancelable:true}));});
  await settle(120);
  assert.equal((await flows.view(workflowId)).document.name, 'OOBE graph · external');
  assert.ok(document.querySelector('.kf-conflict'), 'failed apply stays blocked on the conflict');
  await click(byText('.kf-conflict button','加载最新版本'));
  await settle(120);
  assert.equal(document.querySelector('.kf-conflict'), null);
  await click(byText('.kf-seg button', 'YAML'));
  assert.match(document.querySelector('.kf-yaml-text').value, /name: OOBE graph · external/);
  await click(byText('.kf-seg button', '画布'));
  await settle(60);

  // Export triggers the save picker when available.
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
  await click(document.querySelector('.kvmflow-head-right button[aria-label="设置"]'));
  const settings = document.querySelector('.kvmflow-settings');
  assert.ok(settings && settings.textContent.includes('视觉模型'));
  assert.equal(settings.querySelector('details').open,true,'per-stage model controls start expanded');
  assert.ok(settings.textContent.includes('建议关闭思考'), 'execution model guidance recommends turning reasoning off');
  const settingsSummary = settings.querySelector('details > summary');
  assert.ok(settingsSummary.matches('.kvmflow-disclosure-summary'));
  assert.ok(settingsSummary.querySelector(':scope > .kvmflow-disclosure-chevron > svg.kvmflow-glyph > path'), 'settings disclosure uses the Solar icon');
  const disclosureCss = [...document.querySelectorAll('.kvmflow-root style')].map(style=>style.textContent).join('\n');
  assert.match(disclosureCss, /\.kvmflow-disclosure-summary::-webkit-details-marker\s*\{[^}]*display:\s*none/);
  assert.match(disclosureCss, /details\[open\] > \.kvmflow-disclosure-summary > \.kvmflow-disclosure-chevron\s*\{[^}]*rotate\(90deg\)/);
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
  const select=async(label,option)=>{
    const field=settings.querySelector('select[aria-label="'+label+'"]');
    const item=[...field.options].find(o=>o.textContent===option);
    assert.ok(item,label+' '+option);
    await act(async()=>{field.value=item.value;field.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
    await settle(90);
  };
  await select('执行工作流','GPT-4o');
  await select('执行工作流 · 思考强度','Fast');
  await select('AI 热修复','Planner Vision');
  await select('AI 热修复 · 思考强度','Deep');
  await select('智能编排','Planner Vision');
  await select('智能编排 · 思考强度','Deep');
  const saved=await store.getSettings();
  assert.equal(saved.executionModel.model,'gpt-4o');
  assert.equal(saved.executionReasoningEffort,'fast');
  assert.equal(saved.repairModel.model,'planner');
  assert.equal(saved.repairReasoningEffort,'deep');
  assert.equal(saved.orchestrationReasoningEffort,'deep');
  assert.equal(saved.defaultModel,undefined);
  await select('智能编排','跟随默认模型');
  assert.equal((await store.getSettings()).orchestrationReasoningEffort,undefined);
  assert.equal((await store.getSettings()).repairReasoningEffort,'deep');
  await click(byText('[role="tab"]', '工作流'));
  await click(byText('.kvmflow-wf-item', 'OOBE graph'));
  await settle(120);
  assert.equal(byText('.kf-inspector .kf-check', '自动判断并恢复'), undefined, 'legacy autoRecover toggle removed');
  const openSections = [...document.querySelectorAll('.kf-inspector details[open] > summary')].map(node => node.textContent);
  assert.ok(openSections.some(text => text.includes('基本')));
  assert.ok(!openSections.some(text => text.includes('安全上限')), 'advanced workflow settings collapsed by default');
  const card = document.querySelector('.kf-workspace .react-flow__node[data-id="begin"]');
  assert.ok(card);
  await click(card);
  await click(byText('.kf-inspector button', '从此节点开始运行'));
  assert.equal(document.querySelector('.kf-run-form select').value, 'begin');
  assert.ok(byText('.kf-run-form .kf-hint', '视觉模型 · GPT-4o'), 'run form shows the selected model as text');
  const modes=[...document.querySelectorAll('.kf-run-form input[type=radio]')];
  assert.equal(modes.length,3,'three mutually exclusive run modes');
  assert.equal(modes[0].checked,true,'normal is the default');
  assert.equal(modes[1].checked,false,'AI hot repair is off by default');
  assert.equal(byText('.kf-run-form','修复模型'),undefined,'assist hint hidden until selected');
  await click(modes[1]);
  assert.equal(modes[1].checked,true);
  assert.ok(byText('.kf-run-form label','辅助调试'));
  assert.ok(byText('.kf-run-form','Planner Vision'));
  assert.ok(byText('.kf-run-form','视觉模型会查看当前画面'));
  await click(modes[2]);
  assert.equal(modes[2].checked,true);
  assert.equal(modes[1].checked,false,'strict trial does not allow AI auto-apply');
  assert.equal(document.querySelector('.kf-run-form select').value,'');
  assert.equal(document.querySelector('.kf-run-form select').disabled,true);
  assert.ok(document.querySelector('.kf-run-form input[aria-label="最终画面条件"]'));
  assert.equal(byText('.kf-run-form button','开始执行').disabled,true);
  const condition = document.querySelector('.kf-run-form input[aria-label="最终画面条件"]');
  await act(async()=>{
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value').set.call(condition,'Screen ready');
    condition.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
  });
  assert.equal(byText('.kf-run-form button','开始执行').disabled,false,'strict trial is available with positive evidence');
  await click(modes[0]);
  assert.equal(document.querySelector('.kf-run-form select').disabled,false);
  assert.equal(byText('.kf-run-form','视觉模型会查看当前画面'),undefined);
  assert.ok(!calls.some(([method]) => method === 'run.start'), 'opening the form does not control a device');
});

test('devices tab uses modals for add/edit and delete confirmation, and unifies control heights', async () => {
  await click(document.querySelector('.kvmflow-head-right button[aria-label="管理设备"]'));
  await settle(150);
  assert.equal(document.querySelector('[role="dialog"]'), null, 'no modal initially');
  // Open Add Device modal.
  await click(byText('button', '添加设备'));
  await settle(80);
  const addDialog = document.querySelector('[role="dialog"]');
  assert.ok(addDialog && addDialog.textContent.includes('添加 IP-KVM 设备'), 'add device modal opened');
  assert.ok(addDialog.textContent.includes('Radxa Linkr'), 'driver selector shown');
  const driver = addDialog.querySelector('select[aria-label="设备类型"]');
  await act(async () => {
    driver.value = 'glkvm';
    driver.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  assert.ok(addDialog.textContent.includes('设备证书'));
  assert.equal(addDialog.querySelector('details.kvmflow-advanced').open,false);
  await click(addDialog.querySelector('details.kvmflow-advanced summary'));
  assert.ok(addDialog.querySelector('details.kvmflow-advanced').open);
  assert.ok(addDialog.textContent.includes('读取指纹'));
  assert.equal(addDialog.querySelectorAll('input[type=password]').length, 1);
  assert.ok([...addDialog.querySelectorAll('input')].some(el => el.value === 'admin'));
  assert.ok(!addDialog.textContent.includes('访问令牌'));
  assert.ok(!calls.some(([method]) => method === 'device.certificate'), 'the operator chooses when to inspect a certificate');
  await act(async () => {
    driver.value = 'linkr';
    driver.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  assert.ok(!addDialog.textContent.includes('设备证书'));
  assert.ok(addDialog.textContent.includes('访问令牌'));
  await click(byText('.kvmflow-modal-foot button', '取消'));
  await settle(80);
  assert.equal(document.querySelector('[role="dialog"]'), null, 'add modal closed');

  // Delete uses a modal dialog portaled to document.body so canvas / container-type never clips it.
  assert.equal(document.querySelector('.kvmflow-device details'),null);
  assert.ok(byText('.kvmflow-device button','编辑'));
  assert.ok(byText('.kvmflow-device button','测试连接') || byText('.kvmflow-device button','重试'));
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
  await click(byText('[role="tab"]', '实时控制'));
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
  const historyButton = byText('button', '历史 (2)');
  const historyGlyph = () => historyButton.querySelector('.kvmflow-disclosure-chevron svg path').getAttribute('d');
  const collapsedHistoryGlyph = historyGlyph();
  await click(historyButton);
  await settle(60);
  assert.ok(document.querySelector('.kvmflow-history-panel'), 'history panel expanded');
  assert.notEqual(historyGlyph(), collapsedHistoryGlyph, 'history expansion uses the library chevron direction');

  const rows = [...document.querySelectorAll('.kvmflow-history-text')].map(el => el.textContent);
  assert.deepEqual(rows, ['whoami', 'ipconfig /all'], 'most recent command first');
  assert.deepEqual(await store.readTextHistory(), ['whoami', 'ipconfig /all'], 'persisted to text-history.txt');

  // Clicking a history row fills the input.
  await click(byText('.kvmflow-history-text', 'ipconfig /all'));
  assert.equal(input.value, 'ipconfig /all');

  // Failed sends never clear the text or create a confirmed history entry.
  await click(byText('.kvmflow-history-panel button', '清空全部'));
  await settle(50);
  await click(byText('.kvmflow-modal-foot button', '清空'));
  await settle(80);
  const beforeFailure = calls.filter(([method])=>method==='history.add').length;
  screenControlFailure=true;
  await setVal('keep this after failure');
  await click(byText('button', '输入'));
  await settle(100);
  screenControlFailure=false;
  assert.equal(input.value,'keep this after failure');
  assert.equal(calls.filter(([method])=>method==='history.add').length,beforeFailure);
  assert.ok(document.body.textContent.includes('input transport unavailable'));

  // Recreate two persisted entries, then prove failed deletion leaves both visible and on disk.
  await setVal('ipconfig /all');
  await click(byText('button', '输入'));
  await setVal('whoami');
  await click(byText('button', '输入'));
  await settle(100);
  await click(byText('button', '历史 (2)'));
  historyMutationFailure=true;
  await click(document.querySelector('button[aria-label="删除 whoami"]'));
  await settle(80);
  assert.deepEqual([...document.querySelectorAll('.kvmflow-history-text')].map(el=>el.textContent),['whoami','ipconfig /all']);
  assert.deepEqual(await store.readTextHistory(),['whoami','ipconfig /all']);
  historyMutationFailure=false;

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

test('repair preview requires confirmation, creates a draft and never controls the paused run',async()=>{
  assert.ok(!byText('button','AI 辅助修复'),'ordinary human questions are not failures');
  const previous=activeRun;
  activeRun={...previous,id:'run-layout',route:{expected:'Ready',fixed:false,digest:'abcd1234'},
    awaiting:{kind:'failure',nodeId:'begin',message:'Navigation collapsed',actions:['abort']}};
  const offset=calls.length;
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await settle(180);
  await click(byText('button','AI 辅助修复'));
  const box=document.querySelector('textarea[aria-label="补充修复说明"]');
  await act(async()=>{
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value').set.call(box,'Maximize when needed');
    box.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
  });
  await click(byText('button','分析并预览'));
  await settle(90);
  assert.ok(byText('.kvmflow-step','Window visible'));
  assert.ok(byText('.kvmflow-step','最大化'));
  assert.ok(byText('.kvmflow-step','原路径 · 展开侧栏 → Apps'));
  assert.ok(byText('.kvmflow-step','新路径 · 最大化 → Apps'));
  assert.ok(byText('.kvmflow-step','窗口未最大化'));
  assert.equal(calls.find(([m])=>m==='run.repair.preview')[1].hint,'Maximize when needed');
  assert.ok(!calls.some(([m])=>m==='run.repair.save'));
  await click(byText('button','确认并另存修复草稿'));
  await settle(90);
  assert.ok(byText('button','打开修复草稿'));
  assert.deepEqual(calls.find(([m])=>m==='run.repair.save')[1],{id:'run-layout',ticket:'reviewed'});
  assert.ok(!calls.slice(offset).some(([m])=>['run.start','run.control','screen.control'].includes(m)));
  activeRun=previous;
});

test('hot recheck shows the exact step, opens the editor and requires a separate panel approval',async()=>{
  const previous=activeRun;
  activeRun={...previous,id:'run-hot',route:{expected:'Ready',fixed:false,digest:'abcd1234'},
    awaiting:{kind:'failure',nodeId:'begin',message:'Not yet',actions:['abort'],
      hot:{id:'checkpoint',mode:'verify',candidates:[{id:'second-draft',name:'Test draft'}]}}};
  const offset=calls.length;
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await settle(180);
  await click(byText('[role="tab"]','工作流'));
  await settle(180);
  await click(byText('button','保存并返回暂停点'));
  await settle(180);
  assert.equal(document.querySelector('select[aria-label="热重试版本"]').value,workflowId);
  await click(byText('button','预览重新核验'));
  await settle(50);
  assert.ok(byText('[role="dialog"]','New result'));
  assert.ok(byText('[role="dialog"] .kf-card .kf-badge-change','有改动'));
  assert.ok(!document.querySelector('[role="dialog"] .kf-awaiting'),'only the active graph carries the paused marker');
  assert.ok(byText('[role="dialog"]','未通过则保持暂停'));
  assert.ok(!calls.slice(offset).some(([m])=>['run.start','run.control','run.hot.apply','screen.control'].includes(m)));
  await click(byText('[role="dialog"] button','核验通过后继续'));
  await settle(50);
  assert.deepEqual(calls.find(([m])=>m==='run.hot.apply')[1],{id:'run-hot',pause:'checkpoint',ticket:'once'});
  activeRun=previous;
});

test('paused run can delegate a single AI correction and cancel it without pressing resume',async()=>{
  const previous=activeRun;
  activeRun={...previous,id:'run-ai-1',awaiting:{kind:'failure',nodeId:'begin',message:'Not yet',actions:['abort'],
    hot:{id:'one',ai:'available',mode:'verify',candidates:[]}}};
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await settle(150);
  await click(byText('button','补充说明或仅预览'));
  const box=document.querySelector('textarea[aria-label="补充修复说明"]');
  await act(async()=>{
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value').set.call(box,'Check navigation');
    box.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
  });
  const start=calls.length;
  await click(byText('button','AI 热修复并继续'));
  await settle(100);
  assert.deepEqual(calls.find(([m])=>m==='run.hot.ai')[1],{id:'run-ai-1',pause:'one',hint:'Check navigation'});
  await click(byText('button','取消热修复，保持暂停'));
  await settle(100);
  assert.deepEqual(calls.find(([m])=>m==='run.hot.stop')[1],{id:'run-ai-1',pause:'one'});
  assert.ok(!calls.slice(start).some(([method])=>['run.start','run.hot.apply','run.control','screen.control'].includes(method)));
  activeRun=previous;
});

test('assisted repair offers direct continuation for a preview or the selected saved proposal',async()=>{
  const previous=activeRun;
  const offset=calls.length;
  activeRun={...previous,id:'run-assisted',autoHot:false,awaiting:{kind:'human',operatorOnly:true,nodeId:'begin',
    message:'Clipped',actions:['abort'],options:[{name:'relocate'}],hot:{id:'pause-current',mode:'before',ai:'available',candidates:[]}}};
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await settle(180);
  await click(byText('button','补充说明或仅预览'));
  await click(byText('button','分析并预览'));
  await settle(70);
  assert.ok(byText('button','仅另存草稿'));
  assert.ok(byText('.kvmflow-step','新路径 · 最大化 → Apps'));
  await click(byText('button','应用并继续'));
  assert.deepEqual(calls.slice(offset).find(([m])=>m==='run.repair.apply')[1],{id:'run-assisted',pause:'pause-current',ticket:'reviewed'});
  const next=calls.length;
  activeRun={...activeRun,id:'run-saved',awaiting:{...activeRun.awaiting,hot:{id:'pause-saved',mode:'before',
    candidates:[{id:'draft-current',name:'Focused repair',repairDigest:'bound'}]}},
    repairs:[{at:Date.now(),summary:'Window',candidateId:'draft-current',changes:[{node:'Open',kind:'check',before:'Old',after:'New'}]}]};
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await settle(180);
  assert.ok(byText('[role="status"]','草稿待确认'));
  await click(byText('[role="status"] button','应用并继续'));
  assert.deepEqual(calls.slice(next).find(([m])=>m==='run.repair.apply')[1],{id:'run-saved',pause:'pause-saved',workflowId:'draft-current'});
  assert.ok(!calls.slice(offset).some(([m])=>['run.hot.preview','run.control','run.repair.save','run.start'].includes(m)));
  activeRun=previous;
});

test('the live graph shows the latest AI edit and distinguishes rechecking, blocked and automatic progress',async()=>{
  const previous=activeRun;
  const offset=calls.length;
  const at=Date.now();
  const change={at,from:'original',to:workflowId,entry:'begin',nodeId:'begin',changedNodes:['begin'],automatic:true,mode:'verify'};
  const repair={at,candidateId:workflowId,summary:'Verify only the window',changes:[
    {node:'Open',kind:'check',before:'Window and sidebar visible',after:'Window visible'}]};
  activeRun={...previous,id:'run-preview',status:'running',phase:'Open',trace:[],awaiting:undefined,
    hotChanges:[change],repairs:[repair]};
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await settle(250);
  assert.ok(byText('[role="status"]','正在用新画面核验'));
  assert.ok(byText('[role="status"]','Window and sidebar visible'));
  assert.ok(byText('[role="status"]','→ Window visible'));
  assert.ok(byText('.kf-run-graph .kf-card .kf-badge-change','有改动'));
  assert.ok(calls.slice(offset).some(([m,p])=>m==='flow.get'&&p.runId==='run-preview'&&p.id===workflowId));
  activeRun={...activeRun,status:'paused',awaiting:{kind:'failure',nodeId:'begin',message:'Another window',actions:['abort'],
    hot:{id:'recheck',mode:'verify',candidates:[]}}};
  await settle(1150);
  assert.ok(byText('[role="status"]','新条件未通过，已暂停'));
  activeRun={...activeRun,status:'running',awaiting:undefined,currentNodeId:'wait',
    trace:[{...previous.trace[0],at:at+1,status:'retried',workflowId}]};
  await settle(1150);
  assert.ok(byText('[role="status"]','核验通过，已自动继续'));
  assert.equal(calls.slice(offset).filter(([m,p])=>m==='flow.get'&&p.runId==='run-preview').length,1);
  const follow=document.querySelector('.kf-run-graph .kf-follow');
  await click(follow);
  assert.equal(follow.getAttribute('aria-pressed'),'false');
  activeRun={...activeRun,hotChanges:[change,{...change,changedNodes:['wait']}]};
  await settle(1150);
  assert.equal(document.querySelector('.kf-run-graph .kf-follow'),follow,'a new revision must preserve the viewport');
  assert.equal(follow.getAttribute('aria-pressed'),'false');
  assert.ok(!calls.slice(offset).some(([m])=>['run.start','run.control','run.hot.apply','screen.control'].includes(m)));
  activeRun=previous;
});

test('history detail stays read-only, has one Run again entry, and clearing returns to the active run', async () => {
  const previous = activeRun;
  const previousRecent = recentRuns;
  const doc = await store.loadFlow(workflowId);
  const now = Date.now();
  const live = {
    ...previous, id: 'run-live-readonly', workflowId, workflowName: doc.name, status: 'running', phase: 'inspecting',
    schema: 2, awaiting: undefined, currentNodeId: 'begin', hotChanges: undefined, repairs: undefined,
    trace: [{ seq: 1, at: now, durationMs: 10, workflowId, depth: 0, nodeId: 'begin', nodeType: 'vision_check', status: 'ok', port: 'next', reason: 'live' }],
    log: [{ at: now, level: 'info', message: 'live log' }], vars: {},
  };
  const historyRecord = {
    ...live, id: 'run-history-readonly', workflowName: '历史只读', status: 'succeeded', phase: 'done',
    route: {digest:'fixture',expected:'Done',fixed:false,verification:{passed:true,reason:'Done'}},
    awaiting: undefined, currentNodeId: undefined, trace: [], log: [{ at: now - 1000, level: 'warn', message: 'old log' }],
    vars: { answer: 42 }, outputs: { ok: true },
  };
  activeRun = live;
  recentRuns = [
    { id: live.id, workflowId, workflowName: doc.name, status: 'running', createdAt: now, updatedAt: now },
    { id: historyRecord.id, workflowId, workflowName: historyRecord.workflowName, status: 'succeeded', reason: 'done', createdAt: now - 5000, updatedAt: now - 1000 },
  ];
  runRecords.set(historyRecord.id, historyRecord);
  const refreshPanel = async () => {
    const button = [...document.querySelectorAll('.kvmflow-head-right button')]
      .find(entry => entry.getAttribute('aria-label') === '刷新' || entry.textContent.includes('刷新'));
    await click(button);
  };
  await refreshPanel();
  await settle(220);
  assert.ok(byText('.kvmflow-card button', '中止'), 'the active run keeps its controls');
  assert.equal(byText('.kvmflow-run-item button', '再次执行'), undefined, 'history rows do not repeat the run action');
  const historyRowButton = byText('.kvmflow-run-history-open', '历史只读');
  assert.equal(getComputedStyle(historyRowButton).flexDirection, 'column');
  assert.equal(getComputedStyle(historyRowButton).flexBasis, 'auto', 'row height follows its two lines rather than a 160px flex basis');
  assert.equal(getComputedStyle(historyRowButton).flexGrow, '0');

  const offset = calls.length;
  await click(byText('.kvmflow-run-history-open', '历史只读'));
  await settle(160);
  assert.deepEqual(calls.slice(offset).filter(([method]) => method === 'run.get').map(([, params]) => params), [{ id: historyRecord.id }],
    'selecting history reads its detail exactly once');
  assert.ok(byText('.kvmflow-card-title', '历史只读'), 'the selected history detail is shown');
  assert.ok(byText('.kvmflow-run-banner', '只读'), 'history is visibly labelled read-only');
  assert.equal(byText('.kvmflow-run-verify button','固定此版本'),undefined);
  assert.equal([...document.querySelectorAll('button')].filter(button => button.textContent.trim() === '再次执行').length, 1,
    'the detail header is the only Run again entry');
  assert.ok(byText('summary', '变量（1）'), 'the recorded variables remain available');
  assert.equal(byText('.kvmflow-run-item button', '再次执行'), undefined, 'row shortcuts do not bypass the detail entry');
  assert.ok(!calls.slice(offset).some(([method]) => ['rtc.open', 'screen.snapshot', 'screen.control', 'run.control'].includes(method)),
    'viewing history neither connects to the device nor controls the run');

  await click(byText('button', '返回当前运行'));
  await settle(100);
  assert.ok(byText('.kvmflow-card-title', doc.name), 'clearing the selection returns to the active run');
  assert.ok(byText('.kvmflow-card button', '中止'), 'the active run controls are back');

  await act(async () => {
    activeRun = previous;
    recentRuns = previousRecent;
    runRecords.delete(historyRecord.id);
  });
  await refreshPanel();
  await settle(160);
});

test('input log follows the latest row at either end even after the 80-row window fills', async () => {
  await click(byText('[role="tab"]', '实时控制'));
  const card = byText('.kvmflow-card', '键鼠操作日志');
  const action = label => [...card.querySelectorAll('button')].find(b => b.textContent.trim() === label);
  const preset = key => byText('.kvmflow-viewer button', key);
  assert.equal(card.querySelector('.kvmflow-log'), null, 'input log is collapsed by default');
  const toggle = card.querySelector('.kvmflow-collapse-btn');
  assert.ok(toggle, 'the log card has its own collapse toggle');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  await click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  await click(action('清空'));
  const first = preset('F2');
  await act(async () => {
    for (let i = 0; i < 81; i++) first.click();
  });
  await settle();
  const list = card.querySelector('.kvmflow-log');
  assert.equal(list.children.length, 80);
  // Newest-first is the default ordering.
  assert.match(list.firstElementChild.textContent, /shortcut F2/);
  // JSDOM does not calculate the height of overflowing content.
  Object.defineProperty(list, 'scrollHeight', { value: 1800 });
  await click(preset('F12'));
  assert.equal(list.scrollTop, 0);
  assert.match(list.firstElementChild.textContent, /shortcut F12/);
  list.scrollTop = 400;
  await click(preset('Esc'));
  assert.equal(list.scrollTop, 0);
  assert.match(list.firstElementChild.textContent, /shortcut Escape/);
  assert.equal(list.children.length, 80);
  await click(action('切为正序'));
  assert.equal(list.scrollTop, 1800);
  assert.match(list.lastElementChild.textContent, /shortcut Escape/);
  await click(action('清空'));
  assert.equal(card.querySelector('.kvmflow-log'), null);
});

test('live tab: the + button adds a custom shortcut, which sends its chord and can be deleted', async () => {
  await click(byText('[role="tab"]', '实时控制'));
  await settle(200);
  const row = () => [...document.querySelectorAll('.kvmflow-card .kvmflow-actions button')].map(button => button.textContent.trim());
  assert.ok(row().includes('+'), 'the row ends with a + button');
  for (const label of ['Tab','Shift+Tab','Alt+Tab','Ctrl+Shift+Esc','Alt+F4','F11','Delete']) {
    assert.ok(row().includes(label), `preset ${label} is available above the fold without adding a custom shortcut`);
  }
  for (const label of ['Backspace','Up','Down','Left','Right']) assert.equal(row().includes(label), false, `${label} is not included as a preset`);

  // A single key that the host browser would otherwise capture can be sent from a preset.
  hidEvents.length = 0;
  await click([...document.querySelectorAll('.kvmflow-actions button')].find(button => button.textContent.trim() === 'Tab'));
  await settle(160);
  assert.deepEqual(hidEvents.flat().filter(event => event[0] === 'keyboard' && event[2] === true).map(event => event[1]), ['Tab']);
  hidEvents.length = 0;
  await click([...document.querySelectorAll('.kvmflow-actions button')].find(button => button.textContent.trim() === 'Ctrl+Shift+Esc'));
  await settle(160);
  assert.deepEqual(hidEvents.flat().filter(event => event[0] === 'keyboard' && event[2] === true).map(event => event[1]), ['ControlLeft','ShiftLeft','Escape']);
  hidEvents.length = 0;

  // `Ctrl+Alt+Del` also contains a '+', so match the add button exactly.
  await click([...document.querySelectorAll('.kvmflow-actions button')].find(button => button.textContent.trim() === '+'));
  await settle(80);
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog && dialog.textContent.includes('自定义快捷键'), 'shortcut dialog opened');

  // The dialog captures real key presses: hold Ctrl+Shift, then press F10.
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
  await press('F10', 'F10');
  await settle(80);
  assert.equal(document.querySelector('[role="dialog"]'), null, 'dialog closes as soon as the chord is pressed');
  assert.ok(row().includes('Ctrl+Shift+F10'), 'new shortcut button rendered with the derived label');
  assert.equal(JSON.parse(dom.window.localStorage.getItem('kvmflow.shortcuts'))[0].label, 'Ctrl+Shift+F10');

  // Clicking the new button sends the chord to the target.
  hidEvents.length = 0;
  await click([...document.querySelectorAll('.kvmflow-card .kvmflow-actions button')].find(button => button.textContent.trim() === 'Ctrl+Shift+F10'));
  await settle(120);
  const sent = hidEvents.flat().filter(event => event[0] === 'keyboard');
  assert.deepEqual(sent.filter(event => event[2] === true).map(event => event[1]), ['ControlLeft', 'ShiftLeft', 'F10']);

  // Deleting it removes both the button and the stored entry.
  await click([...document.querySelectorAll('.kvmflow-actions button')].find(button => button.textContent.trim() === '+'));
  await settle(80);
  await click(document.querySelector('button[aria-label="删除自定义 Ctrl+Shift+F10"]'));
  await settle(80);
  assert.equal(row().includes('Ctrl+Shift+F10'), false, 'shortcut button removed');
  assert.deepEqual(JSON.parse(dom.window.localStorage.getItem('kvmflow.shortcuts')), []);

  // Presets are listed and can be hidden, then restored in one click.
  assert.ok(row().includes('Ctrl+Alt+Del'), 'built-in preset starts visible');
  await click(document.querySelector('button[aria-label="隐藏预设 Ctrl+Alt+Del"]'));
  await settle(80);
  assert.equal(row().includes('Ctrl+Alt+Del'), false, 'hidden preset leaves the row');
  assert.deepEqual(JSON.parse(dom.window.localStorage.getItem('kvmflow.shortcuts.hidden')), ['Ctrl+Alt+Del']);
  assert.ok(document.querySelector('.kvmflow-preset-row.kvmflow-muted, .kvmflow-modal').textContent.includes('已隐藏'), 'hidden preset is marked in the dialog');
  await click(document.querySelector('button[aria-label="隐藏预设 Tab"]'));
  assert.equal(row().includes('Tab'), false);
  const restoreTab = document.querySelector('button[aria-label="恢复预设 Tab"]');
  assert.ok(restoreTab, 'each hidden preset offers its own restore button');
  await click(restoreTab);
  assert.ok(row().includes('Tab'), 'the hidden preset returns to the live shortcut row');
  assert.deepEqual(JSON.parse(dom.window.localStorage.getItem('kvmflow.shortcuts.hidden')), ['Ctrl+Alt+Del'], 'restoring one preset leaves the others hidden');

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
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await click(byText('[role="tab"]', '执行'));
  const historySummary = byText('.kvmflow-run-fold > summary', '查看历史');
  assert.ok(historySummary.matches('.kvmflow-disclosure-summary'));
  assert.ok(historySummary.querySelector(':scope > .kvmflow-disclosure-chevron > svg.kvmflow-glyph > path'));
  await click(byText('.kvmflow-run-fold > summary', '查看历史'));
  await click(byText('.kvmflow-run-history-open','Rerun fixture'));
  await settle(100);
  await click(byText('button', '再次执行'));
  await settle(200);
  const form = document.querySelector('.kf-run-form');
  assert.ok(form);
  assert.equal(form.querySelector('select').value, 'done');
  assert.equal(form.querySelector('input[type=text]').value, 'original');
  assert.equal(form.querySelectorAll('select')[1].value, 'false');
  assert.equal(form.querySelector('input[type=password]').value, '');
  const modes = [...form.querySelectorAll('input[type=radio]')];
  assert.equal(modes.length, 3);
  assert.equal(modes[0].checked, true, 'rerun starts in normal mode');
  assert.equal(modes[1].checked, false, 'rerun never enables AI hot repair');
  assert.equal(byText('.kf-run-form button', '开始执行').disabled, true);
  assert.ok(!calls.some(([method]) => method === 'run.start'));
});

test('live tab AI smart recording starts, guides, takes over/hands back, and stops', async () => {
  smartSession = null;
  await click(byText('[role="tab"]', '实时控制'));
  // AI is the default mode and background CUA the default engine.
  assert.equal(byText('.kvmflow-mode-tab', 'AI 录制').getAttribute('aria-selected'), 'true');
  const engine = document.querySelector('select[aria-label="录制方式"]');
  assert.deepEqual([...engine.options].map(option=>option.value), ['cua','panel','session']);
  assert.equal(engine.value,'cua');
  const modesBar = document.querySelector('.kvmflow-mode-tabs');
  assert.deepEqual([...modesBar.children].map(button => button.textContent), ['AI 录制', '人工录制']);
  assert.equal(getComputedStyle(modesBar).alignSelf, 'flex-start', 'mode switch does not stretch across the column');
  const modeBarCss = [...document.querySelectorAll('.kvmflow-root style')].map(style=>style.textContent).join('\n');
  assert.match(modeBarCss, /\.kvmflow-mode-tabs, \.kvmflow-rec-filters\s*\{[^}]*border:\s*1px solid var\(--dsw-alias-border-l1\)/);
  assert.equal(document.querySelector('.kvmflow-ai-start details'),null,'recording options are not folded under Advanced');
  assert.ok([...document.querySelectorAll('.kvmflow-ai-start label')].some(node=>node.textContent.includes('录制名称')),'recording name is directly visible');
  const nameInput = [...document.querySelectorAll('.kvmflow-card input')].find(input => (input.getAttribute('placeholder') ?? '').includes('关闭系统自动更新'));
  assert.ok(nameInput,'recording name is available without expanding a section');
  const fieldLabels = () => [...document.querySelectorAll('.kvmflow-ai-start .kvmflow-field > label')].map(node=>node.textContent);
  assert.deepEqual(fieldLabels().slice(0,3),['录制名称','任务目标','预期结果'],'recording name is directly above the goal');
  assert.equal(document.querySelectorAll('.kvmflow-card button.primary').length,1);
  assert.equal(document.querySelector('.kvmflow-ai-start input[type=number]'),null);
  assert.equal(document.querySelector('.kvmflow-ai-start input[placeholder*="仅通过设置"]'),null);
  await act(async()=>{ engine.value='panel';engine.dispatchEvent(new dom.window.Event('change',{bubbles:true})); });
  assert.ok(document.querySelector('.kvmflow-ai-start input[placeholder*="仅通过设置"]'));
  assert.ok(document.querySelector('.kvmflow-ai-start input[type=number]'));
  assert.ok([...document.querySelectorAll('.kvmflow-ai-start label')].some(node=>node.textContent.includes('完成后自动智能编排')));
  const actionLimitInput = document.querySelector('.kvmflow-ai-start input[type=number]');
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
  await setField(actionLimitInput, '41');
  assert.ok(byText('.kvmflow-ai-start [role=alert]','1–40'));
  assert.equal(byText('.kvmflow-ai-start button','开始 AI 智能录制').disabled,true);
  const auto = byText('.kvmflow-card label','完成后自动智能编排').querySelector('input');
  assert.equal(auto.checked,false);
  await click(auto);
  await setField(actionLimitInput, '2');
  await click(byText('.kvmflow-card button', '开始 AI 智能录制'));
  await settle(120);
  const startCall = calls.find(([method]) => method === 'smart.start');
  assert.ok(startCall, 'smart.start called');
  assert.equal(startCall[1].mode, 'panel');
  assert.equal(startCall[1].planner, 'auto');
  assert.equal(startCall[1].autoArrange,true);
  assert.equal(startCall[1].maxInputs, 2);
  assert.equal(startCall[1].goal, '关闭自动更新');
  assert.equal(startCall[1].expected, '系统设置显示自动更新已关闭');
  assert.ok(document.querySelector('.kvmflow-screen-overlay'), 'screen locked while AI drives');
  assert.ok(byText('.kvmflow-card', 'AI 执行中'));
  assert.ok(byText('.kvmflow-smart-title', '定位控件'));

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
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await click(byText('[role="tab"]', '录制库'));
  await settle(120);
  const boxes = document.querySelectorAll('.kvmflow-rec input[type=checkbox]');
  assert.equal(boxes.length, 2);
  await click(boxes[0]);
  assert.ok(!byText('button','按选择生成草稿'));
  await click(byText('button', '智能编排工作流'));
  assert.ok(calls.some(([method,args]) => method === 'record.draft' && args.mode==='smart'));
  assert.deepEqual(calls.find(([method]) => method === 'record.review')[1].ids, ['range-2-2']);
  assert.equal((await store.getRecording('rec-test')).events.length, 2);
  const menu=document.querySelector('select[aria-label="更多生成方式"]');
  assert.ok(byText('option','使用独立 DSH 会话生成'));
  await act(async()=>{ menu.value='sequence';menu.dispatchEvent(new dom.window.Event('change',{bubbles:true})); });
  await settle(120);
  assert.ok(calls.some(([method,args]) => method==='record.draft'&&args.mode==='sequence'));
});

test('strict trials require a final condition, fixed versions open read-only and can be forked', async () => {
  const id = await store.saveFixed(await snapshotRoute(store, 'wf-rerun', 'Desktop visible'), 'run-ui');
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await click(byText('[role="tab"]', '工作流'));
  await click(byText('.kvmflow-wf-item', '固定版本'));
  await settle(120);
  assert.ok(byText('.kf-save', '只读'));
  assert.equal(document.querySelector('.kf-palette'), null);
  assert.ok(document.querySelector('.kf-editor .react-flow'), 'fixed version opens on a read-only canvas');
  assert.equal(document.querySelector('.kf-inspector'), null, 'fixed version exposes no editing inspector');
  assert.equal(byText('.kf-toolbar-actions button','自动排版'),undefined);
  await click(byText('.kf-seg button','YAML'));
  assert.equal(document.querySelector('.kf-yaml-text').readOnly,true);
  assert.equal(document.querySelector('.kf-yaml-highlight').textContent,document.querySelector('.kf-yaml-text').value);
  assert.equal(byText('.kf-yaml-actions button','应用 YAML'),undefined);
  await click(byText('.kf-seg button','画布'));
  await click(byText('.kf-toolbar-actions button', '执行'));
  assert.equal(document.querySelector('.kf-run-form select').disabled, true);
  assert.ok(byText('.kf-run-form', 'Desktop visible'));
  assert.equal(document.querySelectorAll('.kf-run-form input[type=radio]').length, 0, 'fixed version has no alternative run modes');
  assert.equal(byText('.kf-run-form label','辅助调试'),undefined);
  assert.ok(byText('.kf-run-form', '固定版本只读'));
  const fixedInputs = document.querySelectorAll('.kf-run-form-grid input, .kf-run-form-grid select:not(:disabled)');
  for (const input of fixedInputs) await act(async()=>{
    const select = input.tagName==='SELECT';
    const prototype=select?dom.window.HTMLSelectElement.prototype:dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype,'value').set.call(input,select?'false':'synthetic');
    input.dispatchEvent(new dom.window.Event(select?'change':'input',{bubbles:true}));
  });
  assert.equal(byText('.kf-run-form button','开始执行').disabled,false,'a fixed route can be started when all fields are supplied');
  await click(byText('.kf-toolbar-actions button', '复制为草稿'));
  await settle(120);
  assert.ok(calls.some(([method, params]) => method === 'flow.fork' && params.id === id));
  assert.ok(document.querySelector('.kf-palette'));
  assert.ok(document.querySelector('.kf-workspace .react-flow'), 'forked draft opens on the canvas');
  await click(byText('.kf-toolbar-actions button', '执行'));
  const modes = [...document.querySelectorAll('.kf-run-form input[type=radio]')];
  assert.equal(modes.length, 3);
  assert.equal(modes[0].checked, true, 'draft run defaults to normal');
  assert.equal(modes[1].disabled, true, 'secret inputs disable assist debug');
  await click(modes[2]);
  assert.equal(modes[2].checked, true);
  assert.ok(document.querySelector('.kf-run-form input[aria-label="最终画面条件"]'));
  assert.equal(document.querySelector('.kf-run-form select').disabled, true);
  assert.equal(document.querySelector('.kf-run-form select').value, '');
  assert.equal(byText('.kf-run-form button', '开始执行').disabled, true);
});

test('device capabilities select video, polling and on-demand actions without leaking options between devices', async t => {
  let peer;
  const nativePackets=[];
  const original = g.RTCPeerConnection;
  const gl = { ...device, id: 'dev-gl', driver: 'glkvm', name: 'Comet', hasWebCredentials: true, preview: 'snapshot' };
  const linkr = { ...device, id: 'dev-video', hasWebCredentials: true };
  panelDevices.push(gl, linkr);
  hardware = { model: 'RM10', keyboard: false, mouse: true, absolute: false, snapshotWidths: [1280, 960],
    videoSettings:[{key:'resolution',choices:['1280x720','1920x1080'],current:'1920x1080'}] };
  t.after(() => {
    g.RTCPeerConnection = original;
    panelDevices.splice(1);
    activeRun = null;
    videoFails = false;
  });
  g.RTCPeerConnection = class {
    constructor(){peer=this;}
    createDataChannel(name,opts){
      assert.equal(name,'chat');
      assert.equal(opts.protocol,'binary');
      assert.equal(opts.ordered,true);
      return this.channel={readyState:'open',bufferedAmount:0,send:data=>nativePackets.push([...data]),close(){}};
    }
    iceGatheringState = 'complete';
    async setRemoteDescription() {
      this.connectionState='connected';
      this.channel?.onopen();
      this.ontrack({ track: { muted: false }, streams: [{}] });
    }
    async createOffer() { return { sdp: 'offer' }; }
    async createAnswer() { return { sdp: 'answer' }; }
    async setLocalDescription(value) { this.localDescription = value; }
    addTransceiver() {}
    close() {}
  };
  const select = async (selector, value) => {
    const field = document.querySelector(selector);
    assert.ok(field, selector);
    await act(async () => {
      field.value = value;
      field.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    await settle(90);
  };
  const deviceMenu = 'select[aria-label="选择设备"]';
  const mode = 'select[aria-label="预览方式"]';
  const rate = 'select[aria-label="预览刷新频率"]';
  const size = 'select[aria-label="单帧分辨率"]';
  const glCalls = name => calls.filter(([method, args]) => method === name && args.deviceId === gl.id);
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await click(byText('[role="tab"]', '实时控制'));
  assert.ok(document.querySelector(rate), 'token-only Linkr has a polling rate');
  const firstControl = () => document.querySelector('.kvmflow-hardware select')?.getAttribute('aria-label');
  assert.equal(firstControl(), '鼠标模式');
  assert.ok(document.querySelector('select[aria-label="分辨率 / 刷新率"]').disabled);
  assert.ok(document.querySelector('select[aria-label="视频画质"]').disabled);
  assert.ok(byText('.kvmflow-hardware label','优先实时键鼠'));
  assert.ok(document.querySelector(mode).disabled);
  assert.ok(!calls.some(([name, args]) => name === 'rtc.offer' && args.deviceId === device.id));
  await select(deviceMenu, gl.id);
  assert.equal(firstControl(), '鼠标模式');
  assert.equal(glCalls('rtc.open').length, 1);
  assert.equal(document.querySelector('select[aria-label="视频分辨率"]').value,'1920x1080');
  await select('select[aria-label="视频分辨率"]','1280x720');
  await click(byText('.kvmflow-video-settings button','取消'));
  assert.equal(glCalls('video.set').length,0);
  assert.ok(document.querySelector('video.kvmflow-screen'));
  assert.equal(document.querySelector(mode), null);
  assert.equal(document.querySelector(rate), null);
  assert.equal(document.querySelector(size), null);
  assert.equal(byText('button', '识别屏幕文字'), undefined);
  assert.ok(!document.body.textContent.includes('设备 OCR'));
  assert.equal(document.querySelector('input[placeholder*="GLKVM"]').disabled, true);
  assert.equal(glCalls('screen.snapshot').length, 0);
  const area = document.querySelector('.kvmflow-screen-wrap');
  await act(async () => {
    for (const event of ['mousedown', 'mouseup']) area.dispatchEvent(new dom.window.MouseEvent(event, { bubbles: true }));
  });
  assert.equal(glCalls('screen.control').length, 0);
  await click(byText('.kvmflow-card button', '暂停'));
  assert.equal(glCalls('rtc.close').length, 1);
  assert.equal(glCalls('screen.snapshot').length, 0);
  await select(size, '960');
  await click(byText('button', '获取单帧'));
  assert.equal(glCalls('screen.snapshot').length, 1);
  assert.equal(glCalls('screen.snapshot')[0][1].previewWidth, 960);
  hardware = { ...hardware, keyboard: true, absolute: true, ocr: 'rknn' };
  videoFails = true;
  await click(byText('.kvmflow-card button', '继续'));
  await settle(1250);
  assert.equal(glCalls('screen.snapshot').length, 1, 'failed video does not start background polling');
  assert.ok(byText('button', '识别屏幕文字'));
  assert.equal(document.querySelector('input[placeholder*="GLKVM"]').disabled, false);
  videoFails = false;
  await click(byText('button', '重试视频'));
  assert.ok(document.querySelector('video.kvmflow-screen'));
  await select(deviceMenu, linkr.id);
  assert.equal(document.querySelector('select[aria-label="视频分辨率"]'),null);
  await select('select[aria-label="视频画质"]','2');
  await click(byText('.kvmflow-video-settings button','应用到设备'));
  assert.ok(calls.some(([name,args])=>name==='video.set' && args.deviceId===linkr.id && args.key==='quality' && args.value==='2' && args.confirmed));
  assert.ok(document.querySelector(mode));
  assert.ok(!document.querySelector(rate));
  const snapshots=()=>calls.filter(([name,args])=>name==='screen.snapshot'&&args.deviceId===linkr.id).length;
  const stream=document.querySelector('video.kvmflow-screen');
  assert.ok(stream);
  assert.ok(byText('.kvmflow-card','WebRTC · DataChannel'));
  assert.ok(byText('.kvmflow-hardware .kvmflow-card-title','Linkr · 1.6.0'));
  assert.equal(byText('.kvmflow-hardware','设备状态'),undefined);
  assert.equal(byText('.kvmflow-hardware','固件'),undefined);
  assert.equal(document.querySelector('select[aria-label="分辨率 / 刷新率"]').disabled,false,'missing EDID value does not remove the menu');
  const beforeLive=calls.length;
  await click(byText('.kvmflow-viewer button','Ctrl+Alt+Del'));
  await settle(100);
  assert.deepEqual(nativePackets,[[1,2,3]]);
  assert.deepEqual(calls.slice(beforeLive).filter(([name])=>['rtc.input','rtc.sent','screen.control'].includes(name)).map(([name])=>name),['rtc.input','rtc.sent']);
  await act(async()=>{peer.connectionState='disconnected';peer.onconnectionstatechange();});
  assert.ok(byText('span','正在恢复视频'));
  await act(async()=>{peer.connectionState='connected';peer.onconnectionstatechange();});
  assert.equal(document.querySelector('video.kvmflow-screen'),stream);
  assert.equal(snapshots(),0);
  await click(byText('.kvmflow-viewer button','截图'));
  assert.equal(snapshots(),1);
  assert.ok(document.querySelector('[role=dialog] img[alt="当前画面截图"]'));
  await click(document.querySelector('[role=dialog] .kvmflow-modal-head button'));
  assert.equal(document.querySelector('video.kvmflow-screen'),stream);
  assert.equal(byText('button', '识别屏幕文字'), undefined);
  await select(mode, 'snapshot');
  assert.ok(calls.some(([name,args])=>name==='rtc.detach'&&args.channel==='demo-channel'));
  assert.ok(document.querySelector(rate));
  assert.ok(calls.some(([name, args]) => name === 'screen.snapshot' && args.deviceId === linkr.id));
  await select(rate,'2000');
  const beforeInput=snapshots();
  await click(byText('.kvmflow-viewer button','Ctrl+Alt+Del'));
  await settle(140);
  assert.equal(snapshots(),beforeInput+1,'one prompt refresh after HID without waiting two seconds');

  activeRun = { id: 'gl-run', deviceId: gl.id, status: 'running', workflowName: 'Fixture', steps: [], trace: [], log: [], createdAt: Date.now() };
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await click(byText('[role="tab"]', '执行'));
  await settle(1650);
  assert.ok(document.querySelector('video.kvmflow-preview'));
  assert.equal(glCalls('screen.snapshot').length, 1, 'run monitoring shares the WebRTC-only policy');
  const before = glCalls('rtc.open').length;
  activeRun = { ...activeRun, status: 'succeeded' };
  await settle(1300);
  assert.ok(!document.querySelector('video.kvmflow-preview'));
  assert.equal(glCalls('rtc.open').length, before);
  assert.equal(glCalls('screen.snapshot').length, 1, 'history does not wake the device');
});

test('late Janus offers close on switch, recording controls follow the owner and only Linkr falls back to polling', async t => {
  const prior = g.RTCPeerConnection;
  const gl = { ...device, id: 'gl-delayed', driver: 'glkvm', hasWebCredentials: true, name: 'Comet' };
  const linkr = { ...device, id: 'whep-delayed', hasWebCredentials: true };
  panelDevices.push(gl, linkr);
  t.after(() => {
    g.RTCPeerConnection = prior;
    panelDevices.splice(1);
    videoFails = false;
    activeRecording = waitingVideo = undefined;
  });
  g.RTCPeerConnection = class {
    iceGatheringState = 'complete';
    async createOffer() { return { sdp: 'offer' }; }
    async setLocalDescription(value) { this.localDescription = value; }
    addTransceiver() {}
    close() {}
  };
  const changeDevice = async id => {
    const select = document.querySelector('select[aria-label="选择设备"]');
    await act(async () => {
      select.value = id;
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    await settle(100);
  };
  activeRecording = { id: 'demo-manual', deviceId: device.id, name: 'Recording fixture', mode: 'manual', stepCount: 0, eventCount: 0 };
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await click(byText('[role="tab"]', '实时控制'));
  waitingVideo = Promise.withResolvers();
  await changeDevice(gl.id);
  assert.ok(byText('button', '切回录制设备'));
  assert.ok(!byText('button', '停止录制'));
  assert.ok(calls.some(([name, args]) => name === 'rtc.open' && args.deviceId === gl.id));
  await click(byText('button', '切回录制设备'));
  assert.ok(byText('button', '停止录制'));
  waitingVideo.resolve({ id: 'late-offer', offer: 'unused' });
  await settle();
  assert.ok(calls.some(([name, args]) => name === 'rtc.close' && args.id === 'late-offer' && args.deviceId === gl.id));
  assert.ok(!calls.some(([name, args]) => name === 'screen.snapshot' && args.deviceId === gl.id));
  videoFails = true;
  await changeDevice(linkr.id);
  assert.ok(calls.some(([name, args]) => name === 'rtc.offer' && args.deviceId === linkr.id));
  assert.ok(calls.some(([name, args]) => name === 'screen.snapshot' && args.deviceId === linkr.id));
  assert.ok(document.querySelector('select[aria-label="预览刷新频率"]'));
  assert.match(document.querySelector('select[aria-label="预览方式"]').selectedOptions[0].textContent,/截图轮询/);
});

test('Linkr WebRTC video and DataChannel input survive internal tab switches', async t => {
  const prior = g.RTCPeerConnection;
  const nativePackets = [];
  const peers = [];
  let channelClosed = 0;
  const linkr = { ...device, id: 'keepalive-linkr', name: 'Linkr keepalive', hasWebCredentials: true };
  panelDevices.push(linkr);
  t.after(() => {
    g.RTCPeerConnection = prior;
    panelDevices.pop();
    activeRecording = undefined;
    videoFails = false;
  });
  g.RTCPeerConnection = class {
    constructor() { peers.push(this); }
    addTransceiver() {}
    createDataChannel() {
      return this.channel = {
        readyState: 'open', bufferedAmount: 0,
        send: data => nativePackets.push([...data]),
        close() { channelClosed++; this.readyState = 'closed'; },
      };
    }
    iceGatheringState = 'complete';
    async createOffer() { return { sdp: 'offer' }; }
    async setLocalDescription(value) { this.localDescription = value; }
    async setRemoteDescription() {
      this.connectionState = 'connected';
      this.channel?.onopen?.();
      this.ontrack?.({ track: { muted: false }, streams: [{}] });
    }
    close() { this.closed = true; }
  };
  const select = async (selector, value) => {
    const field = document.querySelector(selector);
    assert.ok(field, selector);
    await act(async () => {
      field.value = value;
      field.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    await settle(120);
  };
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await click(byText('[role="tab"]', '实时控制'));
  await select('select[aria-label="选择设备"]', linkr.id);
  await settle(200);

  const screen = document.querySelector('video.kvmflow-screen');
  assert.ok(screen, 'Linkr video is live');
  assert.ok(byText('.kvmflow-card', 'WebRTC · DataChannel'), 'official data channel is used for input');
  const peer = peers.at(-1);
  await click(byText('.kvmflow-viewer button', 'Ctrl+Alt+Del'));
  await settle(100);
  assert.deepEqual(nativePackets, [[1, 2, 3]]);
  const offers = calls.filter(([name, args]) => name === 'rtc.offer' && args.deviceId === linkr.id).length;
  const before = calls.length;

  // Switching to another internal tab hides the live pane but keeps it mounted
  // and leaves the negotiated WebRTC peer and data channel untouched.
  await click(byText('[role="tab"]', '工作流'));
  await settle(200);
  assert.equal(document.querySelector('video.kvmflow-screen'), screen, 'same live video node remains mounted while hidden');
  assert.equal(peer.closed, undefined, 'peer connection was not closed');
  assert.equal(channelClosed, 0, 'data channel was not closed');
  assert.ok(!calls.slice(before).some(([name, args]) => ['rtc.offer', 'rtc.close', 'rtc.detach'].includes(name) && args && args.deviceId === linkr.id), 'no reconnect or detach happened on tab switch');
  assert.ok(!calls.slice(before).some(([name]) => name === 'screen.snapshot'), 'no JPEG fallback polling starts while retained');

  await click(byText('[role="tab"]', '实时控制'));
  await settle(200);
  assert.equal(document.querySelector('video.kvmflow-screen'), screen, 'the same screen is shown immediately on return');
  assert.equal(calls.filter(([name, args]) => name === 'rtc.offer' && args.deviceId === linkr.id).length, offers, 'returning reused the existing negotiation');
  await click(byText('.kvmflow-viewer button', 'Ctrl+Alt+Del'));
  await settle(100);
  assert.equal(nativePackets.length, 2, 'input still goes through the same data channel after returning');
  assert.deepEqual(nativePackets[1], [1, 2, 3]);

  activeRun = {id:'linkr-monitor',deviceId:linkr.id,status:'running',workflowName:'Demo',steps:[],trace:[],log:[],createdAt:Date.now()};
  t.after(()=>{activeRun=null;});
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await click(byText('[role="tab"]','执行'));
  await settle(120);
  assert.ok(screen.srcObject);
  assert.equal(document.querySelector('video.kvmflow-preview')?.srcObject,screen.srcObject);
  assert.equal(calls.filter(([name,args])=>name==='rtc.offer' && args.deviceId===linkr.id).length,offers);
  activeRun=null;
  await click(byText('[role="tab"]','实时控制'));
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));

  const mode = 'select[aria-label="预览方式"]';
  const toggle=()=>byText('.kvmflow-hardware label','优先实时键鼠').querySelector('input');
  await select(mode,'snapshot');
  assert.ok(toggle().checked);
  assert.ok(byText('.kvmflow-hardware','公开 API · HTTP'));
  videoFails='limited';
  const start=calls.length;
  await select(mode,'video');
  const requests=()=>calls.slice(start).filter(([name,args])=>name==='rtc.offer' && args.deviceId===linkr.id);
  assert.equal(requests().length,1,'throttling is not a channel incompatibility');
  assert.match(document.querySelector(mode).selectedOptions[0].textContent,/截图轮询（临时）/);
  assert.ok(byText('.kvmflow-notice','稍后自动重试'));
  assert.ok(toggle().checked);
  videoFails=false;
  await settle(8200);
  await settle(100);
  assert.equal(requests().length,2);
  assert.ok(requests().every(([,args])=>args.input));
  assert.equal(document.querySelector(mode).value,'video');
  assert.ok(byText('.kvmflow-card','WebRTC · DataChannel'));
  assert.equal(document.querySelector('select[aria-label="预览刷新频率"]'),null);
  assert.ok(!calls.slice(start).some(([name,args])=>name==='device.update'&&args.preview==='snapshot'));
  await act(async()=>peers.at(-1).channel.onclose());
  assert.ok(toggle().checked);
  assert.ok(byText('.kvmflow-hardware','正在自动重连'));
  await settle(1400);
  await settle(90);
  assert.ok(byText('.kvmflow-hardware','WebRTC · DataChannel'));
  await click(toggle());
  assert.equal(toggle().checked,false);
  assert.equal(window.localStorage.getItem('kvmflow.linkrInput.'+linkr.id),'http');
  await click(toggle());
  assert.ok(byText('.kvmflow-hardware','WebRTC · DataChannel'));

  const mouseMode='select[aria-label="鼠标模式"]';
  await select(mouseMode,'relative');
  assert.equal(document.querySelector(mouseMode).value,'relative');
  assert.ok(byText('.kvmflow-hardware','WebRTC · DataChannel'));
  const area=document.querySelector('.kvmflow-screen-wrap');
  const mouse=(type,dx=0,dy=0)=>{
    const event=new dom.window.MouseEvent(type,{bubbles:true,button:0,cancelable:true});
    Object.defineProperties(event,{movementX:{value:dx},movementY:{value:dy}});
    area.dispatchEvent(event);
  };
  const offset=calls.length;
  const sent=()=>calls.slice(offset).filter(([method])=>method==='rtc.input').flatMap(([,args])=>args.events);
  await act(async()=>{mouse('mousedown');mouse('mouseup');});
  assert.deepEqual(sent(),[],'the activation click is local only');
  await act(async()=>{
    mouse('mousemove',6,-4); mouse('mousemove',3,2);
    mouse('mousedown');mouse('mouseup');
  });
  await settle();
  assert.deepEqual(sent(),[['mouse_rel',0,9,-2,0,0],['mouse_rel',1,0,0,0,0],['mouse_rel',0,0,0,0,0]]);
  await act(async()=>{
    area.dispatchEvent(new dom.window.KeyboardEvent('keydown',{bubbles:true,code:'Escape'}));
    mouse('mousemove',5,8);
  });
  await settle();
  assert.equal(sent().length,3);
  await select(mouseMode,'absolute');
  assert.equal(document.querySelector(mouseMode).value,'absolute');
  assert.ok(!calls.slice(offset).some(([method])=>method==='screen.control'));
});

test('NanoKVM Pro uses authenticated MJPEG even without WebRTC and keeps unrelated hardware controls hidden',async t=>{
  const pro={id:'nano-demo',name:'Pro demo',driver:'nanokvm',baseUrl:'https://pro.invalid',hasWebCredentials:true,hasToken:false,preview:'snapshot'};
  panelDevices.push(pro);
  const oldHardware=hardware;
  hardware={model:'NanoKVM Pro',firmware:'1.2.15',imageVersion:'v1.0.15',hidMode:'normal',captureEnabled:true,keyboard:true,mouse:true,absolute:true};
  t.after(()=>{panelDevices.splice(1);hardware=oldHardware;});
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await click(byText('[role="tab"]','实时控制'));
  const offset=calls.length;
  const selector=document.querySelector('select[aria-label="选择设备"]');
  await act(async()=>{selector.value=pro.id;selector.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  await settle(120);
  const img=document.querySelector('.kvmflow-screen-wrap img');
  assert.ok(img);
  assert.equal(new URL(img.src).pathname,'/kvmflow/mjpeg');
  assert.equal(document.querySelector('select[aria-label="预览方式"]'),null);
  assert.equal(document.querySelector('select[aria-label="预览刷新频率"]'),null);
  assert.equal(new URL(img.src).searchParams.get('deviceId'),pro.id);
  assert.ok(!img.src.includes('pro.invalid'));
  assert.ok(byText('.kvmflow-card','WebSocket · USB HID'));
  assert.equal(byText('.kvmflow-card','Linkr 设备状态'),undefined);
  assert.equal(byText('button','识别屏幕文字'),undefined);
  assert.ok(!calls.slice(offset).some(([method,p])=>p?.deviceId===pro.id && ['rtc.open','rtc.offer','screen.snapshot','video.status'].includes(method)));
  await act(async()=>{img.dispatchEvent(new dom.window.Event('load'));});
  await settle();
  assert.ok(byText('.kvmflow-screen-status','MJPEG'));
  const mode=document.querySelector('select[aria-label="鼠标模式"]');
  assert.equal(document.querySelector('.kvmflow-hardware select'),mode);
  const setMode=value=>act(async()=>{
    mode.value=value;
    mode.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
  });
  await setMode('relative');
  assert.equal(mode.value,'relative');
  assert.equal(window.localStorage.getItem('kvmflow.mouseMode.'+pro.id),'relative');
  assert.ok(!calls.slice(offset).some(([method])=>method==='mouse.mode'));
  await setMode('absolute');
  await click(byText('.kvmflow-viewer button','暂停'));
  assert.equal(document.querySelector('.kvmflow-screen-wrap img'),null);
  assert.equal(img.hasAttribute('src'),false,'pause cancels the multipart HTTP request even when the detached element is retained');
  await click(document.querySelector('.kvmflow-head-right button[aria-label="管理设备"]'));
  await click(byText('.kvmflow-card button','添加设备'));
  const dialog=document.querySelector('[role="dialog"]');
  const driver=dialog.querySelector('select[aria-label="设备类型"]');
  await act(async()=>{driver.value='nanokvm';driver.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  assert.ok(dialog.textContent.includes('设备证书'));
  assert.ok(!dialog.textContent.includes('访问令牌'));
  await click(byText('[role="dialog"] button','取消'));
});

test('Nano uses H.264 without Linkr input, shares MJPEG for recording, and falls back without polling', async t=>{
  const pro={id:'nano-rtc',name:'RTC demo',driver:'nanokvm',baseUrl:'https://pro.invalid',hasWebCredentials:true,preview:'snapshot'};
  const prior=g.RTCPeerConnection, previous=hardware;
  panelDevices.push(pro);
  hardware={model:'NanoKVM Pro',keyboard:true,mouse:true,absolute:true,videoSettings:[
    {key:'quality',choices:['60','80']},{key:'bitrate',choices:['0','1000','3000','5000','10000'],range:{min:1000,max:20000}},{key:'edid',choices:['E54-1080P60FPS','E18-4K30FPS'],current:'E18-4K30FPS'}]};
  t.after(()=>{panelDevices.splice(1);hardware=previous;activeRecording=undefined;videoFails=false;g.RTCPeerConnection=prior;});
  g.RTCPeerConnection=class {
    iceGatheringState='complete';
    addTransceiver(){}
    async createOffer(){return {sdp:'offer'};}
    async setLocalDescription(local){this.localDescription=local;}
    async setRemoteDescription(){this.ontrack({track:{muted:false},streams:[{}]});}
    close(){}
  };
  const change=async(label,value)=>{
    const field=document.querySelector('select[aria-label="'+label+'"]');
    await act(async()=>{field.value=value;field.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
    await settle(90);
  };
  const refresh=()=>click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await refresh();
  await click(byText('[role="tab"]','实时控制'));
  await change('选择设备',pro.id);
  const seen=method=>calls.filter(([name,args])=>name===method && args.deviceId===pro.id);
  assert.equal(seen('rtc.offer')[0][1].input,false);
  assert.ok(document.querySelector('video.kvmflow-screen'));
  assert.ok(document.querySelector('select[aria-label="视频画质"]').textContent.includes('中 · 3 Mbps'));
  assert.ok(document.querySelector('select[aria-label="视频画质"]').textContent.includes('无损 · 10 Mbps'));
  await change('视频画质','manual');
  assert.equal(document.querySelector('input[aria-label="自定义视频画质"]').max,'20000');
  assert.ok(byText('.kvmflow-video-settings button','应用到设备').disabled);
  await click(byText('.kvmflow-video-settings button','取消'));
  assert.equal(document.querySelector('select[aria-label="JPEG 画质"]'),null);
  assert.ok(document.querySelector('select[aria-label="分辨率 / 刷新率"]').textContent.includes('1920 × 1080 · 60 Hz'));
  await change('分辨率 / 刷新率','E54-1080P60FPS');
  assert.ok(document.querySelector('.kvmflow-video-settings').textContent.includes('短暂黑屏'));
  assert.equal(seen('video.set').length,0);
  activeRecording={id:'fixture',deviceId:pro.id,name:'Demo',mode:'manual',stepCount:0,eventCount:0};
  await refresh();
  assert.equal(seen('rtc.close')[0][1].id,'pro-peer');
  assert.ok(document.querySelector('.kvmflow-screen-wrap img'));
  assert.ok(document.querySelector('select[aria-label="JPEG 画质"]').disabled);
  activeRecording=undefined;
  videoFails=true;
  await refresh();
  await settle(120);
  assert.ok(document.querySelector('.kvmflow-screen-wrap img'));
  assert.ok(document.querySelector('.kvmflow-video-settings').textContent.includes('已切换到 MJPEG'));
  assert.equal(seen('screen.snapshot').length,0);
  assert.equal(seen('video.set').length,0);
});

test('background KVM CUA starts from the AI form and shows its status card without opening a session', async () => {
  cuaSession = null; smartSession = null; activeRecording = undefined;
  await click(byText('[role="tab"]', '实时控制'));
  const cuaSelect = document.querySelector('select[aria-label="选择设备"]');
  if (cuaSelect.value !== device.id) {
    await act(async () => { cuaSelect.value = device.id; cuaSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
    await settle(150);
  }
  // AI mode + background CUA are the defaults; no smart-session checkbox is needed.
  assert.equal(document.querySelector('select[aria-label="录制方式"]').value, 'cua', 'background CUA is the default engine');
  assert.equal(document.querySelectorAll('.kvmflow-card button.primary').length, 1, 'only one primary start button');
  const startButton = byText('.kvmflow-card button', '启动后台 KVM CUA');
  assert.ok(startButton, 'the single start button follows the selected engine');
  assert.equal(startButton.classList.contains('primary'), true);
  assert.equal(byText('.kvmflow-card summary', '试跑限制'), undefined, 'smart-only trials are hidden for CUA');
  const goalArea = [...document.querySelectorAll('.kvmflow-card textarea')].find(el => (el.getAttribute('placeholder') ?? '').includes('用一句话描述'));
  const expectedArea = [...document.querySelectorAll('.kvmflow-card textarea')].find(el => (el.getAttribute('placeholder') ?? '').includes('完成后画面'));
  const setField = async (el, value) => { await act(async () => { Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set.call(el, value); el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); }); };
  await setField(goalArea, '卸载测试应用');
  await setField(expectedArea, '桌面没有该应用');
  const before = calls.length;
  await click(startButton);
  await settle(500);
  const start = calls.slice(before).find(([method]) => method === 'cua.start');
  assert.ok(start, 'cua.start was called');
  assert.equal(start[1].goal, '卸载测试应用');
  assert.equal(start[1].expected, '桌面没有该应用');
  assert.ok(!calls.slice(before).some(([method]) => method === 'smart.start'), 'the panel smart agent is not used');
  assert.ok(byText('.kvmflow-card', '后台 KVM CUA'), 'status card appears after refresh');
  // While CUA runs the control column shows only its card: no recording form or diagnostics.
  assert.equal(document.querySelector('.kvmflow-mode-tabs'), null, 'mode chooser hidden while CUA runs');
  assert.equal(document.querySelector('.kvmflow-ai-start'), null, 'engine chooser hidden while CUA runs');
  assert.equal(document.querySelector('.kvmflow-hardware'), null, 'diagnostics hidden while CUA runs');
  const stop = byText('.kvmflow-card button', '停止');
  assert.ok(stop, 'a stop button is offered while running');
  await click(stop);
  await settle(150);
  assert.ok(calls.slice(before).some(([method]) => method === 'cua.stop'), 'cua.stop was called');
  // A finished CUA session offers one-click review of its recording, then dismissal.
  const review = byText('.kvmflow-card button', '审阅本次录制');
  assert.ok(review, 'review button offered after CUA ends');
  await click(review);
  await settle(200);
  assert.ok(document.querySelector('.kvmflow-rec'), 'one click opens the recording library for this run');
  await click(byText('[role="tab"]', '实时控制'));
  await settle(100);
  const dismiss = byText('.kvmflow-card button', '关闭');
  assert.ok(dismiss, 'finished CUA card can be dismissed');
  await click(dismiss);
  await settle(150);
  assert.ok(calls.slice(before).some(([method]) => method === 'cua.clear'), 'cua.clear was called');
});

test('draft preflight shows blockers without a model call, and a step can be supplemented and continued', async () => {
  draftStates = {}; preflightResult = undefined; cancelResult = undefined; draftHandler = undefined;
  await store.saveRecording({ id: 'rec-draft-ui', status: 'stopped', name: 'Draft fixture', createdAt: 1, steps: [],
    events: [{ seq: 1, at: 1, event: ['text', 'first'] }, { seq: 2, at: 3000, event: ['text', 'second'] }] });
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await settle(120);
  await click(byText('[role="tab"]', '录制库'));
  await settle(150);
  const recItem = byText('.kvmflow-rec-list-item', 'Draft fixture');
  assert.ok(recItem, 'draft fixture listed');
  await click(recItem);
  await settle(150);
  const items = [
    { stepId: 'range-1-1', index: 1, status: 'pending' },
    { stepId: 'range-2-2', index: 2, status: 'pending', reason: 'TARGET_REQUIRED' },
  ];
  preflightResult = { phase: 'review', automatic: false, reason: 'PREFLIGHT', total: 2, elapsedMs: 1200, requests: 0, items };
  const before = calls.length;
  await click(byText('.kvmflow-card button', '智能编排工作流'));
  await settle(150);
  assert.ok(calls.slice(before).some(([method]) => method === 'record.preflight'), 'preflight called');
  assert.ok(!calls.slice(before).some(([method]) => method === 'record.draft'), 'no draft model call before blockers are handled');
  assert.ok(byText('.kvmflow-smart-banner', '预检发现待补证步骤'));
  assert.ok(byText('.kvmflow-draft-item', '缺少点击目标'));
  assert.ok(byText('.kvmflow-draft-meta', '耗时'));
  const inlineFixCards = [...document.querySelectorAll('.kvmflow-rec-step')].filter(card => card.querySelector('.kvmflow-draft-item'));
  assert.equal(inlineFixCards.length, 1, 'fix controls live inside the affected step');
  assert.ok(inlineFixCards[0].querySelector('input[aria-label="点击目标 #2"]'), 'supplement fields are inline with the step');
  assert.ok(byText('.kvmflow-draft-item button', '保存补证并续编'));
  const continueButton = byText('.kvmflow-card button', '继续编排其余步骤');
  assert.ok(continueButton, 'remaining steps can continue with blockers');

  const successSummary = { phase: 'ready', automatic: false, total: 2, steps: 2, checks: 0, parameters: 0, elapsedMs: 2200 };
  draftHandler = (params) => params.retryStepId
    ? { id: 'draft-ui-1', summary: successSummary }
    : { summary: { phase: 'review', automatic: false, reason: 'PREFLIGHT', total: 2, items } };
  const callsBeforeContinue = calls.length;
  await click(continueButton);
  await settle(150);
  const continued = calls.slice(callsBeforeContinue).find(([method]) => method === 'record.draft');
  assert.ok(continued, 'continue calls record.draft');
  assert.equal(continued[1].id, 'rec-draft-ui');
  assert.equal(continued[1].mode, 'smart');
  assert.equal(continued[1].retryStepId, undefined);
  assert.ok(byText('.kvmflow-draft-item', '缺少点击目标'), 'blocker remains after partial continuation');
  assert.ok(byText('.kvmflow-card button', '继续编排其余步骤'), 'continuation stays available');

  const targetInput = document.querySelector('input[aria-label="点击目标 #2"]');
  const contextInput = document.querySelector('input[aria-label="所在窗口 / 行 #2"]');
  assert.ok(targetInput && contextInput, 'target supplement fields rendered');
  const setField = async (el, value) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  };
  await setField(targetInput, '保存按钮');
  await setField(contextInput, '顶部工具栏');
  const supplementButton = byText('.kvmflow-draft-item button', '保存补证并续编');
  assert.ok(supplementButton);
  const supplementCalls = calls.length;
  await click(supplementButton);
  await settle(180);
  const supplement = calls.slice(supplementCalls).find(([method]) => method === 'record.supplement');
  assert.ok(supplement, 'supplement called');
  assert.equal(supplement[1].id, 'rec-draft-ui');
  assert.equal(supplement[1].stepId, 'range-2-2');
  assert.equal(supplement[1].target, '保存按钮');
  assert.equal(supplement[1].context, '顶部工具栏');
  const retryDraft = calls.slice(supplementCalls).find(([method]) => method === 'record.draft');
  assert.ok(retryDraft, 'supplement continues drafting');
  assert.equal(retryDraft[1].retryStepId, 'range-2-2');
  assert.ok(byText('.kvmflow-smart-banner', '工作流草稿已生成'));
  preflightResult = undefined; draftHandler = undefined; draftStates = {};
});

test('recording tab restores persisted draft progress with elapsed time and reasons', async () => {
  draftStates = {
    'rec-draft-ui': {
      phase: 'review', automatic: false, reason: 'PREFLIGHT', total: 2, elapsedMs: 2345, reused: 1, requests: 2,
      items: [{ stepId: 'range-2-2', index: 2, status: 'pending', reason: 'TARGET_REQUIRED' }],
    },
  };
  await click(byText('[role="tab"]', '实时控制'));
  await settle(60);
  await click(byText('[role="tab"]', '录制库'));
  await settle(150);
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await settle(120);
  await click(byText('.kvmflow-rec-list-item', 'Draft fixture'));
  await settle(200);
  assert.ok(byText('.kvmflow-smart-banner', '预检发现待补证步骤'));
  assert.ok(byText('.kvmflow-draft-meta', '耗时'));
  assert.ok(byText('.kvmflow-draft-meta', '2.3 秒'));
  assert.ok(byText('.kvmflow-draft-meta', '复用 1 步'));
  assert.ok(byText('.kvmflow-draft-meta', '模型请求 2 次'));
  assert.ok(byText('.kvmflow-draft-item', '缺少点击目标'));
  draftStates = {};
});

test('drafting can be cancelled while busy and resumed afterwards', async () => {
  preflightResult = {
    phase: 'review', automatic: false, reason: 'PREFLIGHT', total: 2,
    items: [{ stepId: 'range-1-1', index: 1, status: 'pending' }, { stepId: 'range-2-2', index: 2, status: 'pending' }],
  };
  cancelResult = {
    phase: 'review', automatic: false, reason: 'CANCELLED', total: 2, elapsedMs: 1500,
    items: [{ stepId: 'range-1-1', index: 1, status: 'pending', reason: 'CANCELLED' }, { stepId: 'range-2-2', index: 2, status: 'pending' }],
  };
  let releaseDraft;
  const pendingDraft = new Promise(resolve => { releaseDraft = resolve; });
  draftHandler = () => pendingDraft;
  await click(byText('[role="tab"]', '实时控制'));
  await settle(60);
  await click(byText('[role="tab"]', '录制库'));
  await settle(120);
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await settle(120);
  await click(byText('.kvmflow-rec-list-item', 'Draft fixture'));
  await settle(150);
  const start = calls.length;
  await click(byText('.kvmflow-card button', '智能编排工作流'));
  await settle(120);
  assert.ok(calls.slice(start).some(([method]) => method === 'record.draft'));
  const cancel = byText('.kvmflow-card button', '取消编排');
  assert.ok(cancel, 'cancel offered while drafting');
  await click(cancel);
  await settle(120);
  assert.ok(calls.slice(start).some(([method]) => method === 'record.cancelDraft'));
  assert.ok(byText('.kvmflow-smart-banner', '已取消编排'));
  assert.ok(byText('.kvmflow-draft-item', '已取消编排'), 'cancelled step reason shown');
  const cancelledFix = [...document.querySelectorAll('.kvmflow-rec-step')].find(card => card.querySelector('.kvmflow-draft-item'));
  assert.ok(cancelledFix, 'cancelled step keeps its fix card inline');
  assert.ok(byText('.kvmflow-rec-step .kvmflow-draft-item button', '重试此步'), 'cancelled step can be retried inline');
  assert.ok(byText('.kvmflow-card button', '继续编排工作流'), 'continuation entry after cancel');
  await act(async () => {
    releaseDraft({ summary: { phase: 'review', automatic: false, reason: 'PREFLIGHT', items: cancelResult.items } });
  });
  await settle(120);
  assert.ok(byText('.kvmflow-smart-banner', '已取消编排'), 'stays cancelled after the stale response');
  assert.ok(!byText('.kvmflow-notice', '已生成新草稿'));
  draftHandler = () => ({ id: 'draft-ui-2', summary: { phase: 'ready', automatic: false, total: 2, steps: 2, checks: 0, parameters: 0 } });
  const resume = calls.length;
  await click(byText('.kvmflow-card button', '继续编排工作流'));
  await settle(150);
  const resumed = calls.slice(resume).find(([method]) => method === 'record.draft');
  assert.ok(resumed);
  assert.equal(resumed[1].retryStepId, undefined);
  assert.ok(byText('.kvmflow-smart-banner', '工作流草稿已生成'));
  preflightResult = undefined; cancelResult = undefined; draftHandler = undefined; draftStates = {};
});

test('background KVM CUA recordings are labelled distinctly in the list and detail', async () => {
  await store.saveRecording({ id: 'rec-cua-ui', status: 'stopped', name: 'CUA fixture', createdAt: 1, origin: 'kvm-cua', reviewRequired: true, steps: [],
    events: [{ seq: 1, at: 1, event: ['text', 'public'] }, { seq: 2, at: 3000, event: ['text', 'public two'] }] });
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await settle(120);
  await click(byText('[role="tab"]', '实时控制'));
  await settle(60);
  await click(byText('[role="tab"]', '录制库'));
  await settle(120);
  const item = byText('.kvmflow-rec-list-item', 'CUA fixture');
  assert.ok(item, 'CUA recording listed');
  assert.ok(byText('.kvmflow-rec-list-item', 'CUA 录制'), 'CUA origin shown in the list');
  await click(item);
  await settle(150);
  assert.ok(byText('.kvmflow-kv', '后台 KVM CUA 录制'));
  assert.ok(byText('.kvmflow-hint', '后台 KVM CUA 录制包含动作与观察片段'));
});

test('recording library searches, filters, edits legacy marks inline and keeps raw evidence lazy and redacted', async () => {
  draftStates = {}; preflightResult = undefined; cancelResult = undefined; draftHandler = undefined;
  const rawText = 'TOP-SECRET-TYPED-VALUE';
  await store.saveRecording({
    id: 'rec-timeline-fixture-77', status: 'stopped', name: 'Timeline fixture', description: 'Searchable description', createdAt: 1,
    events: [
      { seq: 1, at: 1, event: ['text', rawText] },
      { seq: 2, at: 3000, event: ['text', 'SECOND-SECRET-VALUE'] },
    ],
    steps: [
      { id: 'step-match', name: 'Open menu', description: 'Original mark note', startSeq: 1, endSeq: 1, source: 'human', createdAt: 1 },
      { id: 'step-legacy', name: 'Legacy empty mark', description: 'Still editable', startSeq: 3, endSeq: 2, createdAt: 2 },
    ],
    ai: {
      goal: 'Find the menu', expected: 'Menu visible', status: 'stopped',
      log: [
        { at: 1, kind: 'note', text: 'Plain human log note' },
        { at: 2, kind: 'note', text: '{"secret":true,"payload":"JSON-SECRET-PAYLOAD"}' },
        { at: 3, kind: 'note', text: `Typed ${rawText} into the search box` },
      ],
    },
  });
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await settle(120);
  await click(byText('[role="tab"]', '实时控制'));
  await settle(60);
  await click(byText('[role="tab"]', '录制库'));
  await settle(150);
  const setInput = async (el, value) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await settle(60);
  };
  const search = document.querySelector('.kvmflow-rec-search');
  assert.ok(search, 'recording search exists');
  await setInput(search, 'no-such-recording');
  assert.equal(byText('.kvmflow-rec-list-item', 'Timeline fixture'), undefined, 'search hides non-matching recordings');
  assert.ok(byText('.kvmflow-rec-side', '没有匹配的录制'));
  await setInput(search, 'searchable description');
  const item = byText('.kvmflow-rec-list-item', 'Timeline fixture');
  assert.ok(item, 'search matches description text');
  await click(item);
  await settle(180);
  assert.equal(document.querySelectorAll('.kvmflow-rec-step').length, 2, 'the timeline lists each key step once');
  assert.ok(!document.body.textContent.includes('原始步骤'), 'duplicated raw step list is removed');
  const recHtml = () => document.querySelector('.kvmflow-rec').innerHTML;
  assert.ok(!recHtml().includes('rec-timeline-fixture-77'), 'recording id is not shown');
  assert.ok(!recHtml().includes('range-1-1') && !recHtml().includes('range-2-2'), 'step ids are not shown');
  assert.ok(!recHtml().includes('step-legacy'), 'mark ids are not shown');
  const bodyText = () => document.body.textContent;
  assert.ok(!bodyText().includes(rawText) && !bodyText().includes('SECOND-SECRET-VALUE'), 'typed text is hidden before expanding');
  assert.equal(document.querySelector('.kvmflow-rec-event-row'), null, 'raw evidence is rendered lazily');
  assert.equal(document.querySelector('.kvmflow-rec-log-row'), null, 'the log is rendered lazily');
  const evidenceButton = () => byText('.kvmflow-rec-disclosure', '原始证据');
  const logButton = () => byText('.kvmflow-rec-disclosure', '智能录制日志');
  assert.equal(evidenceButton().getAttribute('aria-expanded'), 'false');
  assert.equal(logButton().getAttribute('aria-expanded'), 'false');
  const stateGlyph = button => button.querySelector('.kvmflow-rec-disclosure-state svg path').getAttribute('d');
  assert.equal(stateGlyph(evidenceButton()), stateGlyph(logButton()), 'collapsed disclosures share the same right-pointing glyph');
  const collapsedEvidenceGlyph = stateGlyph(evidenceButton());
  await click(evidenceButton());
  assert.equal(evidenceButton().getAttribute('aria-expanded'), 'true');
  assert.notEqual(stateGlyph(evidenceButton()), collapsedEvidenceGlyph, 'expanded evidence switches to the down chevron');
  assert.equal(document.querySelectorAll('.kvmflow-rec-event-row').length, 2);
  assert.ok(byText('.kvmflow-rec-event-row', '文本输入（内容已隐藏）'));
  assert.ok(!bodyText().includes(rawText) && !bodyText().includes('SECOND-SECRET-VALUE'), 'expanded raw evidence never echoes typed text');
  assert.ok(!recHtml().includes('SECOND-SECRET-VALUE'));
  assert.ok(![...document.querySelectorAll('[title]')].some(el => /SECRET|"text"/.test(el.getAttribute('title') ?? '')), 'raw JSON is not placed in titles');
  await click(logButton());
  assert.equal(document.querySelectorAll('.kvmflow-rec-log-row').length, 3);
  assert.ok(byText('.kvmflow-rec-log-row', 'Plain human log note'));
  assert.ok(byText('.kvmflow-rec-log-row', '结构化原始内容已隐藏'));
  assert.ok(byText('.kvmflow-rec-log-row', '••••'), 'recorded plaintext is redacted from logs');
  assert.ok(!bodyText().includes(rawText) && !bodyText().includes('SECOND-SECRET-VALUE') && !bodyText().includes('JSON-SECRET-PAYLOAD'));
  const boxes = [...document.querySelectorAll('.kvmflow-rec input[type=checkbox]')];
  assert.equal(boxes.length, 2);
  await click(boxes[0]);
  await click(byText('.kvmflow-rec-filter', '已排除'));
  assert.equal(document.querySelectorAll('.kvmflow-rec-step').length, 1, 'excluded filter shows only unchecked steps');
  assert.ok(byText('.kvmflow-rec-step', 'Open menu'));
  await click(byText('.kvmflow-rec-filter', '全部'));
  assert.equal(document.querySelectorAll('.kvmflow-rec-step').length, 2);
  await click(byText('.kvmflow-rec-filter', '待处理'));
  assert.equal(document.querySelectorAll('.kvmflow-rec-step').length, 0);
  assert.ok(byText('.kvmflow-rec-timeline', '没有待处理的步骤'));
  await click(byText('.kvmflow-rec-filter', '全部'));
  const firstStep = [...document.querySelectorAll('.kvmflow-rec-step')].find(card => card.textContent.includes('Open menu'));
  assert.ok(firstStep);
  await click([...firstStep.querySelectorAll('button')].find(button => button.textContent.trim() === '编辑'));
  await settle(60);
  const markName = document.querySelector('.kvmflow-rec-step input[aria-label="步骤名称"]');
  assert.ok(markName, 'a matched original mark stays editable inside its step');
  await setInput(markName, 'Opened menu');
  await click(byText('.kvmflow-rec-mark-form button', '保存步骤'));
  await settle(150);
  assert.ok(calls.some(([method, params]) => method === 'record.updateStep' && params.recordingId === 'rec-timeline-fixture-77'
    && params.stepId === 'step-match' && params.name === 'Opened menu'), 'matched mark edits keep the original mark id');
  const legacyRow = byText('.kvmflow-rec-legacy-row', 'Legacy empty mark');
  assert.ok(legacyRow, 'an unmatched old mark is still listed and editable');
  await click([...legacyRow.querySelectorAll('button')].find(button => button.textContent.trim() === '编辑'));
  await settle(60);
  const legacyName = document.querySelector('.kvmflow-rec-legacy input[aria-label="步骤名称"]');
  assert.ok(legacyName, 'unmatched old mark exposes its editor');
  await setInput(legacyName, 'Renamed legacy mark');
  await click(byText('.kvmflow-rec-legacy button', '保存步骤'));
  await settle(150);
  assert.ok(calls.some(([method, params]) => method === 'record.updateStep' && params.recordingId === 'rec-timeline-fixture-77'
    && params.stepId === 'step-legacy' && params.name === 'Renamed legacy mark'), 'unmatched mark edits keep the original id');
  assert.ok(!recHtml().includes('step-legacy'), 'mark ids stay out of the rendered copy');
  draftStates = {};
});

test('drafting keeps fixes inline, prefers live state over old local blockers, and opens a generated draft without running it', async () => {
  draftStates = {}; preflightResult = undefined; cancelResult = undefined; draftHandler = undefined;
  await store.saveRecording({
    id: 'rec-live-ui', status: 'stopped', name: 'Live draft fixture', createdAt: 1, steps: [],
    events: [{ seq: 1, at: 1, event: ['text', 'first'] }, { seq: 2, at: 3000, event: ['text', 'second'] }],
  });
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await settle(120);
  await click(byText('[role="tab"]', '实时控制'));
  await settle(60);
  await click(byText('[role="tab"]', '录制库'));
  await settle(150);
  await click(byText('.kvmflow-rec-list-item', 'Live draft fixture'));
  await settle(180);
  preflightResult = {
    phase: 'review', automatic: false, reason: 'PREFLIGHT', total: 2, elapsedMs: 100, requests: 0,
    items: [
      { stepId: 'range-1-1', index: 1, status: 'ready' },
      { stepId: 'range-2-2', index: 2, status: 'pending', reason: 'TARGET_REQUIRED' },
    ],
  };
  const start = calls.length;
  await click(byText('.kvmflow-card button', '智能编排工作流'));
  await settle(180);
  assert.ok(calls.slice(start).some(([method]) => method === 'record.preflight'), 'preflight ran');
  assert.ok(!calls.slice(start).some(([method]) => method === 'record.draft'), 'blocked preflight does not call the model');
  assert.ok(byText('.kvmflow-smart-banner', '预检发现待补证步骤'));
  const fixedSteps = [...document.querySelectorAll('.kvmflow-rec-step')].filter(card => card.querySelector('.kvmflow-draft-item'));
  assert.equal(fixedSteps.length, 1, 'fix controls are attached to their own step only');
  assert.ok(fixedSteps[0].querySelector('input[aria-label="点击目标 #2"]'), 'supplement field belongs to the blocked step');
  await click(byText('.kvmflow-rec-filter', '待处理'));
  assert.equal(document.querySelectorAll('.kvmflow-rec-step').length, 1, 'needs-action filter keeps only unfinished steps');
  assert.ok(byText('.kvmflow-rec-step', '缺少点击目标'));
  await click(byText('.kvmflow-rec-filter', '全部'));
  assert.equal(document.querySelectorAll('.kvmflow-rec-step').length, 2);
  draftStates = {
    'rec-live-ui': { phase: 'ready', automatic: false, workflowId, total: 2, steps: 1, checks: 0, parameters: 0, elapsedMs: 1500, requests: 1 },
  };
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await settle(180);
  assert.ok(byText('.kvmflow-smart-banner', '工作流草稿已生成'), 'the fresh live snapshot wins');
  assert.equal(byText('.kvmflow-smart-banner', '预检发现待补证步骤'), undefined, 'old local preflight blockers are not shown');
  assert.equal(document.querySelectorAll('.kvmflow-draft-item').length, 0, 'stale local fix cards are cleared by live state');
  assert.ok(calls.some(([method]) => method === 'record.draftStatus'), 'terminal state may still read persisted progress');
  const openButton = [...document.querySelectorAll('.kvmflow-card button')].find(button => button.textContent.includes('打开草稿'));
  assert.ok(openButton, 'a generated draft offers an open action');
  const beforeOpen = calls.length;
  await click(openButton);
  await settle(320);
  const activeTab = document.querySelector('[role="tab"][aria-selected="true"]');
  assert.ok(activeTab && activeTab.textContent.includes('工作流'), 'open draft switches to the workflow editor');
  assert.ok(document.querySelector('.kf-editor'), 'the draft is editable');
  assert.ok(!calls.slice(beforeOpen).some(([method]) => ['run.start', 'run.resume', 'flow.run', 'flow.test'].includes(method)), 'opening a draft never runs it');
  draftStates = {}; preflightResult = undefined;
});

test('recording drafting uses live progress without the old local polling', async () => {
  draftStates = {
    'rec-poll-ui': {
      phase: 'planning', automatic: false, total: 2, completed: 1, elapsedMs: 500, requests: 1,
      items: [{ stepId: 'range-1-1', index: 1, status: 'running' }, { stepId: 'range-2-2', index: 2, status: 'pending' }],
    },
  };
  preflightResult = undefined; cancelResult = undefined; draftHandler = undefined;
  await store.saveRecording({
    id: 'rec-poll-ui', status: 'stopped', name: 'Poll fixture', createdAt: 1, steps: [],
    events: [{ seq: 1, at: 1, event: ['text', 'one'] }, { seq: 2, at: 3000, event: ['text', 'two'] }],
  });
  await click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  await settle(120);
  await click(byText('[role="tab"]', '实时控制'));
  await settle(60);
  await click(byText('[role="tab"]', '录制库'));
  await settle(150);
  await click(byText('.kvmflow-rec-list-item', 'Poll fixture'));
  await settle(180);
  assert.ok(byText('.kvmflow-smart-banner', '分析操作意图与条件分支'));
  assert.ok(byText('.kvmflow-smart-banner', '1/2'));
  assert.ok(byText('.kvmflow-card button', '取消编排'), 'cancel is offered while live drafting is active');
  const before = calls.filter(([method]) => method === 'record.draftStatus').length;
  await settle(900);
  await settle(300);
  const after = calls.filter(([method]) => method === 'record.draftStatus').length;
  assert.equal(after, before, 'no local 700ms record.draftStatus polling');
  assert.ok(byText('.kvmflow-smart-banner', '分析操作意图与条件分支'), 'live progress stays visible');
  draftStates = {};
});

test('control ownership locks manual input and restoring permission does not send anything',async()=>{
  activeRun=null; activeRecording=undefined; smartSession=null; cuaSession=null;
  await click(byText('.kvmflow-tabs button','实时控制'));
  const refresh=()=>click(document.querySelector('.kvmflow-head-right button[aria-label="刷新"]'));
  const id=document.querySelector('select[aria-label="选择设备"]').value;
  const input=()=>document.querySelector('.kvmflow-viewer input[placeholder*="ASCII"]');
  const from=calls.length;
  controls={[id]:{source:'run',humanInput:false}};
  await refresh();
  assert.equal(input().disabled,true);
  assert.equal(byText('.kvmflow-viewer button','F2').disabled,true);
  controls={[id]:{source:'run',humanInput:true}};
  await refresh();
  assert.equal(input().disabled,false);
  controls={};
  await refresh();
  assert.ok(!calls.slice(from).some(([method])=>method==='screen.control'));
});

test('no React errors were logged', async () => {
  console.error = originalError;
  const relevant = errors.filter(message => !/act\(|not wrapped in act/.test(message));
  await act(async () => root.unmount());
  assert.deepEqual(relevant, []);
  rmSync(dataDir, { recursive: true, force: true });
});
