/**
 * The default workflow view: a read-only projection of the v2 graph.
 *
 * Clicking a step only selects its id; the very same document and inspector
 * are used for editing. Branches and unconnected steps are shown explicitly
 * so nothing is hidden just because it is not on the main path.
 */
import { useMemo, type ReactNode } from 'react';
import { portLabel } from './canvas';
import { Icon, type IconName } from './icons';
import { summarize, type RunOverlay } from './model';
import { buildOutline, type StepChain, type StepEntry, type StepExit } from './outline';
import type { FlowDoc, FlowIssue, NodeTypeSpec, Translate } from './types';

const CATEGORY_GLYPH: Record<string, IconName> = { flow: 'workflow', action: 'play', sense: 'target', data: 'hash' };

export interface StepViewProps {
  doc: FlowDoc;
  catalog: Map<string, NodeTypeSpec>;
  issues: FlowIssue[];
  overlay?: RunOverlay;
  selectedId?: string;
  readOnly?: boolean;
  t: Translate;
  onSelect?: (id: string | undefined) => void;
  onOpenCanvas?: () => void;
  adding?:boolean;
  onToggleAdd?:()=>void;
}

function exitLabel(exit: StepExit, t: Translate): string {
  if (exit.state === 'unconnected') return t('未连接（运行到这里会暂停）', 'Not connected (the run pauses here)');
  if (exit.state === 'missing') return t(`指向不存在的步骤 ${exit.target ?? ''}`, `Points at missing step ${exit.target ?? ''}`);
  return '';
}

