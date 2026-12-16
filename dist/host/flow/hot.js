/** Resolve a continuation from the suspended interpreter. A caller can select
 * a reviewed draft, never a program counter or runtime variables. */
import { isDeepStrictEqual as equal } from 'node:util';
import { StoreError } from '../store.js';
import { pathOwner, preparationPath, rewritePreparation, viewDestination, viewStage, viewChoices } from './repair-path.js';
import { applyPatch } from './patch.js';
export function supportsHot(doc) {
    return !Object.values(doc.inputs).some(spec => spec.type === 'secret') &&
        !Object.values(doc.nodes).some(node => node.type === 'subflow');
}
const incompatible = (message) => new StoreError('HOT_INCOMPATIBLE', message);
function scope({ inputs, vars, limits, deviceId, visionModel, bios }) {
    return { inputs, vars, limits, deviceId, visionModel, bios };
}
function reachable(doc, entry) {
    const seen = new Set();
    const queue = [entry];
    for (const id of queue) {
        if (seen.has(id))
            continue;
        seen.add(id);
        queue.push(...Object.values(doc.nodes[id].next));
    }
    return seen;
}
/** Compare the saved graphs, including retry settings hidden by strictDocument.
 * Return only the differing fields. Runtime inputs and screenshots stay local. */
function changes(before, after) {
    const diff = [];
    for (const id of new Set([...Object.keys(before.nodes), ...Object.keys(after.nodes)])) {
        const a = before.nodes[id], b = after.nodes[id];
        if (equal(a, b))
            continue;
        const fields = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
        const changed = [...fields].filter(key => !equal(a?.[key], b?.[key]));
        const pick = (node) => node && Object.fromEntries(changed.map(key => [key, node[key]]));
        diff.push({ id, name: b?.name || a?.name, before: pick(a), after: pick(b) });
    }
    return diff;
}
export function continuation(before, after, run, checkpoint) {
    if (!supportsHot(after) || !equal(scope(before), scope(after))) {
        throw incompatible('设备、输入、变量定义、模型、执行限制或依赖已改变，请重新试跑。 / Execution scope changed. Start a new trial.');
    }
    const node = before.nodes[run.awaiting.nodeId];
    const owner = pathOwner(before, node);
    const original = preparationPath(before, owner);
    const target = after.nodes[owner.id];
    const updated = target && preparationPath(after, target);
    const at = after.nodes[node.id];
    let entry = node.id;
    if (checkpoint.mode === 'edge') {
        if (!at || !equal(node.config, at.config) || at.type !== node.type || !at.next[checkpoint.port]) {
            throw incompatible('请先接好刚走到的出口，保留该节点的动作。 / Connect the pending port without changing the completed action.');
        }
        entry = at.next[checkpoint.port];
    }
    else if (checkpoint.mode === 'verify') {
        if (!at || at.type !== node.type || !equal(node.config, at.config) ||
            !(at.verify?.mode === 'vision' && at.verify.prompt?.trim() || at.verify?.mode === 'image' && at.verify.image)) {
            throw incompatible('操作已经发送。请保持动作不变，保留明确的视觉或图片核验。 / Input sent. Keep the action and an explicit visual check.');
        }
    }
    else {
        // Always re-enter a generated preparation at its read-only guard. In
        // particular, never restart on a stale "needed" branch or a removed helper.
        if (original && updated && original.parent === updated.parent) {
            entry = updated.stages.length ? 'prepare_' + owner.id : owner.id;
        }
        else {
            // A manual edit may insert a condition on the actual incoming edge.
            // Reuse the port we took instead of asking the operator for a jump ID.
            const prior = run.trace?.at(-1);
            if (prior?.target === node.id && prior.depth === 0) {
                entry = after.nodes[prior.nodeId]?.next[prior.port];
            }
            else if (!prior && before.start === node.id && !run.startNode) {
                entry = after.start;
            }
            if (!at || node.id !== owner.id || original?.stages.length ||
                !entry || !reachable(after, entry).has(node.id)) {
                throw incompatible('无法确定新的前置路径入口，请保留原阻塞节点或重新试跑。 / Cannot map the prerequisite. Keep the blocked node or restart.');
            }
        }
    }
    if (!Object.hasOwn(after.nodes, entry) || !reachable(after, after.start).has(entry)) {
        throw incompatible('继续位置无法从工作流入口到达。 / The continuation is unreachable.');
    }
    const completed = new Set(run.steps.filter(s => s.status === 'passed' || s.port != null).map(s => s.id));
    if (checkpoint.mode === 'edge')
        completed.add(node.id);
    const remaining = reachable(after, entry);
    if (checkpoint.mode === 'verify' && Object.values(at.next).some(id => reachable(after, id).has(at.id))) {
        throw incompatible('后续路径可能再次触发已发送的操作，请从头试跑。 / This path can repeat the sent action. Restart the trial.');
    }
    for (const id of completed) {
        if (original?.members.has(id) && updated?.members.has(id) &&
            (checkpoint.mode === 'before' || (before.nodes[id].type === 'vision_classify' && !remaining.has(id))))
            continue;
        const a = before.nodes[id], b = after.nodes[id];
        // A repaired guard can replace a predecessor's outgoing edge or refine
        // its check for future trials. Its already completed input cannot change.
        if (remaining.has(id) || !b || a.type !== b.type || !equal(a.config, b.config)) {
            if (original?.members.has(id) && !b && checkpoint.mode === 'before')
                continue;
            throw incompatible('新路径会更改或重走已完成的步骤，请从头试跑。 / The edit changes or revisits completed steps. Restart the trial.');
        }
    }
    return { entry, name: after.nodes[entry].name, changes: changes(before, after) };
}
// One budget per operation and phase. A verified expanded pane can expose
// a distinct obstacle (the bottom of the window still clips the target).
export function repairAttemptKey(doc, pause) {
    const id = pause.nodeId;
    const node = doc.nodes[id];
    const owner = node && pathOwner(doc, node);
    const pane = owner && viewChoices(doc, owner).length === 1;
    return id + ':' + pause.hot?.mode + (pane ? ':expanded' : '');
}
/** The operator may delegate a single repair of an already approved action.
 * A different control, branch, or terminal assertion always needs review. */
