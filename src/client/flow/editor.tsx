/**
 * The workflow editor: palette, canvas, inspector and YAML view around one
 * document, with debounced autosave, undo/redo and live run highlighting.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { DRAG_MIME, FlowCanvas } from './canvas';
import { Icon } from './icons';
import { DocumentInspector, NodeInspector } from './inspector';
import { clone, defaultConfig, forwardPort, freshId, portsFor, removeNode, renameNode, runOverlay, visionModelName } from './model';
import type { AvailableModel, FlowDoc, FlowEditorProps, FlowIssue, FlowNodeDoc, FlowView, NodeTypeSpec, Point, RunGraphProps } from './types';

type SaveState = 'saved' | 'dirty' | 'saving' | 'invalid' | 'error';

const PALETTE = [
  { name: ['常用', 'Essentials'], types: ['task', 'vision_classify', 'click', 'text', 'key', 'vision_extract'] },
  { name: ['流程', 'Flow'], types: ['if', 'switch', 'wait_until', 'loop', 'human', 'subflow', 'end'] },
  { name: ['高级', 'Advanced'], types: ['locate', 'scroll', 'move', 'delay', 'image_match', 'screen_change', 'set', 'sequence'] },
];

/** The catalog is the same for every editor instance; fetch it once per page. */
let catalogPromise: Promise<NodeTypeSpec[]> | undefined;
function loadCatalog(rpc: FlowEditorProps['rpc']): Promise<NodeTypeSpec[]> {
  if (catalogPromise === undefined) {
    catalogPromise = rpc('flow.catalog').then((value: any) => value.nodes as NodeTypeSpec[]).catch(error => {
      catalogPromise = undefined;
      throw error;
    });
  }
  return catalogPromise;
}

function useCatalog(rpc: FlowEditorProps['rpc']): Map<string, NodeTypeSpec> | undefined {
  const [catalog, setCatalog] = useState<Map<string, NodeTypeSpec> | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void loadCatalog(rpc).then(nodes => { if (live) setCatalog(new Map(nodes.map(spec => [spec.type, spec]))); }).catch(() => undefined);
    return () => { live = false; };
  }, [rpc]);
  return catalog;
}

