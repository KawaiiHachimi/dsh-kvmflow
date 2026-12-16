export const modelFields = {
    execution: ['executionModel', 'executionReasoningEffort'],
    repair: ['repairModel', 'repairReasoningEffort'],
    orchestration: ['orchestrationModel', 'orchestrationReasoningEffort'],
};
export function stageRoute(settings, stage, execution) {
    const [modelKey, effortKey] = modelFields[stage];
    const choice = settings[modelKey];
    const parent = stage === 'repair' ? execution ?? stageRoute(settings, 'execution')
        : { model: settings.defaultModel, reasoningEffort: settings.reasoningEffort };
    const effort = settings[effortKey];
    return {
        model: choice === 'dsh' ? undefined : choice ?? parent.model,
        reasoningEffort: effort === undefined && !choice ? parent.reasoningEffort : effort || undefined,
    };
}
export function executionRoute(settings, override) {
    const route = stageRoute(settings, 'execution');
    return { ...route, model: override ?? route.model };
}
