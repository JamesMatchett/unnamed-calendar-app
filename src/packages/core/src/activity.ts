/**
 * What a synced change is worth saying in Activity. Architecture.md §7.5,
 * decision 62.
 *
 * Activity is news about calendars somebody is already in, and every piece of
 * that news reaches the phone anyway: the change feed (§5.2) delivers each
 * event as it is added, moved or cancelled, and says who did it. So the phone
 * can tell what happened by comparing what it held with what just arrived,
 * and nothing has to be stored on the server for the bell to have something
 * to count.
 *
 * The rule lives here, away from the phone's SQL, so that it is tested, and
 * so the server can ask the same question when it comes to write inbox items
 * and send pushes of its own (§7.5, build order step 7).
 */

import type { NotificationKind } from "./entities.js";

/** How long an item made this way is kept, and how old a change may be and still make one. */
export const ACTIVITY_KEEP_DAYS = 30;

/** The parts of an event that decide whether a change to it is news. */
export interface EventState {
  readonly status: "active" | "cancelled";
  readonly startUtc: string;
  readonly endUtc: string | null;
  readonly localWall: string;
  readonly precision: string;
  readonly locationName: string | null;
}

export interface EventChange {
  /** Whose phone this is. */
  readonly me: string;
  /** Who made the change. */
  readonly actorId: string;
  /** When the server took it, and the time now, both as instants. */
  readonly serverTs: string;
  readonly now: string;
  /**
   * True while a calendar is arriving on this phone for the first time.
   * Everything in it then is how the calendar came to be as it is, not
   * something that has just happened.
   */
  readonly history: boolean;
  /**
   * True for an event drawn among my own plans: one of my own, or a one-off
   * event I was asked to (decision 52). Those are arranged person to person,
   * and the invite and its answer already say what there is to say.
   */
  readonly ownPlans: boolean;
  /** The event as this phone held it, or null if it had never heard of it. */
  readonly before: EventState | null;
  readonly after: EventState;
  /** My own answer to it, if I have given one. */
  readonly myAnswer: "going" | "maybe" | "not_going" | null;
}

export type EventActivity = Extract<
  NotificationKind,
  "event_added" | "event_cancelled" | "event_changed"
>;

/** Whether the time or the place is different: the two things somebody plans around. */
const moved = (a: EventState, b: EventState): boolean =>
  a.startUtc !== b.startUtc ||
  a.endUtc !== b.endUtc ||
  a.localWall !== b.localWall ||
  a.precision !== b.precision ||
  a.locationName !== b.locationName;

/**
 * The Activity item a change to an event makes, or null for none.
 *
 * Three things are news: somebody else added an event, an event was
 * cancelled, and an event moved in time or place. The last is kept from
 * somebody who has said they cannot go, because where a thing they are not
 * going to has moved to is not theirs to plan around; a cancellation still
 * reaches them, since it settles the matter.
 *
 * Never news: what I did myself, the history of a calendar I have just
 * joined, anything among my own plans, and anything too old to act on.
 */
export function activityForEvent(change: EventChange): EventActivity | null {
  if (change.history || change.ownPlans) return null;
  if (change.actorId === change.me) return null;

  const age = Date.parse(change.now) - Date.parse(change.serverTs);
  if (!(age < ACTIVITY_KEEP_DAYS * 24 * 60 * 60 * 1000)) return null;

  const { before, after } = change;
  if (before === null) return after.status === "active" ? "event_added" : null;
  if (before.status === "active" && after.status === "cancelled") return "event_cancelled";
  if (
    before.status === "active" &&
    after.status === "active" &&
    change.myAnswer !== "not_going" &&
    moved(before, after)
  ) {
    return "event_changed";
  }
  return null;
}
