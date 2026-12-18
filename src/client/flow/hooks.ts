/** Shared catalog and model lookups for the flow editor and run graph. */
import { useEffect, useState } from 'react';
import type { AvailableModel, FlowEditorProps, NodeTypeSpec } from './types';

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

export function useCatalog(rpc: FlowEditorProps['rpc']): Map<string, NodeTypeSpec> | undefined {
  const [catalog, setCatalog] = useState<Map<string, NodeTypeSpec> | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void loadCatalog(rpc).then(nodes => { if (live) setCatalog(new Map(nodes.map(spec => [spec.type, spec]))); }).catch(() => undefined);
    return () => { live = false; };
  }, [rpc]);
  return catalog;
}

export function useModels(rpc: FlowEditorProps['rpc']): { models: AvailableModel[]; defaultModel?: { provider: string; model: string } } {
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
