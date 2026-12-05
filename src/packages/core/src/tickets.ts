/**
 * Holding more than your own ticket. Architecture.md §4.3 (RSVP), decision 46.
 *
 * One person buys three: one for themselves, one for a friend in the calendar,
 * one going spare. The answer already says whether THEY are sorted
 * (`ticketStatus`), so all this adds is the tickets beyond their own: who each
 * is for (`ticketsFor`), and how many are for nobody yet (`spareTickets`).
 *
 * "One of them is mine" is deliberately not stored a second time. It is
 * `ticketStatus === "have"`, which is what an older build already sends, so a
 * phone that has never heard of spare tickets cannot write an answer that
 * disagrees with itself.
 *
 * The rules are here rather than in the app because the server cleans what it
 * is sent with the same function the sheet uses to decide what to send, and
 * because "who still needs a ticket" has to mean one thing everywhere.
 */

import type { RsvpAnswer, TicketStatus } from "./entities.js";

/**
 * Tickets beyond your own. A ceiling rather than a business rule: it keeps a
 * mistyped number or a hostile body from growing an item without limit, and it
 * is far above what one person buys for a group of friends.
 */
export const MAX_EXTRA_TICKETS = 20;

export interface ExtraTickets {
  /** Members of the calendar this person holds a ticket for. */
  readonly ticketsFor: readonly string[];
  /** Tickets held for nobody in particular. */
  readonly spareTickets: number;
}

export const NO_EXTRA_TICKETS: ExtraTickets = { ticketsFor: [], spareTickets: 0 };

/**
 * What a client sent, made safe to store. `null` means it was not that shape
 * at all, and the caller should refuse it.
 *
 * Everything short of nonsense is repaired instead of refused, because the
 * phone drops a queued write the server answers with a 4xx, and "your friend
 * left the calendar while you were on the tube" is not a reason to lose the
 * fact that you are holding three tickets:
 *
 * - a ticket for yourself is not an extra, so the holder's own id is dropped;
 * - a ticket for somebody who is not in the calendar is a ticket for nobody,
 *   so it becomes a spare and the count stays true;
 * - naming somebody twice is one ticket for them.
 */
export function cleanExtraTickets(
  raw: { readonly ticketsFor?: unknown; readonly spareTickets?: unknown },
  holder: string,
  isMember: (userId: string) => boolean,
): ExtraTickets | null {
  const named = raw.ticketsFor ?? [];
  const spare = raw.spareTickets ?? 0;

  if (!Array.isArray(named) || !named.every((id) => typeof id === "string")) return null;
  if (typeof spare !== "number" || !Number.isInteger(spare) || spare < 0) return null;

  const unique = [...new Set(named as string[])].filter((id) => id !== holder);
  if (unique.length + spare > MAX_EXTRA_TICKETS) return null;

  const ticketsFor = unique.filter(isMember);
  return { ticketsFor, spareTickets: spare + (unique.length - ticketsFor.length) };
}

/** Somebody's answer, with whose it is. The id is what lets a gift find them. */
export interface AnswerOf {
  readonly userId?: string;
  readonly item: Pick<RsvpAnswer, "ticketStatus" | "ticketsFor" | "spareTickets"> | null;
}

/**
 * Everybody that somebody ELSE is holding a ticket for.
 *
 * The holder's own answer about coming does not matter: a person who bought
 * four and then cannot make it is still holding three tickets with names on.
 */
export function ticketsGiven(answers: readonly AnswerOf[]): ReadonlySet<string> {
  const given = new Set<string>();
  for (const a of answers) {
    for (const id of a.item?.ticketsFor ?? []) {
      if (id !== a.userId) given.add(id);
    }
  }
  return given;
}

/**
 * Where somebody stands once other people's tickets are counted.
 *
 * Being handed a ticket beats whatever they last said themselves: "looking"
 * was true until somebody found them one, and the person who found it should
 * not have to wait for their friend to open the app before the event stops
 * saying that friend needs a ticket.
 */
export function effectiveTicket(
  userId: string | undefined,
  own: TicketStatus | null | undefined,
  given: ReadonlySet<string>,
): TicketStatus | null {
  if (userId !== undefined && given.has(userId)) return "have";
  return own ?? null;
}

export interface TicketHolding {
  readonly userId: string;
  /** One of the tickets is their own. */
  readonly mine: boolean;
  /** Current members they hold a ticket for, in the order they were named. */
  readonly ticketsFor: readonly string[];
  readonly spareTickets: number;
  readonly total: number;
}

/**
 * Everything one person is holding, as the event should describe it now.
 *
 * A ticket for somebody who has since left the calendar is read as a spare,
 * which is what it has become, without anything having to rewrite the item
 * when a member leaves.
 */
export function ticketHolding(
  userId: string,
  item: AnswerOf["item"],
  isMember: (userId: string) => boolean,
): TicketHolding {
  const mine = item?.ticketStatus === "have";
  const named = (item?.ticketsFor ?? []).filter((id) => id !== userId);
  const ticketsFor = named.filter(isMember);
  const spareTickets = (item?.spareTickets ?? 0) + (named.length - ticketsFor.length);
  return {
    userId,
    mine,
    ticketsFor,
    spareTickets,
    total: (mine ? 1 : 0) + ticketsFor.length + spareTickets,
  };
}

/** "Luke", "Luke and Priya", "Luke, Priya and Sam". */
function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Who has what, as a sentence. `null` when they are holding nothing.
 *
 *   James has a ticket.
 *   James has a ticket and 2 spares.
 *   James has a ticket, and tickets for Luke and Priya.
 *   James has a ticket, a ticket for Luke, and a spare.
 *   James has tickets for Luke and Priya.
 *   James has a ticket for Luke, and 2 spares.
 *   James has 2 spare tickets.
 *
 * The person reading is "you" wherever they appear, as holder or as the one a
 * ticket is for, because that is the line they are looking for.
 *
 * A comma goes before the final "and" whenever names are involved: the list of
 * names has an "and" of its own, and "tickets for Luke and Priya and a spare"
 * makes the reader work out where one list stops.
 */
export function describeHolding(
  holding: TicketHolding,
  nameOf: (userId: string) => string,
  viewer?: string,
): string | null {
  if (holding.total === 0) return null;

  const subject = holding.userId === viewer ? "You have" : `${nameOf(holding.userId)} has`;

  const others = holding.ticketsFor.filter((id) => id !== viewer).map(nameOf);
  const names = holding.ticketsFor.includes(viewer ?? "") ? ["you", ...others] : others;

  const parts: string[] = [];
  if (holding.mine) parts.push("a ticket");
  if (names.length === 1) parts.push(`a ticket for ${names[0]}`);
  if (names.length > 1) parts.push(`tickets for ${listNames(names)}`);
  if (holding.spareTickets > 0) {
    const alone = parts.length === 0;
    if (holding.spareTickets === 1) parts.push(alone ? "a spare ticket" : "a spare");
    else parts.push(`${holding.spareTickets} ${alone ? "spare tickets" : "spares"}`);
  }

  if (parts.length === 1) return `${subject} ${parts[0]}.`;
  const last = parts[parts.length - 1];
  const before = parts.slice(0, -1).join(", ");
  const comma = names.length > 0 ? "," : "";
  return `${subject} ${before}${comma} and ${last}.`;
}
