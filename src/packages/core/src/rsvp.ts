/**
 * Attendance resolution. Architecture.md §5.5.
 *
 * An answer may be attached to a single occurrence, or be the series default
 * that covers every occurrence from `effectiveFrom` onward. "All upcoming"
 * writes ONE item, never a fan-out across future occurrences: a fan-out is
 * unbounded against the recurrence horizon, queues a hundred writes on an
 * offline device, and still misses occurrences that do not exist yet.
 */

import type { RsvpAnswer, RsvpStatus, TicketStatus } from "./entities.js";
import { SERIES_DEFAULT } from "./keys.js";
import { effectiveTicket, ticketsGiven } from "./tickets.js";
import type { Instant } from "./time.js";

export type RsvpSource = "occurrence" | "series" | "none";

export interface ResolvedRsvp {
  readonly status: RsvpStatus | null;
  readonly source: RsvpSource;
  readonly item: RsvpAnswer | null;
}

const NO_ANSWER: ResolvedRsvp = { status: null, source: "none", item: null };

/**
 * Resolution order: an explicit answer for this occurrence always wins, however
 * long ago it was given. Otherwise the series default applies, but only from
 * `effectiveFrom` — so answering "all upcoming" today does not retroactively
 * claim you attended last month.
 *
 * Instants are compared as strings, which is safe only because they are all
 * normalised UTC ISO-8601 of identical width.
 */
export function resolveRsvp(
  occurrence: Instant,
  perOccurrence: RsvpAnswer | undefined | null,
  seriesDefault: RsvpAnswer | undefined | null,
): ResolvedRsvp {
  if (perOccurrence) {
    return {
      status: perOccurrence.status,
      source: "occurrence",
      item: perOccurrence,
    };
  }

  if (!seriesDefault) return NO_ANSWER;

  const from = seriesDefault.effectiveFrom;
  if (from !== undefined && occurrence < from) return NO_ANSWER;

  return { status: seriesDefault.status, source: "series", item: seriesDefault };
}

export const isSeriesDefault = (r: RsvpAnswer): boolean =>
  r.occurrence === SERIES_DEFAULT;

export interface TicketTally {
  /** Has one, or is named on a ticket another member is holding. */
  readonly have: number;
  readonly looking: number;
  readonly none: number;
  /** Coming, but has not said anything about a ticket. */
  readonly unsaid: number;
}

export interface RsvpTally {
  readonly going: number;
  readonly maybe: number;
  readonly notGoing: number;
  /** Members with no resolvable answer. Absence of an item IS this state. */
  readonly noResponse: number;
  /**
   * Counted only among people who are coming. Someone who has said they cannot
   * make it does not need a ticket, and counting them as missing one would
   * inflate every number an organiser looks at.
   */
  readonly tickets: TicketTally;
}

/**
 * An answer and whose it is. The id is optional because the going/maybe counts
 * never needed one; it is what lets a ticket somebody else is holding for this
 * person count as theirs.
 */
export type TalliedRsvp = Pick<ResolvedRsvp, "status" | "item"> & {
  readonly userId?: string;
};

/**
 * `noResponse` is why the tally takes the member count rather than deriving it:
 * "3 going, 2 maybe, 4 haven't replied" is what makes the nudge action possible,
 * and it cannot be computed from the answers alone (§3.5).
 */
export function tallyRsvps(
  resolved: readonly TalliedRsvp[],
  memberCount: number,
): RsvpTally {
  let going = 0;
  let maybe = 0;
  let notGoing = 0;
  const tickets = { have: 0, looking: 0, none: 0, unsaid: 0 };
  // Collected from everybody first, whatever they answered: somebody who
  // bought for the group and then cannot come is still holding those tickets.
  const given = ticketsGiven(resolved);

  for (const r of resolved) {
    if (r.status === "going") going += 1;
    else if (r.status === "maybe") maybe += 1;
    else if (r.status === "not_going") notGoing += 1;

    if (r.status === "going" || r.status === "maybe") {
      const ticket: TicketStatus | null = effectiveTicket(
        r.userId,
        r.item?.ticketStatus,
        given,
      );
      if (ticket === null) tickets.unsaid += 1;
      else tickets[ticket] += 1;
    }
  }

  const answered = going + maybe + notGoing;
  return {
    going,
    maybe,
    notGoing,
    noResponse: Math.max(0, memberCount - answered),
    tickets,
  };
}

/**
 * Whether an event asks the person looking at it "Are you going?".
 *
 * With somebody else in the calendar, always. Alone, it depends on what the
 * calendar is for. Their own plans are a diary: putting the dentist in it IS
 * the answer, and three buttons asking whether they are going is a question
 * with one answer. A one-off event they have asked people to is theirs by
 * definition, and the list of who was invited stands in its place. But a
 * calendar they made to share is alone only because nobody has joined yet,
 * and hiding the question there made new calendars look broken beside the
 * example ones, which arrive with members (owner, 6 December 2026, to be
 * tried and possibly reversed).
 *
 * Who else is going is a different question, and stays hidden until there is
 * somebody else.
 */
export const asksAttendance = (calendar: {
  readonly members: number;
  readonly ownPlans: boolean;
  readonly oneOff: boolean;
}): boolean => calendar.members > 1 || !(calendar.ownPlans || calendar.oneOff);