export function StepView(props: StepViewProps): ReactNode {
  const { doc, catalog, issues, overlay, selectedId, t, onSelect } = props;
  const outline = useMemo(() => buildOutline(doc, catalog), [doc, catalog]);
  const issuesByNode = useMemo(() => {
    const map = new Map<string, FlowIssue[]>();
    for (const issue of issues) {
      if (issue.nodeId === undefined) continue;
      const list = map.get(issue.nodeId) ?? [];
      list.push(issue);
      map.set(issue.nodeId, list);
    }
    return map;
  }, [issues]);

  const add = props.onToggleAdd && <button type="button" className="kf-btn" aria-expanded={!!props.adding} onClick={props.onToggleAdd}>
    {props.adding ? t('收起节点库','Hide palette') : t('添加步骤','Add step')}
  </button>;

  if (outline.entries.length === 0) {
    return (
      <div className="kf-steps">
        <div className="kf-empty">{t('还没有步骤。','No steps yet.')}</div>{add}
      </div>
    );
  }

  const mainCount = outline.entries.filter(entry => entry.main).length;
  const branchCount = outline.chains.filter(chain => chain.kind === 'branch').length;
  const orphanCount = outline.entries.filter(entry => entry.orphan).length;
  const startMissing = doc.start === '' || !Object.hasOwn(doc.nodes, doc.start);
  const complex = outline.entries.length > 18 || branchCount > 4;
  let branchesStarted = false;
  let orphansStarted = false;

  const select = (id: string | undefined): void => onSelect?.(id);

  const renderExit = (exit: StepExit, key: string): ReactNode => {
    // The plain forward edge is drawn by the list connector, unless the port
    // has a name worth showing (true/false/label/ok/done...) so branches stay clear.
    if (exit.primary && exit.port.kind === 'next' && exit.name === 'next') {
      if (exit.state === 'next') return null;
    }
    if (!exit.primary && exit.port.kind === 'error' && exit.state === 'unconnected') return null;
    const label = portLabel(exit.port, t);
    if (exit.state === 'target' && exit.target !== undefined) {
      const targetNode = doc.nodes[exit.target];
      const title = targetNode?.name || doc.nodes[exit.target]?.type || exit.target;
      const text = t(`第 ${exit.targetIndex ?? '?'} 步`, `Step ${exit.targetIndex ?? '?'}`);
      return (
        <div key={key} className={`kf-step-exit${exit.primary ? ' kf-exit-primary' : ''} kf-exit-${exit.port.kind}`}>
          <span className="kf-exit-port">{label}</span>
          <span className="kf-exit-arrow" aria-hidden="true">{exit.port.kind === 'error' ? '↯' : '→'}</span>
          <button type="button" className="kf-link kf-exit-target" onClick={() => select(exit.target)}>
            {`${text} · ${title}`}
          </button>
        </div>
      );
    }
    if (exit.state === 'next') {
      // Primary branch port leading to the next card in the same list.
      return (
        <div key={key} className="kf-step-exit kf-exit-primary">
          <span className="kf-exit-port">{label}</span>
          <span className="kf-exit-arrow" aria-hidden="true">↓</span>
          <span className="kf-exit-next">{t('下一步', 'next step')}</span>
        </div>
      );
    }
    return (
      <div key={key} className={`kf-step-exit kf-exit-${exit.state}${exit.primary ? ' kf-exit-primary' : ''}${exit.port.kind === 'error' ? ' kf-exit-error' : ''}`}>
        <span className="kf-exit-port">{label}</span>
        <span className="kf-exit-arrow" aria-hidden="true">{exit.state === 'missing' ? '!' : '·'}</span>
        <span className="kf-exit-message">{exitLabel(exit, t)}</span>
      </div>
    );
  };

  const renderEntry = (entry: StepEntry): ReactNode => {
    const node = doc.nodes[entry.id];
    if (node === undefined) return null;
    const spec = catalog.get(node.type);
    const exits = outline.exits.get(entry.id) ?? [];
    const nodeIssues = issuesByNode.get(entry.id) ?? [];
    const errorCount = nodeIssues.filter(issue => issue.severity === 'error').length;
    const warningCount = nodeIssues.length - errorCount;
    const selected = selectedId === entry.id;
    const status = overlay?.status[entry.id];
    const visits = overlay?.visits[entry.id];
    const classes = [
      'kf-step',
      entry.main ? 'kf-step-main' : '',
      entry.orphan ? 'kf-step-orphan' : '',
      selected ? 'kf-selected' : '',
      status === undefined ? '' : `kf-step-${status}`,
      overlay?.awaitingNode === entry.id ? 'kf-step-awaiting' : '',
      overlay?.changedNodes?.has(entry.id) ? 'kf-step-changed' : '',
      nodeIssues.some(issue => issue.severity === 'error') ? 'kf-step-has-error' : '',
    ].filter(Boolean).join(' ');
    return (
      <li key={entry.id} className={classes} data-step-id={entry.id}>
        <span className="kf-step-no" aria-hidden="true">{entry.index}</span>
        <button
          type="button"
          className="kf-step-card"
          aria-pressed={selected}
          aria-label={`${t('步骤', 'Step')} ${entry.index}: ${node.name || entry.id}`}
          title={nodeIssues.map(issue => issue.message).join('\n') || undefined}
          onClick={() => select(entry.id)}
        >
          <span className="kf-step-head">
            <span className="kf-step-glyph" aria-hidden="true"><Icon name={CATEGORY_GLYPH[spec?.category ?? 'flow'] ?? 'workflow'} size={13} /></span>
            <span className="kf-step-title">{node.name || (spec ? t(spec.label[0], spec.label[1]) : node.type)}</span>
            {entry.main && doc.start === entry.id ? <span className="kf-badge kf-badge-start">{t('起点', 'START')}</span> : null}
            {visits !== undefined && visits > 0 ? <span className="kf-badge kf-badge-visits" title={t('访问次数', 'visits')}>×{visits}</span> : null}
            {overlay?.changedNodes?.has(entry.id) ? <span className="kf-badge kf-badge-change">{t('有改动', 'Changed')}</span> : null}
          </span>
          <span className="kf-step-meta">
            <span>{spec ? t(spec.label[0], spec.label[1]) : node.type}</span>
            {errorCount > 0 ? <span className="kf-step-issue err">{t(`${errorCount} 个错误`, `${errorCount} error${errorCount > 1 ? 's' : ''}`)}</span> : null}
            {warningCount > 0 ? <span className="kf-step-issue warn">{t(`${warningCount} 个提醒`, `${warningCount} warning${warningCount > 1 ? 's' : ''}`)}</span> : null}
          </span>
          {summarize(node, t) !== '' ? <span className="kf-step-summary">{summarize(node, t)}</span> : null}
        </button>
        {exits.length > 0 ? (
          <div className="kf-step-exits">
            {exits.map(exit => renderExit(exit, `${entry.id}:${exit.name}`))}
          </div>
        ) : null}
      </li>
    );
  };

  const renderChain = (chain: StepChain): ReactNode => {
    const chainEntries = chain.entryIds.map(id => outline.entryById.get(id)).filter((entry): entry is StepEntry => entry !== undefined);
    if (chainEntries.length === 0) return null;
    if (chain.kind === 'main') {
      return <ol key={chain.key} className="kf-step-list kf-step-list-main">{chainEntries.map(renderEntry)}</ol>;
    }
    if (chain.kind === 'branch') {
      const from = chain.from === undefined ? undefined : outline.entryById.get(chain.from.nodeId);
      const fromNode = chain.from === undefined ? undefined : doc.nodes[chain.from.nodeId];
      let title: ReactNode = null;
      if (!branchesStarted) {
        branchesStarted = true;
        title = <div className="kf-steps-section-title">{t(`分支路线（${branchCount}）`, `Branch routes (${branchCount})`)}</div>;
      }
      return (
        <section key={chain.key} className="kf-step-group kf-step-group-branch">
          {title}
          <header className="kf-step-group-head">
            {chain.from !== undefined && from !== undefined ? (
              <>
                <span className="kf-badge kf-badge-branch">{t('分支', 'Branch')}</span>
                <button type="button" className="kf-link" onClick={() => select(chain.from?.nodeId)}>
                  {t(`第 ${from.index} 步`, `Step ${from.index}`)}
                </button>
                <span className="kf-step-group-name">{fromNode?.name ?? chain.from.nodeId}</span>
                <span className="kf-exit-arrow" aria-hidden="true">·</span>
                <span className="kf-exit-port">{portLabel(chain.from.port, t)}</span>
              </>
            ) : <span>{t('分支', 'Branch')}</span>}
          </header>
          <ol className="kf-step-list kf-step-list-branch">{chainEntries.map(renderEntry)}</ol>
        </section>
      );
    }
    let title: ReactNode = null;
    if (!orphansStarted) {
      orphansStarted = true;
      title = <div className="kf-steps-section-title">{t(`未连接步骤（${orphanCount}）`, `Unconnected steps (${orphanCount})`)}</div>;
    }
    return (
      <section key={chain.key} className="kf-step-group kf-step-group-orphan">
        {title}
        <header className="kf-step-group-head">
          <span className="kf-badge kf-badge-orphan">{t('未连接', 'Unconnected')}</span>
          <span className="kf-hint">{t('不在主路径或任何分支上', 'Not on the main path or any branch')}</span>
        </header>
        <ol className="kf-step-list kf-step-list-orphan">{chainEntries.map(renderEntry)}</ol>
      </section>
    );
  };

  return (
    <div
      className="kf-steps"
      onClick={event => { if (event.target === event.currentTarget) select(undefined); }}
    >
      {startMissing ? <div className="kf-banner warn">{t('还没有有效起点：以下步骤都未连接。', 'No valid start is set: none of these steps is connected.')}</div> : null}
      <div className="kf-steps-head">
        <span className="kf-steps-summary">
          {t(`共 ${outline.entries.length} 步`, `${outline.entries.length} step${outline.entries.length === 1 ? '' : 's'}`)}
          {' · '}
          {t(`主路径 ${mainCount} 步`, `main path ${mainCount}`)}
          {branchCount > 0 ? ` · ${t(`${branchCount} 条分支`, `${branchCount} branch${branchCount === 1 ? '' : 'es'}`)}` : ''}
          {orphanCount > 0 ? ` · ${t(`${orphanCount} 步未连接`, `${orphanCount} unconnected`)}` : ''}
        </span>
        {add}
        {selectedId !== undefined && !props.readOnly ? (
          <button type="button" className="kf-btn kf-btn-ghost" onClick={() => select(undefined)}>{t('工作流设置', 'Workflow settings')}</button>
        ) : null}
      </div>
      {complex ? (
        <div className="kf-step-complex">
          <span>{t('图较大或分支较多，建议切到画布调整连线与位置。', 'Large or branchy graph: switch to the canvas to adjust connections and positions.')}</span>
          {props.onOpenCanvas ? <button type="button" className="kf-link" onClick={props.onOpenCanvas}>{t('切到画布', 'Open canvas')}</button> : null}
        </div>
      ) : null}
      <div className="kf-steps-inner">
        {outline.chains.map(renderChain)}
      </div>
    </div>
  );
}
