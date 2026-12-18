import { useEffect, useState } from 'react';
import type { AvailableModel, Rpc, Translate } from './flow/types';
import { modelFields, stageRoute, type ModelId, type ModelPreferences, type ModelStage } from '../shared/models';

type Props = {
  settings: ModelPreferences;
  rpc: Rpc;
  t: Translate;
  save: (patch: Record<string,unknown>) => Promise<void>;
};
type Capability = { supportsImage?:boolean; efforts?:Array<{id:string; name?:string}>; defaultEffort?:string };
const keyOf = (model?: ModelId | 'dsh') => !model ? '' : model === 'dsh' ? 'dsh' : JSON.stringify([model.provider,model.model]);

export function ModelSettings({settings,rpc,t,save}:Props) {
  const [models,setModels]=useState<AvailableModel[]>([]);
  const [info,setInfo]=useState<Record<string,Capability>>({});
  useEffect(()=>{
    let active=true;
    void rpc('model.list').then(value=>{
      if (active && Array.isArray(value?.models)) setModels(value.models);
    }).catch(()=>{});
    return ()=>{active=false;};
  },[rpc]);

  const rows: Array<{stage?:ModelStage;title:string;hint:string}> = [
    {title:t('默认模型','Default model'),hint:t('用于智能录制，也是下方各项的默认选择。','Used for AI recording and as the default for the stages below.')},
    {stage:'execution',title:t('执行工作流','Workflow execution'),hint:t('后台 CUA 和回放使用此模型。回放时工作流指定的模型优先。','Used by background CUA and replay. Workflow overrides take priority on replay.')},
    {stage:'repair',title:t('AI 热修复','AI hot repair'),hint:t('用于诊断和修复建议。授权热修复后可查看当前画面。','Analyzes failures and proposes repairs. Authorized hot repair can see the live screen.')},
    {stage:'orchestration',title:t('智能编排','Smart orchestration'),hint:t('用于审阅后的步骤识别、自动编排和手动发起的智能编排。','Interprets reviewed steps and plans the workflow for both automatic and manual requests.')},
  ];
  // An inherited model can be shared by all four rows. Describe it once.
  const routes=rows.map(({stage})=>stage ? stageRoute(settings,stage) : {model:settings.defaultModel});
  const keys=JSON.stringify([...new Set(routes.map(route=>keyOf(route.model)))]);
  useEffect(()=>{
    const cancel=new AbortController();
    for (const key of JSON.parse(keys) as string[]) {
      const [provider,model]=key ? JSON.parse(key) : [];
      void rpc('model.describe',key ? {provider,model} : {},cancel.signal).then(value=>{
        if (!cancel.signal.aborted) setInfo(old=>({...old,[key]:value}));
      }).catch(()=>{});
    }
    return ()=>cancel.abort();
  },[keys,rpc]);
  const providers=new Map<string,AvailableModel[]>();
  for(const model of models) {
    const name=model.providerName || model.provider;
    if (!providers.has(name)) providers.set(name,[]);
    providers.get(name)!.push(model);
  }

  const fields = rows.map(({stage,title,hint},i)=>{
      const [modelKey,effortKey]=stage ? modelFields[stage] : ['defaultModel','reasoningEffort'] as const;
      const choice=settings[modelKey], current=keyOf(choice);
      const capability=info[keyOf(routes[i].model)];
      const efforts=capability?.efforts;
      const inherit=stage && !choice;
      const follow=stage==='repair' ? t('跟随工作流执行','Follow execution') : t('跟随默认模型','Follow default model');
      const saved=settings[effortKey];
      const effort = saved === null ? 'model-default' : saved || '';
      const supported = !saved || !efforts || efforts.some(item=>item.id===saved);
      const modelDefault=t('跟随模型默认','Model default');
      return <div key={modelKey}>
        <div className="kvmflow-model-row">
          <label className="kvmflow-settings-field">
            <span>{title}</span>
            <select className="kvmflow-input" aria-label={title} value={current} onChange={e=>{
              const value=e.target.value;
              const [provider,model]=value && value!=='dsh' ? JSON.parse(value) : [];
              void save({[modelKey]:value==='dsh' ? 'dsh' : value ? {provider,model} : null,[effortKey]:''});
            }}>
              {stage && <option value="">{follow}</option>}
              <option value={stage?'dsh':''}>{t('跟随 DSH 默认模型','Follow the DSH default model')}</option>
              {choice && choice!=='dsh' && !models.some(m=>m.id===choice.model && m.provider===choice.provider) &&
                <option value={current}>{choice.provider}/{choice.model}</option>}
              {[...providers].map(([name,list])=><optgroup key={name} label={name}>
                {list.map(m=>{
                  const key=keyOf({provider:m.provider,model:m.id});
                  return <option key={key} value={key} disabled={m.supportsImage===false}>{m.name}{
                    m.supportsImage===false ? t('（仅文本）',' (text only)') : m.supportsImage ? '' : t('（视觉能力未知）',' (vision unknown)')}</option>;
                })}
              </optgroup>)}
            </select>
          </label>
          <label className="kvmflow-settings-field">
            <span>{t('思考强度','Reasoning effort')}</span>
            <select className="kvmflow-input" aria-label={title+' · '+t('思考强度','Reasoning effort')}
              value={supported ? effort : inherit ? 'model-default' : ''} onChange={e=>{
                void save({[effortKey]:e.target.value==='model-default'?null:e.target.value});
              }}>
              <option value="">{inherit ? follow : modelDefault}</option>
              {inherit && <option value="model-default">{modelDefault}</option>}
              {efforts?.map(item=><option key={item.id} value={item.id}>
                {item.id==='off' ? t('关闭思考（最快）','Off (fastest)') : item.name || item.id}
              </option>)}
              {saved && !efforts && <option value={saved}>{saved}</option>}
            </select>
          </label>
        </div>
        <div className="kvmflow-hint">{hint}</div>
        {capability?.supportsImage===false && <div role="alert">{t('所选模型仅支持文本，请切换到视觉模型。','Select a model that supports images.')}</div>}
        {!supported && <div role="alert">{t('此模型不支持已存的思考强度，使用模型默认值。','The saved effort is unsupported. Using the model default.')}</div>}
      </div>;
    });
  const overrides = rows.filter(({stage})=>stage && modelFields[stage].some(key=>settings[key] !== undefined)).length;
  const needsAttention = routes.slice(1).some(({model},i)=>{
    const capability = info[keyOf(model)];
    const effort = settings[modelFields[rows[i+1].stage!][1]];
    return capability?.supportsImage===false || (effort && capability?.efforts && !capability.efforts.some(item=>item.id===effort));
  });
  return <div className="kvmflow-settings-group">
    <div className="kvmflow-settings-group-title">{t('视觉模型','Vision models')}</div>
    {fields[0]}
    <details className="kvmflow-advanced" open={needsAttention || undefined}>
      <summary>{t('分阶段模型配置','Per-stage models')} · {overrides ? t(`已自定义 ${overrides} 项`,`${overrides} customized`) : t('跟随默认','Inherit defaults')}</summary>
      <div className="kvmflow-col">{fields.slice(1)}</div>
    </details>
  </div>;
}
