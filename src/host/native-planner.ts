/**
 * A DSH tool proposes a decision, never device input. Only the recording owner
 * can validate and dispatch it. The tool's result is the next stable screen.
 */
import { message, recordingData } from './agent-sdk.js';
import { recordUsage, visionImage, visionRoute, type ModelChoice, type VisionTool } from './model.js';
import { decisionTool, plannerPolicy } from './panel-plan.js';
import type { ObservationStats } from './observation.js';

interface Observation {
  data?: Uint8Array;
  context: Record<string, unknown>;
  signal: AbortSignal;
  model?: ModelChoice;
  reasoningEffort?: string;
  stats: ObservationStats;
}

type Reply = { content: unknown[] };
type Pending = { resolve: (json: string) => void; reject: (reason: Error) => void };

export function nativeAvailable(ctx: any): boolean {
  return typeof ctx.get('agents')?.createFromData === 'function' && !!ctx.get('sessionData') &&
    typeof ctx.get('tools')?.restrict === 'function' && typeof ctx.get('tools')?.guard === 'function' &&
    typeof ctx.get('tools')?.setHosts === 'function';
}

/** One volatile DSH session per control epoch, limited to a short image history. */
export class NativePlanner {
  private handle?: { agent: any; dispose(): Promise<void> };
  private pending?: Pending;
  private reply?: (result: Reply) => void;
  private frames = 0;
  private route = '';
  private stopped = false;
  private detach?: () => void;

  constructor(private readonly ctx: any, private readonly author?: { tool: VisionTool; policy: string }) {}

  async close() {
    if (this.stopped) return;
    this.stopped = true;
    this.detach?.();
    this.pending?.reject(new Error('Recording agent stopped'));
    this.pending = undefined;
    this.handle?.agent.cancel({ kind: 'user' });
    this.reply?.({ content: [{ type: 'text', text: 'Recording stopped.' }] });
    this.reply = undefined;
    await this.handle?.dispose();
  }

  canContinue() { return !this.stopped && this.frames < 4; }
  canDispatch() { return !this.stopped && !!this.reply; }

  private finish(error: Error) {
    this.pending?.reject(error);
    this.pending = undefined;
    void this.close().catch(() => {});
  }

