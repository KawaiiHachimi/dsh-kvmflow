/**
 * Document state shared by every workflow view: loading, autosave, undo,
 * YAML apply/discard and export. Views only project this one document.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FlowDoc, FlowEditorProps, FlowIssue, FlowView, Point, SaveState, Translate } from './types';

// React state is updated immutably. Retaining both references makes layout-only
// undo persist through flow.layout instead of replacing the workflow document.
type Revision = { doc: FlowDoc; positions: Record<string, Point> };

function issuesFromError(error: any): FlowIssue[] | undefined {
  const issues = error?.details?.issues;
  return Array.isArray(issues) ? issues : undefined;
}

export interface FlowDocumentOptions {
  rpc: FlowEditorProps['rpc'];
  t: Translate;
  workflowId: string;
  remoteUpdatedAt?: number;
  notify: FlowEditorProps['notify'];
  onSaved: FlowEditorProps['onSaved'];
  onDirtyChange?: FlowEditorProps['onDirtyChange'];
  /** Called after a freshly loaded view, for selection and trial-condition hints. */
  onLoaded?: (value: FlowView) => void;
  /** Fit the new layout into the viewport after applying positions. */
  onAutoLayout?: () => void;
}

export function useFlowDocument(options: FlowDocumentOptions) {
  const { rpc, t, workflowId, notify } = options;
  const [doc, setDoc] = useState<FlowDoc | undefined>(undefined);
  const [positions, setPositions] = useState<Record<string, Point>>({});
  const [issues, setIssues] = useState<FlowIssue[]>([]);
  const [yaml, setYaml] = useState('');
  const [yamlDraft, setYamlDraft] = useState<string | undefined>(undefined);
  const [yamlOpen, setYamlOpen] = useState(false);
  const [saveState, _setSaveState] = useState<SaveState>('saved');
  const saveStateRef = useRef<SaveState>('saved');
  const setSaveState = useCallback((next: SaveState): void => {
    saveStateRef.current = next;
    _setSaveState(next);
  }, []);
  const [saveError, setSaveError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [conflict, _setConflict] = useState(false);
  const conflictRef = useRef(false);
  const setConflict = useCallback((value: boolean): void => { conflictRef.current = value; _setConflict(value); }, []);
  const [loadNonce, setLoadNonce] = useState(0);
  const [fixed, setFixed] = useState<FlowView['fixed']>();
  const history = useRef<{ past: Revision[]; future: Revision[] }>({ past: [], future: [] });
  const editSeq = useRef(0);
  const savedDoc = useRef<FlowDoc>();
  const savedUpdatedAt = useRef<number>();
  const savedIssues = useRef<FlowIssue[]>([]);
  const writes = useRef<Promise<unknown>>(Promise.resolve());
  const enqueue = useCallback(<T,>(write: () => Promise<T>) => {
    const next = writes.current.then(write);
    writes.current = next.catch(() => undefined);
    return next;
  }, []);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const layoutRequest = useRef(0);
  const latest = useRef<{ doc?: FlowDoc; positions: Record<string, Point> }>({ positions: {} });
  const yamlRef = useRef(yaml);
  yamlRef.current = yaml;
  const yamlDirty = yamlDraft !== undefined && yamlDraft !== yaml;
  const yamlDirtyRef = useRef(yamlDirty);
  yamlDirtyRef.current = yamlDirty;
  const onLoadedRef = useRef(options.onLoaded);
  onLoadedRef.current = options.onLoaded;
  latest.current = { doc, positions };

  const applyView = useCallback((value: FlowView) => {
    setFixed(value.fixed);
    savedDoc.current = value.document;
    savedUpdatedAt.current = value.document.updatedAt;
    savedIssues.current = value.issues ?? [];
    setDoc(value.document);
    setPositions(value.graph.layout.nodes ?? {});
    setIssues(value.issues ?? []);
    setYaml(value.yaml);
    setYamlDraft(undefined);
  }, []);

  const reload = useCallback(() => {
    setConflict(false);
    setYamlDraft(undefined);
    setYamlOpen(false);
    setLoadError('');
    setLoadNonce(n => n + 1);
  }, [setConflict]);

  // Load whenever the workflow changes; edits in flight for the old one are dropped.
  useEffect(() => {
    let live = true;
    setDoc(undefined);
    setYamlOpen(false);
    setYamlDraft(undefined);
    setYaml('');
    setLoadError('');
    setSaveError('');
    setSaveState('saved');
    setIssues([]);
    setFixed(undefined);
    setConflict(false);
    history.current = { past: [], future: [] };
    void rpc('flow.get', { id: workflowId }).then((value: FlowView) => {
      if (!live) return;
      applyView(value);
      onLoadedRef.current?.(value);
    }).catch((error: any) => { if (live) setLoadError(error?.message ?? String(error)); });
    return () => {
      live = false;
      editSeq.current++;
      if (saveTimer.current !== undefined) clearTimeout(saveTimer.current);
    };
  }, [workflowId, loadNonce, rpc, applyView, setSaveState, setConflict]);

  // If another view changes the file while this one is clean, follow it. Any
  // local edits stay in memory and will hit the version check instead of
  // silently replacing the other session's copy.
  useEffect(() => {
    const known = savedUpdatedAt.current;
    if (!doc || known === undefined || options.remoteUpdatedAt === undefined || saveState === 'saving') return;
    if (options.remoteUpdatedAt <= known) return;
    if (saveState !== 'saved' || yamlDirtyRef.current) setConflict(true);
    else reload();
  }, [options.remoteUpdatedAt, saveState, doc, reload, setConflict]);

  const persist = useCallback(async (): Promise<boolean> => {
    const current = latest.current;
    if (current.doc?.id !== workflowId) return false;
    if (conflictRef.current) return false;
    const seq = editSeq.current;
    setSaveState('saving');
    try {
      const layout = { version: 1, nodes: current.positions };
      const value = await enqueue(async (): Promise<FlowView | undefined> => {
        if (current.doc === savedDoc.current) {
          await rpc('flow.layout', { id: workflowId, layout });
          return;
        }
        return rpc('flow.save', { id: workflowId, document: current.doc, layout,
          ...(savedUpdatedAt.current === undefined ? {} : { expectedUpdatedAt: savedUpdatedAt.current }) });
      });
      if (seq !== editSeq.current) return false;
      if (value) {
        if (value.document.updatedAt > savedUpdatedAt.current!) savedUpdatedAt.current = value.document.updatedAt;
        savedDoc.current = current.doc;
        savedIssues.current = value.issues ?? [];
        setIssues(value.issues ?? []);
        setYaml(value.yaml);
      }
      setConflict(false);
      setSaveState('saved');
      setSaveError('');
      options.onSaved();
      return true;
    } catch (error: any) {
      if (seq !== editSeq.current) return false;
      if (error?.code === 'STALE_WORKFLOW') {
        setConflict(true);
        setSaveState('error');
        setSaveError(error.message);
        return false;
      }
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
  }, [rpc, workflowId, options.onSaved, t, enqueue, setSaveState, setConflict]);

  const flush = useCallback(async (): Promise<boolean> => {
    if (saveTimer.current !== undefined) {
      clearTimeout(saveTimer.current);
      saveTimer.current = undefined;
    }
    await writes.current;
    if (saveStateRef.current === 'saved') return true;
    return persist();
  }, [persist]);

  const scheduleSave = useCallback((delay = 700) => {
    if (saveTimer.current !== undefined) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => { saveTimer.current = undefined; void persist(); }, delay);
  }, [persist]);

  const checkpoint = useCallback(() => {
    const {doc, positions} = latest.current;
    if (!doc) return;
    history.current.past.push({doc, positions});
    if (history.current.past.length > 60) history.current.past.shift();
    history.current.future = [];
  }, []);

  /** Apply one edit: record undo history, update, and autosave. */
  const edit = useCallback((next: FlowDoc, nextPositions?: Record<string, Point>, delay = 700) => {
    checkpoint();
    editSeq.current += 1;
    setDoc(next);
    if (nextPositions !== undefined) setPositions(nextPositions);
    latest.current = { doc: next, positions: nextPositions ?? latest.current.positions };
    setSaveState('dirty');
    scheduleSave(delay);
  }, [checkpoint, scheduleSave, setSaveState]);

  const moveNodes = useCallback((moves: Record<string, Point>) => {
    const {doc, positions} = latest.current;
    if (doc && Object.entries(moves).some(([id, point]) =>
      positions[id]?.x !== point.x || positions[id]?.y !== point.y)) edit(doc, {...positions, ...moves}, 900);
  }, [edit]);

  const undo = useCallback((redo = false): void => {
    const stack = history.current;
    const from = redo ? stack.future : stack.past;
    const to = redo ? stack.past : stack.future;
    const target = from.pop();
    const current = latest.current.doc;
    if (target === undefined || current === undefined) return;
    to.push({doc: current, positions: latest.current.positions});
    editSeq.current += 1;
    setDoc(target.doc);
    setPositions(target.positions);
    latest.current = target;
    setSaveState('dirty');
    scheduleSave(300);
  }, [scheduleSave, setSaveState]);

  const autoLayout = useCallback(async () => {
    if (yamlDirtyRef.current) {
      notify(t('请先应用或放弃 YAML 修改。', 'Apply or discard the YAML changes first.'), 'warn');
      return;
    }
    const current = latest.current.doc;
    if (current === undefined) return;
    if (conflictRef.current) {
      notify(t('工作流已在其他位置更新，请先加载最新版本。', 'The workflow changed elsewhere. Reload it first.'), 'warn');
      return;
    }
    const seq = editSeq.current;
    const request = ++layoutRequest.current;
    try {
      const checked = await rpc('flow.check', { document: current, id: workflowId });
      if (request !== layoutRequest.current || current !== latest.current.doc || seq !== editSeq.current) return;
      if (checked.graph === undefined) {
        notify(t('先修正错误再自动排版。', 'Fix the errors before auto layout.'), 'warn');
        return;
      }
      const points = checked.graph.layout?.nodes;
      if (!Object.keys(current.nodes).every(id => Number.isFinite(points?.[id]?.x) && Number.isFinite(points?.[id]?.y))) {
        notify(t('排版结果缺少节点坐标，已保留原布局。', 'Layout returned incomplete node positions. Keeping the saved layout.'), 'warn');
        return;
      }
      edit(current, points, 200);
      options.onAutoLayout?.();
    } catch (error: any) {
      notify(error?.message ?? String(error), 'err');
    }
  }, [edit, notify, options.onAutoLayout, rpc, t, workflowId]);

  const applyYaml = useCallback(async () => {
    if (yamlDraft === undefined) return;
    setSaveState('saving');
    try {
      clearTimeout(saveTimer.current);
      const revision = ++editSeq.current;
      const value: FlowView = await enqueue(() => rpc('flow.save', { id: workflowId, yaml: yamlDraft,
        ...(savedUpdatedAt.current === undefined ? {} : { expectedUpdatedAt: savedUpdatedAt.current }) }));
      if (editSeq.current !== revision) return;
      checkpoint();
      applyView(value);
      setConflict(false);
      setSaveState('saved');
      setSaveError('');
      options.onSaved();
      notify(t('已从 YAML 更新工作流。', 'Workflow updated from YAML.'), 'ok');
    } catch (error: any) {
      if (error?.code === 'STALE_WORKFLOW') {
        setConflict(true);
        setSaveState('error');
        setSaveError(error.message);
        return;
      }
      const structural = issuesFromError(error);
      if (structural !== undefined) setIssues(structural);
      setSaveState(structural !== undefined ? 'invalid' : 'error');
      setSaveError(error?.message ?? String(error));
    }
  }, [applyView, checkpoint, notify, options.onSaved, rpc, setSaveState, setConflict, t, workflowId, yamlDraft]);

  const discardYaml = useCallback(() => {
    // A pending YAML save must not apply after the user discarded the draft.
    editSeq.current++;
    setYamlDraft(undefined);
    setIssues(savedIssues.current);
    setSaveError('');
    setSaveState(savedDoc.current === latest.current.doc ? 'saved' : 'dirty');
  }, [setSaveState]);

  const openYaml = useCallback(async () => {
    // A late layout result must not close the editor or replace its buffer.
    layoutRequest.current++;
    if (yamlDraft !== undefined) {
      setYamlOpen(true);
      return;
    }
    if (fixed === undefined) {
      const ok = await flush();
      if (!ok) {
        notify(t('先修正保存问题，再编辑 YAML。', 'Fix the save problem before editing YAML.'), 'warn');
        return;
      }
    }
    setYamlOpen(true);
  }, [fixed, flush, notify, t, yamlDraft]);

  const exportYaml = useCallback(async () => {
    const current = latest.current.doc;
    if (current === undefined) return;
    let content = yamlDirty ? yamlDraft ?? '' : yamlRef.current;
    if (!yamlDirty && fixed === undefined && saveStateRef.current !== 'saved') {
      const ok = await flush();
      if (!ok) {
        notify(t('保存失败，未导出。请先修正问题。', 'Save failed; nothing was exported. Fix the problem first.'), 'warn');
        return;
      }
      try {
        const fresh: FlowView = await rpc('flow.get', { id: workflowId });
        content = fresh.yaml;
      } catch {
        // Keep the last known YAML if refetch fails.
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
  }, [fixed, flush, notify, rpc, t, workflowId, yamlDirty, yamlDraft]);

    const dirty = saveState !== 'saved' || yamlDirty || conflict;
  useEffect(() => { options.onDirtyChange?.(dirty); }, [dirty, options.onDirtyChange]);

  return {
    doc, positions, issues, yaml, yamlDraft, setYamlDraft, yamlOpen, setYamlOpen, conflict, reload,
    saveState, saveError, loadError, fixed, yamlDirty, dirty, latest, editSeq,
    canUndo: history.current.past.length > 0, canRedo: history.current.future.length > 0,
    publishView: applyView, persist, flush, scheduleSave, edit, moveNodes, undo,
    applyYaml, discardYaml, openYaml, autoLayout, exportYaml,
  };
}
