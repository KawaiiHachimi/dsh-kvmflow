/** A recording proves that a gesture happened once, not that it is needed on every run.
 * Limit automatic bypass to identifiable presentation controls. Do not infer a
 * bypass for a mutation, an approval, or a shortcut with unknown effects. */
export interface Preparation {
  title: string;
  ready: string;
  needed: string;
  context?: string;
  alternative?: 'skip' | 'noop';
}

export function preparationFor(action: Record<string, unknown>, name: string, expected: string): Preparation | undefined {
  if (!expected || expected.includes('{{')) return;
  const chord = action.type === 'shortcut' && Array.isArray(action.keys) ? action.keys : [];
  const shift = (action.type === 'key' && /^Shift(Left|Right)$/.test(String(action.key))) ||
    (chord.length === 1 && /^Shift(Left|Right)$/.test(chord[0]));
  const description = name + ' ' + expected;
  if (shift && /输入法|中英文|英文输入|中文输入|\bIME\b|input (mode|language)|keyboard layout/i.test(description)) {
    // A transition can mention both modes. Prefer the intended destination.
    const destination = description.split(/切换?(?:成|到|至|为)|变(?:成|为)|转为|\bto\b|→/i).at(-1)!;
    const english = /英文|英语|[“「"]英[”」"]|\bEnglish\b|\bENG\b/i.test(destination);
    const chinese = /中文|汉语|[“「"]中[”」"]|\bChinese\b/i.test(destination);
    if (english === chinese) return;
    const target = english ? '英文 / English' : '中文 / Chinese';
    return {
      title: '输入模式 / Input mode',
      ready: '当前输入模式已是 ' + target + '，无候选框。 / Active mode matches, no composition.',
      needed: '同一输入法明确处于' + (english ? '中文 / Chinese' : '英文 / English') +
        '，单击 Shift 可切换到 ' + target + '。 / Opposite mode, Shift switches to the target.',
    };
  }
  const maximizeKey = chord.length === 2 && /^Meta(Left|Right)$/.test(chord[0]) && chord[1] === 'ArrowUp' &&
    /最大化|maximi[sz]e/i.test(description);
  const maximizeButton = action.type === 'click' && (action.button ?? 'left') === 'left' &&
    (action.count ?? 1) === 1 && typeof action.target === 'string' && /最大化|\bmaximi[sz]e\b/i.test(action.target) &&
    !/还原|最小化|restore|minimi[sz]e|关闭|close|确认|允许|删除|卸载|安装|提交|授权|allow|install|delete|confirm|submit/i.test(action.target) &&
    /窗口|标题栏|window|title bar|maximi[sz]e button/i.test(description + ' ' + action.context + ' ' + action.target);
  if (maximizeKey || maximizeButton) {
    return {
      title: '窗口状态 / Window state',
      context: [name, action.context, expected].filter(Boolean).join(' · '),
      ready: '目标前台窗口已最大化，标题栏显示还原按钮。 / Target foreground window is maximized with a Restore control.',
      needed: '目标前台窗口未最大化，标题栏显示可用的最大化按钮。 / Target foreground window is restored with Maximize available.',
    };
  }
}
