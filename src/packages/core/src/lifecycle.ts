/**
 * Undoing things (§8.4).
 *
 * The app had many ways to create and none to tidy up: an event could be
 * called off but not removed, a calendar joined but not left, a member invited
 * but not shown the door. These are the rules for the reverse direction. Pure,
 * so both clients and the API refuse the same things for the same reasons.
 */

export type Role = "owner" | "member";

/**
 * What removing an event means right now (§8.2).
 *
 * Deleting is a two-step in a shared calendar: call it off first, so the
 * people organised around it are told, then remove it. That is the existing
 * rule in membership.ts and this does not soften it. The exception is a
 * calendar of one, where there is nobody to tell and the two-step is just two
 * taps: there, removing is one step.
 */
export function deleteStep({
  status,
  solo,
  allowed,
}: {
  status: "active" | "cancelled";
  /** Nobody else is in the calendar. */
  solo: boolean;
  /** May this person edit the event at all? */
  allowed: boolean;
}): "none" | "cancel_first" | "delete" {
  if (!allowed) return "none";
  if (solo) return "delete";
  return status === "cancelled" ? "delete" : "cancel_first";
}

/**
 * Whether this person may leave this calendar.
 *
 * The last owner cannot leave: a calendar with nobody able to change its
 * settings, approve a join or remove a member is stuck for everyone else in it.
 * They delete it, or make somebody else an owner first. A calendar of one
 * person is that person's own plans, which is not a thing you leave.
 */
export function canLeaveCalendar({
  role,
  ownerCount,
  memberCount,
}: {
  role: Role | null;
  /** Active owners, including this person if they are one. */
  ownerCount: number;
  /** Active members, including this person. */
  memberCount: number;
}): { ok: true } | { ok: false; reason: "not_member" | "last_owner" | "alone" } {
  if (role === null) return { ok: false, reason: "not_member" };
  if (memberCount <= 1) return { ok: false, reason: "alone" };
  if (role === "owner" && ownerCount <= 1) return { ok: false, reason: "last_owner" };
  return { ok: true };
}

/**
 * Whether one person may remove another.
 *
 * Owners remove members. Owners do not remove owners: two people with equal
 * standing removing each other is a fight the software should not referee, and
 * the way past it is for one of them to step down first. Nobody removes
 * themselves here, because that is leaving and has its own rule.
 */
export function canRemoveMember({
  myRole,
  theirRole,
  isSelf,
}: {
  myRole: Role | null;
  theirRole: Role;
  isSelf: boolean;
}): boolean {
  if (isSelf) return false;
  if (myRole !== "owner") return false;
  return theirRole !== "owner";
}

/** Only an owner deletes a calendar, and never the one that is their own plans. */
export function canDeleteCalendar({
  role,
  isOwnPlans,
}: {
  role: Role | null;
  isOwnPlans: boolean;
}): boolean {
  return role === "owner" && !isOwnPlans;
}

/**
 * Has this calendar happened?
 *
 * Bounded calendars only, and only once BOTH its dates and its events are
 * behind us: a trip whose end date has passed but whose last event is still to
 * come (a late flight home, an all-day travel event) is not over, and nor is a
 * trip whose dates have passed while someone adds photos from it as events.
 * A calendar with no events at all is never "past", because it was never
 * anything: an empty calendar from a trip that never happened is better shown
 * where the person left it than tidied away.
 *
 * Dates compare as YYYY-MM-DD strings against today's date in the phone's zone;
 * instants compare as ISO strings. Both sort correctly as text.
 */
export function isPastCalendar(
  calendar: {
    readonly mode: "bounded" | "continuous";
    readonly endDate: string | null;
    readonly eventCount: number;
    /** The latest end (or start, when there is no end) of any event, as an instant. */
    readonly lastEventEnd: string | null;
  },
  today: string,
  now: string,
): boolean {
  if (calendar.mode !== "bounded") return false;
  if (calendar.eventCount === 0) return false;
  if (calendar.endDate === null || calendar.endDate >= today) return false;
  if (calendar.lastEventEnd === null || calendar.lastEventEnd >= now) return false;
  return true;
}

/** What the Calendars list needs to know about a calendar to place it. */
export interface TimelineCalendar {
  readonly name: string;
  readonly mode: "bounded" | "continuous";
  readonly startDate: string | null;
  readonly endDate: string | null;
  readonly eventCount: number;
  readonly lastEventEnd: string | null;
}

export interface CalendarTimeline<T> {
  /** Over, oldest first: what is above the screen when the list opens. */
  readonly earlier: readonly T[];
  /** Under way, and everything with no dates, which is under way by definition. */
  readonly current: readonly T[];
  /** Not started, soonest first. */
  readonly upcoming: readonly T[];
  /** The calendar the list opens on, or null when there are none. */
  readonly anchor: T | null;
}

/**
 * The Calendars list as one run through time.
 *
 * Older is up and later is down, the way a diary reads, and the list opens on
 * whatever is happening now rather than at the top. That needs every calendar
 * to have a place in time, and a calendar with no dates has one: it is always
 * under way, so it sits at today, after the trips that have already begun and
 * before the ones that have not.
 *
 * "Earlier" is isPastCalendar and nothing looser. A trip whose dates have gone
 * by but which is empty, or still has an event to come, stays with what is
 * current, sorted by its start like the rest.
 *
 * The anchor is the trip under way, the latest-started if there are several.
 * With none, it is the first calendar without dates, then the next trip to
 * come, and only then whatever is left, so the list never opens on nothing.
 */
export function calendarTimeline<T extends TimelineCalendar>(
  calendars: readonly T[],
  today: string,
  now: string,
): CalendarTimeline<T> {
  const start = (c: T): string | null => (c.mode === "bounded" ? c.startDate : null);
  const byStart = (a: T, b: T): number => {
    const left = start(a) ?? today;
    const right = start(b) ?? today;
    if (left !== right) return left < right ? -1 : 1;
    // On the same day, the one with dates first: it began, the other just is.
    const dated = Number(start(a) === null) - Number(start(b) === null);
    return dated !== 0 ? dated : a.name.localeCompare(b.name);
  };

  const earlier: T[] = [];
  const current: T[] = [];
  const upcoming: T[] = [];
  for (const c of [...calendars].sort(byStart)) {
    if (isPastCalendar(c, today, now)) earlier.push(c);
    else if ((start(c) ?? today) > today) upcoming.push(c);
    else current.push(c);
  }

  const underWay = current.filter(
    (c) => start(c) !== null && (c.endDate === null || c.endDate >= today),
  );
  const anchor =
    underWay[underWay.length - 1] ??
    current.find((c) => start(c) === null) ??
    upcoming[0] ??
    current[current.length - 1] ??
    earlier[earlier.length - 1] ??
    null;

  return { earlier, current, upcoming, anchor };
}
