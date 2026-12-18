import * as React from 'react';
import { createElement as h, useEffect, useState } from 'react';
import { Card, Btn, cn, ConfirmButton, Modal, Field } from './ui';
import { ModelSettings } from './model-settings';
import { hardwareNames } from '../shared/hardware';
import type { PanelContext } from './panel-context';

/**
 * Coerce a typed device origin into an absolute http(s) URL, mirroring the
 * Host's rule: a bare IP or host defaults to http:// and a trailing slash is
 * dropped, while a path prefix is kept.
 */
function normalizeBaseUrlInput(raw: string): string {
  const text = (raw ?? '').trim();
  if (text === '') return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  try {
    const url = new URL(withScheme);
    if (url.hostname === '') return text;
    const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.host}${path}`;
  } catch {
    return text;
  }
}

export function SettingsTab(shared: PanelContext) {
  const { state, rpc, runRpc, refresh, t } = shared;
  const [settings, setSettings] = useState(state.settings ?? {
    aiAutoDecide: false, aiAutoRepair: true, aiDecideAfterSec: 10, reasoningEffort: '',
  });
  const [saveStatus, setSaveStatus] = useState('idle');
  useEffect(() => {
    if (state.settings !== undefined && state.settings !== null) setSettings(state.settings);
  }, [state.settings]);
  const save = async (patch: any): Promise<void> => {
    if (saveStatus === 'saving') return;
    setSaveStatus('saving');
    const value = await runRpc(t('保存设置', 'Save settings'), 'settings.set', { settings: patch });
    if (value === undefined) {
      setSettings(state.settings ?? settings);
      setSaveStatus('error');
      return;
    }
    setSettings(value.settings);
    await refresh();
    setSaveStatus('saved');
  };
  // Schema-driven sections so new settings only need another item here.
  const sections = [
    {
      id: 'ai',
      title: t('AI 自动化', 'AI automation'),
      items: [
        { kind: 'checkbox', key: 'aiAutoDecide', label: t('等待超时后允许 AI 选择已授权的下一步', 'Let AI choose an authorized next step after a timeout') },
        { kind: 'checkbox', key: 'aiAutoRepair', label: t('遇阻时自动分析并另存草稿，不自动应用', 'Analyze blocks and save draft suggestions without applying them') },
        { kind: 'number', key: 'aiDecideAfterSec', label: t('AI 等待时间（秒）', 'AI delay (s)'), min: 3, max: 600 },
      ],
    },
  ];
  const renderItem = (item: any) => {
    if (item.kind === 'checkbox') {
      return h('label', { key: item.key, className: 'kvmflow-checkline' },
        h('input', {
          type: 'checkbox',
          checked: settings[item.key] === true || (item.key === 'aiAutoRepair' && settings[item.key] !== false),
          onChange: (event: any) => { void save({ [item.key]: event.target.checked }); },
        }),
        h('span', null, item.label),
      );
    }
    if (item.kind === 'number') {
      if (!settings.aiAutoDecide && !settings.aiAutoRepair) return null;
      return h('label', { key: item.key, className: 'kvmflow-settings-field' },
        h('span', null, item.label),
        h('input', {
          className: 'kvmflow-input',
          type: 'number',
          min: item.min,
          max: item.max,
          key: settings[item.key] ?? 10,
          defaultValue: settings[item.key] ?? 10,
          disabled: item.disabled === undefined ? false : item.disabled(settings),
          onBlur: (event: any) => {
            const previous = settings[item.key] ?? 10;
            const raw = event.currentTarget.valueAsNumber;
            const seconds = Number.isFinite(raw) ? Math.min(item.max, Math.max(item.min, Math.round(raw))) : previous;
            event.currentTarget.value = String(seconds);
            if (seconds !== previous) void save({ [item.key]: seconds });
          },
        }),
      );
    }
    return null;
  };
  return h(Card, { icon: 'gear', title: t('设置', 'Settings'), subtitle: saveStatus === 'saving' ? t('正在保存…', 'Saving…') : saveStatus === 'error' ? t('保存失败', 'Save failed') : saveStatus === 'saved' ? t('已保存', 'Saved') : undefined },
    h('fieldset', { className: 'kvmflow-settings', disabled: saveStatus === 'saving' },
      h(ModelSettings, {settings,rpc,t,save}),
      sections.map(section => h('div', { key: section.id, className: 'kvmflow-settings-group' },
        h('div', { className: 'kvmflow-settings-group-title' }, section.title),
        section.items.map(renderItem),
      )),
    ),
  );
}

export function DevicesTab(shared: PanelContext) {
  const { state, deviceId, setDeviceId, runRpc, refresh, busy, t } = shared;
  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState('');
  const EMPTY_FORM = {
    driver: 'linkr', name: '', baseUrl: '', token: '', notes: '',
    webUsername: '', webPassword: '', fingerprint: '',
  };
  const [form, setForm] = useState(EMPTY_FORM);
  const secure = form.driver !== 'linkr';
  const [pendingPin, setPendingPin] = useState('');
  const readPin = async () => {
    const value = await runRpc(t('读取设备证书', 'Inspect certificate'), 'device.certificate', { baseUrl: form.baseUrl });
    if (value) setPendingPin(value.fingerprint);
  };
  const editingDevice = (state.devices ?? []).find((device: any) => device.id === editingId);
  const openAdd = (): void => {
    setEditingId('');
    setPendingPin('');
    setForm(EMPTY_FORM);
    setModalOpen(true);
  };
  const openEdit = (device: any): void => {
    setEditingId(device.id);
    setPendingPin('');
    setForm({
      fingerprint: device.fingerprint ?? '',
      driver: device.driver ?? 'linkr',
      name: device.name ?? '',
      baseUrl: device.baseUrl ?? '',
      token: '',
      notes: device.notes ?? '',
      webUsername: device.username ?? '',
      webPassword: '',
    });
    setModalOpen(true);
  };
  const closeModal = (): void => {
    setModalOpen(false);
    setPendingPin('');
    setEditingId('');
    setForm(EMPTY_FORM);
  };
  const save = async (): Promise<void> => {
    if (editingId === '') {
      const value = await runRpc(t('添加设备', 'Add device'), 'device.add', {
        name: form.name,
        driver: form.driver,
        ...(secure ? { fingerprint: form.fingerprint } : {}),
        baseUrl: form.baseUrl,
        token: form.token,
        notes: form.notes,
        username: form.webUsername,
        ...(form.webPassword === '' ? {} : { password: form.webPassword }),
      });
      if (value !== undefined) {
        shared.notify(t('设备已添加', 'Device added'), 'ok');
        if (value.device?.id !== undefined) setDeviceId(value.device.id);
        closeModal();
        await refresh();
      }
    } else {
      // The frame mapping is detected from arriving frames, never typed:
      // saving the form must not overwrite a measurement.
      const patch: any = {
        id: editingId,
        name: form.name,
        driver: form.driver,
        ...(secure ? { fingerprint: form.fingerprint } : {}),
        baseUrl: form.baseUrl,
        notes: form.notes,
        username: form.webUsername,
      };
      if (typeof form.token === 'string' && form.token.trim() !== '') patch.token = form.token.trim();
      // An empty password field keeps the stored one, mirroring the token.
      if (typeof form.webPassword === 'string' && form.webPassword !== '') patch.password = form.webPassword;
      const value = await runRpc(t('保存设备', 'Save device'), 'device.update', patch);
      if (value !== undefined) {
        shared.notify(t('设备已保存', 'Device saved'), 'ok');
        closeModal();
        await refresh();
      }
    }
  };
  const remove = async (id: string): Promise<void> => {
    const value = await runRpc(t('删除设备', 'Remove device'), 'device.remove', { id });
    if (value !== undefined) {
      shared.notify(t('设备已删除', 'Device removed'), 'ok');
      if (deviceId === id) setDeviceId('');
      if (editingId === id) closeModal();
      await refresh();
    }
  };
  const identityChanged = editingId === '' || editingDevice?.baseUrl !== form.baseUrl || (editingDevice?.fingerprint ?? '') !== form.fingerprint;
  const canSave = busy === '' && form.baseUrl.trim() !== '' && (secure
    ? (!identityChanged || !!form.webPassword) && (!pendingPin || pendingPin === form.fingerprint)
    : editingId !== '' || form.token.trim() !== '');
  return h('div', null,
    h(Card, {
      icon: 'tune',
      title: t('KVM 设备', 'KVM devices'),
      subtitle: `${state.devices?.length ?? 0}`,
      actions: !state.devices.length ? undefined : [
        h(Btn, { kind: 'primary', icon: 'plus', onClick: openAdd, disabled: busy !== '' }, t('添加设备', 'Add device')),
      ],
    },
      (state.devices ?? []).length === 0
        ? h('div', { className: 'kvmflow-empty' },
          h('div', { style: { marginBottom: '10px' } }, t('还没有配置 IP-KVM 设备。支持同时管理多台设备并随时切换。', 'No IP-KVM devices yet. You can manage multiple devices and switch between them at any time.')),
          h(Btn, { kind: 'primary', icon: 'plus', onClick: openAdd }, t('添加第一台设备', 'Add your first device')),
        )
        : h('div', { className: 'kvmflow-col' }, (state.devices ?? []).map((device: any) => h('div', {
          key: device.id,
          className: cn('kvmflow-device', device.id === deviceId ? 'selected' : ''),
        },
          h('div', null,
            h('div', { className: 'kvmflow-device-name' }, device.name),
            h('div', { className: 'kvmflow-muted kvmflow-mono' }, device.baseUrl),
            h('div', { className: 'kvmflow-hint' }, [
              hardwareNames[device.driver],
              device.driver !== 'linkr' ? (device.fingerprint ? t('证书已固定', 'Pinned certificate') : 'HTTPS') : device.hasToken ? '' : t('缺少令牌', 'Missing token'),
              device.hasWebCredentials ? '' : device.driver==='linkr' ? t('无视频账号','No video account') : t('缺少密码','Missing password'),
              shared.deviceHealth[device.id]==='err' ? t('无法连接','Offline') : shared.deviceHealth[device.id]==='ok' ? t('已连接','Connected') : '',
              device.id === deviceId ? t('当前使用中', 'active') : '',
            ].filter(Boolean).join(' · ')),
            device.notes ? h('div', { className: 'kvmflow-hint' }, device.notes) : null,
            device.viewMapping === undefined ? null : h('div', { className: 'kvmflow-hint' }, t(
              `画面映射：左 ${Math.round(device.viewMapping.left * 100)}% 上 ${Math.round(device.viewMapping.top * 100)}% 右 ${Math.round(device.viewMapping.right * 100)}% 下 ${Math.round(device.viewMapping.bottom * 100)}%`,
              `view mapping: left ${Math.round(device.viewMapping.left * 100)}% top ${Math.round(device.viewMapping.top * 100)}% right ${Math.round(device.viewMapping.right * 100)}% bottom ${Math.round(device.viewMapping.bottom * 100)}%`,
            )),
          ),
          h('div', { className: 'kvmflow-actions' },
            shared.deviceHealth[device.id] === 'err' ? <Btn small icon="refresh" onClick={()=>shared.probe(device.id)} disabled={!!busy}>{t('重试','Retry')}</Btn> : null,
            h(Btn, { small: true, icon: 'tune', onClick: () => openEdit(device) }, t('编辑', 'Edit')),
            <details className="kvmflow-advanced kvmflow-library-tools">
              <summary>{t('更多','More')}</summary>
              {shared.deviceHealth[device.id] !== 'err' && <Btn small icon="link" disabled={!!busy} onClick={()=>shared.probe(device.id)}>{t('测试连接','Test connection')}</Btn>}
              {
            h(ConfirmButton, {
              kind: 'danger',
              disabled: busy !== '',
              confirmTitle: t('删除设备', 'Remove device'),
              confirmLabel: t(`确定要删除设备“${device.name}”吗？`, `Remove device "${device.name}"?`),
              confirmDetail: t('该设备的访问令牌与 Web 账号将一并从 devices.json 移除。', 'Its access token and web credentials will also be removed from devices.json.'),
              confirmAction: t('删除', 'Delete'),
              cancelLabel: t('取消', 'Cancel'),
              onConfirm: () => { void remove(device.id); },
            }, t('删除', 'Remove'))}
            </details>,
          ),
        ))),
    ),
    h(Modal, {
      open: modalOpen,
      title: editingId === '' ? t('添加 IP-KVM 设备', 'Add IP-KVM device') : t('编辑设备', 'Edit device'),
      subtitle: editingId === '' ? t('可添加多台设备，在顶部下拉框随时切换。', 'Add multiple devices and switch between them from the top bar.') : editingDevice?.baseUrl,
      onClose: closeModal,
      footer: h(React.Fragment, null,
        h(Btn, { onClick: closeModal }, t('取消', 'Cancel')),
        h(Btn, { kind: 'primary', icon: editingId === '' ? 'plus' : 'check', onClick: () => { void save(); }, disabled: !canSave }, editingId === '' ? t('添加', 'Add') : t('保存', 'Save')),
      ),
    },
      h('div', { className: 'kvmflow-form-grid' },
        h(Field, { label: t('设备类型', 'Device driver'), className: 'wide' },
          h('select', { className: 'kvmflow-select', value: form.driver, disabled: !!editingId, 'aria-label': t('设备类型', 'Device driver'), onChange: (event: any) => {
            const driver = event.target.value;
            setPendingPin('');
            setForm({ ...EMPTY_FORM, driver, name: form.name, notes: form.notes, webUsername: driver !== 'linkr' ? 'admin' : '' });
          } },
            h('option', { value: 'linkr' }, t('Radxa Linkr（公开 HTTP API + WebRTC）', 'Radxa Linkr (Public HTTP API + WebRTC)')),
            h('option', { value: 'glkvm' }, 'GL.iNet Comet · GLKVM (WebRTC + HID)'),
            h('option', { value: 'nanokvm' }, 'Sipeed NanoKVM Pro (H.264 / MJPEG + HID)'),
          ),
        ),
        h(Field, { label: t('名称', 'Name'), className: 'wide' },
          h('input', { className: 'kvmflow-input', value: form.name, placeholder: form.driver === 'nanokvm' ? 'NanoKVM Pro' : secure ? 'Comet Pro' : 'Lab Linkr', onChange: (event: any) => setForm({ ...form, name: event.target.value }) }),
        ),
        h(Field, { label: t('地址', 'Origin'), className: 'wide', hint: secure ? t('使用设备的局域网地址，默认 HTTPS。', 'Enter the LAN address. HTTPS is required.') : t('填 IP 或主机名即可，保存时会自动补全 http://。', 'An IP or host name is enough; http:// is added on save.') },
          h('input', {
            className: 'kvmflow-input',
            value: form.baseUrl,
            placeholder: '192.168.1.100',
            onChange: (event: any) => { setPendingPin(''); setForm({ ...form, baseUrl: event.target.value, fingerprint: '' }); },
            disabled: busy !== '',
            onBlur: () => setForm((current: any) => ({ ...current, baseUrl: normalizeBaseUrlInput(secure && current.baseUrl.trim() && !current.baseUrl.includes('://') ? 'https://' + current.baseUrl.trim() : current.baseUrl) })),
          }),
        ),
        secure ? h('details', { className: 'wide kvmflow-advanced' },
          h('summary', null, t('高级设置 · 设备证书', 'Advanced · Device certificate'),
            pendingPin && pendingPin !== form.fingerprint ? t('（待核对）', ' (review required)') : ''),
          h(Field, { label: 'SHA-256', className: 'wide',
          hint: t('默认使用系统信任。自签名证书请读取并核对指纹，确认后仅信任该证书。', 'System trust by default. For a self-signed device, inspect and verify its fingerprint before pinning.') },
          h('div', { className: 'kvmflow-actions' },
            h(Btn, { small: true, disabled: !!busy || !form.baseUrl.trim(), onClick: readPin }, t('读取指纹', 'Inspect certificate')),
            pendingPin && pendingPin !== form.fingerprint ? h(Btn, { small: true, onClick: () => setForm({ ...form, fingerprint: pendingPin }) }, t('确认并固定', 'Verify and pin')) : null,
            form.fingerprint ? h(Btn, { small: true, onClick: () => { setPendingPin(''); setForm({ ...form, fingerprint: '' }); } }, t('改用系统信任', 'Use system trust')) : null),
          h('div', { className: 'kvmflow-hint kvmflow-mono', style: { overflowWrap: 'anywhere' } }, pendingPin || form.fingerprint)),
        ) : h(Field, { label: t('访问令牌', 'Access token'), className: 'wide', hint: editingId === '' ? t('在 Linkr Web 控制台的“系统设置 → 访问令牌”中生成后粘贴到这里；保存为 devices.json（权限 0600）。', 'Generate one in the Linkr web console under System settings → Access tokens, then paste it here. Stored in devices.json with mode 0600.') : t('留空表示保留现有令牌。', 'Leave blank to keep the current token.') },
          h('input', { className: 'kvmflow-input', type: 'password', value: form.token, placeholder: editingId === '' ? 'radxa_linkr_…' : '••••••••', onChange: (event: any) => setForm({ ...form, token: event.target.value }) }),
        ),
        h(Field, { label: t('备注', 'Notes'), className: 'wide' },
          h('input', { className: 'kvmflow-input', value: form.notes, onChange: (event: any) => setForm({ ...form, notes: event.target.value }) }),
        ),
        h(Field, { label: secure ? t('设备用户名', 'Device username') : t('Web 用户名（实时视频用）', 'Web username (for live video)'), hint: secure ? t('使用设备本地账号。', 'Use a local device account.') : t('只有实时视频需要 Web 账号。', 'Only live video needs the web account.') },
          h('input', { className: 'kvmflow-input', value: form.webUsername, autoComplete: 'off', onChange: (event: any) => setForm({ ...form, webUsername: event.target.value }) }),
        ),
        h(Field, { label: t('Web 密码', 'Web password'), hint: secure && identityChanged ? t('保存到本机 devices.json（0600）。修改地址或证书后需重新输入。', 'Saved locally in devices.json (0600). Re-enter after changing address or certificate.') : editingId === '' ? t('与 Web 控制台登录密码相同（0600）。', 'Same as web console password (0600).') : t('留空表示保留现有密码。', 'Leave blank to keep stored password.') },
          h('input', { className: 'kvmflow-input', type: 'password', value: form.webPassword, autoComplete: 'new-password', placeholder: editingId === '' ? '' : (editingDevice?.hasWebCredentials ? '••••••••' : t('未设置', 'not set')), onChange: (event: any) => setForm({ ...form, webPassword: event.target.value }) }),
        ),
      ),
    ),
  );
}
