/** A repair path owns only reversible preparation nodes. Its single business
 * destination, the surrounding graph and operator-only exits are host-owned. */
import type { FlowDocument, FlowNode } from './schema.js';
import type { PatchOp } from './patch.js';
import type { RunTraceEntry } from '../types.js';
import { isDeepStrictEqual } from 'node:util';

export const maxStages = 3;
export interface PreparationStage {
  target: string;
  context: string;
  ready: string;
  needed: string;
  /** 1-based forward stage, or zero for the original business destination. */
  readyNext: number;
}

function ids(owner:string, index:number) {
  const suffix = index === 0 ? owner : owner + '__stage' + (index + 1);
  return { check:'prepare_' + suffix, action:'reveal_' + suffix, help:'inspect_' + suffix };
}

interface Segment {
  owner:string;
  parent?:string;
  stages:PreparationStage[];
  members:Set<string>;
}

function destinations(owner:string, count:number) {
  return [owner,...Array.from({length:count},(_,i)=>ids(owner,i).check)];
}

/** Recognize existing drafts by their complete topology, not by ID alone.
 * A shared helper, custom exit, extra guard or modified approval is not ours. */
export function preparationPath(doc:FlowDocument, click:FlowNode):Segment | undefined {
  if (click.type!=='click' || !click.config.target || click.config.navigationOnly) return;
  const owner=click.id;
  const members=new Set<string>();
  const groups=[];
  for (let i=0;i<maxStages;i++) {
    const group=ids(owner,i);
    if (!Object.values(group).some(k=>Object.hasOwn(doc.nodes,k))) break;
    const check=doc.nodes[group.check], action=doc.nodes[group.action], help=doc.nodes[group.help];
    if (check?.type!=='vision_classify' || !check.config.share || check.config.fields ||
        action?.type!=='click' || !action.config.navigationOnly || !action.config.navigation ||
        action.verify?.mode!=='vision' || typeof action.config.target!=='string' || typeof action.config.context!=='string' ||
        help?.type!=='human' || !help.config.operatorOnly || !Array.isArray(help.config.options) ||
        help.config.options.length!==1 || help.config.options[0]?.name!=='recheck' ||
        !isDeepStrictEqual(help.next,{recheck:group.check}) ||
        [check,action,help].some(node=>node.precondition || node.retry.times)) return;
    const labels=check.config.labels as Record<string,string>;
    if (!labels || Object.keys(labels).length!==2 || !labels.ready || !labels.needed || labels.ready!==action.verify.prompt) return;
    groups.push({group,check,action,labels});
    Object.values(group).forEach(k=>members.add(k));
  }
  const dest=destinations(owner,groups.length);
  const stages:PreparationStage[]=[];
  for (const [i,{group,check,action,labels}] of groups.entries()) {
    const readyNext=dest.indexOf(check.next.ready);
    if ((readyNext!==0 && readyNext<=i+1) ||
        !isDeepStrictEqual(check.next,{ready:check.next.ready,needed:group.action,unknown:group.help}) ||
        !isDeepStrictEqual(action.next,{next:dest[i+2] ?? owner})) return;
    stages.push({target:String(action.config.target),context:String(action.config.context),
      ready:labels.ready,needed:labels.needed,readyNext});
  }
  const entry=dest[1] ?? owner;
  let parent:string | undefined;
  if (doc.start!==entry && (members.has(doc.start)||doc.start===owner)) return;
  for (const node of Object.values(doc.nodes)) {
    if (members.has(node.id)) continue;
    for (const [port,to] of Object.entries(node.next)) {
      if (!members.has(to) && to!==owner) continue;
      if (to!==entry || port!=='next' || parent || node.id===owner) return;
      parent=node.id;
    }
    // Removing or repurposing a node that supplies values elsewhere would break references.
    if (members.size) {
      const expressions=JSON.stringify([node.config,node.precondition,node.verify]).match(/\{\{[^{}]+\}\}/g);
      if (expressions?.some(expr=>[...members].some(k=>expr.includes(k)))) return;
    }
  }
  if ((doc.start===entry) === !!parent) return;
  return {owner,parent,stages,members};
}

export function pathOwner(doc:FlowDocument, node:FlowNode):FlowNode {
  if (!/^(prepare|reveal|inspect)_/.test(node.id)) return node;
  return Object.values(doc.nodes).find(candidate => candidate.type==='click' && !candidate.config.navigationOnly &&
    node.id.includes('_'+candidate.id) && preparationPath(doc,candidate)?.members.has(node.id)) ?? node;
}

/** Only expose outcomes from the most recent pass through this segment.
 * No screenshots, input events, free-form trace reasons or unrelated visits. */
export function pathVisits(segment: Segment, trace: RunTraceEntry[], workflowId:string) {
  if (!segment.stages.length) return;
  const entries=trace.filter(t=>t.workflowId===workflowId);
  const first=ids(segment.owner,0).check;
  const start=entries.map(t=>t.nodeId).lastIndexOf(first);
  if (start<0) return;
  const pass=entries.slice(start);
  return segment.stages.map((_,i)=>{
    const {check,action}=ids(segment.owner,i);
    const decision=pass.find(t=>t.nodeId===check)?.port;
    const status=pass.find(t=>t.nodeId===action)?.status;
    return {stage:i+1,decision:decision && ['ready','needed','unknown'].includes(decision)?decision:undefined,
      result:status && ['ok','retried','failed','routed'].includes(status)?status:undefined};
  });
}