function useModels(rpc: FlowEditorProps['rpc']): { models: AvailableModel[]; defaultModel?: { provider: string; model: string } } {
  const [state, setState] = useState<{ models: AvailableModel[]; defaultModel?: { provider: string; model: string } }>({ models: [] });
  useEffect(() => {
    let live = true;
    void rpc('model.list').then((value: any) => {
      if (!live || value === undefined || value === null) return;
      setState({
        models: Array.isArray(value.models) ? value.models : [],
        ...(value.defaultModel ? { defaultModel: value.defaultModel } : {}),
      });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [rpc]);
  return state;
}

function issuesFromError(error: any): FlowIssue[] | undefined {
  const issues = error?.details?.issues;
  return Array.isArray(issues) ? issues : undefined;
}

/** Place a new node to the right of `anchor`, below anything already there. */
function placeAfter(anchor: Point | undefined, positions: Record<string, Point>): Point {
  const base = anchor === undefined ? { x: 0, y: 0 } : { x: anchor.x + 300, y: anchor.y };
  let point = { ...base };
  const taken = Object.values(positions);
  while (taken.some(other => Math.abs(other.x - point.x) < 200 && Math.abs(other.y - point.y) < 110)) point = { x: point.x, y: point.y + 140 };
  return point;
}

export function FlowEditor(props: FlowEditorProps): ReactNode {
  return (
    <ReactFlowProvider>
      <EditorInner {...props} />
    </ReactFlowProvider>
  );
}

function EditorInner(props: FlowEditorProps): ReactNode {
  const { rpc, t, workflowId, notify } = props;
  const catalog = useCatalog(rpc);
  const { models, defaultModel } = useModels(rpc);
  const [doc, setDoc] = useState<FlowDoc | undefined>(undefined);
  const [positions, setPositions] = useState<Record<string, Point>>({});
  const [issues, setIssues] = useState<FlowIssue[]>([]);
  const [yaml, setYaml] = useState('');
  const [yamlDraft, setYamlDraft] = useState<string | undefined>(undefined);
  const [view, setView] = useState<'canvas' | 'yaml'>('canvas');
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [saveError, setSaveError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [fitToken, setFitToken] = useState(0);
  const [paletteFilter, setPaletteFilter] = useState('');
  const [showRunForm, setShowRunForm] = useState(false);
  const [runInputs, setRunInputs] = useState<Record<string, string>>({});
  const [fixed, setFixed] = useState<FlowView['fixed']>();
  const [trial, setTrial] = useState(false);
  const [autoHot, setAutoHot] = useState(true);
  const allowAutoHot = doc && !fixed && !Object.values(doc.inputs).some(spec => spec.type === 'secret') &&
    !Object.values(doc.nodes).some(node => node.type === 'subflow');
  const [expected, setExpected] = useState('');
  const strict = !!fixed || trial;
  const [startNode, setStartNode] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, any>>({});
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const history = useRef<{ past: FlowDoc[]; future: FlowDoc[] }>({ past: [], future: [] });
  const editSeq = useRef(0);
  const savedDoc = useRef<FlowDoc>();
  const writes = useRef<Promise<unknown>>(Promise.resolve());
  const enqueue = useCallback(<T,>(write: () => Promise<T>) => {
    const next = writes.current.then(write);
    writes.current = next.catch(() => undefined);
    return next;
  }, []);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef<{ doc?: FlowDoc; positions: Record<string, Point> }>({ positions: {} });
  const asStrings = (values: Record<string, unknown> | undefined): Record<string, string> =>
    Object.fromEntries(Object.entries(values ?? {}).filter(([, value]) => value !== undefined && value !== null).map(([key, value]) => [key, String(value)]));
  // Remember the previous run's inputs to save typing; kept only in page memory.
  useEffect(() => {
    let live = true;
    setRunInputs(asStrings(props.lastInputs));
    setStartNode(props.runPrefill?.startNode ?? '');
    if (props.runPrefill) return;
    if (props.lastInputs === undefined) {
      void rpc('run.lastInputs', { workflowId }).then((value: any) => {
        if (live && value?.inputs != null) {
          setRunInputs(asStrings(value.inputs));
        }
      }).catch(() => undefined);
    }
    return () => { live = false; };
  }, [workflowId, props.runPrefill?.token, rpc]);
  useEffect(() => {
    if (props.runPrefill === undefined) return;
    setAutoHot(true);
    setTrial(!!props.runPrefill.expected);
    setExpected(props.runPrefill.expected ?? '');
    setRunInputs(asStrings(props.runPrefill.inputs));
    setStartNode(props.runPrefill.startNode ?? '');
    setShowRunForm(true);
  }, [props.runPrefill?.token]);
  latest.current = { doc, positions };

  const applyView = useCallback((value: FlowView, keepSelection = true) => {
    setFixed(value.fixed);
    savedDoc.current = value.document;
    setDoc(value.document);
    setPositions(value.graph.layout.nodes ?? {});
    setIssues(value.issues ?? []);
    setYaml(value.yaml);
    setYamlDraft(undefined);
    if (!keepSelection) setSelected(undefined);
  }, []);

  // Load whenever the workflow changes; edits in flight for the old one are dropped.
  useEffect(() => {
    let live = true;
    setDoc(undefined);
    setAutoHot(true);
    setLoadError('');
    setSaveState('saved');
    setTestResults({});
    history.current = { past: [], future: [] };
    void rpc('flow.get', { id: workflowId }).then((value: FlowView) => {
      if (!live) return;
      applyView(value, false);
      if (props.hotEdit && value.document.nodes[props.hotEdit.nodeId]) {
        setSelected(props.hotEdit.nodeId);
        setInspectorOpen(true);
      }
      if (!props.runPrefill && value.trialExpected !== undefined) {
        setTrial(true);
        setExpected(value.trialExpected);
      }
      setFitToken(token => token + 1);
    }).catch((error: any) => { if (live) setLoadError(error?.message ?? String(error)); });
    return () => {
      live = false;
      editSeq.current++;
      if (saveTimer.current !== undefined) clearTimeout(saveTimer.current);
    };
  }, [workflowId, rpc, applyView]);

  useEffect(() => { props.onDirtyChange?.(saveState === 'dirty' || saveState === 'saving' || saveState === 'invalid'); }, [saveState]);

  const persist = useCallback(async (): Promise<boolean> => {
    const current = latest.current;
    if (current.doc?.id !== workflowId) return false;
    const seq = editSeq.current;
    setSaveState('saving');
    try {
      const layout = { version: 1, nodes: current.positions };
      const value = await enqueue(async (): Promise<FlowView | undefined> => {
        if (current.doc === savedDoc.current) {
          await rpc('flow.layout', { id: workflowId, layout });
          return;
        }
        return rpc('flow.save', { id: workflowId, document: current.doc, layout });
      });
      if (seq !== editSeq.current) return true;
      if (value) {
        savedDoc.current = current.doc;
        setIssues(value.issues ?? []);
        setYaml(value.yaml);
      }
      setSaveState('saved');
      setSaveError('');
      props.onSaved();
      return true;
    } catch (error: any) {
      if (seq !== editSeq.current) return false;
      const structural = issuesFromError(error);
      if (structural !== undefined) {
        setIssues(structural);
        setSaveState('invalid');
        setSaveError(t('有错误，修正后自动保存', 'Fix the errors to save'));
      } else {
        setSaveState('error');
        setSaveError(error?.message ?? String(error));
      }
      return false;
    }
  }, [rpc, workflowId, props.onSaved, t]);

  const scheduleSave = useCallback((delay = 700) => {
    if (saveTimer.current !== undefined) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => { saveTimer.current = undefined; void persist(); }, delay);
  }, [persist]);

  /** Apply one edit: record undo history, update, and autosave. */
  const edit = useCallback((next: FlowDoc, nextPositions?: Record<string, Point>) => {
    const previous = latest.current.doc;
    if (previous !== undefined) {
      history.current.past.push(clone(previous));
      if (history.current.past.length > 60) history.current.past.shift();
      history.current.future = [];
    }
    editSeq.current += 1;
    setDoc(next);
    if (nextPositions !== undefined) setPositions(nextPositions);
    latest.current = { doc: next, positions: nextPositions ?? latest.current.positions };
    setSaveState('dirty');
    scheduleSave();
  }, [scheduleSave]);

  const undo = useCallback((redo = false) => {
    const stack = history.current;
    const from = redo ? stack.future : stack.past;
    const to = redo ? stack.past : stack.future;
    const target = from.pop();
    const current = latest.current.doc;
    if (target === undefined || current === undefined) return;
    to.push(clone(current));
    editSeq.current += 1;
    setDoc(target);
    latest.current = { doc: target, positions: latest.current.positions };
    if (selected !== undefined && !Object.hasOwn(target.nodes, selected)) setSelected(undefined);
    setSaveState('dirty');
    scheduleSave(300);
  }, [scheduleSave, selected]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key.toLowerCase() === 'z') {
        event.preventDefault();
        undo(event.shiftKey);
      } else if (event.key.toLowerCase() === 'y') {
        event.preventDefault();
        undo(true);
      } else if (event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (saveTimer.current !== undefined) clearTimeout(saveTimer.current);
        void persist();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo, persist]);

  const overlay = useMemo(() => runOverlay(props.run, workflowId), [props.run, workflowId]);
  const running = overlay !== undefined && props.run !== undefined && !['succeeded', 'failed', 'aborted'].includes(props.run.status);

  const addNode = useCallback((type: string, point?: Point) => {
    const current = latest.current.doc;
    if (current === undefined || catalog === undefined) return;
    const spec = catalog.get(type);
    const id = freshId(type, current);
    const config = defaultConfig(type, t, props.workflows, workflowId);
    const node: FlowNodeDoc = {
      id,
      type,
      name: spec === undefined ? type : t(spec.label[0], spec.label[1]),
      config,
      next: {},
      retry: { times: 0, delayMs: 0 },
      maxVisits: 100,
      ...(spec?.action ? { verify: ['task', 'click', 'text'].includes(type) ? { mode: 'vision', prompt: '' } : { mode: 'none' } } : {}),
    };
    const nodes = { ...current.nodes, [id]: node };
    // Clicking a palette item while a node is selected continues from it:
    // the selected node's first free forward port now leads to the new node.
    const anchorId = point === undefined ? selected : undefined;
    if (anchorId !== undefined && nodes[anchorId] !== undefined) {
      const anchor = nodes[anchorId];
      const ports = portsFor(catalog.get(anchor.type), anchor.config);
      const free = ports.find(port => port.kind !== 'error' && anchor.next[port.name] === undefined);
      const port = free?.name ?? forwardPort(ports);
      if (port !== undefined) {
        const previousTarget = anchor.next[port];
        const own = forwardPort(portsFor(spec, config));
        if (previousTarget !== undefined && own !== undefined) node.next[own] = previousTarget;
        nodes[anchorId] = { ...anchor, next: { ...anchor.next, [port]: id } };
      }
    }
    const nextDoc = { ...current, nodes, start: current.start === '' ? id : current.start };
    const where = point ?? placeAfter(anchorId === undefined ? undefined : latest.current.positions[anchorId], latest.current.positions);
    edit(nextDoc, { ...latest.current.positions, [id]: where });
    setSelected(id);
    setInspectorOpen(true);
  }, [catalog, edit, props.workflows, selected, t, workflowId]);

  const updateNode = useCallback((id: string, node: FlowNodeDoc) => {
    const current = latest.current.doc;
    if (current === undefined) return;
    edit({ ...current, nodes: { ...current.nodes, [id]: node } });
  }, [edit]);

  const deleteNodes = useCallback((ids: string[]) => {
    let current = latest.current.doc;
    if (current === undefined) return;
    for (const id of ids) current = removeNode(current, id);
    const nextPositions = { ...latest.current.positions };
    for (const id of ids) delete nextPositions[id];
    edit(current, nextPositions);
    if (selected !== undefined && ids.includes(selected)) setSelected(undefined);
  }, [edit, selected]);

  const connect = useCallback((source: string, port: string, target: string | undefined) => {
    const current = latest.current.doc;
    if (current === undefined || current.nodes[source] === undefined) return;
    const next = { ...current.nodes[source].next };
    if (target === undefined) delete next[port];
    else next[port] = target;
    edit({ ...current, nodes: { ...current.nodes, [source]: { ...current.nodes[source], next } } });
  }, [edit]);

  const autoLayout = useCallback(async () => {
    const current = latest.current.doc;
    if (current === undefined) return;
    const seq = editSeq.current;
    try {
      const checked = await rpc('flow.check', { document: current, id: workflowId });
      if (current !== latest.current.doc || seq !== editSeq.current) return;
      if (checked.graph === undefined) {
        notify(t('先修正错误再自动排版。', 'Fix the errors before auto layout.'), 'warn');
        return;
      }
      const points = checked.graph.layout?.nodes;
      if (!Object.keys(current.nodes).every(id => Number.isFinite(points?.[id]?.x) && Number.isFinite(points?.[id]?.y))) {
        notify(t('排版结果缺少节点坐标，已保留原布局。', 'Layout returned incomplete node positions. Keeping the saved layout.'), 'warn');
        return;
      }
      editSeq.current++;
      setPositions(points);
      latest.current = { doc: current, positions: points };
      setSaveState('dirty');
      scheduleSave(200);
      setFitToken(token => token + 1);
    } catch (error: any) {
      notify(error?.message ?? String(error), 'err');
    }
  }, [notify, rpc, scheduleSave, t, workflowId]);

  const applyYaml = useCallback(async () => {
    if (yamlDraft === undefined) return;
    setSaveState('saving');
    try {
      clearTimeout(saveTimer.current);
      const revision = ++editSeq.current;
      const value: FlowView = await enqueue(() => rpc('flow.save', { id: workflowId, yaml: yamlDraft }));
      if (editSeq.current !== revision) return;
      history.current.past.push(clone(latest.current.doc as FlowDoc));
      applyView(value);
      setSaveState('saved');
      setSaveError('');
      props.onSaved();
      notify(t('已从 YAML 更新工作流。', 'Workflow updated from YAML.'), 'ok');
    } catch (error: any) {
      const structural = issuesFromError(error);
      if (structural !== undefined) setIssues(structural);
      setSaveState('invalid');
      setSaveError(error?.message ?? String(error));
    }
  }, [applyView, notify, props.onSaved, rpc, t, workflowId, yamlDraft]);

  const testNode = useCallback(async (nodeId: string) => {
    if (saveState !== 'saved') {
      if (saveTimer.current !== undefined) clearTimeout(saveTimer.current);
      if (!(await persist())) return;
    }
    setTesting(true);
    try {
      const value = await rpc('flow.testNode', { id: workflowId, nodeId, deviceId: props.deviceId });
      setTestResults(results => ({ ...results, [nodeId]: value }));
    } catch (error: any) {
      setTestResults(results => ({ ...results, [nodeId]: { error: error?.message ?? String(error) } }));
    } finally {
      setTesting(false);
    }
  }, [persist, props.deviceId, rpc, saveState, workflowId]);

  const exportYaml = useCallback(async () => {
    const current = latest.current.doc;
    if (current === undefined) return;
    let content = yamlDraft ?? yaml;
    if (yamlDraft === undefined && saveState !== 'saved') {
      if (saveTimer.current !== undefined) clearTimeout(saveTimer.current);
      const ok = await persist();
      if (ok) {
        try {
          const fresh: FlowView = await rpc('flow.get', { id: workflowId });
          content = fresh.yaml;
        } catch {
          // Keep the last known YAML if refetch fails.
        }
      }
    }
    const safeName = (current.name || current.id || 'workflow').replace(/[\\/:*?"<>|]/g, '_').trim() || 'workflow';
    const suggestedName = safeName.endsWith('.yaml') || safeName.endsWith('.yml') ? safeName : `${safeName}.yaml`;
    const picker = (window as any).showSaveFilePicker;
    if (typeof picker === 'function') {
      try {
        const handle = await picker({
          suggestedName,
          types: [{ description: t('KVMFlow YAML 工作流', 'KVMFlow YAML workflow'), accept: { 'text/yaml': ['.yaml', '.yml'] } }],
        });
        const writable = await handle.createWritable();
        await writable.write(content);
        await writable.close();
        notify(t(`已导出到 ${handle.name ?? suggestedName}`, `Exported to ${handle.name ?? suggestedName}`), 'ok');
        return;
      } catch (error: any) {
        if (error?.name === 'AbortError') return;
        // Fall through to standard browser download if the picker fails.
      }
    }
    const blob = new Blob([content], { type: 'text/yaml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = suggestedName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify(t(`已导出 ${suggestedName}`, `Exported ${suggestedName}`), 'ok');
  }, [notify, persist, rpc, saveState, t, workflowId, yaml, yamlDraft]);

  const startRun = useCallback(async () => {
    const current = latest.current.doc;
    if (!current || props.runDisabledReason) return;
    const inputs: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(current.inputs ?? {})) {
      const raw = runInputs[name] ?? (spec.default == null ? '' : String(spec.default));
      if (!raw.trim()) {
        if (spec.required) return;
        continue;
      }
      inputs[name] = spec.type === 'number' ? Number(raw) : spec.type === 'boolean' ? raw === 'true' : raw;
    }
    const start = !strict && startNode !== '' && current.nodes[startNode] !== undefined ? startNode : undefined;
    if (saveState !== 'saved') {
      clearTimeout(saveTimer.current);
      if (!(await persist())) return;
    }
    if (trial && !fixed && !expected.trim()) return;
    const options = strict ? { strictReplay: true, expected: fixed?.expected ?? expected.trim() } : start ? { startNode: start } : undefined;
    if (await props.onRun(inputs, autoHot && allowAutoHot ? { ...options, autoHot: true } : options) === false) return;
    setAutoHot(true);
    setShowRunForm(false);
    // Secrets do not linger in the form after use.
    setRunInputs(values => Object.fromEntries(Object.entries(values).filter(([name]) => current.inputs[name]?.type !== 'secret')));
  }, [persist, props.onRun, props.runDisabledReason, runInputs, saveState, startNode, strict, trial, fixed, expected, autoHot, allowAutoHot]);

  if (loadError !== '') return <div className="kf-empty">{loadError}</div>;
  if (doc === undefined || catalog === undefined) return <div className="kf-empty">{t('正在加载工作流…', 'Loading workflow…')}</div>;

  const errorCount = issues.filter(issue => issue.severity === 'error').length;
  const warningCount = issues.length - errorCount;
  const selectedNode = selected === undefined ? undefined : doc.nodes[selected];
  const filter = paletteFilter.trim().toLowerCase();
  const palette = PALETTE.map(({ name, types }, group) => ({
    name, group,
    items: (filter && group === 2 ? [...types, 'shortcut', 'vision_check'] : types)
      .map(type => catalog.get(type)).filter((spec): spec is NodeTypeSpec => !!spec)
      .filter(spec => !filter || `${spec.type} ${spec.label.join(' ')}`.toLowerCase().includes(filter)),
  })).filter(group => group.items.length > 0);
  const stateLabel: Record<SaveState, string> = {
    saved: t('已保存', 'Saved'),
    dirty: t('未保存', 'Unsaved'),
    saving: t('保存中…', 'Saving…'),
    invalid: t('有错误，未保存', 'Not saved: errors'),
    error: t('保存失败', 'Save failed'),
  };
  // Group start-node choices by their "[n]" stage prefix so long workflows stay navigable.
  const startGroups: Array<{ title: string; items: Array<[string, FlowNodeDoc]> }> = [];
  for (const [id, node] of Object.entries(doc.nodes)) {
    const match = /^\[([^\]]+)\]/.exec(node.name ?? '');
    const title = match === null ? t('其他', 'Other') : `[${match[1]}]`;
    let group = startGroups.find(entry => entry.title === title);
    if (group === undefined) {
      group = { title, items: [] };
      startGroups.push(group);
    }
    group.items.push([id, node]);
  }
  const runValue = (name: string, spec: FlowDoc['inputs'][string]): string => runInputs[name] ?? (spec.default === undefined ? '' : String(spec.default));
  const runModel = visionModelName(models, doc.visionModel ?? props.settingsModel ?? defaultModel);
  const repairModel = props.repairModel === 'dsh' ? visionModelName(models,defaultModel) ?? 'DSH'
    : visionModelName(models,props.repairModel) ?? runModel ?? 'DSH';
  const missingInputs = Object.entries(doc.inputs)
    .filter(([name, spec]) => spec.required && String(runValue(name, spec)).trim() === '')
    .map(([name]) => name);

  return (
    <div className={`kf-editor${props.compact ? ' kf-compact' : ''}${inspectorOpen ? '' : ' kf-no-inspector'}`}>
      <div className="kf-toolbar">
        <div className="kf-toolbar-title">
          {props.leading === undefined ? null : props.leading}
          <span className="kf-doc-name" title={doc.id}>{doc.name}</span>
          <span className={`kf-save kf-save-${saveState}`} title={saveError || undefined}>{fixed ? t('固定版本 · 只读', 'Fixed · read only') : stateLabel[saveState]}</span>
          {errorCount > 0 ? <span className="kf-chip err">{t(`${errorCount} 个错误`, `${errorCount} error${errorCount > 1 ? 's' : ''}`)}</span> : null}
          {warningCount > 0 ? <span className="kf-chip warn">{t(`${warningCount} 个提醒`, `${warningCount} warning${warningCount > 1 ? 's' : ''}`)}</span> : null}
          {running ? <span className="kf-chip run">{t('执行中', 'Running')} · {props.run?.phase}{props.run?.observation?.pendingSince ? ' · ' + t('等待视觉模型', 'Waiting for vision') + ' ' + Math.max(0, Math.floor((Date.now() - props.run.observation.pendingSince) / 1000)) + 's' : ''}</span> : null}
        </div>
        <div className="kf-toolbar-actions">
          <div className="kf-seg" role="tablist" aria-label={t('视图', 'View')}>
            <button type="button" role="tab" aria-selected={view === 'canvas'} className={view === 'canvas' ? 'on' : ''} onClick={() => setView('canvas')}>{t('画布', 'Canvas')}</button>
            <button type="button" role="tab" aria-selected={view === 'yaml'} className={view === 'yaml' ? 'on' : ''} onClick={() => { setView('yaml'); setYamlDraft(undefined); }}>YAML</button>
          </div>
          {fixed ? <button type="button" className="kf-btn" onClick={props.onFork}>{t('复制为草稿', 'Copy to draft')}</button> : <>
          <button type="button" className="kf-btn kf-btn-icon" onClick={() => undo(false)} disabled={history.current.past.length === 0} title={t('撤销（⌘Z）', 'Undo (⌘Z)')} aria-label={t('撤销', 'Undo')}><Icon name="undo" /></button>
          <button type="button" className="kf-btn kf-btn-icon" onClick={() => undo(true)} disabled={history.current.future.length === 0} title={t('重做（⇧⌘Z）', 'Redo (⇧⌘Z)')} aria-label={t('重做', 'Redo')}><Icon name="redo" /></button>
          {view === 'canvas' ? <button type="button" className="kf-btn" onClick={() => { void autoLayout(); }} title={t('按层级自动整理节点位置', 'Arrange nodes automatically')}><Icon name="tune" />{t('自动排版', 'Auto layout')}</button> : null}
          <button type="button" className="kf-btn" onClick={() => { void exportYaml(); }} title={t('导出为本地 YAML 文件', 'Export workflow as a local YAML file')}><Icon name="upload" />{t('导出', 'Export')}</button>
          <button type="button" className="kf-btn" onClick={() => props.onAskAi(doc)}><Icon name="sparkles" />{t('AI 编辑', 'Edit with AI')}</button>
          </>}
          {props.hotEdit ? <button type="button" className="kf-btn kf-btn-primary"
            disabled={yamlDraft !== undefined || saveState === 'saving' || errorCount > 0}
            onClick={async () => {
              if (saveTimer.current !== undefined) clearTimeout(saveTimer.current);
              const seq = editSeq.current;
              if (saveState !== 'saved' && !await persist()) return;
              if (seq === editSeq.current) props.hotEdit?.back();
            }}>{t('保存并返回暂停点', 'Save and return to pause')}</button> :
          <button type="button" className="kf-btn kf-btn-primary" onClick={() => setShowRunForm(true)} disabled={props.runDisabledReason !== undefined || errorCount > 0} title={props.runDisabledReason ?? (errorCount > 0 ? t('先修正错误', 'Fix the errors first') : undefined)}>
            <Icon name="play" />{t('执行', 'Run')}
          </button>}
          {fixed ? null : <button type="button" className="kf-btn kf-btn-icon" aria-pressed={inspectorOpen} onClick={() => setInspectorOpen(open => !open)} title={t('显示/隐藏属性面板', 'Toggle the inspector')} aria-label={t('属性面板', 'Inspector')}><Icon name="panel" /></button>}
        </div>
      </div>

      {showRunForm ? (
        <div className="kf-run-form">
          <div className="kf-run-form-title">{t('运行设置', 'Run settings')}</div>
          <div className="kf-hint">{t('视觉模型', 'Vision model')} · {runModel ?? t('DSH 默认模型', 'DSH default model')}</div>
          {fixed ? <div className="kf-hint">{t('固定路线 · 最终核验', 'Fixed route · final check')} · {fixed.expected}</div> :
            <label className="kf-hint"><input type="checkbox" checked={trial} onChange={event => { setTrial(event.target.checked); setStartNode(''); }} /> {t('严格试跑 · 从起点执行，固定路线并核验最终画面', 'Strict trial · run the approved route from the start and verify the final screen')}</label>}
          {allowAutoHot ? <label className="kf-hint">
            <input type="checkbox" checked={autoHot} onChange={event => setAutoHot(event.target.checked)} />
            {t('本次允许 AI 热修复并继续', 'Allow AI hot repair and continuation for this run')}
            {autoHot && <span> · {repairModel}</span>}
          </label> : null}
          {allowAutoHot && autoHot ? <span className="kf-hint">{t('遇阻时，视觉模型会查看当前画面，可纠正定位、核验导航结果，按需最大化当前窗口或展开导航。应用后转为调试，其他新路线需确认。', 'When blocked, the vision model sees the current screen and may refine targeting or navigation checks, maximize the active window or expand navigation. Applying switches to debug. Other routes require approval.')}</span> : null}
          {trial && !fixed ? <input className="kf-input" aria-label={t('最终画面条件', 'Final screen condition')} placeholder={t('最终画面必须满足什么？可用 {{inputs.name}} 引用非敏感输入', 'Required final screen state. Use {{inputs.name}} for non-secret inputs.')} value={expected} onChange={event => setExpected(event.target.value)} /> : null}
          {strict ? <span className="kf-hint">{t('会实际操作设备并在结束时另行截图核验。', 'Controls the device and checks a fresh screenshot at the end.')}</span> : null}
          <div className="kf-run-form-grid">
            <label className="kf-field">
              <span className="kf-field-label">{t('起始节点', 'Start node')}</span>
              <select className="kf-input kf-select" disabled={strict} value={strict ? '' : startNode} onChange={event => setStartNode(event.target.value)}>
                <option value="">{t('默认起点', 'Default start')} · {doc.start}</option>
                {startGroups.map(group => (
                  <optgroup key={group.title} label={group.title}>
                    {group.items.map(([id, node]) => (
                      <option key={id} value={id}>{node.name || id} · {id}</option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
            {Object.entries(doc.inputs).map(([name, spec]) => (
              <label key={name} className="kf-field">
                <span className="kf-field-label">{name}{spec.required ? ' *' : ''}{spec.description ? ` — ${spec.description}` : ''}</span>
                {spec.type === 'boolean' ? (
                  <select className="kf-input kf-select" value={runValue(name, spec)} onChange={event => setRunInputs(values => ({ ...values, [name]: event.target.value }))}>
                    <option value="">{t('请选择', 'Choose a value')}</option>
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                ) : (
                  <input
                    className={`kf-input${spec.required && runValue(name, spec).trim() === '' ? ' kf-missing' : ''}`}
                    type={spec.type === 'secret' ? 'password' : spec.type === 'number' ? 'number' : 'text'}
                    autoComplete={spec.type === 'secret' ? 'new-password' : 'off'}
                    value={runValue(name, spec)}
                    onChange={event => setRunInputs(values => ({ ...values, [name]: event.target.value }))}
                  />
                )}
              </label>
            ))}
          </div>
          <div className="kf-run-form-actions">
            <span className="kf-hint">{missingInputs.length > 0 ? t(`请填写必填输入：${missingInputs.join('、')}`, `Fill required inputs: ${missingInputs.join(', ')}`) : t('密码类输入只在本次执行的内存中使用，不写入日志和磁盘。', 'Secret inputs live only in this run\'s memory; they are never logged or stored.')}</span>
            <button type="button" className="kf-btn" onClick={() => setShowRunForm(false)}>{t('取消', 'Cancel')}</button>
            <button type="button" className="kf-btn kf-btn-primary" disabled={missingInputs.length > 0 || !!props.runDisabledReason || errorCount > 0 || (trial && !fixed && !expected.trim()) || yamlDraft !== undefined} onClick={() => { void startRun(); }}>▶ {t('开始执行', 'Start run')}</button>
          </div>
        </div>
      ) : null}

      {view === 'yaml' ? (
        <div className="kf-yaml">
          <textarea
            className="kf-input kf-textarea kf-mono kf-yaml-text"
            spellCheck={false}
            readOnly={!!fixed}
            value={yamlDraft ?? yaml}
            onChange={event => setYamlDraft(event.target.value)}
            aria-label="YAML"
          />
          {fixed ? null : <div className="kf-yaml-actions">
            <span className="kf-hint">{yamlDraft === undefined ? t('画布上的修改会同步到这里。', 'Canvas edits appear here after saving.') : t('应用后会校验并刷新画布。', 'Applying validates the YAML and refreshes the canvas.')}</span>
            <button type="button" className="kf-btn" disabled={yamlDraft === undefined} onClick={() => setYamlDraft(undefined)}>{t('放弃修改', 'Discard')}</button>
            <button type="button" className="kf-btn kf-btn-primary" disabled={yamlDraft === undefined} onClick={() => { void applyYaml(); }}>{t('应用 YAML', 'Apply YAML')}</button>
          </div>}
          {saveState === 'invalid' && saveError !== '' ? <div className="kf-banner err">{saveError}</div> : null}
        </div>
      ) : fixed ? (
        <div className="kf-stage" style={{ height: 'var(--kf-h)' }}>
          <FlowCanvas readOnly doc={doc} positions={positions} catalog={catalog} issues={issues} overlay={overlay} t={t} fitToken={fitToken} />
        </div>
      ) : (
        <div className="kf-workspace">
          <aside className="kf-palette" aria-label={t('节点', 'Nodes')}>
            <div className="kf-palette-search-wrap"><Icon name="search" size={13} /><input className="kf-input kf-palette-search" placeholder={t('搜索节点…', 'Search nodes…')} value={paletteFilter} onChange={event => setPaletteFilter(event.target.value)} /></div>
            <div className="kf-palette-hint">{selected === undefined ? t('拖到画布，或点击添加', 'Drag onto the canvas or click to add') : t('点击：接在选中节点之后', 'Click: continue after the selected node')}</div>
            {palette.map(group => (
              <details key={group.group} className="kf-section" open={group.group !== 2 || !!filter}>
                <summary><Icon name="right" size={12} className="kf-section-caret" /><span className="kf-section-title">{t(group.name[0], group.name[1])}</span></summary>
                <div className="kf-palette-group">
                {group.items.map(spec => (
                  <button
                    key={spec.type}
                    type="button"
                    className={`kf-palette-item kf-cat-${spec.category}`}
                    draggable
                    onDragStart={event => { event.dataTransfer.setData(DRAG_MIME, spec.type); event.dataTransfer.effectAllowed = 'copy'; }}
                    onClick={() => addNode(spec.type)}
                    title={t(spec.description[0], spec.description[1])}
                  >
                    <span className="kf-palette-name">{spec.type === 'key' ? t('按键 / 快捷键', 'Key / shortcut') : t(spec.label[0], spec.label[1])}</span>
                    <span className="kf-palette-type">{spec.type}</span>
                  </button>
                ))}
                </div>
              </details>
            ))}
          </aside>
          <div className="kf-stage">
            {Object.keys(doc.nodes).length === 0 ? (
              <div className="kf-stage-empty">{t('从左侧添加任务步骤，或用状态判断选择分支。', 'Add a task step or branch on the current screen.')}</div>
            ) : null}
            <FlowCanvas
              doc={doc}
              positions={positions}
              catalog={catalog}
              issues={issues}
              {...(overlay === undefined ? {} : { overlay })}
              {...(selected === undefined ? {} : { selectedId: selected })}
              t={t}
              fitToken={fitToken}
              onSelect={id => { setSelected(id); if (id !== undefined) setInspectorOpen(true); }}
              onConnect={(source, port, target) => connect(source, port, target)}
              onDisconnect={(source, port) => connect(source, port, undefined)}
              onDeleteNodes={deleteNodes}
              onMove={moves => {
                editSeq.current++;
                const next = { ...latest.current.positions, ...moves };
                setPositions(next);
                latest.current = { doc: latest.current.doc, positions: next };
                setSaveState(state => (state === 'saved' ? 'dirty' : state));
                scheduleSave(900);
              }}
              onDropType={(type, point) => addNode(type, point)}
            />
          </div>
          <aside className="kf-inspector" aria-label={t('属性', 'Inspector')} aria-hidden={!inspectorOpen}>
              {selectedNode !== undefined && selected !== undefined ? (
                <NodeInspector
                  doc={doc}
                  nodeId={selected}
                  {...(catalog.get(selectedNode.type) === undefined ? {} : { spec: catalog.get(selectedNode.type) })}
                  issues={issues.filter(issue => issue.nodeId === selected)}
                  t={t}
                  workflows={props.workflows.filter(entry => entry.id !== workflowId)}
                  onChange={node => updateNode(selected, node)}
                  onRename={to => {
                    const current = latest.current.doc as FlowDoc;
                    const nextPositions = { ...latest.current.positions };
                    if (nextPositions[selected] !== undefined) {
                      nextPositions[to] = nextPositions[selected];
                      delete nextPositions[selected];
                    }
                    edit(renameNode(current, selected, to), nextPositions);
                    setSelected(to);
                  }}
                  onDelete={() => deleteNodes([selected])}
                  onSetStart={() => edit({ ...(latest.current.doc as FlowDoc), start: selected })}
                  onRunFrom={() => { setTrial(false); setStartNode(selected); setShowRunForm(true); }}
                  {...(props.runDisabledReason === undefined ? {} : { runFromDisabledReason: props.runDisabledReason })}
                  onConnect={(port, target) => connect(selected, port, target)}
                  testing={testing}
                  {...(testResults[selected] === undefined ? {} : { testResult: testResults[selected] })}
                  onTest={() => { void testNode(selected); }}
                  {...(props.deviceId === '' ? { testDisabledReason: t('先选择 KVM 设备', 'Select a KVM device first') } : running ? { testDisabledReason: t('执行中不能试运行', 'Not while a run is active') } : {})}
                  renderThumb={props.renderThumb}
                />
              ) : (
                <DocumentInspector
                  doc={doc}
                  issues={issues}
                  models={models} settingsModel={props.settingsModel}
                  {...(defaultModel === undefined ? {} : { defaultModel })}
                  t={t}
                  onChange={edit}
                  onSelectNode={id => setSelected(id)}
                />
              )}
          </aside>
        </div>
      )}
    </div>
  );
}

/** Read-only graph of a run, with the walked path highlighted. */
export function RunGraph(props: RunGraphProps): ReactNode {
  return (
    <ReactFlowProvider>
      <RunGraphInner {...props} />
    </ReactFlowProvider>
  );
}

function RunGraphInner(props: RunGraphProps): ReactNode {
  const { rpc, t, workflowId, run } = props;
  const catalog = useCatalog(rpc);
  const [loaded, setView] = useState<Pick<FlowView, 'document' | 'graph'>>();
  const [error, setError] = useState('');
  const view = props.preview?.view ?? loaded;
  const runId = props.preview ? undefined : run.id;
  const revision = run.hotChanges?.length ?? 0;
  // Fetch once per execution revision. Never show a mutable draft from a
  // previous run or project a live trace onto an unapproved preview.
  useEffect(() => {
    if (!runId) return;
    let live = true;
    setError('');
    void rpc('flow.get', { id: workflowId, runId }).then((value: FlowView) => {
      if (live) setView(value);
    }).catch((failure: any) => { if (live) setError(failure?.message ?? String(failure)); });
    return () => { live = false; };
  }, [rpc, workflowId, runId, revision]);
  const overlay = useMemo(() => props.preview
    ? { visits: {}, status: {}, taken: new Set<string>(), changedNodes: new Set(props.preview.changedNodes) }
    : runOverlay(run, workflowId), [run, workflowId, props.preview]);
  if (error !== '') return <div className="kf-empty">{t('无法加载工作流图：', 'Cannot load the workflow graph: ')}{error}</div>;
  if (view === undefined || catalog === undefined) return <div className="kf-empty">{t('正在加载流程图…', 'Loading the graph…')}</div>;
  return (
    <div className="kf-run-graph" style={{ height: props.height ?? 360 }}>
      <FlowCanvas
        doc={view.document}
        positions={view.graph.layout.nodes}
        catalog={catalog}
        issues={[]}
        {...(overlay === undefined ? {} : { overlay })}
        {...(props.selectedNodeId === undefined ? {} : { selectedId: props.selectedNodeId })}
        readOnly
        followable={!props.preview}
        t={t}
        onSelect={id => props.onSelectNode?.(id)}
      />
    </div>
  );
}