export function aiRepairScope(doc, pause) {
    const node = doc.nodes[pause.nodeId];
    if (!node || !pause.hot || !supportsHot(doc))
        return;
    if (pause.hot.mode === 'before' && node.type === 'click' && node.config.target &&
        pause.operatorOnly && pause.options?.some(o => o.name === 'relocate'))
        return 'context';
    if (pause.hot.mode !== 'verify' || node.verify?.mode !== 'vision' || !node.verify.prompt?.trim())
        return;
    const next = doc.nodes[node.next.next];
    // No automated change to the last check or to a business submission. The
    // next control must still be independently grounded on the live screen.
    if (!next || !(next.type === 'click' && next.config.target || next.type === 'vision_classify' && next.config.share))
        return;
    if (node.type === 'shortcut' || (node.type === 'click' && node.config.target &&
        (node.config.navigationOnly === true || node.config.navigation === true)))
        return 'verify';
}
/** Reconstruct the only permitted delta against the suspended graph. The
 * compiler's descriptive changes are for the UI, not an authority to run. */
export function permitsAiRepair(before, draft, pause, view) {
    const field = aiRepairScope(before, pause);
    const id = pause.nodeId;
    const candidate = draft.nodes[id];
    if (!field || !candidate || !equal(scope(before), scope(draft)))
        return false;
    let base = before;
    if (view) {
        const destination = viewDestination(before, id, field);
        const click = destination && before.nodes[destination];
        const segment = click && preparationPath(before, click);
        if (!segment || !viewChoices(before, click).includes(view))
            return false;
        const ops = rewritePreparation(before, segment, [viewStage(click, view)]);
        if (!ops)
            return false;
        base = applyPatch(before, ops).document;
    }
    if (base.start !== draft.start)
        return false;
    const allowed = structuredClone(base.nodes);
    const node = allowed[id];
    if (field === 'context') {
        const original = String(node.config.context ?? '');
        const context = candidate.config.context;
        if (view)
            return equal(allowed, draft.nodes);
        if (typeof context !== 'string' || !context.trim() || context === original ||
            (original && !context.startsWith(original)))
            return false;
        node.config.context = context;
    }
    else {
        const prompt = candidate.verify?.prompt;
        if (!prompt?.trim() || prompt === node.verify.prompt)
            return false;
        node.verify.prompt = prompt;
        // Generated preparation stages mirror the ready predicate on the guard
        // and the navigation postcondition. Both must change together.
        const owner = pathOwner(before, before.nodes[id]);
        if (owner.id !== id) {
            if (pathOwner(draft, candidate).id !== owner.id)
                return false;
            const guard = Object.values(allowed).find(n => n.next.needed === id && n.type === 'vision_classify');
            if (!guard)
                return false;
            guard.config.labels.ready = prompt;
        }
    }
    return equal(allowed, draft.nodes);
}