/** Only forward shortcuts between preparation stages are possible. The
 * original click is the only exit. Never patch the original click's target. */
export function rewritePreparation(doc:FlowDocument, segment:Segment, stages:PreparationStage[]):PatchOp[] | undefined {
  const {owner,parent,members}=segment;
  const dest=destinations(owner,stages.length);
  const ops:PatchOp[]=[];
  const keep=new Set<string>();
  function put(op:Extract<PatchOp,{op:'add_node'}>) {
    const id=op.id!;
    keep.add(id);
    if (members.has(id)) {
      ops.push({op:'update_node',id,name:op.name,config:op.config,next:op.next,
        ...(op.verify ? {verify:{...doc.nodes[id].verify,...op.verify as object}} : {})});
    } else ops.push(op);
  }
  for (const [i,stage] of stages.entries()) {
    const {check,action,help}=ids(owner,i);
    if ([check,action,help].some(k=>Object.hasOwn(doc.nodes,k) && !members.has(k))) return;
    const {target,context,ready,needed,readyNext}=stage;
    if (!dest[readyNext] || (readyNext!==0 && readyNext<=i+1)) return;
    put({op:'add_node',id:check,type:'vision_classify',name:'检查前置状态 / Check prerequisite',
      config:{prompt:'Identify the exact active window and control. Choose unknown for loading, ambiguity, unrelated overlays or a missing target without positive evidence. Required context: '+context,
        labels:{ready,needed},share:true},maxVisits:4,next:{ready:dest[readyNext],needed:action,unknown:help}});
    put({op:'add_node',id:action,type:'click',name:target,
      config:{target,context,navigation:true,navigationOnly:true},
      verify:{mode:'vision',prompt:ready},next:{next:dest[i+2] ?? owner}});
    put({op:'add_node',id:help,type:'human',name:'核对状态 / Inspect state',
      config:{operatorOnly:true,message:'请核对当前状态后重新检查 / Review the current state · '+context,
        options:[{name:'recheck',label:'重新检查 / Recheck'}]},next:{recheck:check}});
  }
  const entry=dest[1] ?? owner;
  ops.push(parent ? {op:'connect',from:parent,port:'next',to:entry} : {op:'set_start',id:entry});
  for (const id of members) if (!keep.has(id)) ops.push({op:'remove_node',id,bridge:false});
  return ops;
}

/** The only extra operations delegated by the run form are presentation
 * changes in the same foreground window. The model cannot supply a button
 * name, coordinates, a custom condition, or a continuation target here. */
export type ViewAdjustment = 'maximize_window' | 'expand_navigation';

// A generated sidebar can expose the list while leaving its lower rows
// clipped. Permit one-way escalation to a larger view, never the reverse.
// The ready predicate may already have been refined after the first click.
export function viewChoices(doc: FlowDocument, target: FlowNode): ViewAdjustment[] {
  const path = preparationPath(doc, target);
  if (!path) return [];
  if (!path.stages.length) return ['maximize_window', 'expand_navigation'];
  if (path.stages.length !== 1) return [];
  const [stage] = path.stages;
  const original = viewStage(target, 'expand_navigation');
  return stage.target === original.target && stage.context === original.context &&
    stage.needed === original.needed && stage.readyNext === original.readyNext ? ['maximize_window'] : [];
}

export function viewDestination(doc: FlowDocument, nodeId: string, mode: 'context' | 'verify') {
  const source = doc.nodes[nodeId];
  const target = mode === 'verify' ? doc.nodes[source?.next.next] : source;
  if (!target || !target.config.context || !viewChoices(doc, target).length) return;
  // Never change the destination of an input awaiting verification.
  if (mode === 'verify' && preparationPath(doc, target)?.stages.length) return;
  return target.id;
}

export function viewStage(node: FlowNode, kind: ViewAdjustment): PreparationStage {
  const context = '仅在指定的前台窗口内调整视图，不能切换窗口或更改设置。后续目标范围（控件可能尚未显示） · ' +
    String(node.config.context).trim();
  if (kind === 'maximize_window') return {
    target: '标题栏的最大化按钮 / Maximize window', context, readyNext: 0,
    ready: '目标窗口已最大化，占满可用工作区，标题栏显示还原按钮。',
    needed: '目标窗口未最大化，标题栏的最大化按钮清晰可用，与最小化、关闭按钮可区分。',
  };
  return {
    target: '展开侧边导航的菜单按钮 / Expand navigation pane', context, readyNext: 0,
    ready: '目标窗口的侧边导航已展开，可以看到完整导航项。',
    needed: '目标窗口的侧边导航明确处于折叠状态，能看到用于展开导航的菜单按钮。',
  };
}
