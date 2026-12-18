/**
 * The workflow editor: one document shared by the step view, canvas, YAML
 * view, inspector and run form, with debounced autosave and undo/redo.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { FlowCanvas } from './canvas';
import { useCatalog, useModels } from './hooks';
import { DocumentInspector, NodeInspector } from './inspector';
import { defaultConfig, forwardPort, freshId, portsFor, removeNode, renameNode, runOverlay, visionModelName } from './model';
import { Palette } from './palette';
import { RunForm } from './run-form';
import { StepView } from './steps';
import { EditorToolbar } from './toolbar';
import { useFlowDocument } from './use-flow-document';
import { useRunForm } from './use-run-form';
import { YamlPane } from './yaml-pane';
import type { FlowDoc, FlowEditorProps, FlowNodeDoc, FlowView, Point, RunMode } from './types';

export { RunGraph } from './run-graph';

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
  const [view, setView] = useState<'steps' | 'canvas'>('steps');
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [yamlMessage, setYamlMessage] = useState('');
  const [fitToken, setFitToken] = useState(0);
  const [paletteFilter, setPaletteFilter] = useState('');
  const [adding, setAdding] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, any>>({});
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const setExpectedRef = useRef<(value: string) => void>(() => undefined);

  const onLoaded = useCallback((value: FlowView) => {
    if (props.hotEdit && value.document.nodes[props.hotEdit.nodeId]) {
      setSelected(props.hotEdit.nodeId);
      setInspectorOpen(true);
    }
    if (props.runPrefill === undefined && value.trialExpected !== undefined) setExpectedRef.current(value.trialExpected);
    setFitToken(token => token + 1);
  }, [props.hotEdit, props.runPrefill]);

  const flow = useFlowDocument({
    rpc, t, workflowId, notify,
    onSaved: props.onSaved,
    onDirtyChange: props.onDirtyChange,
    onLoaded,
    onAutoLayout: () => setView('canvas'),
  });
  const { doc, positions, issues, yaml, yamlDraft, setYamlDraft, yamlOpen, setYamlOpen, saveState, saveError, loadError, fixed, yamlDirty, latest, editSeq, canUndo, canRedo, edit, moveNodes, undo, flush, applyYaml, discardYaml, openYaml, autoLayout, exportYaml } = flow;
  const allowAutoHot = doc !== undefined && fixed === undefined
    && !Object.values(doc.inputs ?? {}).some(spec => spec.type === 'secret')
    && !Object.values(doc.nodes).some(node => node.type === 'subflow');
  const run = useRunForm({
    doc, fixed, allowAutoHot, rpc, t, workflowId,
    runPrefill: props.runPrefill,
    flush, saveState,
    getDoc: () => latest.current.doc,
    onRun: props.onRun,
    runDisabledReason: props.runDisabledReason,
    yamlDirty,
  });
  setExpectedRef.current = run.setExpected;

  // UI state belongs to the selected workflow as well.
  useEffect(() => {
    setSelected(undefined);
    setYamlMessage('');
    setView('steps');
    setTestResults({});
  }, [workflowId]);

  useEffect(() => {
    if (doc !== undefined && selected !== undefined && doc.nodes[selected] === undefined) setSelected(undefined);
  }, [doc, selected]);

  const overlay = useMemo(() => runOverlay(props.run, workflowId), [props.run, workflowId]);
  const running = overlay !== undefined && props.run !== undefined && !['succeeded', 'failed', 'aborted'].includes(props.run.status);

  const addNode = useCallback((type: string, point?: Point) => {
    setAdding(false);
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
  }, [catalog, edit, latest, props.workflows, selected, t, workflowId]);

  const updateNode = useCallback((id: string, node: FlowNodeDoc) => {
    const current = latest.current.doc;
    if (current === undefined) return;
    edit({ ...current, nodes: { ...current.nodes, [id]: node } });
  }, [edit, latest]);

  const deleteNodes = useCallback((ids: string[]) => {
    let current = latest.current.doc;
    if (current === undefined) return;
    for (const id of ids) current = removeNode(current, id);
    const nextPositions = { ...latest.current.positions };
    for (const id of ids) delete nextPositions[id];
    edit(current, nextPositions);
    if (selected !== undefined && ids.includes(selected)) setSelected(undefined);
  }, [edit, latest, selected]);

  const connect = useCallback((source: string, port: string, target: string | undefined) => {
    const current = latest.current.doc;
    if (current === undefined || current.nodes[source] === undefined) return;
    const next = { ...current.nodes[source].next };
    if (target === undefined) delete next[port];
    else next[port] = target;
    edit({ ...current, nodes: { ...current.nodes, [source]: { ...current.nodes[source], next } } });
  }, [edit, latest]);

  const viewSwitch = useCallback((next: 'steps' | 'canvas') => {
    if (yamlDirty) {
      setYamlMessage(t('请先应用或放弃 YAML 修改。', 'Apply or discard the YAML changes first.'));
      return;
    }
    setYamlMessage('');
    setYamlOpen(false);
    setYamlDraft(draft => (draft !== undefined && draft === yaml ? undefined : draft));
    setView(next);
  }, [setYamlDraft, setYamlOpen, t, yaml, yamlDirty]);

  const askAi = useCallback(async () => {
    if (fixed !== undefined) return;
    if (yamlDirty) {
      notify(t('请先应用或放弃 YAML 修改。', 'Apply or discard the YAML changes first.'), 'warn');
      return;
    }
    const ok = await flush();
    if (!ok) {
      notify(t('先修正保存问题，再交给 AI 编辑。', 'Fix the save problem before asking AI to edit.'), 'warn');
      return;
    }
    const current = latest.current.doc;
    if (current !== undefined) props.onAskAi(current);
  }, [fixed, flush, latest, notify, props.onAskAi, t, yamlDirty]);

  const testNode = useCallback(async (nodeId: string) => {
    if (props.runDisabledReason || !props.deviceId || testing || running || yamlDirty) return;
    if (saveState !== 'saved') {
      if (!(await flush())) return;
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
  }, [flush, props.deviceId, props.runDisabledReason, rpc, saveState, workflowId, testing, running, yamlDirty]);

  const saveAndReturn = useCallback(async () => {
    const seq = editSeq.current;
    if (saveState !== 'saved' && !(await flush())) return;
    if (seq === editSeq.current) props.hotEdit?.back();
  }, [editSeq, flush, props.hotEdit, saveState]);

  if (loadError !== '') return <div className="kf-empty">{loadError}</div>;
  if (doc === undefined || catalog === undefined) return <div className="kf-empty">{t('正在加载工作流…', 'Loading workflow…')}</div>;

  const errorCount = issues.filter(issue => issue.severity === 'error').length;
  const warningCount = issues.length - errorCount;
  const selectedNode = selected === undefined ? undefined : doc.nodes[selected];
  const runModel = visionModelName(models, doc.visionModel ?? props.settingsModel ?? defaultModel);
  const repairModel = props.repairModel === 'dsh' ? visionModelName(models, defaultModel) ?? 'DSH'
    : visionModelName(models, props.repairModel) ?? runModel ?? 'DSH';
  const effectiveMode: RunMode = fixed !== undefined ? 'strict' : run.mode;

  return (
    <div className={`kf-editor${props.compact ? ' kf-compact' : ''}${inspectorOpen ? '' : ' kf-no-inspector'}`}>
      <EditorToolbar
        leading={props.leading}
        doc={doc}
        t={t}
        fixed={fixed}
        saveState={saveState}
        saveError={saveError}
        errorCount={errorCount}
        warningCount={warningCount}
        running={running}
        run={props.run}
        view={view}
        onView={viewSwitch}
        hotEdit={props.hotEdit}
        canUndo={!fixed && !yamlDirty && canUndo}
        canRedo={!fixed && !yamlDirty && canRedo}
        onUndo={() => undo(false)}
        onRedo={() => undo(true)}
        onAutoLayout={() => { void autoLayout(); }}
        onExport={() => { void exportYaml(); }}
        onAskAi={() => { void askAi(); }}
        onOpenYaml={() => { void openYaml(); }}
        yamlDirty={yamlDirty}
        onRun={run.openRunForm}
        runDisabledReason={props.runDisabledReason}
        onFork={props.onFork}
        inspectorOpen={inspectorOpen}
        onToggleInspector={() => setInspectorOpen(open => !open)}
        onHotSave={() => { void saveAndReturn(); }}
        hotSaveDisabled={yamlDraft !== undefined || saveState === 'saving' || errorCount > 0}
      />

      {yamlMessage !== '' ? <div className="kf-banner warn" role="alert">{yamlMessage}</div> : null}

      {run.showRunForm ? (
        <RunForm
          doc={doc}
          t={t}
          fixed={fixed}
          runModel={runModel}
          allowAutoHot={allowAutoHot}
          repairModel={repairModel}
          mode={effectiveMode}
          onModeChange={run.changeRunMode}
          expected={run.expected}
          onExpectedChange={run.setExpected}
          startNode={run.startNode}
          onStartNodeChange={run.setStartNode}
          entered={run.entered}
          prefills={run.prefills}
          onInputChange={run.onInputChange}
          missingInputs={run.missingInputs}
          runDisabledReason={props.runDisabledReason}
          errorCount={errorCount}
          yamlDirty={yamlDirty}
          onCancel={run.closeRunForm}
          onStart={() => { void run.startRun(); }}
        />
      ) : null}

      {yamlOpen ? (
        <YamlPane
          value={yamlDraft ?? yaml}
          readOnly={fixed !== undefined}
          dirty={yamlDirty}
          saveState={saveState}
          saveError={saveError}
          t={t}
          onChange={value => { setYamlDraft(value); setYamlMessage(''); }}
          onApply={() => { setYamlMessage(''); void applyYaml(); }}
          onDiscard={() => { setYamlMessage(''); discardYaml(); }}
          onClose={() => viewSwitch(view)}
        />
      ) : fixed !== undefined ? (
        view === 'steps' ? (
          <div className="kf-stage kf-stage-steps" style={{ height: 'var(--kf-h)' }}>
            <StepView
              doc={doc}
              catalog={catalog}
              issues={issues}
              {...(overlay === undefined ? {} : { overlay })}
              selectedId={selected}
              readOnly
              t={t}
              onSelect={id => setSelected(id)}
              onOpenCanvas={() => viewSwitch('canvas')}
            />
          </div>
        ) : (
          <div className="kf-stage" style={{ height: 'var(--kf-h)' }}>
            <FlowCanvas
              readOnly
              doc={doc}
              positions={positions}
              catalog={catalog}
              issues={issues}
              {...(overlay === undefined ? {} : { overlay })}
              {...(selected === undefined ? {} : { selectedId: selected })}
              t={t}
              fitToken={fitToken}
              onSelect={id => setSelected(id)}
            />
          </div>
        )
      ) : (
        <div className={`kf-workspace${view==='steps' && !adding ? ' kf-outline-only' : ''}`}>
          {(view==='canvas' || adding) && <Palette
            catalog={catalog}
            t={t}
            {...(selected === undefined ? {} : { selected })}
            filter={paletteFilter}
            onFilter={setPaletteFilter}
            onAdd={type => addNode(type)}
          />}
          <div className="kf-stage">
            {view === 'steps' ? (
              <StepView
                doc={doc}
                catalog={catalog}
                issues={issues}
                {...(overlay === undefined ? {} : { overlay })}
                {...(selected === undefined ? {} : { selectedId: selected })}
                t={t}
                onSelect={id => { setSelected(id); if (id !== undefined) setInspectorOpen(true); }}
                onOpenCanvas={() => viewSwitch('canvas')}
                adding={adding}
                onToggleAdd={()=>setAdding(open=>!open)}
              />
            ) : (
              <>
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
                  onMove={moveNodes}
                  onDropType={(type, point) => addNode(type, point)}
                />
              </>
            )}
          </div>
          <aside className="kf-inspector" aria-label={t('属性', 'Inspector')} aria-hidden={!inspectorOpen}>
            {selectedNode !== undefined && selected !== undefined ? (
              <NodeInspector
                key={selected}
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
                onRunFrom={() => run.startFromNode(selected)}
                {...(props.runDisabledReason === undefined ? {} : { runFromDisabledReason: props.runDisabledReason })}
                onConnect={(port, target) => connect(selected, port, target)}
                testing={testing}
                {...(testResults[selected] === undefined ? {} : { testResult: testResults[selected] })}
                onTest={() => { void testNode(selected); }}
                testDisabledReason={props.runDisabledReason ?? (running ? t('执行中不能试运行','Not while a run is active') : undefined)}
                renderThumb={props.renderThumb}
              />
            ) : (
              <DocumentInspector
                key={`doc-${workflowId}`}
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
