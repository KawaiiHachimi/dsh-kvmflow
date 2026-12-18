/**
 * Project a v2 graph into a linear reading order for the default step view.
 * This is a pure projection of the existing document: it never copies or
 * rewrites the graph, and every node appears exactly once.
 */
import { portsFor } from './model';
import type { FlowDoc, NodeTypeSpec, PortSpec } from './types';

export interface StepEntry {
  id: string;
  /** 1-based position in the whole outline. */
  index: number;
  chain: string;
  main: boolean;
  orphan: boolean;
}

export interface StepChain {
  key: string;
  kind: 'main' | 'branch' | 'orphan';
  /** The port this branch leaves from (absent for main and orphan roots). */
  from?: { nodeId: string; port: PortSpec };
  entryIds: string[];
}

export interface StepExit {
  name: string;
  port: PortSpec;
  primary: boolean;
  target?: string;
  targetIndex?: number;
  state: 'next' | 'target' | 'unconnected' | 'missing';
}

export interface StepOutline {
  entries: StepEntry[];
  chains: StepChain[];
  entryById: Map<string, StepEntry>;
  exits: Map<string, StepExit[]>;
}

/**
 * The port that continues the main reading path. Loop bodies are shown as a
 * branch and `done` continues the spine, so the outline keeps following the
 * overall flow instead of getting stuck inside the loop.
 */
export function primaryPort(nodeType: string, ports: PortSpec[]): PortSpec | undefined {
  if (nodeType === 'loop') {
    const done = ports.find(port => port.name === 'done');
    if (done !== undefined) return done;
  }
  return ports.find(port => port.kind === 'next')
    ?? ports.find(port => port.kind === 'branch')
    ?? ports.find(port => port.kind !== 'error');
}

/** Whether an alternative port is worth showing on a step card. */
function showsExit(port: PortSpec, target: string | undefined): boolean {
  return port.kind !== 'error' || target !== undefined;
}

export function buildOutline(doc: FlowDoc, catalog: Map<string, NodeTypeSpec>): StepOutline {
  const entries: StepEntry[] = [];
  const chains: StepChain[] = [];
  const entryById = new Map<string, StepEntry>();
  const placed = new Set<string>();
  const chainOf = new Map<string, StepChain>();
  const portsOf = (id: string): PortSpec[] => portsFor(catalog.get(doc.nodes[id]?.type ?? ''), doc.nodes[id]?.config ?? {});

  const placeChain = (startId: string, seed: Omit<StepChain, 'entryIds'>): StepChain | undefined => {
    if (placed.has(startId) || !Object.hasOwn(doc.nodes, startId)) return undefined;
    const chain: StepChain = { ...seed, entryIds: [] };
    chains.push(chain);
    let id: string | undefined = startId;
    while (id !== undefined && Object.hasOwn(doc.nodes, id) && !placed.has(id)) {
      placed.add(id);
      const entry: StepEntry = {
        id,
        index: entries.length + 1,
        chain: chain.key,
        main: chain.kind === 'main',
        orphan: chain.kind === 'orphan',
      };
      entries.push(entry);
      entryById.set(id, entry);
      chain.entryIds.push(id);
      chainOf.set(id, chain);
      const ports = portsOf(id);
      const primary = primaryPort(doc.nodes[id].type, ports);
      id = primary === undefined ? undefined : doc.nodes[id].next?.[primary.name];
    }
    return chain;
  };

  placeChain(doc.start, { key: 'main', kind: 'main' });

  let cursor = 0;
  for (;;) {
    while (cursor < entries.length) {
      const entry = entries[cursor];
      cursor += 1;
      const node = doc.nodes[entry.id];
      if (node === undefined) continue;
      const ports = portsOf(entry.id);
      const primary = primaryPort(node.type, ports);
      for (const port of ports) {
        if (port.name === primary?.name) continue;
        const target = node.next?.[port.name];
        if (!showsExit(port, target)) continue;
        if (target === undefined || !Object.hasOwn(doc.nodes, target) || placed.has(target)) continue;
        placeChain(target, {
          key: `branch:${entry.id}:${port.name}`,
          kind: 'branch',
          from: { nodeId: entry.id, port },
        });
      }
    }
    const remaining = Object.keys(doc.nodes).find(id => !placed.has(id));
    if (remaining === undefined) break;
    placeChain(remaining, { key: `orphan:${remaining}`, kind: 'orphan' });
  }

  const exits = new Map<string, StepExit[]>();
  for (const entry of entries) {
    const node = doc.nodes[entry.id];
    if (node === undefined) continue;
    const ports = portsOf(entry.id);
    const primary = primaryPort(node.type, ports);
    const chain = chainOf.get(entry.id);
    const position = chain === undefined ? -1 : chain.entryIds.indexOf(entry.id);
    exits.set(entry.id, ports.map(port => {
      const target = node.next?.[port.name];
      const exit: StepExit = {
        name: port.name,
        port,
        primary: port.name === primary?.name,
        state: 'unconnected',
      };
      if (target === undefined) return exit;
      exit.target = target;
      if (!Object.hasOwn(doc.nodes, target)) {
        exit.state = 'missing';
        return exit;
      }
      exit.targetIndex = entryById.get(target)?.index;
      exit.state = chain !== undefined && position >= 0 && chain.entryIds[position + 1] === target ? 'next' : 'target';
      return exit;
    }));
  }

  return { entries, chains, entryById, exits };
}
