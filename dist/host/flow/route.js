/** A strict run reads this snapshot only, including nested flows and referenced images. */
import { createHash } from 'node:crypto';
import { analyzeFlow, hasErrors } from './graph.js';
export const isFixed = (id) => /^fixed-[a-f0-9]{64}$/.test(id);
export function fingerprint(route) {
    return createHash('sha256').update(JSON.stringify(route)).digest('hex');
}
export function collectAssetRefs(document) {
    const refs = new Set();
    const walk = (value) => {
        if (value && typeof value === 'object') {
            for (const [key, child] of Object.entries(value)) {
                if (key === 'image' && typeof child === 'string' && child)
                    refs.add(child);
                else
                    walk(child);
            }
        }
    };
    walk(document.nodes);
    return refs;
}
export async function snapshotRoute(store, workflowId, expected) {
    if (!expected.trim())
        throw new Error('Strict replay requires a visible final condition.');
    return snapshotGraph(store, workflowId, expected);
}
/** Capture a graph for an editable copy. Only snapshotRoute admits a strict trial. */
export async function snapshotGraph(store, workflowId, expected = '') {
    const documents = Object.create(null);
    const assets = Object.create(null);
    const visiting = new Set();
    async function visit(id) {
        if (!id || id.includes('{{') || isFixed(id))
            throw new Error('Strict replay requires static draft subflow references.');
        if (visiting.has(id))
            throw new Error('Recursive subflow: ' + id);
        if (documents[id])
            return;
        visiting.add(id);
        const doc = await store.loadFlow(id);
        if (hasErrors(analyzeFlow(doc)))
            throw new Error('Fix workflow errors first: ' + id);
        // Legacy imports may lack timestamps. Neither timestamps nor layout affect execution.
        documents[id] = { ...doc, createdAt: 0, updatedAt: 0 };
        assets[id] = Object.create(null);
        for (const ref of collectAssetRefs(doc)) {
            if (ref.includes('{{'))
                throw new Error('Strict replay requires static image references.');
            assets[id][ref] = Buffer.from(await store.readWorkflowAsset(id, ref)).toString('base64');
        }
        for (const node of Object.values(doc.nodes)) {
            if (node.type === 'subflow')
                await visit(String(node.config.workflow));
        }
        visiting.delete(id);
    }
    await visit(workflowId);
    return { root: workflowId, expected: expected.trim(), documents, assets };
}
/** No automatic resend, forward recovery or reads outside the reviewed bundle. */
export function strictDocument(route, id, runAs = id) {
    if (!Object.hasOwn(route.documents, id))
        throw new Error('Subflow outside the approved route: ' + id);
    const doc = structuredClone(route.documents[id]);
    doc.id = runAs;
    doc.limits.autoRecover = false;
    for (const node of Object.values(doc.nodes))
        node.retry.times = 0;
    return doc;
}
export function routeImage(route, id, ref) {
    const data = route.assets[id]?.[ref];
    if (typeof data !== 'string')
        throw new Error('Image outside the approved route: ' + ref);
    return Buffer.from(data, 'base64');
}
