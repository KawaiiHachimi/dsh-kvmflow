import type { DraftEndpoints, PanelDraft } from '../shared/panel';
import type { Dashboard } from './panel-context';

export function rpc(method:'state',params?:object,signal?:AbortSignal): Promise<Dashboard>;
export function rpc<M extends keyof DraftEndpoints>(method:M,params:DraftEndpoints[M],signal?:AbortSignal): Promise<PanelDraft>;
export function rpc<M extends string>(method:M extends keyof DraftEndpoints ? never : M,params?:object,signal?:AbortSignal):Promise<any>;
export async function rpc(method: string, params: any = {}, signal?: AbortSignal): Promise<any> {
  const response = await fetch(new URL('kvmflow/rpc', document.baseURI), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, params }),
    credentials: 'same-origin',
    ...(signal === undefined ? {} : { signal }),
  });
  const text = await response.text();
  let result: any;
  try {
    result = JSON.parse(text);
  } catch {
    throw new Error(`KVMFlow RPC ${method} returned HTTP ${response.status}`);
  }
  if (result === undefined || result.ok !== true) {
    const error = new Error(result?.error?.message ?? `KVMFlow RPC ${method} failed`);
    (error as any).code = result?.error?.code ?? 'kvmflow/rpc';
    throw error;
  }
  return result.value;
}
