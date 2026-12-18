import { parseTemplate } from './expr.js';
// A secret is a capability of a single named field, not a template variable.
export function directSecret(value, names) {
    if (typeof value !== 'string')
        return;
    const key = /^\{\{\s*inputs\.([a-zA-Z][\w-]*)\s*\}\}$/.exec(value)?.[1];
    return key && names.has(key) ? key : undefined;
}
function readsPrivate(expr, names) {
    switch (expr.kind) {
        case 'path': return expr.root === 'inputs' && (!expr.steps.length || names.has(String(expr.steps[0])));
        case 'literal': return false;
        case 'unary': return readsPrivate(expr.operand, names);
        case 'logical':
        case 'binary': return readsPrivate(expr.left, names) || readsPrivate(expr.right, names);
        case 'array': return expr.items.some(item => readsPrivate(item, names));
        case 'conditional': return [expr.test, expr.then, expr.otherwise].some(item => readsPrivate(item, names));
        case 'call': return expr.args.some(item => readsPrivate(item, names));
    }
}
function privateTemplate(value, names) {
    if (!names.size)
        return false;
    if (typeof value === 'string' && value.includes('{{')) {
        try {
            return parseTemplate(value).parts.some(p => p.kind !== 'text' && readsPrivate(p.node, names));
        }
        catch {
            return true;
        }
    }
    return !!value && typeof value === 'object' && Object.values(value).some(v => privateTemplate(v, names));
}
export function inputIssues(doc, nodes = Object.values(doc.nodes)) {
    const issues = [];
    const names = new Set();
    for (const [name, spec] of Object.entries(doc.inputs)) {
        if (spec.type !== 'secret')
            continue;
        names.add(name);
        if (spec.default !== undefined)
            issues.push({ severity: 'error', path: `inputs.${name}`, code: 'secret-default',
                message: '私密输入不能有默认值。 / Remove the secret default.' });
    }
    for (const node of nodes) {
        const issue = (code, message, severity = 'error') => issues.push({ nodeId: node.id, path: `nodes.${node.id}`, code, severity, message: `${node.id}: ${message}` });
        const check = (action, type) => {
            if (type !== 'text')
                return privateTemplate(action, names);
            const { text, ...rest } = action;
            const secret = directSecret(text, names);
            const field = typeof action.target === 'string' && !!action.target.trim();
            if (secret && (!field || action.submit))
                issue('secret-field', '私密输入需绑定字段并单独提交。 / Bind the secret to a field and submit separately.');
            if (!secret && /密码|口令|验证码|密钥|password|passcode|\botp\b|\bpin\b/i.test(String(action.target ?? ''))) {
                issue('private-field', '敏感字段请使用私密参数。 / Use a secret input for this field.');
            }
            if (!field && !secret)
                issue('unbound-text', '请绑定目标输入框。 / Bind text to a named field before replay.', 'warning');
            return privateTemplate(rest, names) || (!secret && privateTemplate(text, names));
        };
        let unsafe = privateTemplate([node.precondition, node.verify], names);
        if (node.type === 'task' && Array.isArray(node.config.actions)) {
            const { actions, ...rest } = node.config;
            unsafe ||= privateTemplate(rest, names) || actions.some(a => !a || check(a, a.type));
        }
        else if (node.type === 'subflow') {
            const { inputs, ...rest } = node.config;
            unsafe ||= privateTemplate(rest, names) || Object.values(inputs ?? {}).some(v => !directSecret(v, names) && privateTemplate(v, names));
        }
        else
            unsafe ||= check(node.config, node.type);
        if (unsafe)
            issue('secret-expression', '私密参数只能直接绑定字段。 / Do not transform or expose a secret in a template.');
        if (['text', 'task', 'click', 'shortcut', 'key', 'sequence'].includes(node.type)) {
            const prompt = node.verify?.prompt?.trim();
            if (node.verify?.mode === 'vision' && prompt && prompt === node.precondition?.prompt?.trim())
                issue('same-condition', '操作前后条件相同。 / The result must distinguish before from after.');
            if (node.verify?.mode === 'change')
                issue('weak-change', '画面变化不能证明成功。 / Verify a visible result, not just a change.', 'warning');
            if (prompt && /^(?:仍然?显示|仍在|依然在|still (?:shows?|on) ).*(?:页[面]?|表单|page|form)[。.]?$/i.test(prompt))
                issue('weak-page', '请核对控件结果，不能只看页面。 / Review the control state, not just the page.', 'warning');
        }
    }
    return issues;
}
