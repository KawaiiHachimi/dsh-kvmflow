/** Rename graph identifiers only inside template expressions. Display text and
 * literal input defaults are never rewritten. */
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function renameString(value, scope, from, to) {
    if (!value.includes('{{'))
        return value;
    const name = escape(from);
    const replacement = `${scope}.${to}`;
    return value.replace(/\{\{[\s\S]*?\}\}/g, template => template
        .replace(new RegExp(`\\b${scope}\\s*\\.\\s*${name}(?![A-Za-z0-9_-])`, 'g'), replacement)
        .replace(new RegExp(`\\b${scope}\\s*\\[\\s*(['"])${name}\\1\\s*\\]`, 'g'), replacement));
}
function walk(value, rename) {
    if (typeof value === 'string')
        return rename(value);
    if (Array.isArray(value))
        return value.map(item => walk(item, rename));
    if (value && typeof value === 'object') {
        // These fields are literal UI/documentation data, even if they happen to
        // contain braces. Runtime action/verify/config strings are rewritten.
        const literal = new Set(['default', 'description', 'name', 'title']);
        return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, literal.has(key) && typeof child === 'string' ? child : walk(child, rename)]));
    }
    return value;
}
export function renameFlowReferences(document, scope, from, to) {
    if (from === to)
        return document;
    return walk(document, value => renameString(value, scope, from, to));
}
export function hasIdentifierReference(value, scope, name) {
    const probe = renameFlowReferences(value, scope, name, '__renamed_reference_probe__');
    const before = JSON.stringify(value);
    return before !== undefined && JSON.stringify(probe) !== before;
}
