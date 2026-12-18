import type { RefObject } from 'react';
import type { PanelContext } from './panel-context';

/**
 * Live-only bindings the panel adds to the shared tab context.
 * Kept optional where an older/embedded caller can omit them.
 */
export interface LiveTabBindings {
  activeTab?: boolean;
  panelRef?: RefObject<HTMLElement>;
  setLinkPreview?: (preview: any) => void;
}

/** Shared panel context plus the live-only bindings the panel hands down. */
export type LiveContext = PanelContext & LiveTabBindings;

/** The current device's control claim only admits direct input when humanInput is not false. */
export function deniesHumanInput(state: PanelContext['state'], deviceId: string): boolean {
  const control = state?.controls?.[deviceId];
  return control !== undefined && control !== null && control.humanInput === false;
}
