import * as React from 'react';
import { createElement as h, useEffect, useState, useCallback, useRef } from 'react';
import { cn, icon, Btn, formatDateTime, ConfirmButton, Empty, ImageThumb, Modal, Field } from './ui';
import { executionRoute } from '../shared/models';
import type { PanelContext } from './panel-context';

export function WorkflowsTab(shared: PanelContext) {
  const { state, runRpc, rpc, refresh, busy, t, notify, setTab } = shared;
  const workflows: any[] = state.workflows ?? [];
  const draft = shared.workflowDraft;
  const setDraft = shared.setWorkflowDraft;
  const selectedId: string = draft.id !== '' && workflows.some((entry: any) => entry.id === draft.id) ? draft.id : (workflows[0]?.id ?? '');
  const setSelectedId = useCallback((id: string) => setDraft((current: any) => ({ ...current, id })), [setDraft]);
  const [filter, setFilter] = useState('');
  const [dirty, markDirty] = useState(false);
  const setDirty = useCallback((value:boolean) => {
    markDirty(value);
    shared.setEditorDirty(value);
  }, [shared.setEditorDirty]);
  const [listOpen, setListOpen] = useState(true);
  useEffect(() => { if (!selectedId) setListOpen(true); }, [selectedId]);
  const [pendingSwitchId, setPendingSwitchId] = useState('');
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeName, setComposeName] = useState('');
  const [composeMode, setComposeMode] = useState('subflow');
  const [composeItems, setComposeItems] = useState([]);
  const [editorPrefill, setEditorPrefill] = useState(undefined);
  const [dragWfId, setDragWfId] = useState('');
  const [dropTarget, setDropTarget] = useState(undefined as undefined | { id: string; after: boolean });
  // User-defined stable order (new ids appended). Selecting or editing never reorders.
  const readOrder = (): string[] => {
    try {
      const raw = JSON.parse(window.localStorage.getItem('kvmflow.workflowOrder') ?? '[]');
      return Array.isArray(raw) ? raw.filter((id: unknown) => typeof id === 'string') : [];
    } catch { return []; }
  };
  const [order,setOrder] = useState(readOrder);
  const orderedWorkflows = React.useMemo(() => {
    const byId = new Map(workflows.map((entry: any) => [entry.id, entry] as [string, any]));
    const result: any[] = [];
    for (const id of order) {
      const entry = byId.get(id);
      if (entry !== undefined) { result.push(entry); byId.delete(id); }
    }
    for (const entry of workflows) if (byId.has(entry.id)) result.push(entry);
    return result;
  },[order,workflows]);
  const reorderWorkflows = (draggedId: string, targetId: string, after: boolean): void => {
    const ids = orderedWorkflows.map((entry: any) => entry.id).filter((id: string) => id !== draggedId);
    const at = ids.indexOf(targetId);
    if (at < 0) return;
    ids.splice(after ? at + 1 : at, 0, draggedId);
    try { window.localStorage.setItem('kvmflow.workflowOrder', JSON.stringify(ids)); } catch { /* ignore */ }
    setOrder(ids);
  };
  const importInputRef = useRef(null);
  useEffect(() => {
    const request = shared.runPrefill;
    if (request === undefined || request === null) return;
    setEditorPrefill(request);
    setSelectedId(request.targetWorkflowId);
    setListOpen(true);
    shared.setRunPrefill(undefined);
  }, [shared.runPrefill]);
  const importYamlFile = async (file: File | undefined): Promise<void> => {
    if (file === undefined) return;
    let text = '';
    try {
      text = await file.text();
    } catch (error: any) {
      notify(error?.message ?? t('无法读取所选文件。', 'Could not read the selected file.'), 'err');
      return;
    }
    if (text.trim() === '') {
      notify(t('所选 YAML 文件为空。', 'The selected YAML file is empty.'), 'warn');
      return;
    }
    const value = await runRpc(t('导入工作流', 'Import workflow'), 'flow.save', { yaml: text });
    if (value !== undefined) {
      setDirty(false);
      await refresh();
      setSelectedId(value.document.id);
      notify(t(`已导入工作流“${value.document.name}”。`, `Imported workflow "${value.document.name}".`), 'ok');
    }
  };
  const select = (id: string): void => {
    if (id === selectedId) return;
    if (dirty) {
      setPendingSwitchId(id);
      return;
    }
    setSelectedId(id);
  };
  const validWorkflows = workflows.filter((entry: any) => !entry.error && !entry.fixed);
  const openCompose = (): void => {
    setComposeName(t('组合工作流', 'Composed workflow'));
    setComposeMode('subflow');
    setComposeItems(selectedId !== '' && validWorkflows.some((w: any) => w.id === selectedId)
      ? [{ key: `${Date.now()}-0`, workflowId: selectedId, onFailure: 'pause' }]
      : []);
    setComposeOpen(true);
  };
  const addComposeItem = (workflowId: string): void => {
    setComposeItems((list: any[]) => [...list, { key: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, workflowId, onFailure: 'pause' }]);
  };
  const moveComposeItem = (index: number, delta: number): void => {
    setComposeItems((list: any[]) => {
      const target = index + delta;
      if (target < 0 || target >= list.length) return list;
      const next = [...list];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };
  const submitCompose = async (): Promise<void> => {
    if (composeItems.length === 0) return;
    const value = await runRpc(t('组合工作流', 'Compose workflows'), 'flow.compose', {
      name: composeName.trim() || t('组合工作流', 'Composed workflow'),
      deviceId: shared.deviceId || undefined,
      mode: composeMode,
      items: composeItems.map((item: any) => ({ workflowId: item.workflowId, onFailure: item.onFailure })),
    });
    if (value !== undefined) {
      setComposeOpen(false);
      setDirty(false);
      await refresh();
      setSelectedId(value.document.id);
      notify(
        composeMode === 'subflow'
          ? t('已生成引用编排大工作流。', 'Composed workflow created (subflow chain).')
          : t('已展平合并为独立大工作流。', 'Workflows merged into one standalone graph.'),
        'ok',
      );
    }
  };
  const create = async (): Promise<void> => {
    const value = await runRpc(t('新建工作流', 'Create workflow'), 'workflow.create', { name: t('新工作流', 'New workflow'), deviceId: shared.deviceId || undefined });
    if (value !== undefined) {
      await refresh();
      setSelectedId(value.document.id);
      notify(t('已创建工作流：先判断画面，再在画布上接着搭建。', 'Workflow created: it checks the screen first; build on from there.'), 'ok');
    }
  };
  const remove = async (id: string): Promise<void> => {
    const value = await runRpc(t('删除工作流', 'Delete workflow'), 'workflow.delete', { id });
    if (value !== undefined) {
      notify(t('工作流已删除。', 'Workflow removed.'), 'ok');
      if (id === selectedId) setSelectedId('');
      await refresh();
    }
  };
  const activeRun = state.activeRun ?? undefined;
  const runDisabledReason = shared.deviceId === ''
    ? t('先选择 KVM 设备', 'Select a KVM device first')
    : activeRun !== undefined && activeRun !== null
      ? t('已有执行进行中', 'A run is already active')
      : state.activeRecording?.deviceId === shared.deviceId ? t('请先停止此设备的录制', 'Stop recording this device first')
      : state.controls?.[shared.deviceId] && state.controls[shared.deviceId].source !== 'idle' ? t('设备正忙，请等当前任务结束。','The device is busy. Wait for the current task to finish.') : undefined;
  const onRun = async (inputs: Record<string, unknown>, options?: { startNode?: string; strictReplay?: boolean; expected?: string; autoHot?: boolean }): Promise<boolean> => {
    const value = await runRpc(t('启动执行', 'Start run'), 'run.start', {
      workflowId: selectedId,
      deviceId: shared.deviceId,
      inputs,
      ...(options?.autoHot ? { autoHot: true } : {}),
      ...(options?.strictReplay ? { strictReplay: true, expected: options.expected } : {}),
      ...(options?.startNode === undefined ? {} : { startNode: options.startNode }),
    });
    if (value !== undefined) {
      notify(
        value.run.status === 'armed'
          ? t('已就绪：现在按下目标机电源键。', 'Armed: press the target power button now.')
          : t('执行已启动。', 'Run started.'),
        'ok',
        { label: t('查看执行', 'Supervise run'), onClick: () => setTab('runs') },
      );
      await refresh();
      return true;
    }
    return false;
  };
  const askAi = async (doc: any): Promise<void> => {
    const prompt = [
      `请编辑 KVMFlow 工作流 ${doc.id}（当前名称：${doc.name}）。`,
      '先调用 kvmflow_flow_catalog 了解节点类型，再用 kvmflow_workflow_get 读取当前图和问题列表。',
      '用 kvmflow_flow_patch 做小步修改（add_node / update_node / connect / remove_node），不要整篇重写；画面不确定的地方用 vision_classify 或 if 分支，等待用 wait_until，视觉轮询可开启 limits.smartWait，失败要有 error 出口或 human 节点，所有路径都要到达 end。',
      '不自动试跑或在目标机测试节点。完成后总结你改了哪些节点和连线。',
      '如果最近的运行卡住过，先用 kvmflow_run_status 看 trace 和日志定位原因；为关键结果添加明确的画面核验，结果不明时不重复提交，点击用 target 和 context 唯一定位，不要通过调整固定坐标来修复，可变值改为 inputs。',
      '',
      '我的修改目标：',
    ].join('\n');
    await shared.handPrompt(
      prompt,
      t('编辑提示已填入新会话，请点击发送。', 'Send the prepared editing prompt in the new session.'),
      t('无法自动创建会话，提示词已显示在下方，请手动复制。', 'Could not open a session automatically; copy the prompt shown below.'),
    );
  };
  const needle = filter.trim().toLowerCase();
  const visible = orderedWorkflows.filter((entry: any) => needle === '' || `${entry.name} ${entry.id} ${entry.description ?? ''}`.toLowerCase().includes(needle));
  const Editor = shared.flowUi.FlowEditor;
  return h('div', { className: cn('kvmflow-wf', listOpen ? '' : 'collapsed') },
    h('aside', { className: 'kvmflow-wf-list', 'aria-label': t('工作流列表', 'Workflows') },
      h('div', { className: 'kvmflow-wf-list-head' },
        h('span', { className: 'kvmflow-wf-list-title kvmflow-inline-icon' }, icon('workflow', 15), t('工作流', 'Workflows'), h('span', { className: 'kvmflow-hint' }, ` ${workflows.length}`)),
        selectedId && h('button', { type: 'button', className: 'kvmflow-icon-btn kvmflow-icon-btn-sm', onClick: () => setListOpen(false), title: t('收起列表', 'Collapse the list'), 'aria-label': t('收起列表', 'Collapse the list') }, icon('back', 14)),
      ),
      h('div', { className: 'kvmflow-actions' },
        <Btn kind="primary" small icon="plus" onClick={create} disabled={!!busy || dirty}>{t('新建', 'New')}</Btn>,
        <Btn small icon="download" title={t('导入 YAML','Import YAML')} onClick={()=>importInputRef.current?.click()} disabled={!!busy || dirty}>{t('导入','Import')}</Btn>,
        <Btn small icon="layers" onClick={openCompose} disabled={!!busy || dirty || !validWorkflows.length}
          title={!validWorkflows.length ? t('需要可编辑的工作流','Requires an editable workflow') : undefined}>{t('组合','Compose')}</Btn>,
        h('input', {
          ref: importInputRef,
          type: 'file',
          accept: '.yaml,.yml,text/yaml,text/plain',
          style: { display: 'none' },
          'aria-label': t('选择要导入的 YAML 文件', 'Choose a YAML file to import'),
          onChange: (event: any) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            void importYamlFile(file);
          },
        }),
      ),
      workflows.length > 4 || filter ? h('div', { className: 'kvmflow-search' }, icon('search', 13), h('input', { type:'search', className: 'kvmflow-input', placeholder: t('搜索工作流…', 'Search workflows…'), value: filter, onChange: (event: any) => setFilter(event.target.value) })) : null,
      workflows.length > 0 && !visible.length ? <Empty>{t('没有匹配的工作流。','No matching workflows.')}</Empty> : null,
      workflows.length === 0
        ? h('div', { className: 'kvmflow-wf-empty' },
          h('p', null, t('还没有工作流。', 'No workflows yet.')),
          h('p', { className: 'kvmflow-hint' }, t('在画布上新建，或从“实时控制”录制后生成。', 'Build on the canvas or record a demonstration in Live.')),
          h(Btn, { small: true, icon: 'record', onClick: () => setTab('live') }, t('去录制', 'Go record')),
        )
        : h('div', { className: 'kvmflow-wf-items' }, visible.map((entry: any) => h('div', {
          key: entry.id,
          role: 'button',
          tabIndex: 0,
          className: cn(
            'kvmflow-wf-item',
            entry.id === selectedId ? 'selected' : '',
            entry.error ? 'invalid' : '',
            dragWfId === entry.id ? 'dragging' : '',
            dropTarget?.id === entry.id && dragWfId !== entry.id ? (dropTarget.after ? 'drop-after' : 'drop-before') : '',
          ),
          draggable: true,
          onDragStart: (event: any) => { setDragWfId(entry.id); event.dataTransfer.effectAllowed = 'move'; try { event.dataTransfer.setData('text/plain', entry.id); } catch { /* ignore */ } },
          onDragEnd: () => { setDragWfId(''); setDropTarget(undefined); },
          onDragOver: (event: any) => {
            if (dragWfId === '' || dragWfId === entry.id) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            const rect = event.currentTarget.getBoundingClientRect();
            const after = event.clientY > rect.top + rect.height / 2;
            if (dropTarget?.id !== entry.id || dropTarget.after !== after) setDropTarget({ id: entry.id, after });
          },
          onDrop: (event: any) => {
            event.preventDefault();
            const dragged = dragWfId || event.dataTransfer.getData('text/plain');
            if (dragged !== '' && dragged !== entry.id) reorderWorkflows(dragged, entry.id, dropTarget?.after ?? false);
            setDragWfId('');
            setDropTarget(undefined);
          },
          onClick: () => select(entry.id),
          onKeyDown: (event: any) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(entry.id); } },
        },
          h('span', { className: 'kvmflow-wf-handle', title: t('拖动调整顺序', 'Drag to reorder'), 'aria-hidden': true }, icon('grip', 12)),
          h('div', { className: 'kvmflow-wf-item-name' },
            activeRun?.workflowId === entry.id ? h('span', { className: 'kvmflow-dot on', title: t('执行中', 'running') }) : null,
            h('span', null, entry.name),
          ),
          entry.error
            ? h('div', { className: 'kvmflow-wf-item-meta err' }, entry.error)
            : h('div', { className: 'kvmflow-wf-item-meta' },
              t(`${entry.stepCount} 个节点`, `${entry.stepCount} nodes`),
              (entry.branchCount ?? 0) > 0 ? ` · ${t(`${entry.branchCount} 个分支`, `${entry.branchCount} branches`)}` : '',
              entry.fixed ? t(' · 固定版本', ' · Fixed') : '',
              entry.hasBios ? ' · BIOS' : '',
              (entry.issueCount ?? 0) > 0 ? h('span', { className: 'kvmflow-wf-issues' }, ` · ${t(`${entry.issueCount} 个问题`, `${entry.issueCount} issues`)}`) : null,
            ),
          h('div', { className: 'kvmflow-wf-item-foot' },
            h('span', { className: 'kvmflow-hint' }, formatDateTime(entry.updatedAt)),
            entry.id === selectedId ? h(ConfirmButton, {
              kind: 'danger',
              small: true,
              disabled: busy !== '',
              confirmTitle: t('删除工作流', 'Delete workflow'),
              confirmLabel: t(`确定要删除工作流“${entry.name}”吗？`, `Delete workflow "${entry.name}"?`),
              confirmDetail: t('该工作流的 YAML、画布布局及参考图资产将被永久删除。', 'Its YAML, canvas layout, and reference assets will be permanently deleted.'),
              confirmAction: t('删除', 'Delete'),
              cancelLabel: t('取消', 'Cancel'),
              onConfirm: () => { void remove(entry.id); },
            }, t('删除', 'Delete')) : null,
          ),
        ))),
    ),
    h('section', { className: 'kvmflow-wf-main' },
      selectedId === ''
        ? h(Empty, null, t('从左侧选择或新建工作流。', 'Select or create a workflow on the left.'))
        : h(Editor, {
          key: selectedId, settingsModel: executionRoute(state.settings ?? {}).model, repairModel: state.settings?.repairModel,
          leading: listOpen ? undefined : h('button', {
            type: 'button',
            className: 'kvmflow-icon-btn kvmflow-icon-btn-sm',
            onClick: () => setListOpen(true),
            title: t('展开工作流列表', 'Show the workflow list'),
            'aria-label': t('展开工作流列表', 'Show the workflow list'),
          }, icon('right', 14)),
          rpc,
          t,
          workflowId: selectedId,
          remoteUpdatedAt: workflows.find((entry:any)=>entry.id===selectedId)?.updatedAt,
          workflows: workflows.filter((entry: any) => !entry.error && !entry.fixed).map((entry: any) => ({ id: entry.id, name: entry.name })),
          deviceId: shared.deviceId,
          run: activeRun?.workflowId === selectedId ? activeRun : undefined,
          hotEdit: activeRun?.awaiting?.hot && (activeRun.workflowId === selectedId ||
            activeRun.awaiting.hot.candidates.some((c: any) => c.id === selectedId))
            ? { nodeId: activeRun.awaiting.nodeId, back: () => {
              setDraft((d: any) => ({ ...d, hotChoice: { pause: activeRun.awaiting.hot.id, id: selectedId } }));
              setTab('runs');
            } } : undefined,
          compact: shared.compact === true,
          runDisabledReason,
          ...(editorPrefill !== undefined && editorPrefill.workflowId === selectedId ? { runPrefill: editorPrefill } : {}),
          notify,
          onRun,
          onFork: async () => {
            const copy = await runRpc(t('复制为草稿', 'Copy to draft'), 'flow.fork', { id: selectedId });
            if (copy) { await refresh(); setSelectedId(copy.document.id); }
          },
          onAskAi: (doc: any) => { void askAi(doc); },
          onDelete: () => { void remove(selectedId); },
          onSaved: () => { void refresh(); },
          onDirtyChange: setDirty,
          renderThumb: (path: string | undefined, label: string) => h(ImageThumb, { key: `${path}-${label}`, shared, path, label }),
        }),
    ),
    h(Modal, {
      open: pendingSwitchId !== '',
      title: t('放弃未保存的修改？', 'Discard unsaved edits?'),
      onClose: () => setPendingSwitchId(''),
      footer: h(React.Fragment, null,
        h(Btn, { onClick: () => setPendingSwitchId('') }, t('继续编辑', 'Keep editing')),
        h(Btn, {
          kind: 'danger',
          onClick: () => {
            const target = pendingSwitchId;
            setPendingSwitchId('');
            setDirty(false);
            setSelectedId(target);
          },
        }, t('放弃并切换', 'Discard & switch')),
      ),
    },
      h('p', { className: 'kvmflow-modal-msg' }, t('当前工作流还有未保存的修改（可能存在错误未能自动保存），切换将会丢失这些更改。', 'The current workflow has unsaved changes (possibly blocked by errors). Switching will discard them.')),
    ),
    h(Modal, {
      open: composeOpen,
      wide: true,
      title: t('组合多个工作流', 'Compose workflows'),
      subtitle: t('自由搭配多个工作流的顺序，合并生成一个新的大工作流。', 'Pick workflows in any order and combine them into one new workflow.'),
      onClose: () => setComposeOpen(false),
      footer: h(React.Fragment, null,
        h('span', { className: 'kvmflow-hint', style: { marginRight: 'auto' } },
          t(`已编排 ${composeItems.length} 个环节`, `${composeItems.length} stage${composeItems.length === 1 ? '' : 's'} selected`),
        ),
        h(Btn, { onClick: () => setComposeOpen(false) }, t('取消', 'Cancel')),
        h(Btn, { kind: 'primary', icon: 'layers', disabled: busy !== '' || composeItems.length === 0, onClick: () => { void submitCompose(); } }, t('生成大工作流', 'Create composed workflow')),
      ),
    },
      h(Field, { label: t('新工作流名称', 'New workflow name') },
        h('input', { className: 'kvmflow-input', value: composeName, placeholder: t('例如：装机全流程（BIOS → OOBE → 打印机）', 'e.g. Full setup (BIOS -> OOBE -> Printer)'), onChange: (event: any) => setComposeName(event.target.value) }),
      ),
      h('div', { className: 'kvmflow-compose-modes', role: 'radiogroup', 'aria-label': t('组合模式', 'Compose mode') },
        h('button', {
          type: 'button',
          role: 'radio',
          'aria-checked': composeMode === 'subflow',
          className: cn('kvmflow-compose-mode', composeMode === 'subflow' ? 'on' : ''),
          onClick: () => setComposeMode('subflow'),
        },
          h('span', { className: 'kvmflow-compose-mode-title' }, t('引用编排（Subflow）', 'Subflow chain')),
          h('span', { className: 'kvmflow-hint' }, t('每个工作流占一个节点，画布清爽；原工作流改动后自动同步。', 'One subflow node per stage; compact canvas, stays synced with child edits.')),
        ),
        h('button', {
          type: 'button',
          role: 'radio',
          'aria-checked': composeMode === 'inline',
          className: cn('kvmflow-compose-mode', composeMode === 'inline' ? 'on' : ''),
          onClick: () => setComposeMode('inline'),
        },
          h('span', { className: 'kvmflow-compose-mode-title' }, t('展平合并（独立大图）', 'Inline merge')),
          h('span', { className: 'kvmflow-hint' }, t('把所有节点合进同一张画布，互相独立，可自由跨段增删分支。', 'Flattens every node into one standalone graph you can freely rewire.')),
        ),
      ),
      h('div', { className: 'kvmflow-compose-grid' },
        h('div', { className: 'kvmflow-compose-col' },
          h('div', { className: 'kvmflow-compose-col-head' },
            h('span', null, t('可选工作流', 'Available workflows')),
            h('span', null, String(validWorkflows.length)),
          ),
          validWorkflows.length === 0
            ? h('div', { className: 'kvmflow-hint' }, t('没有可用的工作流。', 'No valid workflows available.'))
            : validWorkflows.map((wf: any) => h('div', { key: wf.id, className: 'kvmflow-compose-item' },
              h('div', { className: 'kvmflow-compose-item-info' },
                h('div', { className: 'kvmflow-compose-item-name' }, wf.name),
                h('div', { className: 'kvmflow-hint' }, t(`${wf.stepCount} 个节点`, `${wf.stepCount} nodes`)),
              ),
              h(Btn, { small: true, icon: 'plus', onClick: () => addComposeItem(wf.id) }, t('加入', 'Add')),
            )),
        ),
        h('div', { className: 'kvmflow-compose-col' },
          h('div', { className: 'kvmflow-compose-col-head' },
            h('span', null, t('执行顺序（可重复加入）', 'Execution order (repeats allowed)')),
            composeItems.length > 0 ? h('button', { type: 'button', className: 'kf-link', onClick: () => setComposeItems([]) }, t('清空', 'Clear')) : null,
          ),
          composeItems.length === 0
            ? h('div', { className: 'kvmflow-hint', style: { padding: '16px 4px', textAlign: 'center' } }, t('点击左侧“+ 加入”按顺序编排。', 'Click "+ Add" on the left to build the sequence.'))
            : composeItems.map((item: any, index: number) => {
              const wf = validWorkflows.find((entry: any) => entry.id === item.workflowId);
              return h('div', { key: item.key, className: 'kvmflow-compose-item kvmflow-compose-selected' },
                h('div', { className: 'kvmflow-compose-selected-top' },
                  h('span', { className: 'kvmflow-compose-index' }, String(index + 1)),
                  h('div', { className: 'kvmflow-compose-item-info' },
                    h('div', { className: 'kvmflow-compose-item-name' }, wf?.name ?? item.workflowId),
                  ),
                  h(Btn, { small: true, iconOnly: true, disabled: index === 0, onClick: () => moveComposeItem(index, -1), title: t('上移', 'Move up'), 'aria-label': t('上移', 'Move up') }, h('span', { className: 'kf-flip-up' }, icon('down', 12))),
                  h(Btn, { small: true, iconOnly: true, disabled: index === composeItems.length - 1, onClick: () => moveComposeItem(index, 1), title: t('下移', 'Move down'), 'aria-label': t('下移', 'Move down') }, icon('down', 12)),
                  h(Btn, { small: true, kind: 'danger', iconOnly: true, onClick: () => setComposeItems((list: any[]) => list.filter((_: any, i: number) => i !== index)), title: t('移除', 'Remove'), 'aria-label': t('移除', 'Remove') }, icon('close', 12)),
                ),
                h('div', { className: 'kvmflow-row', style: { justifyContent: 'space-between' } },
                  h('span', { className: 'kvmflow-hint' }, t('该段失败时：', 'On stage failure:')),
                  h('select', {
                    className: 'kvmflow-select kvmflow-inline-select',
                    style: { height: '24px', fontSize: '11px' },
                    value: item.onFailure,
                    onChange: (event: any) => setComposeItems((list: any[]) => list.map((entry: any, i: number) => (i === index ? { ...entry, onFailure: event.target.value } : entry))),
                  },
                    h('option', { value: 'pause' }, t('暂停等待人工', 'Pause for operator')),
                    h('option', { value: 'continue' }, t('忽略并进入下一段', 'Continue to next stage')),
                    h('option', { value: 'abort' }, t('中止整个流程', 'Abort the whole run')),
                  ),
                ),
              );
            }),
        ),
      ),
    ),
  );
}
