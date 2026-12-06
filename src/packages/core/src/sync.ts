/**
 * The delta-sync contract between client and API. Architecture.md §5.2, §5.3.
 *
 * The client never queries by date range for its own calendars: it holds them
 * whole in SQLite and reconciles by sequence number.
 */

import type { AnyItem, ChangeOp, EntityType } from "./entities.js";
import type { CalendarId, UserId } from "./ids.js";
import type { Instant } from "./time.js";

export interface ChangesRequest {
  readonly calendarId: CalendarId;
  /** Exclusive lower bound. Omit or pass 0 for a first sync. */
  readonly since: number;
  readonly limit?: number;
}

export interface Change {
  readonly seq: number;
  readonly op: ChangeOp;
  readonly targetType: EntityType;
  readonly targetId: string;
  readonly actorId: UserId;
  readonly serverTs: Instant;
  /** Absent for deletes: the tombstone carries no body. */
  readonly item?: AnyItem;
}

export interface ChangesResponse {
  readonly changes: readonly Change[];
  readonly nextSeq: number;
  readonly hasMore: boolean;
}

/**
 * Returned as HTTP 410 when the client's watermark predates the retained change
 * log. It is not an error state: the client downloads the snapshot and starts
 * again from it, which is what bounds log growth and removes a whole class of
 * edge cases (§5.2).
 */
export interface SnapshotRequired {
  readonly snapshotUrl: string;
  readonly asOfSeq: number;
}

export type SyncOutcome = ChangesResponse | SnapshotRequired;

export const isSnapshotRequired = (o: SyncOutcome): o is SnapshotRequired =>
  "snapshotUrl" in o;

/**
 * How a locally-written item is displayed before the server acknowledges it.
 * `pending` must never block interaction — a pending event can still be edited,
 * RSVP'd to and cancelled (§5.6).
 */
export type LocalSyncState = "synced" | "pending" | "failed";

/**
 * A queued mutation. The client generates the ULID, so the write is idempotent
 * by primary key and can be retried indefinitely — which is what lets the queue
 * survive a two-week trip without special handling (§5.3).
 */
export interface QueuedMutation {
  readonly mutationId: string;
  readonly calendarId: CalendarId;
  readonly method: "PUT" | "POST" | "PATCH" | "DELETE";
  readonly path: string;
  readonly body: unknown;
  readonly queuedAt: Instant;
  readonly attempts: number;
  readonly lastError?: string;
}

/**
 * When the phone should say WHY its changes are still waiting (§5.6).
 *
 * Most waiting is ordinary: a tunnel, a lift, a token whose renewal missed one
 * request. Naming a cause for that is wrong more often than right, and the
 * one it used to name, "sign in", was shown to people who were signed in
 * (December 2026). So the count stands alone until the trouble has lasted:
 * a minute of failing, and for anything that might clear on its own, three
 * attempts in a row as well.
 *
 * Being signed out is the one cause no retry can fix, so it is never retried
 * and only the minute applies to it.
 */
export type SyncTrouble = "signed_out" | "unreachable";

export const SYNC_TROUBLE_AFTER_MS = 60_000;
export const SYNC_TROUBLE_AFTER_FAILURES = 3;

export function syncTrouble(state: {
  /** Changes still queued on the phone. */
  readonly pending: number;
  /** False once the server, or Cognito, has refused the session. */
  readonly signedIn: boolean | null;
  /** Attempts that have failed since the last one that did not. */
  readonly failures: number;
  /** When the first of those failed, in milliseconds. */
  readonly failingSince: number | null;
  readonly now: number;
}): SyncTrouble | null {
  const { pending, signedIn, failures, failingSince, now } = state;
  if (pending === 0 || failures === 0 || failingSince === null) return null;
  if (now - failingSince < SYNC_TROUBLE_AFTER_MS) return null;
  if (signedIn === false) return "signed_out";
  return failures >= SYNC_TROUBLE_AFTER_FAILURES ? "unreachable" : null;
}

/**
 * How long to leave it after an attempt that failed: 5 seconds, then 15, then
 * 45, then every two minutes. Quick enough that a dropped request is put right
 * before anybody notices, slow enough that a phone in a tunnel is not asking
 * every second for an hour.
 */
export const syncRetryDelayMs = (failures: number): number =>
  Math.min(5_000 * 3 ** Math.max(0, failures - 1), 120_000);
