import { useState } from 'react';
import { Btn, Field } from './ui';
import type { LiveContext } from './live-context';

export type AiEngine = 'cua' | 'panel' | 'session';

interface AiStartFormProps {
  shared: LiveContext;
  cuaRunning: boolean;
}

/**
 * AI start form for all three engines. Only options the chosen engine actually
 * accepts are shown, and one primary button starts whichever engine is selected.
 */
export function AiStartForm({ shared, cuaRunning }: AiStartFormProps): any {
  const { state, deviceId, busy, t, runRpc, refresh, notify, handPrompt } = shared;
  // Background CUA is the default every time the AI form appears.
  const [engine, setEngine] = useState<AiEngine>('cua');
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [routeHint, setRouteHint] = useState('');
  const [expected, setExpected] = useState('');
  const [actionLimit, setActionLimit] = useState('');
  const [autoArrange, setAutoArrange] = useState(false);

  const startLabel = engine === 'cua'
    ? t('启动后台 KVM CUA', 'Start background KVM CUA')
    : engine === 'panel'
      ? t('开始 AI 智能录制', 'Start AI smart recording')
      : t('打开录制会话', 'Open recording session');
  const startIcon = engine === 'cua' ? 'monitor' : engine === 'session' ? 'external' : 'sparkles';

  const start = async (): Promise<void> => {
    if (goal.trim() === '') {
      notify(engine === 'cua'
        ? t('请先填写 CUA 要完成的任务目标。', 'Describe the goal for CUA first.')
        : t('请先填写 AI 要完成的任务目标。', 'Describe the goal for the AI first.'), 'warn');
      return;
    }
    if (engine === 'cua') {
      const value = await runRpc(t('启动后台 KVM CUA', 'Start background KVM CUA'), 'cua.start', {
        deviceId,
        ...(name.trim() === '' ? {} : { name: name.trim() }),
        goal: goal.trim(),
        ...(expected.trim() === '' ? {} : { expected: expected.trim() }),
      });
      if (value === undefined) return;
      notify(t('后台录制已开始。', 'Background recording started.'), 'ok');
      setName('');
      setGoal('');
      setExpected('');
      await refresh();
      return;
    }
    const value = await runRpc(t('启动 AI 智能录制', 'Start AI smart recording'), 'smart.start', {
      deviceId,
      ...(name.trim() === '' ? {} : { name: name.trim() }),
      mode: engine === 'session' ? 'session' : 'panel',
      ...(engine === 'panel' && autoArrange ? { autoArrange: true } : {}),
      ...(engine === 'panel' ? { planner: 'auto' } : {}),
      ...(engine === 'panel' && actionLimit !== '' ? { maxInputs: Number(actionLimit) } : {}),
      description: goal.trim(),
      goal: goal.trim(),
      routeHint: routeHint.trim(),
      expected: expected.trim(),
    });
    if (value === undefined) return;
    if (engine === 'session') {
      await handPrompt(
        value.prompt,
        t('录制提示已填入新会话，点击发送后 AI 才会操作设备。', 'Recording prompt ready in a new session. Send it to start control.'),
        t('未能自动打开 AI 会话，请复制页面顶部显示的提示词手动启动。', 'Could not open an AI session; copy the prompt shown at the top of the page.'),
      );
    }
    setName('');
    setGoal('');
    setRouteHint('');
    setExpected('');
    await refresh();
  };

  const invalidLimit = engine === 'panel' && actionLimit !== '' &&
    (!Number.isInteger(Number(actionLimit)) || Number(actionLimit) < 1 || Number(actionLimit) > 40);
  return <div className="kvmflow-col kvmflow-ai-start">
    <Field label={t('任务目标','Goal')}>
      <textarea className="kvmflow-input kvmflow-textarea compact" value={goal}
        placeholder={t('用一句话描述要完成的任务','Describe the task in one sentence')}
        onChange={event=>setGoal(event.currentTarget.value)}/>
    </Field>
    <Field label={t('预期结果','Expected result')}>
      <textarea className="kvmflow-input kvmflow-textarea compact" value={expected}
        placeholder={t('完成后画面上应看到什么？','What should be visible at the end?')}
        onChange={event=>setExpected(event.currentTarget.value)}/>
    </Field>
    <Field label={t('录制方式','Recording method')}>
      <select className="kvmflow-select" value={engine} aria-label={t('录制方式','Recording method')}
        onChange={event=>setEngine(event.currentTarget.value as AiEngine)}>
        <option value="cua">{t('后台 KVM CUA','Background KVM CUA')}</option>
        <option value="panel">{t('面板 AI · 可接管','Panel AI · takeover available')}</option>
        <option value="session">{t('独立 DSH 会话','Separate DSH session')}</option>
      </select>
    </Field>
    {engine==='session' && <div className="kvmflow-hint">{t('在新会话中发送提示后才会开始。','Send the prompt in the new session to begin.')}</div>}
    <details className="kvmflow-advanced">
      <summary>{t('高级选项','Advanced options')}{engine==='panel' && actionLimit && ` · ${actionLimit}`}</summary>
      <div className="kvmflow-col">
        <Field label={t('录制名称','Recording name')}>
          <input className="kvmflow-input" value={name} placeholder={t('例如：关闭系统自动更新','e.g. Turn off automatic updates')}
            onChange={event=>setName(event.currentTarget.value)}/>
        </Field>
        {engine!=='cua' && <Field label={t('操作路线（可选）','Route constraint (optional)')}>
          <input className="kvmflow-input" value={routeHint} placeholder={t('例如：仅通过设置操作','e.g. Only use Settings')}
            onChange={event=>setRouteHint(event.currentTarget.value)}/>
        </Field>}
        {engine==='panel' && <>
          <Field label={t('操作次数上限（1–40）','Maximum actions (1–40)')}>
            <input className="kvmflow-input" type="number" min={1} max={40} step={1} value={actionLimit}
              aria-invalid={invalidLimit} placeholder={t('留空不额外限制','No extra limit')}
              onChange={event=>setActionLimit(event.currentTarget.value)}/>
          </Field>
          <label className="kvmflow-checkline"><input type="checkbox" checked={autoArrange} onChange={event=>setAutoArrange(event.currentTarget.checked)}/>
            {t('完成后自动智能编排','Automatically arrange after recording')}</label>
        </>}
      </div>
    </details>
    {invalidLimit && <div role="alert" className="kvmflow-notice err">{t('操作次数上限须为 1–40 的整数。','The action limit must be a whole number from 1 to 40.')}</div>}
    {engine==='panel' && autoArrange && <div className="kvmflow-hint">{t('仅已确认步骤可自动生成草稿，不会执行。','Only confirmed steps can be drafted automatically. No playback.')}</div>}
    {engine!=='cua' && routeHint.trim() && <div className="kvmflow-hint">{t('限定路线：','Route: ')}{routeHint}</div>}
    <div className="kvmflow-hint">{engine==='cua'
      ? t('会操作真机并保存截图。请勿输入密码；需要人工接管时请选择面板 AI。','Controls the device and saves screenshots. Do not enter secrets. For takeover, use Panel AI.')
      : t('会操作真机并保存截图。输入密码前请先选择隐私接管。','Controls the device and saves screenshots. Use private takeover before entering secrets.')}</div>
    <Btn kind="primary" icon={startIcon} disabled={!deviceId || !!busy || !goal.trim() || invalidLimit || cuaRunning || !!state.activeRecording}
      onClick={start}>{startLabel}</Btn>
  </div>;
}
