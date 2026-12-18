/** Lightweight source view. Native selection, clipboard and IME stay in the textarea. */
import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { SaveState, Translate } from './types';
import { HighlightedYaml } from './yaml-highlight';

const INDENT = '  ';

function indentSelection(area: HTMLTextAreaElement, outdent: boolean) {
  const { value, selectionStart: start, selectionEnd: end, selectionDirection } = area;
  if (start === end && !outdent) {
    area.setRangeText(INDENT, start, end, 'end');
    return;
  }
  const first = start === 0 ? 0 : value.lastIndexOf('\n', start - 1) + 1;
  // A selection ending at the beginning of a line excludes that line.
  const last = end > start && value[end - 1] === '\n' ? end - 1 : end;
  const next = value.indexOf('\n', last);
  const limit = next < 0 ? value.length : next;
  const original = value.slice(first, limit);
  const replacement = outdent ? original.replace(/^(?: {1,2}|\t)/gm, '') : original.replace(/^/gm, INDENT);
  if (replacement === original) return;
  const firstDelta = outdent ? -(original.match(/^(?: {1,2}|\t)/)?.[0].length ?? 0) : INDENT.length;
  const newStart = Math.max(first, start + firstDelta);
  area.setRangeText(replacement, first, limit, 'preserve');
  area.setSelectionRange(newStart, Math.max(newStart, end + replacement.length - original.length), selectionDirection);
}

