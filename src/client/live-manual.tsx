import { createElement as h, useState } from 'react';
import { Btn, Field, formatDateTime } from './ui';
import type { LiveContext } from './live-context';

interface ManualFormProps {
  shared: LiveContext;
}

/** Name and start a human demonstration; every input is recorded as evidence. */
export function ManualStartForm({ shared }: ManualFormProps): any {
  const { deviceId, busy, t, runRpc, refresh, notify } = shared;
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  return h('div', { className: 'kvmflow-col' },
    h(Field, { label: t('录制名称', 'Recording name') },
      h('input', {
        className: 'kvmflow-input', value: name,
        placeholder: t('例如：进入 BIOS 开启虚拟化', 'e.g. Enter BIOS and enable virtualization'),
        onChange: (event: any) => setName(event.target.value),
      }),
    ),
    h(Field, { label: t('录制说明', 'Recording description') },
      h('textarea', {
        className: 'kvmflow-input kvmflow-textarea compact', value: description,
        placeholder: t('这次录制要完成什么？', 'What should this recording accomplish?'),
        onChange: (event: any) => setDescription(event.target.value),
      }),
    ),
    h(Btn, {
      kind: 'primary',
      disabled: deviceId === '' || busy !== '',
      onClick: async () => {
        const value = await runRpc(t('开始录制', 'Start recording'), 'record.start', {
          deviceId,
          name: name || t('未命名录制', 'Untitled recording'),
          description,
        });
        if (value !== undefined) {
          notify(t('录制已开始，操作画面会自动记录。', 'Recording started; your input is captured.'), 'ok');
          setName('');
          setDescription('');
          await refresh();
        }
      },
    }, t('开始录制', 'Start recording')),
    h('p', { className: 'kvmflow-hint' }, t('录制期间所有键盘、鼠标和文本操作都会写入事件流，并在操作前后保存截图。', 'Every keyboard, mouse, and text action is stored with before/after screenshots.')),
  );
}

interface ManualActiveProps {
  shared: LiveContext;
  recording: any;
  onSaved: (id: string) => void;
  onReview: (session: { recordingId: string }) => void;
}

/** Controls for a recording currently owned by this device. */
export function ManualActiveRecording({ shared, recording, onSaved, onReview }: ManualActiveProps): any {
  const { t, deviceId, runRpc, refresh, notify } = shared;
  const draft = shared.recordDraft;
  const setDraft = shared.setRecordDraft;
  const setStepName = (value: string) => setDraft({ ...draft, stepName: value });
  const setStepDesc = (value: string) => setDraft({ ...draft, stepDesc: value });
  return h('div', { className: 'kvmflow-col' },
    h('div', { className: 'kvmflow-kv' },
      h('dt', null, t('名称', 'Name')), h('dd', null, recording.name),
      h('dt', null, t('事件', 'Events')), h('dd', null, String(recording.eventCount)),
      h('dt', null, t('步骤', 'Steps')), h('dd', null, String(recording.stepCount)),
      h('dt', null, t('开始', 'Started')), h('dd', null, formatDateTime(recording.startedAt)),
    ),
    h('div', { className: 'kvmflow-split' }),
    h(Field, { label: t('步骤名称', 'Step name') },
      h('input', {
        className: 'kvmflow-input', value: draft.stepName,
        placeholder: t('例如：打开 Advanced 菜单', 'e.g. Open the Advanced menu'),
        onChange: (event: any) => setStepName(event.target.value),
      }),
    ),
    h(Field, { label: t('步骤描述', 'Step description') },
      h('textarea', {
        className: 'kvmflow-input kvmflow-textarea compact', value: draft.stepDesc,
        placeholder: t('这一步完成什么，画面应该出现什么', 'What this step does and what should appear'),
        onChange: (event: any) => setStepDesc(event.target.value),
      }),
    ),
    h(Btn, {
      onClick: async () => {
        const value = await runRpc(t('标记步骤', 'Mark step'), 'record.markStep', { deviceId, name: draft.stepName || t('步骤', 'Step'), description: draft.stepDesc });
        if (value !== undefined) {
          setStepName('');
          setStepDesc('');
          notify(t('已保存步骤边界。', 'Step boundary saved.'), 'ok');
          await refresh();
        }
      },
    }, t('标记步骤', 'Mark step')),
    h(Btn, {
      kind: 'primary',
      onClick: async () => {
        const value = await runRpc(t('停止录制', 'Stop recording'), 'record.stop');
        if (value !== undefined) {
          onSaved(value.recording.id);
          notify(
            t('录制结束，已保存步骤与截图。', 'Recording stopped; steps and screenshots saved.'),
            'ok',
            { label: t('查看录制', 'Review recording'), onClick: () => onReview({ recordingId: value.recording.id }) },
          );
          await refresh();
        }
      },
    }, t('停止录制', 'Stop recording')),
  );
}
