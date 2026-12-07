import { useSyncExternalStore } from "react";

/**
 * Whether search is open on each tab (decision 59).
 *
 * Its own small store because the two ends of it are far apart: the icon is
 * drawn by the tab bar's header, and the search itself opens inside the tab's
 * screen, in place. Neither is the other's parent, so there is nowhere to keep
 * this in a component that both could reach.
 *
 * One flag per tab, not one for both. Search means something different on
 * each, and opening it on Agenda should not be found open on Calendars.
 */
export type SearchScope = "agenda" | "calendars";

const open: Record<SearchScope, boolean> = { agenda: false, calendars: false };
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function setSearchOpen(scope: SearchScope, next: boolean): void {
  if (open[scope] === next) return;
  open[scope] = next;
  for (const listener of listeners) listener();
}

export function useSearchOpen(scope: SearchScope): boolean {
  return useSyncExternalStore(subscribe, () => open[scope]);
}