export function YamlPane(props: {
  value: string;
  readOnly: boolean;
  dirty: boolean;
  saveState: SaveState;
  saveError: string;
  t: Translate;
  onChange: (value: string) => void;
  onApply: () => void;
  onDiscard: () => void;
}): ReactNode {
  const { t, value, dirty, saveState, saveError, readOnly } = props;
  const locked = readOnly || saveState === 'saving';
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  const highlight = useRef<HTMLPreElement>(null);
  const [composing, setComposing] = useState(false);
  const lineField = useRef<HTMLInputElement>(null);
  const leaveWithTab = useRef(false);
  const help = useId();
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const [jump, setJump] = useState(false);
  const lines = useMemo(() => {
    const starts = [0];
    for (let i = 0; i < value.length; i++) if (value[i] === '\n') starts.push(i + 1);
    return starts;
  }, [value]);
  const numbers = useMemo(() => Array.from({length:lines.length}, (_,i)=>i+1).join('\n'), [lines.length]);
  const syncScroll = () => {
    if (!area.current) return;
    const {scrollTop, scrollLeft} = area.current;
    if (gutter.current) gutter.current.style.transform = `translateY(${-scrollTop}px)`;
    if (highlight.current) highlight.current.style.transform = `translate(${-scrollLeft}px, ${-scrollTop}px)`;
  };
  const syncCursor = () => {
    const input = area.current;
    if (!input) return;
    const pos = input.selectionDirection === 'backward' ? input.selectionStart : input.selectionEnd;
    let low = 0, high = lines.length;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (lines[mid] <= pos) low = mid;
      else high = mid;
    }
    const column = Array.from(input.value.slice(lines[low], pos)).length + 1;
    setCursor(current => current.line === low + 1 && current.column === column ? current : { line: low + 1, column });
  };
  useLayoutEffect(() => { syncCursor(); syncScroll(); }, [lines]);
  useLayoutEffect(() => { if (jump) lineField.current?.select(); }, [jump]);
  const goToLine = () => {
    const input = area.current;
    const n = lineField.current?.valueAsNumber;
    if (!input || !Number.isInteger(n) || n < 1 || n > lines.length) return;
    setJump(false);
    input.focus();
    input.setSelectionRange(lines[n - 1], lines[n - 1]);
    input.scrollTop = Math.max(0, (n - 1) * parseFloat(window.getComputedStyle(input).lineHeight) - input.clientHeight / 2);
    input.scrollLeft = 0;
    syncScroll();
    syncCursor();
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    const key = event.key.toLowerCase();
    const allowTab = leaveWithTab.current;
    leaveWithTab.current = key === 'escape';
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && (key === 's' || key === 'g')) {
      event.preventDefault();
      event.stopPropagation();
      if (key === 'g') setJump(true);
      else if (!locked && dirty && !event.repeat) props.onApply();
      return;
    }
    if (locked || event.altKey || event.ctrlKey || event.metaKey) return;
    const input = event.currentTarget;
    if (key === 'tab' && !allowTab) {
      event.preventDefault();
      indentSelection(input, event.shiftKey);
    } else if (key === 'enter' && !event.shiftKey && input.selectionStart === input.selectionEnd) {
      const at = input.selectionStart;
      const line = input.value.slice(at ? input.value.lastIndexOf('\n', at - 1) + 1 : 0, at);
      const prefix = (line.match(/^ */)?.[0] ?? '') + (line.trimEnd().endsWith(':') ? INDENT : '');
      if (!prefix) return;
      event.preventDefault();
      input.setRangeText('\n' + prefix, input.selectionStart, input.selectionEnd, 'end');
    } else return;
    props.onChange(input.value);
  };

  return <div className="kf-yaml">
    <div className="kf-yaml-actions">
      <span className="kf-hint" id={help}>{readOnly ? t('固定版本只读。','Fixed version · read only') :
        t('Tab 缩进 · Shift+Tab 取消缩进 · Esc 后按 Tab 离开 · ⌘/Ctrl+S 应用', 'Tab to indent · Shift+Tab to outdent · Esc then Tab to leave · ⌘/Ctrl+S to apply')}</span>
      {!readOnly && <>
        <button type="button" className="kf-btn" disabled={!dirty || locked} onClick={props.onDiscard}>{t('放弃修改', 'Discard')}</button>
        <button type="button" className="kf-btn kf-btn-primary" disabled={!dirty || locked} onClick={props.onApply}>{t('应用 YAML', 'Apply YAML')}</button>
      </>}
    </div>
    {saveError && (saveState==='invalid' || saveState==='error') && <div role="alert" className="kf-banner err">{saveError}</div>}
    <div className="kf-yaml-source kf-mono">
      <div className="kf-yaml-gutter" aria-hidden="true">
        <div ref={gutter}>{numbers}<span style={{top:`${cursor.line-1}lh`}}>{cursor.line}</span></div>
      </div>
      <div className={`kf-yaml-body${composing ? ' composing' : ''}`}>
        <pre ref={highlight} className="kf-yaml-highlight" aria-hidden="true"><HighlightedYaml value={value}/></pre>
        <textarea ref={area} className="kf-yaml-text" aria-label="YAML" aria-describedby={help}
          spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" wrap="off"
        readOnly={locked} value={value} onSelect={syncCursor} onScroll={syncScroll} onKeyDown={onKey}
        onBlur={()=>{leaveWithTab.current=false;}} onPointerDown={()=>{leaveWithTab.current=false;}}
          onCompositionStart={()=>setComposing(true)} onCompositionEnd={()=>setComposing(false)}
          onChange={event=>props.onChange(event.currentTarget.value)} />
      </div>
    </div>
    <div className="kf-yaml-status">
      {jump ? <form onSubmit={event=>{event.preventDefault();goToLine();}}>
        <input ref={lineField} type="number" className="kf-input" min={1} max={lines.length} defaultValue={cursor.line} required
          aria-label={t('跳转到行','Go to line')} onKeyDown={event=>{if(event.key==='Escape'){setJump(false);area.current?.focus();}}}/>
        <button className="kf-btn" type="submit">{t('跳转','Go')}</button>
        <button className="kf-btn" type="button" onClick={()=>{setJump(false);area.current?.focus();}}>{t('取消','Cancel')}</button>
      </form> : <button type="button" className="kf-link" onClick={()=>setJump(true)} title={t('跳转到行（⌘/Ctrl+G）','Go to line (⌘/Ctrl+G)')}>
        {t(`行 ${cursor.line}，列 ${cursor.column}`,`Ln ${cursor.line}, Col ${cursor.column}`)}
      </button>}
      <span>{t(`共 ${lines.length} 行 · 空格: 2`,`${lines.length} lines · Spaces: 2`)}</span>
    </div>
  </div>;
}
