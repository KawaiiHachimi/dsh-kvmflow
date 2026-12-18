/** Read-only graph of a run, with the walked path highlighted. */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { FlowCanvas } from './canvas';
import { useCatalog } from './hooks';
import { runOverlay } from './model';
import type { FlowView, RunGraphProps } from './types';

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
    if (!runId) return undefined;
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
