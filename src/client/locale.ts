/**
 * Live locale reader, installed by `apply()`.
 *
 * Most UI text goes through the `t(zh, en)` hook a component receives, but a
 * few strings live outside any component: the module-scope defaults of Modal
 * and ConfirmButton, an image alt, and the right sidebar's guide row, whose
 * title and description are callbacks the shell invokes. Those read the same
 * locale snapshot through this bridge so the whole panel follows the DSH
 * language instead of falling back to English.
 */
let readLocale: (() => any) | undefined;

/**
 * Translate one string outside a component render.
 * @param zh - Chinese text.
 * @param en - English text.
 * @returns the text for the locale DSH is currently showing.
 */
export function tr(zh: string, en: string): string {
  let snapshot: any;
  try {
    snapshot = readLocale?.();
  } catch {
    snapshot = undefined;
  }
  const active = typeof snapshot?.active === 'string' ? snapshot.active : 'en';
  return active.toLowerCase().startsWith('zh') ? zh : en;
}

export function bindLocale(localeSnapshot: () => {active?:string}) {
  readLocale = localeSnapshot;
}
