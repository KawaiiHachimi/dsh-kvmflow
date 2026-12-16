/** Only identifiers and effort preferences are persisted. The Host resolves
 * DSH defaults and model capabilities at request time. */
export type ModelId = { provider: string; model: string };
export type ModelRoute = { model?: ModelId; reasoningEffort?: string };
export const modelFields = {
  execution: ['executionModel','executionReasoningEffort'],
  repair: ['repairModel','repairReasoningEffort'],
  orchestration: ['orchestrationModel','orchestrationReasoningEffort'],
} as const;
export type ModelStage = keyof typeof modelFields;
export type ModelPreferences = {
  defaultModel?: ModelId;
  reasoningEffort?: string;
} & {
  [K in typeof modelFields[ModelStage][0]]?: ModelId | 'dsh';
} & {
  // Missing inherits the parent effort only when also inheriting its model.
  // Null explicitly requests the model default even on an inherited model.
  [K in typeof modelFields[ModelStage][1]]?: string | null;
};

export function stageRoute(settings: ModelPreferences, stage: ModelStage, execution?: ModelRoute): ModelRoute {
  const [modelKey,effortKey] = modelFields[stage];
  const choice = settings[modelKey];
  const parent = stage === 'repair' ? execution ?? stageRoute(settings,'execution')
    : { model:settings.defaultModel, reasoningEffort:settings.reasoningEffort };
  const effort = settings[effortKey];
  return {
    model: choice === 'dsh' ? undefined : choice ?? parent.model,
    reasoningEffort: effort === undefined && !choice ? parent.reasoningEffort : effort || undefined,
  };
}

export function executionRoute(settings: ModelPreferences, override?: ModelId): ModelRoute {
  const route = stageRoute(settings,'execution');
  return { ...route, model:override ?? route.model };
}