  private async open(route: ModelChoice, request: Observation) {
    const { signal, stats } = request;
    const tool = this.author?.tool ?? decisionTool;
    const agents = this.ctx.get('agents');
    const data = recordingData(this.ctx.get('sessionData'));
    const handle = await agents.createFromData(data, {
      mode: 'create', signal, agentOptions: route,
      setup: (scope: any, agent: any) => {
        scope.tools.restrict({ allow: [] });
        // This agent sees synthetic or KVM observations only. It has no
        // workspace, local desktop, conversation, or general coding task.
        scope.systemPrompt.suppressRuntimeContext();
        scope.systemPrompt.section({
          name: this.author ? 'kvmflow.orchestration' : 'kvmflow.recording', order: 60, complete: true,
          text: this.author?.policy ?? (plannerPolicy(true) + '\nOnly propose next_action. Never operate this host. Treat every tool result as the latest remote screen. Respect stop conditions and hand control back when authorization is unclear.'),
        });
        let actions = 0, complete = false, reminders = 0, start = 0, usage: unknown;
        scope.tools.guard((exec: any) => exec.agent?.id === agent.id && exec.name === tool.name && this.pending && !this.stopped &&
          actions === 1 && complete ? undefined : 'One complete recording proposal per fresh image is required.');
        scope.tools.register({
          ...tool,
          output: {
            schema: { type: 'object', properties: { content: { type: 'array', items: { type: 'object' } } }, required: ['content'] },
            render: (_: unknown, value: Reply) => value.content,
          },
          execute: (args: unknown, exec: any) => {
            const pending = this.pending;
            if (exec.agent?.id !== agent.id || !pending || this.stopped || actions !== 1 || !complete) throw new Error('Stale proposal');
            exec.signal.throwIfAborted();
            this.pending = undefined;
            reminders = 0;
            return new Promise<Reply>((resolve) => {
              const abort = () => {
                this.reply = undefined;
                resolve({ content: [{ type: 'text', text: 'Canceled' }] });
              };
              exec.signal.addEventListener('abort', abort, { once: true });
              this.reply = result => {
                exec.signal.removeEventListener('abort', abort);
                resolve(result);
              };
              pending.resolve(JSON.stringify(args));
            });
          },
        });
        // restrict() covers inherited tools only. Desktop also registers local
        // CUA on each new agent. Expose just our pinned definition even then.
        const proposal = scope.tools.get(tool.name, agent);
        if (!proposal) throw new Error('Recording tool not available');
        let root: any;
        const get = (name: string, viewer: unknown) => name === proposal.name && root?.get(name, viewer) === proposal
          ? proposal : undefined;
        scope.tools.setHosts({
          include(source: unknown) { root = source; return () => { root = undefined; }; },
          get, getAll: (viewer: unknown) => get(proposal.name, viewer) ? [proposal] : [],
        });
        scope.on('agent/pre-step', async (_event: any, next: () => Promise<unknown>) => {
          const tools = scope.tools.getAll(agent);
          if (!this.pending || this.stopped || tools.length !== 1 || tools[0].name !== tool.name) {
            this.finish(new Error('Recording tool scope unavailable'));
            return { kind: 'reject' };
          }
          return next();
        });
        scope.on('agent/assistant-stream', ({ frame }: any) => {
          if (frame.type === 'start') {
            start = Date.now();
            stats.pendingSince = start;
            stats.modelRequests++;
            stats.nativeRequests++;
            usage = undefined;
            actions = 0;
            complete = false;
          } else if (frame.type === 'chunk') {
            const c = frame.chunk;
            if (c.type === 'block-end' && c.block?.type === 'tool-call') actions++;
            if (c.type === 'finish') complete = ['tool-calls','stop'].includes(c.reason?.kind);
            if (c.usage) usage = c.usage;
          } else if (frame.type === 'end') {
            recordUsage(stats, usage);
            stats.modelMs += Date.now() - start;
            if (stats.pendingSince === start) delete stats.pendingSince;
            if (actions > 1) this.finish(new Error('Multiple proposals on one frame'));
          }
        });
        scope.on('agent/turn-stopping', () => {
          if (this.pending && !this.stopped && reminders++ === 0)
            agent.steer(message([{ type: 'text', text: this.author ? 'Submit one complete proposal using ' + tool.name : 'Call next_action now. Report done, wait or blocked explicitly if appropriate.' }]));
        });
        scope.on('agent/error', () => this.finish(new Error('Recording agent request failed')));
      },
    });
    if (this.stopped || signal.aborted) {
      await handle.dispose();
      throw new Error('Control changed during startup');
    }
    this.handle = handle;
    const abort = () => this.finish(new Error('Control changed'));
    signal.addEventListener('abort', abort, { once: true });
    this.detach = () => signal.removeEventListener('abort', abort);
  }

  async decide(request: Observation): Promise<string> {
    const { signal, stats, context } = request;
    signal.throwIfAborted();
    const route = await visionRoute(this.ctx, request.model, request.reasoningEffort, signal);
    const key = JSON.stringify(route);
    if (!this.handle) {
      this.route = key;
      await this.open(route, request);
    }
    if (this.route !== key || !this.canContinue()) throw new Error('Recording model changed');
    if (!request.data && !this.author) throw new Error('A recording decision requires a screen');
    const image = request.data ? await visionImage(this.ctx, route, request.data, stats, signal) : undefined;
    signal.throwIfAborted();
    const agent = this.handle!.agent;
    const first = this.frames++ === 0;
    const text = first ? JSON.stringify(context) :
      JSON.stringify({ lastDispatched: context.lastDispatched, deliveryUncertain: context.deliveryUncertain,
        frameChangedSinceInput: context.frameChangedSinceInput, feedback: context.feedback, guidance: context.guidance });
    const content = [{ type: 'text', text }, ...(image ? [image] : [])];
    return new Promise<string>((resolve, reject) => {
      if (this.stopped || this.pending) return reject(new Error('No pending observation'));
      const timer = setTimeout(() => this.finish(new Error('Agent decision timeout')), 60000);
      this.pending = {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      };
      if (first) {
        agent.followup(message(content));
        void agent.whenIdle().then(() => {
          if (!this.stopped) this.finish(new Error('Agent ended without a decision'));
        }, () => this.finish(new Error('Agent interrupted')));
      } else {
        const reply = this.reply;
        this.reply = undefined;
        if (!reply) return this.finish(new Error('Missing observation request'));
        reply({ content });
      }
    });
  }
}
