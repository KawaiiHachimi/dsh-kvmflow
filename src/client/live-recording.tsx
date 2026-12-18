import { createElement as h } from 'react';
import { Btn, Card, cn, smartStatusLabel } from './ui';
import { AiStartForm } from './live-ai';
import { ManualActiveRecording, ManualStartForm } from './live-manual';
import { SmartSessionBody } from './live-smart';
import type { LiveContext } from './live-context';

interface RecordingCardProps {
  shared: LiveContext;
  recording: any;
  recordingElsewhere: boolean;
  runningHere: boolean;
  smartSession: any;
  smart: any;
  manualFinished: string;
  onManualSaved: (id: string) => void;
  mode: 'ai' | 'manual';
  setMode: (mode: 'ai' | 'manual') => void;
  cuaRunning: boolean;
  onReview: (session: { recordingId: string }) => void;
}

/**
 * The recording / AI control card: two modes (AI first, CUA default) plus the
 * existing smart session panel. While CUA runs the parent renders only the CUA
 * card, so this component is not mounted at all.
 */
export function RecordingCard(props: RecordingCardProps): any {
  const {
    shared, recording, recordingElsewhere, runningHere, smartSession, smart,
    manualFinished, onManualSaved, mode, setMode, cuaRunning, onReview,
  } = props;
  const { state, t } = shared;
  const title = smartSession === undefined ? t('录制', 'Recording') : t('AI 智能录制', 'AI smart recording');
  const subtitle = smartSession === undefined
    ? (recording === undefined ? undefined : t('录制中', 'recording'))
    : smartStatusLabel(t, smartSession.waitingForAgent ? 'waiting' : smartSession.status).label;

  let body: any;
  if (recordingElsewhere) {
    body = h('div', { className: 'kvmflow-actions' },
      h('span', { className: 'kvmflow-hint' }, t('另一台设备正在录制。', 'Recording on another device.')),
      h(Btn, { small: true, onClick: () => shared.setDeviceId(state.activeRecording.deviceId) }, t('切回录制设备', 'Return to recording device')),
    );
  } else if (runningHere && !smartSession) {
    body = h('div', { className: 'kvmflow-actions' },
      h('span', { className: 'kvmflow-hint' }, t('当前设备正在执行工作流。', 'A workflow is running on this device.')),
      h(Btn, { small: true, onClick: () => shared.setTab('runs') }, t('查看执行', 'View run')),
    );
  } else if (smartSession !== undefined) {
    body = h(SmartSessionBody, { shared, session: smartSession, recording, smart });
  } else if (recording !== undefined) {
    body = h(ManualActiveRecording, { shared, recording, onSaved: onManualSaved, onReview });
  } else {
    body = h('div', { className: 'kvmflow-col' },
      manualFinished && state.recordings.some((entry: any) => entry.id === manualFinished)
        ? h('div', { className: 'kvmflow-smart-banner ok' }, t('人工录制已保存', 'Manual recording saved'),
          h(Btn, { kind: 'primary', icon: 'sparkles', onClick: () => onReview({ recordingId: manualFinished }) },
            t('审阅并智能编排', 'Review and arrange')))
        : null,
      h('div', { className: 'kvmflow-mode-tabs', role: 'tablist', 'aria-label': t('录制模式', 'Recording mode') },
        h('button', {
          type: 'button',
          role: 'tab',
          className: cn('kvmflow-mode-tab', mode === 'ai' ? 'active' : ''),
          'aria-selected': mode === 'ai',
          onClick: () => setMode('ai'),
        }, t('AI 录制', 'AI recording')),
        h('button', {
          type: 'button',
          role: 'tab',
          className: cn('kvmflow-mode-tab', mode === 'manual' ? 'active' : ''),
          'aria-selected': mode === 'manual',
          onClick: () => setMode('manual'),
        }, t('人工录制', 'Manual')),
      ),
      mode === 'ai'
        ? h(AiStartForm, { shared, cuaRunning })
        : h(ManualStartForm, { shared }),
    );
  }

  return h(Card, { icon: 'record', title, subtitle }, body);
}
