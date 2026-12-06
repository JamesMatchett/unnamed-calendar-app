import { useEffect, useRef } from "react";
import { AppState } from "react-native";

import { syncRetryDelayMs } from "@calder/core";

import { subscribe } from "@/db/client";
import { pendingMutationCount } from "@/db/repo";
import { getSyncStatus, isSyncing, subscribeSyncState, syncNow } from "@/db/sync";

/** How long after the last local write before it is sent. */
const SETTLE_MS = 1500;
/** The least time between two syncs set off by coming back to the app. */
const FOREGROUND_EVERY_MS = 30 * 1000;

/**
 * Keeping the phone and the server in step on their own (§5.3, §5.6).
 *
 * Mounted once at the root, beside useAutoSync, and for the same reason: the
 * moment worth syncing is right after something is written, and nobody writes
 * from a sync screen. Four triggers:
 *
 *   opening the app           a pull, so the first screen is as current as
 *                             the network allows, with no spinner for data
 *                             already here (§5.6)
 *   coming back to the app    the same, throttled, because flicking between
 *                             apps twice should not fetch twice
 *   a local write             a push, a moment later, so typing a title does
 *                             not send a request per keystroke
 *   an attempt that failed    another, after a pause that grows, for as long
 *                             as something is still waiting to be sent
 *
 * The last one is the only timer, and it replaced an accident. A sync ends by
 * telling the screens to re-read, the write trigger heard that as a write,
 * and so a phone with no signal and one queued change asked again every
 * second and a half for as long as it was open. Now the sync's own
 * announcements are ignored and the retry is spaced on purpose. A renewal of
 * the session that did not get through is retried the same way, where before
 * it was left until the app was next opened. Being signed out is not retried
 * at all: nothing but signing in changes the answer.
 *
 * Correctness never depends on any of this running (§5.6): the queue survives
 * a sync that never happens, and pull-to-refresh is the person's own trigger.
 */
export function useServerSync(): void {
  const lastForeground = useRef(0);

  useEffect(() => {
    const kick = (): void => {
      if (Date.now() - lastForeground.current < FOREGROUND_EVERY_MS) return;
      lastForeground.current = Date.now();
      void syncNow();
    };

    kick();
    const app = AppState.addEventListener("change", (state) => {
      if (state === "active") kick();
    });

    // A write happened somewhere. Wait for the typing to stop, then send
    // whatever is queued, if anything is: the sync itself writes, which
    // notifies, which lands here again with an empty queue and does nothing.
    let timer: ReturnType<typeof setTimeout> | null = null;
    const sendIn = (ms: number): void => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (isSyncing() || pendingMutationCount() === 0) return;
        void syncNow();
      }, ms);
    };
    const unsubscribe = subscribe(() => {
      // Said in the middle of a sync, this is either the sync itself or a
      // write it has not seen. Both are picked up below, when it ends.
      if (isSyncing()) return;
      sendIn(SETTLE_MS);
    });

    // An attempt has just ended with something still queued: either it
    // failed, or a write arrived while it ran.
    const unsubscribeSync = subscribeSyncState(() => {
      if (isSyncing() || pendingMutationCount() === 0) return;
      const { failures, signedIn } = getSyncStatus();
      if (failures === 0) sendIn(SETTLE_MS);
      else if (signedIn !== false) sendIn(syncRetryDelayMs(failures));
    });

    return () => {
      app.remove();
      unsubscribe();
      unsubscribeSync();
      if (timer !== null) clearTimeout(timer);
    };
  }, []);
}
