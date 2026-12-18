/** State and submission logic for the three-mode run form. */
import { useCallback, useEffect, useState } from 'react';
import { runInputValue } from './run-form';
import type { FlowDoc, FlowEditorProps, FlowView, RunMode, Rpc, SaveState, Translate } from './types';

function asStrings(values: Record<string, unknown> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(values ?? {})
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => [key, String(value)]));
}

function withoutSecretPrefills(doc: FlowDoc | undefined, values: Record<string, string>): Record<string, string> {
  if (doc === undefined) return values;
  const next: Record<string, string> = {};
  for (const [name, value] of Object.entries(values)) {
    const spec = doc.inputs?.[name];
    if (spec !== undefined && spec.type !== 'secret') next[name] = value;
  }
  return next;
}

export interface RunFormOptions {
  doc?: FlowDoc;
  fixed?: FlowView['fixed'];
  allowAutoHot: boolean;
  rpc: Rpc;
  t: Translate;
  workflowId: string;
  runPrefill?: FlowEditorProps['runPrefill'];
  flush: () => Promise<boolean>;
  saveState: SaveState;
  getDoc: () => FlowDoc | undefined;
  onRun: FlowEditorProps['onRun'];
  runDisabledReason?: string;
  yamlDirty: boolean;
}

export function useRunForm(options: RunFormOptions) {
  const { doc, rpc, workflowId, runPrefill, flush, saveState, getDoc, onRun, runDisabledReason, yamlDirty, allowAutoHot, fixed } = options;
  const [showRunForm, setShowRunForm] = useState(false);
  const [entered, setEntered] = useState<Record<string, string>>({});
  const [prefills, setPrefills] = useState<Record<string, string>>({});
  const [mode, setMode] = useState<RunMode>('normal');
  const [expected, setExpected] = useState('');
  const [startNode, setStartNode] = useState('');

  // Remember the last submitted inputs in Host memory; secret fields are
  // dropped again by the current field types before they enter the form.
  useEffect(() => {
    let live = true;
    setEntered({});
    if (runPrefill !== undefined) {
      setStartNode(runPrefill.startNode ?? '');
      const incoming = asStrings(runPrefill.inputs);
      const current = getDoc();
      setPrefills(current?.id === workflowId ? withoutSecretPrefills(current, incoming) : incoming);
      setMode(runPrefill.expected !== undefined && runPrefill.expected !== '' ? 'strict' : 'normal');
      setExpected(runPrefill.expected ?? '');
      setShowRunForm(true);
      return () => { live = false; };
    }
    setMode('normal');
    setExpected('');
    setStartNode('');
    setShowRunForm(false);
    setPrefills({});
    void rpc('run.lastInputs', { workflowId }).then((value: any) => {
      if (!live || value?.inputs == null) return;
      const raw = asStrings(value.inputs);
      const current = getDoc();
      setPrefills(current?.id === workflowId ? withoutSecretPrefills(current, raw) : raw);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [workflowId, rpc, runPrefill?.token]);

  // Input definitions can change while the editor is open (or finish loading
  // after run.lastInputs answered): never keep secret or unknown prefills.
  const inputSignature = doc === undefined ? '' : Object.entries(doc.inputs ?? {}).map(([name, spec]) => `${name}:${spec.type}`).join('|');
  useEffect(() => {
    const current = getDoc();
    if (current === undefined) return;
    setPrefills(values => {
      const next = withoutSecretPrefills(current, values);
      return Object.keys(next).length === Object.keys(values).length ? values : next;
    });
  }, [workflowId, doc?.id, inputSignature]);

  const changeRunMode = useCallback((next: RunMode) => {
    if (fixed !== undefined) return;
    if (next === 'assist' && !allowAutoHot) return;
    setMode(next);
    if (next === 'strict') setStartNode('');
  }, [allowAutoHot, fixed]);

  const closeRunForm = useCallback(() => {
    setShowRunForm(false);
    setEntered(values => Object.fromEntries(Object.entries(values).filter(([name]) => getDoc()?.inputs[name]?.type !== 'secret')));
  }, [getDoc]);

  const openRunForm = useCallback(() => setShowRunForm(true), []);

  const startFromNode = useCallback((nodeId: string) => {
    setMode('normal');
    setStartNode(nodeId);
    setShowRunForm(true);
  }, []);

  const onInputChange = useCallback((name: string, value: string) => {
    setEntered(values => ({ ...values, [name]: value }));
  }, []);

  const startRun = useCallback(async () => {
    const current = getDoc();
    if (current === undefined || runDisabledReason !== undefined || yamlDirty) return;
    const inputs: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(current.inputs ?? {})) {
      const raw = runInputValue(name, spec, entered, prefills);
      if (!raw.trim()) {
        if (spec.required) return;
        continue;
      }
      inputs[name] = spec.type === 'number' ? Number(raw) : spec.type === 'boolean' ? raw === 'true' : raw;
    }
    const effective: RunMode = fixed !== undefined ? 'strict' : mode;
    if (effective === 'assist' && !allowAutoHot) return;
    if (effective === 'strict' && fixed === undefined && !expected.trim()) return;
    const start = effective !== 'strict' && startNode !== '' && current.nodes[startNode] !== undefined ? startNode : undefined;
    if (saveState !== 'saved') {
      if (!(await flush())) return;
    }
    const payload = effective === 'strict'
      ? { strictReplay: true, expected: fixed !== undefined ? fixed.expected : expected.trim() }
      : effective === 'assist'
        ? { ...(start === undefined ? {} : { startNode: start }), autoHot: true }
        : start === undefined ? undefined : { startNode: start };
    if (await onRun(inputs, payload) === false) return;
    setMode('normal');
    setShowRunForm(false);
    // Secrets do not linger in the form after use.
    setEntered(values => Object.fromEntries(Object.entries(values).filter(([name]) => current.inputs[name]?.type !== 'secret')));
  }, [allowAutoHot, entered, expected, fixed, flush, getDoc, mode, onRun, prefills, runDisabledReason, saveState, startNode, yamlDirty]);

  const missingInputs = doc === undefined ? [] : Object.entries(doc.inputs ?? {})
    .filter(([name, spec]) => spec.required && runInputValue(name, spec, entered, prefills).trim() === '')
    .map(([name]) => name);

  return {
    showRunForm, setShowRunForm, openRunForm, closeRunForm, startFromNode,
    entered, prefills, onInputChange, mode, changeRunMode, expected, setExpected, startNode, setStartNode,
    missingInputs, startRun,
  };
}
