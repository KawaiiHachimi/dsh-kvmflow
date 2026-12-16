export type HardwareDriver = 'linkr' | 'glkvm' | 'nanokvm';

export const hardwareNames: Record<HardwareDriver, string> = {
  linkr: 'Radxa Linkr',
  glkvm: 'GL.iNet GLKVM',
  nanokvm: 'Sipeed NanoKVM Pro',
};

// Presets shipped with the Pro firmware. These affect the HDMI source, not CSS sizing.
export const nanoEdids = {
  'E54-1080P60FPS': '1920 × 1080 · 60 Hz',
  'E56-2K60FPS': '2560 × 1440 · 60 Hz',
  'E18-4K30FPS': '3840 × 2160 · 30 Hz',
  'E48-4K39FPS': '3840 × 2160 · 39 Hz',
  'E58-4K16-10': '3840 × 2400 · 30 Hz',
  'E63-Ultrawide': '3440 × 1440 · 60 Hz',
} as const;

/** Supported transports are known before connecting. Live HID/OCR status comes from the device. */
export function hardwareFeatures(driver: HardwareDriver, webAccount: boolean) {
  const gl = driver === 'glkvm';
  const nano = driver === 'nanokvm';
  return {
    snapshot: true,
    video: webAccount,
    protocol: !webAccount ? null : gl ? 'janus' as const : nano ? 'mjpeg' as const : 'whep' as const,
    snapshotPolling: driver === 'linkr',
    h264Preview: nano && webAccount,
    snapshotWidths: gl ? [1280, 960] : [],
    reportsHardware: gl || nano,
    dragIntervalMs: gl ? 40 : nano ? 20 : 200,
  };
}

export const linkrEdids = {
  '1': '1280 × 720 · 30 Hz',
  '2': '1280 × 720 · 60 Hz',
  '3': '1920 × 1080 · 30 Hz',
  '4': '1920 × 1080 · 60 Hz',
  '5': '2560 × 1440 · 30 Hz',
} as const;

export type VideoKey = 'edid' | 'resolution' | 'fps' | 'quality' | 'bitrate' | 'zeroDelay';
export type VideoSetting = {
  key: VideoKey;
  choices: string[];
  current?: string;
  labels?: Record<string,string>;
  range?: { min: number; max: number };
};

// The menu is a property of the hardware. A missing readback only means
// the current value is unknown. GLKVM lists its own supported settings.
export const videoPresets: Record<HardwareDriver,VideoSetting[]> = {
  linkr: [
    {key:'quality',choices:['1','2','3']},
    {key:'edid',choices:Object.keys(linkrEdids)},
  ],
  nanokvm: [
    {key:'bitrate',choices:['0','1000','3000','5000','10000'],range:{min:1000,max:20000}},
    {key:'quality',choices:['50','60','80','100'],range:{min:1,max:100}},
    {key:'edid',choices:Object.keys(nanoEdids)},
    {key:'fps',choices:['0','15','24','30','45','60','90','120'],range:{min:0,max:120}},
  ],
  glkvm: [],
};

export function validVideoValue(setting: VideoSetting, value: string) {
  return setting.choices.includes(value) || (!!setting.range && /^(0|[1-9]\d{0,6})$/.test(value) &&
    Number(value) >= setting.range.min && Number(value) <= setting.range.max);
}
