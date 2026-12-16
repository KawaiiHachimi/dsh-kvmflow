import { Fragment, useEffect, useState } from 'react';
import { linkrEdids, nanoEdids, validVideoValue, videoPresets, type HardwareDriver, type VideoKey, type VideoSetting } from '../shared/hardware';

type Props = {
  driver: HardwareDriver;
  settings?: VideoSetting[];
  t: (zh: string, en: string) => string;
  locked: boolean;
  busy: boolean;
  needsLogin: boolean;
  mouse: { mode: 'absolute' | 'relative' | ''; available: boolean; change: (mode: string) => void };
  apply: (key: VideoKey, value: string) => Promise<boolean>;
  nano?: { h264: boolean; available: boolean; fallback: boolean; choose: (mode: string) => void };
};

export function VideoSettings({ driver, settings = [], t, locked, busy, needsLogin, mouse, apply, nano }: Props) {
  const [pending, setPending] = useState<{ key: VideoKey; value: string; custom?: boolean }>();
  const [requested, setRequested] = useState<Partial<Record<VideoKey,string>>>({});
  useEffect(()=>setPending(undefined), [locked, nano?.h264]);
  const available = driver === 'glkvm' ? settings : videoPresets[driver].map(preset=>
    settings.find(setting=>setting.key===preset.key) ?? preset);
  const order: VideoKey[] = ['bitrate','quality','edid','resolution','fps','zeroDelay'];
  const controls = available.filter(({key}) => !nano || (nano.h264 ? key !== 'quality' : key !== 'bitrate'))
    .sort((a,b)=>order.indexOf(a.key)-order.indexOf(b.key));
  const labels: Record<VideoKey,string> = {
    edid:t('分辨率 / 刷新率','Resolution / Hz'), resolution:t('视频分辨率','Stream size'),
    fps:t('目标帧率','Target FPS'), bitrate:t('视频画质','Video quality'),
    quality:driver === 'linkr' ? t('视频画质','Video quality') : t('JPEG 画质','JPEG quality'),
    zeroDelay:t('低延迟','Low latency'),
  };
  const format = (key:VideoKey, value:string) => {
    if (key === 'edid') {
      const presets = driver === 'glkvm' ? settings.find(s=>s.key==='edid')?.labels : nano ? nanoEdids : linkrEdids;
      return presets?.[value] ?? (value === 'default' ? t('设备默认','Device default') : t('自定义','Custom'));
    }
    if (key === 'zeroDelay') return value === 'true' ? t('最低延迟','Lowest latency') : t('流畅显示','Smooth display');
    const high = t('高','High'), medium = t('中','Medium'), low = t('低','Low'), best = t('无损','Lossless');
    if (key === 'quality') {
      if (driver === 'linkr') return [null,high,medium,low][Number(value)];
      const grade = nano && ({50:low,60:medium,80:high,100:best})[value];
      return (grade ? grade + ' · ' : '') + value + '%';
    }
    if (value === '0') return nano && key === 'bitrate' ? t('自动 · 动态码率','Auto · VBR') : t('自动','Auto');
    if (key === 'fps') return value + ' fps';
    if (key === 'bitrate') {
      const mbps = Number(value)/1000;
      // Only the Pro defines these named presets. KVMD advertises numeric limits.
      const grade = nano && ({1:low,3:medium,5:high,10:best})[mbps];
      return (grade ? grade + ' · ' : '') + mbps + ' Mbps';
    }
    return value.replace('x',' × ');
  };
  const selected = controls.find(c=>c.key === pending?.key);
  const valid = selected && pending && validVideoValue(selected,pending.value);
  const submit = async () => {
    if (!valid || locked || busy || needsLogin) return;
    if (await apply(pending.key,pending.value)) {
      if (!selected.current) setRequested(prev=>({...prev,[pending.key]:pending.value}));
      setPending(undefined);
    }
  };
  return <div className="kvmflow-video-settings">
    <dl className="kvmflow-kv">
      <dt>{t('鼠标模式','Mouse mode')}</dt><dd>
        <select aria-label={t('鼠标模式','Mouse mode')} className="kvmflow-select"
          disabled={locked || busy || !mouse.available} value={mouse.mode} onChange={e=>mouse.change(e.target.value)}>
          {!mouse.mode && <option value="" disabled>—</option>}
          <option value="absolute">{t('绝对坐标','Absolute')}</option>
          <option value="relative">{t('相对移动','Relative')}</option>
        </select>
      </dd>
      {nano && <><dt>{t('视频模式','Video mode')}</dt><dd>
        <select aria-label={t('视频模式','Video mode')} className="kvmflow-select"
          disabled={locked || busy || !nano.available || !!pending} value={nano.h264?'h264':'mjpeg'} onChange={e=>nano.choose(e.target.value)}>
          <option value="h264">H.264 · WebRTC</option>
          <option value="mjpeg">MJPEG</option>
        </select>
      </dd></>}
      {controls.map(({key,choices,current,range})=>{
        const value = pending?.key === key ? pending.custom ? 'manual' : pending.value : current ?? '';
        return <Fragment key={key}>
          <dt>{labels[key]}</dt><dd>
            <select className="kvmflow-select" aria-label={labels[key]} title={key==='edid' && value ? 'HDMI EDID · '+format(key,value) : labels[key]} disabled={needsLogin || locked || busy || (!!pending && pending.key !== key)}
              value={value} onChange={e=>{
                const v=e.target.value;
                setPending(v === 'manual' ? {key,custom:true,value:''} : v && v !== current ? {key,value:v} : undefined);
              }}>
              {!current && <option value="">{requested[key] ? t('上次请求','Requested') + ' · ' + format(key,requested[key]) : t('选择档位','Choose preset')}</option>}
              {current && !choices.includes(current) && <option value={current}>{format(key,current)}</option>}
              {choices.map(v=><option key={v} value={v}>{format(key,v)}</option>)}
              {range && <option value="manual">{t('自定义…','Custom…')}</option>}
            </select>
            {range && value === 'manual' && <input type="number" className="kvmflow-input" min={range.min} max={range.max}
              aria-label={t('自定义','Custom ') + labels[key]} disabled={busy}
              placeholder={range.min+'–'+range.max+(key==='bitrate'?' kbps':key==='fps'?' fps':'%')}
              value={pending.value} onChange={e=>setPending({key,custom:true,value:e.target.value})} />}
          </dd>
        </Fragment>;
      })}
    </dl>
    {needsLogin ? <div className="kvmflow-hint">{t('配置 Web 账号后可调整画面设置。','Configure a web account to change video settings.')}</div>
      : locked ? <div className="kvmflow-hint">{t('录制或执行期间锁定画面设置。','Video settings are locked during recording or playback.')}</div>
      : pending && selected ? <>
        <div className="kvmflow-hint">{pending.key === 'edid'
          ? t('更改 HDMI EDID 会使被控机重新识别显示器，可能短暂黑屏或改变窗口位置。','Changing HDMI EDID can blank the screen briefly and rearrange windows on the target.')
          : t('修改设备端参数会影响所有观看者，视频可能短暂中断。','Applies to all viewers and may interrupt video briefly.')}</div>
        <div className="kvmflow-actions">
          <button type="button" className="kvmflow-btn small primary" disabled={busy || !valid} onClick={submit}>{busy ? t('应用中…','Applying…') : t('应用到设备','Apply to device')}</button>
          <button type="button" className="kvmflow-btn small" disabled={busy} onClick={()=>setPending(undefined)}>{t('取消','Cancel')}</button>
        </div>
      </> : nano?.fallback ? <div className="kvmflow-hint">{t('H.264 不可用，已切换到 MJPEG。可重新选择 H.264 重试。','H.264 unavailable. Using MJPEG. Select H.264 to retry.')}</div> : null}
  </div>;
}
