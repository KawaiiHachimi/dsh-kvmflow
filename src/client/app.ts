/**
 * KVMFlow browser half: a native DSH main panel plus sidebar entry.
 *
 * `main.tsx` bundles this module with the graph editor; React comes from the
 * DSH module table, and Host operations go through the authenticated
 * `/kvmflow` RPC channel.
 */
import type { FlowUi } from './flow/types';
import { Icon } from './ui';
import { Panel as Dashboard } from './panel';
import { bindLocale, tr } from './locale';
/**
 * Build the client plugin.
 * @param requireModule - resolves modules from the DSH module table.
 * @param flowUi - graph editor and run graph components.
 * @returns the plugin's inject list and apply function.
 */
export function createPlugin(requireModule: (id: string) => any, flowUi: FlowUi): { inject: string[]; apply: (ctx: any) => void } {
    const React = requireModule('react');
    const h = React.createElement;
    function apply(ctx: any): void {
      // One subscription thunk and one snapshot reader for every panel instance:
      // a fresh arrow per render would resubscribe the whole page each time.
      const subscribeLocale = (listener: () => void) => ctx.locale.subscribe(listener);
      const localeSnapshot = () => ctx.locale.getSnapshot();
      bindLocale(localeSnapshot);

      function useT(): (zh: string, en: string) => string {
        const snapshot = React.useSyncExternalStore(subscribeLocale, localeSnapshot, localeSnapshot);
        const active = typeof snapshot?.active === 'string' ? snapshot.active : 'en';
        // Stable identity while the locale is unchanged: an effect that lists the
        // translator would otherwise re-run on every render.
        return React.useCallback((zh: string, en: string) => (active.toLowerCase().startsWith('zh') ? zh : en), [active]);
      }

      function Panel({compact}: {compact?: boolean}) {
        return h(Dashboard,{ctx,flowUi,compact,t:useT()});
      }
      const RIGHT_TAB_ID = 'dsh-kvmflow/sidebar';
      const RIGHT_TAB_KIND = 'kvmflow';

      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: 'kvmflow',
      }, Panel));
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: 'kvmflow',
        order: 5,
        label: () => 'KVMFlow',
      }, Icon));

      // Dockable companion tab: the same panel, sized for the right column, so a
      // human can drive the KVM while the conversation stays visible.
      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: RIGHT_TAB_ID,
        kind: RIGHT_TAB_KIND,
        priority: 'extension',
        title: () => 'KVMFlow',
        guide: [{
          id: 'kvmflow.live',
          order: 40,
          title: (): string => 'KVMFlow',
          description: (): string => tr('录制、编排和执行 IP-KVM 工作流', 'Record, author and run IP-KVM workflows'),
          icon: Icon,
        }],
      }), 'kvmflow: right tab type');
      ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: RIGHT_TAB_ID,
      }, function KvmflowSidebarTab(): any {
        return h(Panel, { compact: true });
      }));
      ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab.title',
        key: RIGHT_TAB_ID,
      }, function KvmflowSidebarTabTitle(): any {
        return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, h(Icon, { size: 16 }), h('span', null, 'KVMFlow'));
      }));

    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs'],
      apply,
    };
}
