/**
 * Queries. Deliberately shaped to mirror the access patterns in §4.4 rather than
 * whatever SQL happens to be convenient — so that when the sync layer arrives,
 * every screen is already asking for something the server can cheaply serve.
 */

import type {
  DayPresence,
  ExportableEvent,
  NotificationKind,
  NotifyPrefs,
  RemindableEvent,
  NotificationSurface,
  RsvpAnswer,
  RsvpStatus,
  SyncDirection,
  SyncLink,
  SyncPrefs,
  TicketStatus,
  TravelMode,
} from "@calder/core";
import type { SchedulingMode, SlotResponse } from "@calder/core";
import {
  DEFAULT_NOTIFY_PREFS,
  DEFAULT_SYNC_PREFS,
  NO_EXTRA_TICKETS,
  SERIES_DEFAULT,
  cleanExtraTickets,
  normaliseHandle,
  classifyPresence,
  isAskableCalendarId,
  isDeviceOnlyCover,
  isMintedId,
  isOneOffCalendarId,
  newCalendarId,
  newEventId,
  newOneOffCalendarId,
  resolveRsvp,
  surfaceFor,
  syncHash,
  tallyRsvps,
  ulid,
} from "@calder/core";

import type { MapApp } from "@/lib/maps";
import type { Appearance } from "@/theme";

import { getDb, notifyChanged } from "./client";
import {
  CURRENT_USER_ID,
  adoptOwnPlansId,
  ensureOwnPlans,
  fixturesWanted,
  loadFixtures,
  OWN_PLANS_ID,
  rekeyUser,
  setCurrentUserId,
} from "./seed";

export interface CalendarRow {
  calendar_id: string;
  name: string;
  description: string | null;
  mode: "bounded" | "continuous";
  start_date: string | null;
  end_date: string | null;
  default_tz: string;
  collect_availability: number;
  travel_mode: TravelMode;
  cover_image: string | null;
  is_private: number;
  require_approval: number;
  allow_member_invites: number;
  allow_member_events: number;
  status: string;
}

export interface EventRow {
  event_id: string;
  calendar_id: string;
  title: string;
  description: string | null;
  start_utc: string;
  end_utc: string | null;
  tz: string;
  local_wall: string;
  precision: "datetime" | "date" | "tbc";
  location_name: string | null;
  location_address: string | null;
  tickets_required: number;
  ticket_url: string | null;
  status: "active" | "cancelled";
  created_by: string;
  rrule: string | null;
  image_key: string | null;
  updated_by: string | null;
  updated_at: string | null;
  scheduling_mode: SchedulingMode;
  /** How the poll was being run when it was last closed. Null if it never was. */
  poll_mode: "open" | "proposed" | null;
  sync_state: "synced" | "pending" | "failed";
  /**
   * Set only on a row that stands for an invite to a one-off event I have not
   * answered: who asked. Such a row is not in the events table. It is drawn
   * among my own plans so the invite sits on its day (decision 52), and it
   * cannot be opened, edited or answered like an event: answering it is
   * accepting or declining the invite. Absent on every real event.
   */
  invited_by?: string;
}

export interface MemberRow {
  user_id: string;
  role: "owner" | "member";
  status: "active" | "left" | "removed";
  display_name: string;
}

export interface RsvpRow {
  event_id: string;
  occurrence: string;
  user_id: string;
  status: RsvpStatus;
  ticket_status: TicketStatus | null;
  /** JSON array of user ids, or null. Read through `ticketsForOf`. */
  tickets_for: string | null;
  spare_tickets: number;
  effective_from: string | null;
}

/** Access pattern 1. */
export interface CalendarListRow extends CalendarRow {
  my_role: "owner" | "member";
  /** Every event in it, cancelled ones included: a cancelled trip still happened to be planned. */
  event_count: number;
  /** The latest end (or start, when there is none) of any event, or null with no events. */
  last_event_end: string | null;
}

/**
 * Pattern 1, plus the two numbers the Calendars tab needs to put a finished
 * trip under "Past" (isPastCalendar in @calder/core): how many events it has,
 * and when the last of them ends. Computed in the query rather than by
 * loading every event of every calendar to count them.
 */
export function listCalendars(): CalendarListRow[] {
  return (
    getDb()
      .getAllSync<CalendarListRow>(
        `SELECT c.*, m.role AS my_role,
                (SELECT COUNT(*) FROM events e WHERE e.calendar_id = c.calendar_id) AS event_count,
                (SELECT MAX(COALESCE(e.end_utc, e.start_utc)) FROM events e
                  WHERE e.calendar_id = c.calendar_id) AS last_event_end
           FROM calendars c
           JOIN members m ON m.calendar_id = c.calendar_id
          WHERE m.user_id = ? AND m.status = 'active' AND c.status = 'active'
          ORDER BY c.mode = 'continuous', COALESCE(c.start_date, '9999'), c.name`,
        [CURRENT_USER_ID],
      )
      // A one-off event has a calendar behind it and is never drawn as one
      // (decision 50). Left out here, so every list of calendars built on
      // this one leaves it out: the Calendars tab, and every "which
      // calendar?" picker.
      .filter((c) => !isOneOffCalendarId(c.calendar_id))
  );
}

/**
 * Where a one-off event is shown: in the person's own plans (decision 52).
 *
 * The owner's words: "a one off event should live in each person's 'my own
 * plans' calendar". It is still KEPT in a calendar of its own (decision 50),
 * because that is what lets several people hold one event with one set of
 * answers, and because nobody but its owner may ever read an own-plans
 * calendar (decision 48). So each guest's phone draws the one shared event
 * among their own plans, and nothing is copied.
 *
 * Everything that asks "what is in this calendar?" goes through `shownIn`,
 * so the own-plans screen, its day view and its card on the Calendars tab
 * agree. An event row keeps its real `calendar_id`: opening it, answering it
 * and editing it all still act on the calendar it is kept in.
 */
function myOneOffCalendarIds(): string[] {
  return getDb()
    .getAllSync<{ calendar_id: string }>(
      `SELECT c.calendar_id FROM calendars c
         JOIN members m ON m.calendar_id = c.calendar_id
        WHERE m.user_id = ? AND m.status = 'active' AND c.status = 'active'`,
      [CURRENT_USER_ID],
    )
    .map((r) => r.calendar_id)
    .filter(isOneOffCalendarId);
}

/** The calendars whose contents are drawn as this one's. */
const shownIn = (calendarId: string): string[] =>
  calendarId === OWN_PLANS_ID ? [calendarId, ...myOneOffCalendarIds()] : [calendarId];

const marks = (ids: readonly string[]): string => ids.map(() => "?").join(", ");

/** The id of the calendar an event is drawn in, which is where "back" leads. */
export const homeCalendarId = (calendarId: string): string =>
  isOneOffCalendarId(calendarId) ? OWN_PLANS_ID : calendarId;

/** Never empty: a phone that has somehow lost the row still names it. */
export const ownPlansName = (): string => getCalendar(OWN_PLANS_ID)?.name ?? "My own plans";

/**
 * What an event's row says it belongs to.
 *
 * The calendar's name, except for a one-off event, which says the person's
 * own plans: that is where it is drawn. Its own calendar was named after the
 * event when it was made, which would read as the title twice.
 */
const placed = <T extends { calendar_id: string; calendar_name: string }>(rows: T[]): T[] => {
  if (!rows.some((row) => isOneOffCalendarId(row.calendar_id))) return rows;
  const name = ownPlansName();
  return rows.map((row) =>
    isOneOffCalendarId(row.calendar_id) ? { ...row, calendar_name: name } : row,
  );
};

export function getCalendar(calendarId: string): CalendarRow | null {
  return getDb().getFirstSync<CalendarRow>(
    "SELECT * FROM calendars WHERE calendar_id = ?",
    [calendarId],
  );
}

/**
 * Only ACTIVE members. Elsewhere the full list is wanted — a departed member
 * still has to resolve to a name on events they created (§8.4) — so the caller
 * chooses rather than this being baked in.
 */
export function listMembers(calendarId: string, activeOnly = true): MemberRow[] {
  return getDb().getAllSync<MemberRow>(
    `SELECT user_id, role, status, display_name FROM members
      WHERE calendar_id = ?${activeOnly ? " AND status = 'active'" : ""}
      ORDER BY role = 'member', display_name`,
    [calendarId],
  );
}

/**
 * The one-off events I have been asked to and not answered, as rows.
 *
 * The owner chose that an invited person is in "only once you answer", so
 * until then there is no membership and no event on this phone: only what
 * the invite itself says, which is the title, the time, the place and who
 * asked. That is enough to draw it on its day with the three answers under
 * it, which is where somebody looks to decide.
 *
 * Only invites the server sent (`srv:`), and never one to a calendar I am
 * already in: that event is here in its own right, and two rows with one id
 * would be the same thing drawn twice.
 */
function invitedRows(): (EventRow & { calendar_name: string })[] {
  const rows = getDb().getAllSync<{
    invite_id: string;
    event_id: string;
    from_name: string;
    title: string;
    start_utc: string;
    end_utc: string | null;
    tz: string;
    local_wall: string;
    precision: EventRow["precision"];
    location_name: string | null;
  }>(
    `SELECT i.* FROM event_invites i
      WHERE i.invite_id LIKE ? AND i.status = 'pending' AND i.to_user = ?
        AND NOT EXISTS (SELECT 1 FROM members m
                         WHERE m.calendar_id = substr(i.invite_id, ?)
                           AND m.user_id = ? AND m.status = 'active')
      ORDER BY i.start_utc`,
    [`${SERVER_INVITE}%`, CURRENT_USER_ID, SERVER_INVITE.length + 1, CURRENT_USER_ID],
  );
  if (rows.length === 0) return [];
  const name = ownPlansName();
  return rows.map((r) => ({
    event_id: r.event_id,
    calendar_id: r.invite_id.slice(SERVER_INVITE.length),
    calendar_name: name,
    title: r.title,
    description: null,
    start_utc: r.start_utc,
    end_utc: r.end_utc,
    tz: r.tz,
    local_wall: r.local_wall,
    precision: r.precision,
    location_name: r.location_name,
    location_address: null,
    tickets_required: 0,
    ticket_url: null,
    status: "active",
    created_by: "",
    rrule: null,
    image_key: null,
    updated_by: null,
    updated_at: null,
    scheduling_mode: "fixed",
    poll_mode: null,
    sync_state: "synced",
    invited_by: r.from_name,
  }));
}

const byStart = <T extends { start_utc: string }>(rows: T[]): T[] =>
  rows.sort((a, b) => (a.start_utc < b.start_utc ? -1 : a.start_utc > b.start_utc ? 1 : 0));

/**
 * What a calendar's own screens list: its events, and for my own plans the
 * invites still waiting on me as well. Kept apart from listEvents, which
 * counts and exports and must only ever return events that exist.
 */
export function listEventsAndInvites(calendarId: string): EventRow[] {
  const events = listEvents(calendarId);
  if (calendarId !== OWN_PLANS_ID) return events;
  const invited = invitedRows();
  return invited.length === 0 ? events : byStart([...events, ...invited]);
}

/** Access pattern 4, scoped to one calendar. */
export function listEvents(calendarId: string): EventRow[] {
  const ids = shownIn(calendarId);
  return getDb().getAllSync<EventRow>(
    `SELECT * FROM events WHERE calendar_id IN (${marks(ids)}) ORDER BY start_utc`,
    ids,
  );
}

export function getEvent(eventId: string): EventRow | null {
  return getDb().getFirstSync<EventRow>(
    "SELECT * FROM events WHERE event_id = ?",
    [eventId],
  );
}

/** Access pattern 13: my upcoming events across every calendar. */
export function listAgenda(limit = 100): (EventRow & { calendar_name: string })[] {
  const now = new Date().toISOString();
  const events = placed(
    getDb().getAllSync<EventRow & { calendar_name: string }>(
      `SELECT e.*, c.name AS calendar_name
         FROM events e
         JOIN calendars c ON c.calendar_id = e.calendar_id
         JOIN members m ON m.calendar_id = e.calendar_id AND m.user_id = ?
        WHERE m.status = 'active' AND c.status = 'active' AND e.start_utc >= ?
        ORDER BY e.start_utc
        LIMIT ?`,
      [CURRENT_USER_ID, now, limit],
    ),
  );
  // What I have been asked to sits on its day among what I am going to.
  const invited = invitedRows().filter((r) => r.start_utc >= now);
  return invited.length === 0 ? events : byStart([...events, ...invited]).slice(0, limit);
}

export function listRsvps(eventId: string): RsvpRow[] {
  return getDb().getAllSync<RsvpRow>(
    "SELECT * FROM rsvps WHERE event_id = ?",
    [eventId],
  );
}

export function listRsvpsForCalendar(calendarId: string): RsvpRow[] {
  const ids = shownIn(calendarId);
  return getDb().getAllSync<RsvpRow>(
    `SELECT * FROM rsvps WHERE calendar_id IN (${marks(ids)})`,
    ids,
  );
}

/**
 * Who a row's extra tickets are for. Anything that does not parse is nobody:
 * a column this app wrote itself should never be malformed, and if it ever is,
 * an event screen that will not open is a worse answer than a missing name.
 */
function ticketsForOf(r: RsvpRow): string[] {
  if (r.tickets_for === null) return [];
  try {
    const parsed: unknown = JSON.parse(r.tickets_for);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

const toAnswer = (r: RsvpRow): RsvpAnswer => ({
  occurrence: r.occurrence,
  status: r.status,
  ...(r.ticket_status === null ? {} : { ticketStatus: r.ticket_status }),
  ...(r.tickets_for === null ? {} : { ticketsFor: ticketsForOf(r) }),
  ...(r.spare_tickets > 0 ? { spareTickets: r.spare_tickets } : {}),
  ...(r.effective_from === null ? {} : { effectiveFrom: r.effective_from }),
});

/**
 * Resolution lives in @calder/core, not here. The occurrence-beats-series-default
 * rule has to be identical on the client and in the API, and the surest way to
 * achieve that is for there to be one implementation (§5.5).
 */
export function resolveForUser(
  rows: readonly RsvpRow[],
  eventId: string,
  occurrence: string,
  userId: string,
) {
  const mine = rows.filter((r) => r.event_id === eventId && r.user_id === userId);
  const exact = mine.find((r) => r.occurrence === occurrence);
  const series = mine.find((r) => r.occurrence === SERIES_DEFAULT);
  return resolveRsvp(
    occurrence,
    exact ? toAnswer(exact) : null,
    series ? toAnswer(series) : null,
  );
}

export function tallyForEvent(
  rows: readonly RsvpRow[],
  eventId: string,
  occurrence: string,
  members: readonly MemberRow[],
) {
  return tallyRsvps(answersForEvent(rows, eventId, occurrence, members), members.length);
}

/**
 * Every member's answer with whose it is, which is what the ticket rules need:
 * a ticket one member is holding for another can only find its owner by id.
 */
export function answersForEvent(
  rows: readonly RsvpRow[],
  eventId: string,
  occurrence: string,
  members: readonly MemberRow[],
) {
  return members.map((m) => ({
    userId: m.user_id,
    ...resolveForUser(rows, eventId, occurrence, m.user_id),
  }));
}

/**
 * The highest-frequency write in the app, and the one that can never conflict —
 * the key includes the user id (§4.4 pattern 5). It is applied locally and
 * immediately; a queued mutation carries it to the server later.
 */
export function setRsvp(
  calendarId: string,
  eventId: string,
  occurrence: string,
  status: RsvpStatus,
): void {
  const db = getDb();
  const now = new Date().toISOString();

  db.withTransactionSync(() => {
    db.runSync(
      `INSERT INTO rsvps (event_id, occurrence, user_id, calendar_id, status, responded_at, sync_state)
       VALUES (?,?,?,?,?,?, 'pending')
       ON CONFLICT (event_id, occurrence, user_id)
       DO UPDATE SET status = excluded.status,
                     responded_at = excluded.responded_at,
                     sync_state = 'pending'`,
      [eventId, occurrence, CURRENT_USER_ID, calendarId, status, now],
    );

    db.runSync(
      `INSERT INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
       VALUES (?,?,?,?,?,?)`,
      [
        `${eventId}:${occurrence}:${CURRENT_USER_ID}:${now}`,
        calendarId,
        "PUT",
        `/v1/calendars/${calendarId}/events/${eventId}/rsvp`,
        JSON.stringify({ occurrence, status }),
        now,
      ],
    );
  });

  notifyChanged();
}

/**
 * Withdrawing an answer, which returns the person to "hasn't replied" rather
 * than to "not going". The two are different states and the tally counts them
 * separately (§3.5).
 */
export function clearRsvp(eventId: string, occurrence: string): void {
  const db = getDb();
  const now = new Date().toISOString();

  const row = db.getFirstSync<{ calendar_id: string }>(
    "SELECT calendar_id FROM rsvps WHERE event_id = ? AND occurrence = ? AND user_id = ?",
    [eventId, occurrence, CURRENT_USER_ID],
  );
  if (!row) return;

  db.withTransactionSync(() => {
    db.runSync(
      "DELETE FROM rsvps WHERE event_id = ? AND occurrence = ? AND user_id = ?",
      [eventId, occurrence, CURRENT_USER_ID],
    );
    db.runSync(
      `INSERT INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
       VALUES (?,?, 'DELETE', ?, ?, ?)`,
      [
        `rsvp-clear:${eventId}:${occurrence}:${CURRENT_USER_ID}:${now}`,
        row.calendar_id,
        `/v1/calendars/${row.calendar_id}/events/${eventId}/rsvp`,
        JSON.stringify({ occurrence }),
        now,
      ],
    );
  });

  notifyChanged();
}

export function pendingMutationCount(): number {
  const row = getDb().getFirstSync<{ n: number }>(
    "SELECT COUNT(*) AS n FROM mutation_queue",
  );
  return row?.n ?? 0;
}

// --- inbox: People and Activity (§7.3) -------------------------------------

export interface NotificationRow {
  notification_id: string;
  kind: NotificationKind;
  created_at: string;
  read_at: string | null;
  calendar_id: string | null;
  calendar_name: string | null;
  event_id: string | null;
  event_title: string | null;
  actor_name: string | null;
}

export interface PendingInviteRow {
  calendar_id: string;
  calendar_name: string;
  calendar_mode: "bounded" | "continuous";
  start_date: string | null;
  end_date: string | null;
  event_count: number;
  member_count: number;
  invited_by_name: string;
  invited_at: string;
  state: "pending" | "accepted" | "declined";
  /** 1 when saying yes leaves a request for an owner to answer. */
  requires_approval: number;
}

function notificationsFor(surface: NotificationSurface): NotificationRow[] {
  const all = getDb().getAllSync<NotificationRow>(
    "SELECT * FROM notifications ORDER BY created_at DESC",
  );
  // The split lives in @calder/core so the two surfaces cannot disagree.
  return all.filter((n) => surfaceFor(n.kind) === surface);
}

export const listActivity = (): NotificationRow[] => notificationsFor("activity");
export const listPeopleNotifications = (): NotificationRow[] =>
  notificationsFor("people");

export function listPendingInvites(): PendingInviteRow[] {
  return getDb().getAllSync<PendingInviteRow>(
    "SELECT * FROM pending_invites WHERE state = 'pending' ORDER BY invited_at DESC",
  );
}

/**
 * The two numbers in the bar, and they are counted differently (decisions 33
 * and 61).
 *
 * People counts what is WAITING ON YOU: invites and friend requests, which
 * stay counted until they are answered.
 *
 * The bell counts everything in Activity that has not been read yet, news
 * included. It used to count only the items that needed an answer, on the
 * reasoning that a badge counting ambient news teaches people to ignore it.
 * In testing that read as a bell with something behind it and no number on
 * it. Opening Activity reads everything there, so the number is always "what
 * is new since you last looked" and never grows without limit.
 */
export function badgeCounts(): { people: number; activity: number } {
  const unread = getDb().getAllSync<NotificationRow>(
    "SELECT * FROM notifications WHERE read_at IS NULL",
  );
  const invites = listPendingInvites().length;

  let activity = 0;
  for (const n of unread) {
    if (surfaceFor(n.kind) === "activity") activity += 1;
  }

  const friendRequests =
    getDb().getFirstSync<{ n: number }>(
      "SELECT COUNT(*) AS n FROM friends WHERE status = 'pending_in'",
    )?.n ?? 0;

  const eventInvites =
    getDb().getFirstSync<{ n: number }>(
      "SELECT COUNT(*) AS n FROM event_invites WHERE to_user = ? AND status = 'pending'",
      [CURRENT_USER_ID],
    )?.n ?? 0;

  return { people: invites + friendRequests + eventInvites, activity };
}

export function markSurfaceRead(surface: NotificationSurface): void {
  const rows = notificationsFor(surface).filter((n) => n.read_at === null);
  if (rows.length === 0) return;
  const now = new Date().toISOString();
  const db = getDb();
  db.withTransactionSync(() => {
    for (const r of rows) {
      db.runSync("UPDATE notifications SET read_at = ? WHERE notification_id = ?", [
        now,
        r.notification_id,
      ]);
    }
  });
  notifyChanged();
}

export function answerInvite(calendarId: string, accept: boolean): void {
  getDb().runSync("UPDATE pending_invites SET state = ? WHERE calendar_id = ?", [
    accept ? "accepted" : "declined",
    calendarId,
  ]);
  notifyChanged();
}

// --- derived connections (§7.2) -------------------------------------------

export interface ConnectionRow {
  user_id: string;
  display_name: string;
  shared: number;
}

/**
 * "People you have planned with", computed from shared calendar membership.
 *
 * There is no friends graph, no requests and no search (decision 8): the graph
 * already exists implicitly, the client already holds every calendar it belongs
 * to, and so this is a local query with no backend behind it at all.
 */
export function listConnections(): ConnectionRow[] {
  return getDb().getAllSync<ConnectionRow>(
    `SELECT other.user_id,
            other.display_name,
            COUNT(DISTINCT other.calendar_id) AS shared
       FROM members me
       JOIN members other ON other.calendar_id = me.calendar_id
      WHERE me.user_id = ?
        AND me.status = 'active'
        AND other.user_id != me.user_id
        AND other.status = 'active'
      GROUP BY other.user_id, other.display_name
      ORDER BY shared DESC, other.display_name`,
    [CURRENT_USER_ID],
  );
}

// --- friends (§7.3, decisions 54 and 55) ------------------------------------
//
// The server keeps who is friends with whom. The `friends` table is this
// phone's copy of its answer, drawn from at once and replaced whole at each
// sync (replaceFriends), and `directory` is the names and handles of the
// people in it. A change made here is drawn straight away and queued like any
// other write.
//
// The example people are the exception: they exist on this phone and nowhere
// else, so nothing about them is ever sent and the server's answer leaves
// them alone.

export type FriendStatus = "pending_out" | "pending_in" | "accepted";

export interface PersonRow {
  user_id: string;
  handle: string;
  display_name: string;
  email: string | null;
  status: FriendStatus | null;
  grants: "none" | "busy" | "full" | null;
  /** 1 while a friend request to them is still waiting to leave this phone. */
  unsent: number;
  /**
   * For somebody who has asked me to be friends: how many events they have
   * invited me to, which I am shown once I accept. Null for nobody I know.
   */
  invited_events: number | null;
  /** The same, for calendars. */
  invited_calendars: number | null;
}

/**
 * What a friend request says about the invites kept behind it, or null when
 * there are none. The invites themselves are not on this phone: the server
 * keeps them until the request is accepted (decision 57), and the number is
 * all it sends.
 *
 * Events and calendars, each only when there are some: the owner's wording
 * was "they have invited you to x events and y calendars".
 */
export const keptInvitesLine = (
  events: number | null | undefined,
  calendars: number | null | undefined,
): string | null => {
  const some = (count: number | null | undefined, one: string): string[] =>
    count === null || count === undefined || count <= 0
      ? []
      : [`${count} ${one}${count === 1 ? "" : "s"}`];
  const parts = [...some(events, "event"), ...some(calendars, "calendar")];
  return parts.length === 0 ? null : `Invited you to ${parts.join(" and ")}`;
};

export interface SuggestionRow extends PersonRow {
  shared_calendars: number;
  mutual_events: number;
}

/** Whether a friend request to `d` is still on the queue (queueFriendWrite). */
const UNSENT = "EXISTS (SELECT 1 FROM mutation_queue q WHERE q.mutation_id = 'friend:ask:' || d.handle) AS unsent";

const PERSON_SELECT = `
  SELECT d.user_id, d.handle, d.display_name, d.email, f.status, f.grants, f.invited_events, f.invited_calendars,
         ${UNSENT}
    FROM directory d
    LEFT JOIN friends f ON f.user_id = d.user_id
`;

/**
 * One search box over handle, name and email (§7.3).
 *
 * A leading sigil is stripped so that typing a handle the way people write it
 * still matches. Both "&" and "@" are accepted: "&" is ours, and "@" is what
 * fingers do by habit — refusing it would be a search that fails for a reason
 * nobody can see.
 */
export function searchPeople(query: string): PersonRow[] {
  const q = query.trim().replace(/^[&@]+/, "").toLowerCase();
  if (q.length === 0) return [];

  return getDb().getAllSync<PersonRow>(
    `${PERSON_SELECT}
      WHERE d.user_id != ?
        AND (d.handle LIKE ? OR LOWER(d.display_name) LIKE ? OR LOWER(d.email) LIKE ?)
      ORDER BY
        -- exact handle first, then handle prefix, then everything else
        CASE WHEN d.handle = ? THEN 0
             WHEN d.handle LIKE ? THEN 1
             ELSE 2 END,
        d.display_name
      LIMIT 20`,
    [CURRENT_USER_ID, `%${q}%`, `%${q}%`, `%${q}%`, q, `${q}%`],
  );
}

/**
 * Suggestions: people you have planned with who are not already friends.
 *
 * Ranked by shared calendars and by how many events you have both been Going to
 * — the derived-connections query of §7.2, doing the job it survived the
 * reversal to do: stopping the friends screen from opening empty.
 */
export function listSuggestions(): SuggestionRow[] {
  return getDb().getAllSync<SuggestionRow>(
    `SELECT d.user_id, d.handle, d.display_name, d.email, f.status, f.grants, 0 AS unsent,
            f.invited_events, f.invited_calendars,
            COUNT(DISTINCT other.calendar_id) AS shared_calendars,
            (SELECT COUNT(*)
               FROM rsvps mine
               JOIN rsvps theirs
                 ON theirs.event_id = mine.event_id
                AND theirs.occurrence = mine.occurrence
              WHERE mine.user_id = ?
                AND theirs.user_id = d.user_id
                AND mine.status = 'going'
                AND theirs.status = 'going') AS mutual_events
       FROM members me
       JOIN members other ON other.calendar_id = me.calendar_id
       JOIN directory d ON d.user_id = other.user_id
       LEFT JOIN friends f ON f.user_id = d.user_id
      WHERE me.user_id = ?
        AND me.status = 'active'
        AND other.status = 'active'
        AND other.user_id != me.user_id
        AND f.user_id IS NULL
      GROUP BY d.user_id, d.handle, d.display_name, d.email, f.status, f.grants
      ORDER BY mutual_events DESC, shared_calendars DESC, d.display_name`,
    [CURRENT_USER_ID, CURRENT_USER_ID],
  );
}

export function listFriends(status: FriendStatus): PersonRow[] {
  return getDb().getAllSync<PersonRow>(
    `${PERSON_SELECT} WHERE f.status = ? ORDER BY d.display_name`,
    [status],
  );
}

/** The id of a queued friend write. One for each kind and person, so a repeat replaces it. */
const friendWriteId = (kind: "ask" | "accept" | "remove", who: string): string =>
  `friend:${kind}:${who}`;

/**
 * Queue a write about one friend. It belongs to no calendar, like the profile
 * write. Call inside a transaction with the row it is about.
 */
function queueFriendWrite(
  db: ReturnType<typeof getDb>,
  kind: "ask" | "accept" | "remove",
  who: string,
  method: "PUT" | "DELETE",
  path: string,
): void {
  db.runSync(
    `INSERT OR REPLACE INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
     VALUES (?, '', ?, ?, '{}', ?)`,
    [friendWriteId(kind, who), method, path, new Date().toISOString()],
  );
}

/**
 * Ask somebody to be friends.
 *
 * They are asked by their handle, which is all this phone is sure the server
 * also knows of them: somebody added from a code has an id made up here until
 * the server says who they are (adoptAsked).
 *
 * Asking somebody who has already asked me is saying yes, here as on the
 * server.
 */
export function sendFriendRequest(userId: string): void {
  if (userId === CURRENT_USER_ID) return;
  const db = getDb();
  const person = db.getFirstSync<{ handle: string; status: FriendStatus | null }>(
    `SELECT d.handle, f.status FROM directory d
       LEFT JOIN friends f ON f.user_id = d.user_id
      WHERE d.user_id = ?`,
    [userId],
  );
  if (!person) return;
  if (person.status === "pending_in") {
    acceptFriendRequest(userId);
    return;
  }
  if (person.status !== null) return;

  db.withTransactionSync(() => {
    db.runSync(
      `INSERT INTO friends (user_id, status, grants, since) VALUES (?, 'pending_out', 'none', ?)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId, new Date().toISOString()],
    );
    if (isExamplePerson(userId)) return;
    queueFriendWrite(db, "ask", person.handle, "PUT", `/v1/me/friend-requests/${person.handle}`);
  });
  notifyChanged();
}

/** One person by their exact handle, however it was written. */
export function personByHandle(handle: string): PersonRow | null {
  const tag = normaliseHandle(handle);
  if (tag.length === 0) return null;
  return (
    getDb().getFirstSync<PersonRow>(`${PERSON_SELECT} WHERE d.handle = ?`, [tag]) ??
    null
  );
}

export const isMe = (handle: string): boolean =>
  personByHandle(handle)?.user_id === CURRENT_USER_ID;

/** How the id of somebody the server has not yet named begins. */
const LOCAL_PERSON = "local:";

/**
 * Somebody this phone has never heard of, from a scanned code or a typed
 * handle (§7.3).
 *
 * Only the handle is known, and the server is not asked who holds it until
 * the request goes (the answer to a friend request is the only way to ask).
 * So they are written down under an id made up from the handle, which makes
 * adding the same handle twice one row, and the id is marked local. When the
 * server answers, every row is moved to their real id (adoptAsked).
 *
 * The name is whatever an older code claimed, or nothing. The server's
 * replaces it.
 */
export function rememberScannedPerson(handle: string, displayName: string): string | null {
  const tag = normaliseHandle(handle);
  if (tag.length === 0) return null;

  const existing = personByHandle(tag);
  if (existing) return existing.user_id;

  const db = getDb();
  const userId = `${LOCAL_PERSON}${tag}`;
  const name = displayName.trim().slice(0, 60) || `&${tag}`;

  db.runSync(
    `INSERT INTO directory (user_id, handle, display_name, email)
     VALUES (?,?,?,NULL)
     ON CONFLICT (user_id) DO UPDATE SET display_name = excluded.display_name`,
    [userId, tag, name],
  );
  notifyChanged();
  return userId;
}

/** Say yes to somebody who asked. */
export function acceptFriendRequest(userId: string): void {
  const db = getDb();
  db.withTransactionSync(() => {
    const accepted = db.runSync(
      // The invites they made are no longer kept: the server lists them from
      // the next sync, so the number stops here.
      "UPDATE friends SET status = 'accepted', since = ?, invited_events = 0, invited_calendars = 0 WHERE user_id = ? AND status = 'pending_in'",
      [new Date().toISOString(), userId],
    );
    if (accepted.changes === 0 || isExamplePerson(userId)) return;
    queueFriendWrite(db, "accept", userId, "PUT", `/v1/me/friends/${userId}`);
  });
  notifyChanged();
}

/**
 * Declining, cancelling an outgoing request and unfriending are the same
 * write, here and on the server.
 *
 * A request that has not left this phone is taken off the queue and that is
 * all. Nothing is sent, and the other person never sees it. Sending the
 * removal as well would be wrong as well as needless: to the server, a
 * removal from somebody who holds nothing is an answer to the OTHER person's
 * request, and would ignore one this phone has not been shown yet.
 *
 * A request that may have arrived is another matter, and the queue says
 * which: the sync counts an attempt from the moment it starts sending, and
 * uncounts it only when the answer shows the server never acted on it. Such a
 * request stays queued. Sending it again asks nothing new, and its answer
 * names the person, which is what a removal needs; the answer finds nobody
 * here wanting it and takes it back (withdrawIfTakenBack). Taking it off the
 * queue would leave a request standing that this phone had been told was
 * cancelled.
 */
export function removeFriend(userId: string): void {
  const db = getDb();
  db.withTransactionSync(() => {
    const person = db.getFirstSync<{ handle: string }>(
      "SELECT handle FROM directory WHERE user_id = ?",
      [userId],
    );
    db.runSync("DELETE FROM friends WHERE user_id = ?", [userId]);
    if (!person || isExamplePerson(userId)) return;
    const asking = db.getFirstSync<{ attempts: number }>(
      "SELECT attempts FROM mutation_queue WHERE mutation_id = ?",
      [friendWriteId("ask", person.handle)],
    );
    if (asking) {
      if (asking.attempts === 0) {
        db.runSync("DELETE FROM mutation_queue WHERE mutation_id = ?", [
          friendWriteId("ask", person.handle),
        ]);
      }
      return;
    }
    if (userId.startsWith(LOCAL_PERSON)) return;
    queueFriendWrite(db, "remove", userId, "DELETE", `/v1/me/friends/${userId}`);
  });
  notifyChanged();
}

/**
 * A friend request has been answered. If nobody here wants it any more, take
 * it back.
 *
 * "Wants" is a row for whoever this phone knows by that handle. There is none
 * when the request was cancelled after it had started on its way
 * (removeFriend). It arrived all the same, so the removal is queued now, when
 * there is an id to remove by and a side of mine on the server for it to
 * remove.
 *
 * Call inside the transaction that takes the request off the queue, so that
 * being stopped between the two cannot lose the removal.
 */
export function withdrawIfTakenBack(
  db: ReturnType<typeof getDb>,
  person: { userId: string; handle: string },
): void {
  const wanted = db.getFirstSync<{ n: number }>(
    `SELECT COUNT(*) AS n FROM friends f
       JOIN directory d ON d.user_id = f.user_id
      WHERE d.handle = ?`,
    [person.handle],
  );
  if ((wanted?.n ?? 0) > 0) return;
  queueFriendWrite(db, "remove", person.userId, "DELETE", `/v1/me/friends/${person.userId}`);
}

/**
 * The server answered a friend request: this is who holds the handle.
 *
 * Whoever was written down under a made-up id is moved to their real one and
 * takes the server's name, as for an invite (adoptInvited). When they had
 * already asked me, the answer says we are friends and the row says so too.
 *
 * One answer is not what was meant. This phone asks by handle, and the handle
 * it holds for somebody it knows by their real id can be an old one that now
 * belongs to somebody else (§3.2: a changed handle is released at once). Then
 * the request went to a stranger while the button named a friend. The two are
 * not merged: the request is taken back, the row with the stale handle goes
 * so the same thing cannot happen twice, and the name of whoever was meant is
 * returned so that whoever asked can be told. Null otherwise.
 *
 * Not inside a transaction: adoptInvited moves rows in its own.
 */
export function adoptAsked(person: {
  userId: string;
  handle: string;
  displayName: string;
  state: "requested" | "friends";
}): string | null {
  const db = getDb();
  const known = db.getFirstSync<{ user_id: string; display_name: string }>(
    "SELECT user_id, display_name FROM directory WHERE handle = ?",
    [person.handle],
  );
  if (
    known &&
    known.user_id !== person.userId &&
    known.user_id !== CURRENT_USER_ID &&
    !known.user_id.startsWith(LOCAL_PERSON) &&
    !isExamplePerson(known.user_id)
  ) {
    let wanted = false;
    db.withTransactionSync(() => {
      wanted = db.runSync("DELETE FROM friends WHERE user_id = ?", [known.user_id]).changes > 0;
      db.runSync("DELETE FROM directory WHERE user_id = ?", [known.user_id]);
      queueFriendWrite(db, "remove", person.userId, "DELETE", `/v1/me/friends/${person.userId}`);
    });
    notifyChanged();
    // Nothing to tell somebody who had already cancelled it.
    return wanted ? known.display_name : null;
  }

  adoptInvited(person);
  if (person.state === "friends") {
    db.runSync(
      "UPDATE friends SET status = 'accepted', since = ? WHERE user_id = ? AND status = 'pending_out'",
      [new Date().toISOString(), person.userId],
    );
  }
  notifyChanged();
  return null;
}

/**
 * A friend request the server would not take: nobody has that handle.
 *
 * They stop being drawn as asked, because they were not. Returns what to
 * call them, so whoever asked can be told; null when this phone has no such
 * request written down.
 */
export function forgetFriendAsk(handle: string): string | null {
  const db = getDb();
  const person = db.getFirstSync<{ user_id: string; display_name: string }>(
    `SELECT d.user_id, d.display_name FROM friends f
       JOIN directory d ON d.user_id = f.user_id
      WHERE d.handle = ? AND f.status = 'pending_out'`,
    [handle],
  );
  if (!person) return null;
  db.runSync("DELETE FROM friends WHERE user_id = ?", [person.user_id]);
  notifyChanged();
  return person.display_name;
}

/**
 * A count of invites kept behind a request, as this phone will hold it. Only
 * a request to me has any, and only a whole number from the server is
 * believed.
 */
const keptCount = (p: { status: string }, count: number | undefined): number =>
  p.status === "pending_in" && Number.isInteger(count) && (count ?? 0) > 0 ? (count ?? 0) : 0;

/** Somebody in one of the server's three lists (FriendView in the API). */
export interface ServerFriend {
  userId: string;
  /** Null for somebody who had no handle when the server wrote them down. */
  handle: string | null;
  displayName: string;
  since: string;
  /** On a request waiting for me: how many events they have invited me to. */
  invitedToEvents?: number;
  /** And how many calendars. */
  invitedToCalendars?: number;
}

export interface ServerFriends {
  friends: ServerFriend[];
  sent: ServerFriend[];
  waiting: ServerFriend[];
}

/**
 * Keep exactly the friends and requests the server says there are.
 *
 * Replaced whole, like the waiting invites: somebody who unfriended me, or
 * took a request back, is simply not in the next answer. Returns false, and
 * changes nothing, while a friend write of mine is still queued, because the
 * answer was made without it and would undo what the screen already shows.
 *
 * What stays as it is:
 *   - the example people, whom the server has never heard of;
 *   - what I let each friend see (`grants`), which is not on the server yet.
 *     Only while they stay a friend: it goes back to nothing when they stop
 *     being one, so that an old choice is not waiting if they come back.
 *
 * `directory` allows a handle once. The server's answer wins it from anybody
 * but me: the handle in a request I sent is the one they had when I asked
 * (the server reads nobody's profile for a request, §7.3), so it can be one
 * that has since become mine, and that person is left out sooner than lose
 * my own row. Friends go in last so that, of two people shown with the same
 * handle, the one whose handle was read today keeps it.
 *
 * Somebody with no handle cannot be drawn by this table and is left out.
 */
export function replaceFriends(lists: ServerFriends): boolean {
  const db = getDb();
  const queued = (): boolean =>
    (db.getFirstSync<{ n: number }>(
      "SELECT COUNT(*) AS n FROM mutation_queue WHERE mutation_id LIKE 'friend:%'",
    )?.n ?? 0) > 0;
  if (queued()) return false;

  const people = (
    [
      ...lists.waiting.map((p) => ({ ...p, status: "pending_in" as const })),
      ...lists.sent.map((p) => ({ ...p, status: "pending_out" as const })),
      ...lists.friends.map((p) => ({ ...p, status: "accepted" as const })),
    ] satisfies (ServerFriend & { status: FriendStatus })[]
  ).flatMap((p) =>
    typeof p.handle === "string" && p.handle !== "" && p.userId !== CURRENT_USER_ID && !isExamplePerson(p.userId)
      ? [{ ...p, handle: p.handle }]
      : [],
  );

  // Somebody added from a code is still under the id made up for them when
  // the answer to their request never arrived (the app was closed on it).
  // Before the transaction: moving a person runs its own.
  for (const p of people) {
    const standIn = `${LOCAL_PERSON}${p.handle}`;
    const held = db.getFirstSync<{ n: number }>(
      "SELECT COUNT(*) AS n FROM directory WHERE user_id = ?",
      [standIn],
    );
    if ((held?.n ?? 0) > 0) rekeyUser(db, standIn, p.userId);
  }

  db.withTransactionSync(() => {
    const kept = new Set<string>();
    for (const p of people) {
      const holder = db.getFirstSync<{ user_id: string }>(
        "SELECT user_id FROM directory WHERE handle = ?",
        [p.handle],
      );
      if (holder?.user_id === CURRENT_USER_ID) continue;
      if (holder && holder.user_id !== p.userId) {
        db.runSync("DELETE FROM directory WHERE user_id = ?", [holder.user_id]);
        kept.delete(holder.user_id);
      }
      db.runSync(
        `INSERT INTO directory (user_id, handle, display_name, email)
         VALUES (?,?,?,NULL)
         ON CONFLICT (user_id) DO UPDATE SET handle = excluded.handle, display_name = excluded.display_name`,
        [p.userId, p.handle, p.displayName.trim() === "" ? `&${p.handle}` : p.displayName.trim()],
      );
      db.runSync(
        `INSERT INTO friends (user_id, status, grants, since, invited_events, invited_calendars)
         VALUES (?, ?, 'none', ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET
           grants = CASE WHEN friends.status = 'accepted' AND excluded.status = 'accepted'
                         THEN friends.grants ELSE 'none' END,
           status = excluded.status, since = excluded.since,
           invited_events = excluded.invited_events,
           invited_calendars = excluded.invited_calendars`,
        [p.userId, p.status, p.since, keptCount(p, p.invitedToEvents), keptCount(p, p.invitedToCalendars)],
      );
      kept.add(p.userId);
    }

    const held = db.getAllSync<{ user_id: string }>("SELECT user_id FROM friends");
    for (const row of held) {
      if (kept.has(row.user_id) || isExamplePerson(row.user_id)) continue;
      db.runSync("DELETE FROM friends WHERE user_id = ?", [row.user_id]);
    }
  });
  notifyChanged();
  return true;
}

/**
 * Send, once, the requests that were made while friends lived on this phone
 * alone.
 *
 * Before the server kept friendship, adding somebody wrote a row here and
 * told nobody. Those people were asked as far as whoever holds this phone is
 * concerned, so they are asked for real the first time this runs, and the
 * first answer from the server (replaceFriends) then drops whatever it does
 * not know. Without this, an update would quietly empty the "Asked" list.
 *
 * Only requests going out. Nothing else from that time is real: the only
 * people ever shown as friends, or as having asked, were the example people.
 */
export function queuePhoneOnlyRequests(): void {
  const db = getDb();
  const done = db.getFirstSync<{ value: string }>(
    "SELECT value FROM meta WHERE key = 'friends_on_server'",
  );
  if (done) return;
  db.withTransactionSync(() => {
    const rows = db.getAllSync<{ user_id: string; handle: string }>(
      `SELECT d.user_id, d.handle FROM friends f
         JOIN directory d ON d.user_id = f.user_id
        WHERE f.status = 'pending_out'`,
    );
    const at = new Date().toISOString();
    for (const row of rows) {
      if (isExamplePerson(row.user_id)) continue;
      db.runSync(
        `INSERT OR IGNORE INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
         VALUES (?, '', 'PUT', ?, '{}', ?)`,
        [friendWriteId("ask", row.handle), `/v1/me/friend-requests/${row.handle}`, at],
      );
    }
    db.runSync("INSERT OR REPLACE INTO meta (key, value) VALUES ('friends_on_server', ?)", [at]);
  });
  notifyChanged();
}

export type FriendGrants = "none" | "busy" | "full";

/**
 * What this friend may see of me (§7.4). Stored per direction: it says nothing
 * about what they show me.
 *
 * The value is recorded now and has no effect until free/busy exists — but the
 * *state* is worth surfacing immediately, because §7.4 requires that who can see
 * what is permanently visible rather than buried in a settings screen.
 */
export function setFriendGrants(userId: string, grants: FriendGrants): void {
  getDb().runSync("UPDATE friends SET grants = ? WHERE user_id = ?", [
    grants,
    userId,
  ]);
  notifyChanged();
}

// --- creating a calendar (§3.5) --------------------------------------------

export interface NewCalendar {
  name: string;
  mode: "bounded" | "continuous";
  startDate?: string;
  endDate?: string;
  defaultTz: string;
  collectAvailability: boolean;
  allowMemberEvents: boolean;
  travelMode: TravelMode;
  isPrivate: boolean;
  coverImage?: string | null;
}

/**
 * Creates the calendar and the creator's owner membership in one transaction —
 * a calendar with no owner is unadministrable (§8.3), so the two are never
 * separate writes.
 *
 * The id is a client-generated ULID, which is what makes the write idempotent by
 * primary key and lets this work with no network at all (§5.3).
 */
export function createCalendar(input: NewCalendar): string {
  const db = getDb();
  const calendarId = newCalendarId();
  const now = new Date().toISOString();

  db.withTransactionSync(() => {
    db.runSync(
      // Every column this binds is named. is_private and cover_image were
      // missing from the list while still being passed, which shifted every
      // parameter after them by two: created_by took the privacy flag and
      // created_at took the cover, which is a crash when there is no cover and,
      // worse, silently wrong data when there is one.
      `INSERT INTO calendars (calendar_id, name, description, mode, start_date, end_date,
         default_tz, collect_availability, travel_mode, require_approval,
         allow_member_invites, allow_member_events, is_private, cover_image,
         status, created_by, created_at, last_seq)
       VALUES (?,?,NULL,?,?,?,?,?,?,1,1,?,?,?,'active',?,?,0)`,
      [
        calendarId,
        input.name.trim(),
        input.mode,
        input.startDate ?? null,
        input.endDate ?? null,
        input.defaultTz,
        input.collectAvailability ? 1 : 0,
        input.travelMode,
        input.allowMemberEvents ? 1 : 0,
        input.isPrivate ? 1 : 0,
        input.coverImage ?? null,
        CURRENT_USER_ID,
        now,
      ],
    );

    db.runSync(
      `INSERT INTO members (calendar_id, user_id, role, status, display_name, joined_at)
       VALUES (?,?, 'owner', 'active', ?, ?)`,
      // The name they chose at first run, not a fixture's.
      [calendarId, CURRENT_USER_ID, getProfile().displayName, now],
    );

    db.runSync(
      `INSERT INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
       VALUES (?,?, 'PUT', ?, ?, ?)`,
      [
        `create:${calendarId}`,
        calendarId,
        `/v1/calendars/${calendarId}`,
        JSON.stringify({ ...input, coverImage: sendableCover(input.coverImage) }),
        now,
      ],
    );
  });

  notifyChanged();
  return calendarId;
}

/**
 * The cover as the server should hear it.
 *
 * A picture picked from the library is a path into this phone's storage until
 * the sync has uploaded it (§3.4). It stays in the local row, where it works,
 * and is left out of what is sent: nobody else could open it. The sync swaps
 * it for a reference once the picture is up, and the reference is what is
 * sent. Undefined, not null, so the key is absent rather than read as "remove
 * the cover".
 */
function sendableCover(value: string | null | undefined): string | null | undefined {
  return typeof value === "string" && isDeviceOnlyCover(value) ? undefined : value;
}

// --- presence (§4.3) -------------------------------------------------------

export interface AvailabilityRow {
  user_id: string;
  arrives_at: string | null;
  departs_at: string | null;
  travel_mode: TravelMode | null;
  /** Null means they leave the way they arrived. */
  travel_mode_out: TravelMode | null;
}

export function listAvailability(calendarId: string): AvailabilityRow[] {
  return getDb().getAllSync<AvailabilityRow>(
    `SELECT user_id, arrives_at, departs_at, travel_mode, travel_mode_out
       FROM availability WHERE calendar_id = ?`,
    [calendarId],
  );
}

/**
 * Presence for one day, classified in @calder/core so the client and the future API
 * cannot disagree about who counts as "here".
 *
 * Members who have said nothing appear as `unknown` rather than being assumed
 * present — the difference between "Glenn isn't coming" and "Glenn hasn't said"
 * is the whole reason to ask.
 */
export function presenceForDay(
  calendarId: string,
  dayStartUtc: string,
  dayEndUtc: string,
): DayPresence {
  const members = listMembers(calendarId);
  const availability = listAvailability(calendarId);
  const byUser = new Map(availability.map((a) => [a.user_id, a]));

  return classifyPresence(
    members.map((m) => ({
      userId: m.user_id,
      displayName: m.display_name,
      arrivesAt: byUser.get(m.user_id)?.arrives_at ?? null,
      departsAt: byUser.get(m.user_id)?.departs_at ?? null,
      travelMode: byUser.get(m.user_id)?.travel_mode ?? null,
      travelModeOut: byUser.get(m.user_id)?.travel_mode_out ?? null,
    })),
    dayStartUtc,
    dayEndUtc,
  );
}

// --- calendar settings -----------------------------------------------------

export function myMembership(calendarId: string): MemberRow | null {
  return getDb().getFirstSync<MemberRow>(
    `SELECT user_id, role, status, display_name FROM members
      WHERE calendar_id = ? AND user_id = ?`,
    [calendarId, CURRENT_USER_ID],
  );
}

export function myAvailability(calendarId: string): AvailabilityRow | null {
  return getDb().getFirstSync<AvailabilityRow>(
    `SELECT user_id, arrives_at, departs_at, travel_mode, travel_mode_out
       FROM availability WHERE calendar_id = ? AND user_id = ?`,
    [calendarId, CURRENT_USER_ID],
  );
}

export function setMyAvailability(
  calendarId: string,
  arrivesAt: string | null,
  departsAt: string | null,
  travelMode: TravelMode | null = null,
  /** Null means "the same way I came", not "unset". */
  travelModeOut: TravelMode | null = null,
): void {
  getDb().runSync(
    `INSERT INTO availability
       (calendar_id, user_id, arrives_at, departs_at, travel_mode, travel_mode_out, updated_at)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT (calendar_id, user_id)
     DO UPDATE SET arrives_at = excluded.arrives_at,
                   departs_at = excluded.departs_at,
                   travel_mode = excluded.travel_mode,
                   travel_mode_out = excluded.travel_mode_out,
                   updated_at = excluded.updated_at`,
    [
      calendarId,
      CURRENT_USER_ID,
      arrivesAt,
      departsAt,
      travelMode,
      travelModeOut,
      new Date().toISOString(),
    ],
  );
  notifyChanged();
}

export function updateCalendar(
  calendarId: string,
  patch: Partial<{
    name: string;
    collectAvailability: boolean;
    requireApproval: boolean;
    allowMemberInvites: boolean;
    allowMemberEvents: boolean;
    travelMode: TravelMode;
    coverImage: string | null;
    isPrivate: boolean;
    /** Both together, and only for a calendar that has dates. */
    startDate: string;
    endDate: string;
  }>,
): void {
  const sets: string[] = [];
  const args: (string | number | null)[] = [];

  if (patch.name !== undefined) {
    sets.push("name = ?");
    args.push(patch.name.trim());
  }
  if (patch.collectAvailability !== undefined) {
    sets.push("collect_availability = ?");
    args.push(patch.collectAvailability ? 1 : 0);
  }
  if (patch.requireApproval !== undefined) {
    sets.push("require_approval = ?");
    args.push(patch.requireApproval ? 1 : 0);
  }
  if (patch.allowMemberInvites !== undefined) {
    sets.push("allow_member_invites = ?");
    args.push(patch.allowMemberInvites ? 1 : 0);
  }
  if (patch.allowMemberEvents !== undefined) {
    sets.push("allow_member_events = ?");
    args.push(patch.allowMemberEvents ? 1 : 0);
  }
  if (patch.travelMode !== undefined) {
    sets.push("travel_mode = ?");
    args.push(patch.travelMode);
  }
  if (patch.coverImage !== undefined) {
    sets.push("cover_image = ?");
    args.push(patch.coverImage);
  }
  if (patch.isPrivate !== undefined) {
    sets.push("is_private = ?");
    args.push(patch.isPrivate ? 1 : 0);
  }
  if (patch.startDate !== undefined && patch.endDate !== undefined) {
    sets.push("start_date = ?", "end_date = ?");
    args.push(patch.startDate, patch.endDate);
  }
  if (sets.length === 0) return;

  args.push(calendarId);
  const db = getDb();
  db.withTransactionSync(() => {
    db.runSync(`UPDATE calendars SET ${sets.join(", ")} WHERE calendar_id = ?`, args);
    queueCalendarWrite(db, calendarId, patch);
  });
  notifyChanged();
}

/**
 * Queue the server write for a calendar's settings.
 *
 * Same two shapes as queueEventWrite: a create still in the queue has its body
 * rewritten from the row, otherwise a PATCH goes behind it carrying the
 * version the server last confirmed. Only the settings the server knows are
 * sent; travel mode is this phone's until the item grows it.
 */
function queueCalendarWrite(
  db: ReturnType<typeof getDb>,
  calendarId: string,
  patch: Partial<{
    name: string;
    collectAvailability: boolean;
    requireApproval: boolean;
    allowMemberInvites: boolean;
    allowMemberEvents: boolean;
    coverImage: string | null;
    isPrivate: boolean;
    startDate: string;
    endDate: string;
  }>,
): void {
  const row = db.getFirstSync<{
    name: string;
    mode: string;
    start_date: string | null;
    end_date: string | null;
    default_tz: string;
    collect_availability: number;
    allow_member_events: number;
    travel_mode: string;
    is_private: number;
    cover_image: string | null;
    version: number;
  }>(
    `SELECT name, mode, start_date, end_date, default_tz, collect_availability, allow_member_events,
            travel_mode, is_private, cover_image, version
       FROM calendars WHERE calendar_id = ?`,
    [calendarId],
  );
  if (!row) return;

  const creating = db.getFirstSync<{ n: number }>(
    "SELECT COUNT(*) AS n FROM mutation_queue WHERE mutation_id = ?",
    [`create:${calendarId}`],
  );
  if ((creating?.n ?? 0) > 0) {
    db.runSync("UPDATE mutation_queue SET body = ? WHERE mutation_id = ?", [
      JSON.stringify({
        name: row.name,
        mode: row.mode,
        startDate: row.start_date ?? undefined,
        endDate: row.end_date ?? undefined,
        defaultTz: row.default_tz,
        collectAvailability: row.collect_availability === 1,
        allowMemberEvents: row.allow_member_events === 1,
        travelMode: row.travel_mode,
        isPrivate: row.is_private === 1,
        coverImage: sendableCover(row.cover_image),
      }),
      `create:${calendarId}`,
    ]);
    return;
  }

  const edit: Record<string, unknown> = {};
  for (const key of [
    "name",
    "collectAvailability",
    "requireApproval",
    "allowMemberInvites",
    "allowMemberEvents",
    "coverImage",
    // The server keeps the flag now, so a change that stayed on the phone
    // would be undone by the next thing the server said about the calendar.
    "isPrivate",
    "startDate",
    "endDate",
  ] as const) {
    if (patch[key] !== undefined) edit[key] = patch[key];
  }
  // A cover that only exists on this phone is not an edit the server can hold.
  if (sendableCover(patch.coverImage) === undefined) delete edit["coverImage"];
  if (Object.keys(edit).length === 0) return;

  // One row per calendar, so an edit made while another is still waiting has
  // to carry that one's changes with it. Replacing the row outright sent only
  // the newest change, and the server's reply then put the older one back as
  // it was: rename a calendar offline, turn on a setting, and the name was
  // lost. It mattered less before a cover took a moment to send. The version
  // stays the waiting row's, which is the one the server last confirmed.
  const waiting = db.getFirstSync<{ body: string }>(
    "SELECT body FROM mutation_queue WHERE mutation_id = ?",
    [`calendar-edit:${calendarId}`],
  );
  let unsent: Record<string, unknown> = {};
  if (waiting) {
    try {
      unsent = JSON.parse(waiting.body) as Record<string, unknown>;
    } catch {
      unsent = {};
    }
  }

  db.runSync(
    `INSERT OR REPLACE INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
     VALUES (?,?, 'PATCH', ?, ?, ?)`,
    [
      `calendar-edit:${calendarId}`,
      calendarId,
      `/v1/calendars/${calendarId}`,
      JSON.stringify({ version: row.version, ...unsent, ...edit }),
      new Date().toISOString(),
    ],
  );
}

export function setMemberRole(
  calendarId: string,
  userId: string,
  role: "owner" | "member",
): void {
  getDb().runSync(
    "UPDATE members SET role = ? WHERE calendar_id = ? AND user_id = ?",
    [role, calendarId, userId],
  );
  notifyChanged();
}

/**
 * Removal and leaving are the same write: the membership is soft-deleted so the
 * person still resolves to a name on events they created (§4.5, §8.4).
 */
export function setMemberStatus(
  calendarId: string,
  userId: string,
  status: "left" | "removed",
): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.withTransactionSync(() => {
    db.runSync(
      "UPDATE members SET status = ? WHERE calendar_id = ? AND user_id = ?",
      [status, calendarId, userId],
    );
    // Queued like every other write, so leaving on a plane still leaves.
    db.runSync(
      `INSERT OR REPLACE INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
       VALUES (?,?, 'DELETE', ?, ?, ?)`,
      [
        `member:${calendarId}:${userId}:${status}`,
        calendarId,
        `/v1/calendars/${calendarId}/members/${userId}`,
        JSON.stringify({ status }),
        now,
      ],
    );
  });
  notifyChanged();
}

/**
 * An owner may leave freely while other owners remain. Only a departure that
 * would take the calendar to zero owners is blocked, because nobody could then
 * approve joins, cancel events or delete it (§8.4).
 */
export function leavingWouldOrphanCalendar(calendarId: string): boolean {
  const owners = getDb().getFirstSync<{ n: number }>(
    `SELECT COUNT(*) AS n FROM members
      WHERE calendar_id = ? AND status = 'active' AND role = 'owner' AND user_id != ?`,
    [calendarId, CURRENT_USER_ID],
  );
  const me = myMembership(calendarId);
  return me?.role === "owner" && (owners?.n ?? 0) === 0;
}

// --- invites sent from this calendar ---------------------------------------

export interface SentInviteRow {
  user_id: string;
  display_name: string;
  handle: string;
  invited_at: string;
}

export function listSentInvites(calendarId: string): SentInviteRow[] {
  return getDb().getAllSync<SentInviteRow>(
    `SELECT s.user_id, s.invited_at, d.display_name, d.handle
       FROM sent_invites s JOIN directory d ON d.user_id = s.user_id
      WHERE s.calendar_id = ? ORDER BY s.invited_at DESC`,
    [calendarId],
  );
}

/**
 * Ask somebody by name to a calendar (decision 58).
 *
 * Written down here and queued for the server, which keeps them an invite
 * and is what says no: to somebody who may not invite to this calendar, and
 * by the rule about who may be asked at all (decision 57). The queue tells
 * whoever asked when it does (sync.ts).
 *
 * It takes its turn after everything already queued for this calendar. The
 * screen that makes a calendar asks somebody to it in the same breath, and
 * an invite that reached the server before the calendar did would be refused
 * as an invite to nothing.
 */
export function inviteUser(calendarId: string, userId: string): void {
  const db = getDb();
  db.withTransactionSync(() => {
    const last = db.getFirstSync<{ at: string | null }>(
      "SELECT MAX(queued_at) AS at FROM mutation_queue WHERE calendar_id = ?",
      [calendarId],
    )?.at;
    const now = new Date().toISOString();
    const queuedAt =
      last !== null && last !== undefined && last >= now
        ? new Date(new Date(last).getTime() + 1).toISOString()
        : now;
    ask(db, calendarId, userId, queuedAt);
  });
  notifyChanged();
}

export interface InviteLinkRow {
  token: string;
  created_at: string;
  uses: number;
}

export function getInviteLink(calendarId: string): InviteLinkRow | null {
  return getDb().getFirstSync<InviteLinkRow>(
    "SELECT token, created_at, uses FROM invite_links WHERE calendar_id = ?",
    [calendarId],
  );
}

/**
 * Keep the link the server gave. One live link per calendar (§7.1), and the
 * server is where it is made and replaced: a token minted on this phone would
 * be a link nobody else's phone could follow. This table is only this phone's
 * copy, so the code can be drawn at once the next time the screen is opened.
 */
export function saveInviteLink(calendarId: string, link: InviteLinkRow): void {
  getDb().runSync(
    `INSERT INTO invite_links (calendar_id, token, created_at, uses) VALUES (?,?,?,?)
     ON CONFLICT (calendar_id)
     DO UPDATE SET token = excluded.token, created_at = excluded.created_at, uses = excluded.uses`,
    [calendarId, link.token, link.created_at, link.uses],
  );
  notifyChanged();
}

// --- creating events (§3.5) ------------------------------------------------

export interface NewEvent {
  title: string;
  description?: string;
  startUtc: string;
  endUtc?: string | null;
  tz: string;
  localWall: string;
  precision: "datetime" | "date" | "tbc";
  locationName?: string | null;
  locationAddress?: string | null;
  ticketsRequired: boolean;
  ticketUrl?: string | null;
  /**
   * A picture for the event. A file on this phone when it is picked; the sync
   * uploads it once the event exists on the server and swaps this for the
   * reference everybody else can open (§3.4).
   */
  imageKey?: string | null;
}

export function createEvent(calendarId: string, input: NewEvent): string {
  const db = getDb();
  const eventId = newEventId();
  const now = new Date().toISOString();

  db.withTransactionSync(() => {
    db.runSync(
      `INSERT INTO events (event_id, calendar_id, title, description, start_utc, end_utc,
         tz, local_wall, precision, location_name, location_address, tickets_required,
         ticket_url, allow_suggestions, status, created_by, created_at, version, rrule,
         image_key, sync_state)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,'active',?,?,1,NULL,?,'pending')`,
      [
        eventId,
        calendarId,
        input.title.trim(),
        input.description?.trim() || null,
        input.startUtc,
        input.endUtc ?? null,
        input.tz,
        input.localWall,
        input.precision,
        input.locationName?.trim() || null,
        input.locationAddress?.trim() || null,
        input.ticketsRequired ? 1 : 0,
        input.ticketUrl?.trim() || null,
        CURRENT_USER_ID,
        now,
        input.imageKey ?? null,
      ],
    );

    db.runSync(
      `INSERT INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
       VALUES (?,?, 'PUT', ?, ?, ?)`,
      [
        `event:${eventId}`,
        calendarId,
        `/v1/calendars/${calendarId}/events/${eventId}`,
        // The photo is a path on this phone, which is no use to the server.
        // It goes up after the create has landed (uploadEventPhotos).
        JSON.stringify({ ...input, imageKey: sendableCover(input.imageKey) }),
        now,
      ],
    );
  });

  notifyChanged();
  return eventId;
}

// --- a one-off event, and the people asked to it (decision 50) ---------------
//
// An event in none of your calendars, made to ask chosen people to. It has a
// calendar of its own behind it, because that is what the server shares, and
// no screen draws that calendar as one (isOneOffCalendarId in core).

/** Somebody who can be picked: a person you have added, by code or by handle. */
export interface InvitablePerson {
  user_id: string;
  handle: string;
  display_name: string;
  /** One of the example people, who exist on this phone and nowhere else. */
  example: boolean;
  /** They have said yes to being friends, so an invite will reach them. */
  friend: boolean;
}

/**
 * The example people have ids no account can have: they are written like
 * ULIDs and spell a name, with letters a ULID never uses. So this cannot be
 * true of anybody real.
 */
export const isExamplePerson = (userId: string): boolean => userId.startsWith("01JC0USER");

/** The example calendars, the same way. They are on this phone and nowhere else. */
export const isExampleCalendar = (calendarId: string): boolean => calendarId.startsWith("01JC0CAL");

/**
 * Everybody you have added, whether or not they have answered.
 *
 * Friends, whom the server lets you ask (decision 57). And people who have
 * not answered your request yet: the server takes an invite to them and
 * keeps it until they say yes, when they are shown it. So they are offered,
 * marked (invitableCaption). Whoever asks is told if the server says no,
 * which it does when five are already waiting for that person (sync.ts).
 * What reaches them is their handle.
 */
export function listInvitablePeople(): InvitablePerson[] {
  return getDb()
    .getAllSync<{ user_id: string; handle: string; display_name: string; friend: number }>(
      `SELECT d.user_id, d.handle, d.display_name, f.status = 'accepted' AS friend
         FROM friends f JOIN directory d ON d.user_id = f.user_id
        WHERE f.status IN ('accepted', 'pending_out') AND d.user_id != ?
        ORDER BY d.display_name`,
      [CURRENT_USER_ID],
    )
    .map((row) => ({ ...row, friend: row.friend === 1, example: isExamplePerson(row.user_id) }));
}

/**
 * The small line under somebody's name where they are picked: their handle,
 * and whatever means an invite may go nowhere. Null when there is nothing to
 * say. One function, so both places people are picked say it the same way.
 *
 * Said where they are picked, so that an invite which goes nowhere is not a
 * surprise later.
 */
export const invitableCaption = (p: InvitablePerson): string | null => {
  const parts = [
    // Somebody added by their handle alone is named by it, and saying it
    // twice tells nobody anything.
    p.display_name === `&${p.handle}` ? null : `&${p.handle}`,
    p.example
      ? "Example, stays on this phone"
      : p.friend
        ? null
        : "Not a friend yet. They see the invite once they accept your request.",
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
};

/**
 * Make a one-off event and ask people to it.
 *
 * Three kinds of write, queued in the order the server needs them: the
 * calendar behind the event, the event, then one invite for each person. The
 * queue is drained in the order of `queued_at`, and these are all made in the
 * same instant, so each is given its own millisecond. An invite sent before
 * its calendar would be refused and dropped.
 *
 * Somebody is asked by their handle, which is all this phone knows of them
 * that the server also knows. The example people are written down as asked
 * and nothing is sent: they exist on this phone alone, like the example
 * calendars, and a handle of theirs might be a real person's.
 */
export function createOneOffEvent(input: NewEvent, guestIds: readonly string[]): {
  calendarId: string;
  eventId: string;
} {
  const db = getDb();
  const calendarId = newOneOffCalendarId();
  const at = Date.now();
  const stamp = (offset: number): string => new Date(at + offset).toISOString();
  const now = stamp(0);

  // What the server will make of it whatever is sent (createCalendar in the
  // API): nobody arrives, and only whoever made it adds to it.
  const settings = {
    name: input.title.trim(),
    mode: "continuous" as const,
    defaultTz: input.tz,
    collectAvailability: false,
    allowMemberEvents: false,
    travelMode: "plane" as const,
    isPrivate: false,
  };

  db.withTransactionSync(() => {
    db.runSync(
      `INSERT INTO calendars (calendar_id, name, description, mode, start_date, end_date,
         default_tz, collect_availability, travel_mode, require_approval,
         allow_member_invites, allow_member_events, is_private, cover_image,
         status, created_by, created_at, last_seq)
       VALUES (?,?,NULL,'continuous',NULL,NULL,?,0,'plane',1,0,0,0,NULL,'active',?,?,0)`,
      [calendarId, settings.name, settings.defaultTz, CURRENT_USER_ID, now],
    );
    db.runSync(
      `INSERT INTO members (calendar_id, user_id, role, status, display_name, joined_at)
       VALUES (?,?, 'owner', 'active', ?, ?)`,
      [calendarId, CURRENT_USER_ID, getProfile().displayName, now],
    );
    db.runSync(
      `INSERT INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
       VALUES (?,?, 'PUT', ?, ?, ?)`,
      [`create:${calendarId}`, calendarId, `/v1/calendars/${calendarId}`, JSON.stringify(settings), now],
    );
  });

  // Its own transaction, as everywhere an event is made.
  const eventId = createEvent(calendarId, input);

  db.withTransactionSync(() => {
    db.runSync("UPDATE mutation_queue SET queued_at = ? WHERE mutation_id = ?", [
      stamp(1),
      `event:${eventId}`,
    ]);
    guestIds.forEach((userId, index) => ask(db, calendarId, userId, stamp(2 + index)));
  });

  notifyChanged();
  return { calendarId, eventId };
}

const askedMutationId = (calendarId: string, handle: string): string =>
  `invited:${calendarId}:${handle}`;

/**
 * Write one person down as asked, to a one-off event or to a calendar, and
 * queue the asking. Inside the caller's transaction. `queuedAt` is when the
 * write takes its turn in the queue (createOneOffEvent says why that
 * matters). An example person or an example calendar is written down and
 * not sent: the server has never heard of either.
 *
 * The ask is by handle, and a handle can change hands between now and when
 * the queue sends it. An invite cannot be taken back, so where this phone
 * knows the person's real id it says who it means, and the server refuses
 * the ask if the handle is somebody else's by then (sync.ts tells whoever
 * asked). Somebody added a moment ago by handle has no real id yet: the
 * handle is all there is to mean.
 *
 * It also says whether this phone knew the person as removed from the
 * calendar. An owner's ask is how somebody removed comes back, and an ask
 * made before a removal can leave the phone after it: held for the hour's
 * limit, or made offline. One that says "not removed, as far as I knew" is
 * refused if they are removed by the time it arrives, and asking again,
 * knowing, is the owner's to do.
 *
 * Somebody added a moment ago by handle says so too, though there is no id
 * to say they are meant by: this phone has never known them as in the
 * calendar, so it has never known them as removed from it. That is the
 * usual way to ask somebody new, and its ask waits like any other.
 */
function ask(
  db: ReturnType<typeof getDb>,
  calendarId: string,
  userId: string,
  queuedAt: string,
): void {
  const person = db.getFirstSync<{ handle: string }>(
    "SELECT handle FROM directory WHERE user_id = ?",
    [userId],
  );
  if (!person || userId === CURRENT_USER_ID) return;
  db.runSync(
    `INSERT INTO sent_invites (calendar_id, user_id, invited_at) VALUES (?,?,?)
     ON CONFLICT (calendar_id, user_id) DO NOTHING`,
    [calendarId, userId, queuedAt],
  );
  if (isExamplePerson(userId) || isExampleCalendar(calendarId)) return;
  db.runSync(
    `INSERT OR REPLACE INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
     VALUES (?,?, 'PUT', ?, ?, ?)`,
    [
      askedMutationId(calendarId, person.handle),
      calendarId,
      `/v1/calendars/${calendarId}/invited/${person.handle}`,
      JSON.stringify(
        userId.startsWith(LOCAL_PERSON)
          ? { removed: false }
          : {
              userId,
              removed:
                db.getFirstSync<{ status: string }>(
                  "SELECT status FROM members WHERE calendar_id = ? AND user_id = ?",
                  [calendarId, userId],
                )?.status === "removed",
            },
      ),
      queuedAt,
    ],
  );
}

/**
 * Ask one more person to a one-off event that already exists.
 *
 * Anybody in the event may (decision 53), so this is the same write whether
 * I made the event or came to it as a guest. The server is what says no: to
 * a guest asking back somebody its maker removed, to anybody asking a person
 * they have not asked to be friends who does not take invites from
 * everybody, and to a sixth invite waiting behind one friend request
 * (decision 57). The queue tells whoever asked when it does (sync.ts).
 */
export function askToOneOff(calendarId: string, userId: string): void {
  if (!isOneOffCalendarId(calendarId)) return;
  const db = getDb();
  const now = new Date().toISOString();
  db.withTransactionSync(() => ask(db, calendarId, userId, now));
  notifyChanged();
}

/** Somebody asked to a one-off event who has not come in. */
export interface AskedRow {
  user_id: string;
  display_name: string;
  handle: string;
  /** False while the invite is still waiting to leave this phone. */
  sent: boolean;
}

/**
 * Who was asked to a one-off event and is not in it yet.
 *
 * Whoever has said yes is a member by then and is drawn with everybody else
 * who is coming, so this is only the people still to answer. A no is not
 * heard of: the invite is theirs and declining it deletes it, with nothing
 * written anywhere this phone is sent.
 */
export function listAsked(calendarId: string): AskedRow[] {
  return getDb()
    .getAllSync<{ user_id: string; display_name: string; handle: string; queued: number }>(
      `SELECT s.user_id, d.display_name, d.handle,
              EXISTS (SELECT 1 FROM mutation_queue q
                       WHERE q.mutation_id = 'invited:' || s.calendar_id || ':' || d.handle) AS queued
         FROM sent_invites s JOIN directory d ON d.user_id = s.user_id
        WHERE s.calendar_id = ?
          AND NOT EXISTS (SELECT 1 FROM members m
                           WHERE m.calendar_id = s.calendar_id AND m.user_id = s.user_id
                             AND m.status = 'active')
        ORDER BY d.display_name`,
      [calendarId],
    )
    .map((row) => ({
      user_id: row.user_id,
      display_name: row.display_name,
      handle: row.handle,
      sent: row.queued === 0,
    }));
}

/**
 * The server found the person a handle belongs to.
 *
 * Until now this phone knew them by the id it made up when their code was
 * scanned (rememberScannedPerson). The server's answer is who they are, so
 * every row that named the made-up id is moved to the real one. That is what
 * lets their membership, when they say yes and it arrives through the feed,
 * be recognised as the person who was asked.
 *
 * The name is the server's too, when it has one: the one this phone held was
 * whatever the code claimed.
 *
 * Not inside a transaction: rekeyUser runs its own.
 */
export function adoptInvited(invited: { userId: string; handle: string; displayName: string }): void {
  const db = getDb();
  const known = db.getFirstSync<{ user_id: string }>(
    "SELECT user_id FROM directory WHERE handle = ?",
    [invited.handle],
  );
  if (!known || isExamplePerson(known.user_id)) return;
  if (known.user_id !== invited.userId) {
    // Only an id made up here is moved. A real id that differs is another
    // person, whose handle this used to be, and moving them would hand
    // everything this phone holds about one person to the other.
    if (!known.user_id.startsWith(LOCAL_PERSON)) return;
    rekeyUser(db, known.user_id, invited.userId);
  }
  if (invited.displayName.trim() !== "") {
    db.runSync("UPDATE directory SET display_name = ? WHERE user_id = ?", [
      invited.displayName.trim(),
      invited.userId,
    ]);
  }
}

/**
 * An invite the server would not take: nobody has that handle.
 *
 * The person is no longer drawn as asked, because they were not. Returns
 * what to call them, so whoever asked can be told; null when this phone has
 * no such invite written down.
 */
export function forgetAsked(calendarId: string, handle: string): string | null {
  const db = getDb();
  const person = db.getFirstSync<{ user_id: string; display_name: string }>(
    `SELECT d.user_id, d.display_name FROM sent_invites s
       JOIN directory d ON d.user_id = s.user_id
      WHERE s.calendar_id = ? AND d.handle = ?`,
    [calendarId, handle],
  );
  if (!person) return null;
  db.runSync("DELETE FROM sent_invites WHERE calendar_id = ? AND user_id = ?", [
    calendarId,
    person.user_id,
  ]);
  return person.display_name;
}

/** An invite to a one-off event that is waiting for MY answer, from the server. */
export interface WaitingInvite {
  calendarId: string;
  eventId: string;
  title: string;
  time: {
    startUtc: string;
    endUtc?: string;
    tz: string;
    localWall: string;
    precision: "datetime" | "date" | "tbc";
  };
  locationName?: string;
  invitedByName: string;
  invitedAt: string;
}

/** An invite to a calendar that is waiting for MY answer, from the server. */
export interface WaitingCalendarInvite {
  calendarId: string;
  name: string;
  mode: "bounded" | "continuous";
  startDate?: string;
  endDate?: string;
  memberCount: number;
  eventCount: number;
  invitedByName: string;
  invitedAt: string;
  requiresApproval: boolean;
}

/**
 * Keep exactly the calendar invites the server says are waiting (decision
 * 58), in the table People already draws them from. Replaced whole each
 * time, like the invites to one-off events and for the same reason. The
 * example invites are left alone: they were never the server's.
 */
export function replaceCalendarInvites(invites: readonly WaitingCalendarInvite[]): void {
  const db = getDb();
  const count = (n: unknown): number => (typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0);
  db.withTransactionSync(() => {
    db.runSync("DELETE FROM pending_invites WHERE calendar_id NOT LIKE '01JC0CAL%'");
    for (const invite of invites) {
      if (!isAskableCalendarId(invite.calendarId) || isExampleCalendar(invite.calendarId)) continue;
      db.runSync(
        `INSERT OR REPLACE INTO pending_invites
           (calendar_id, calendar_name, calendar_mode, start_date, end_date, event_count,
            member_count, invited_by_name, invited_at, state, requires_approval)
         VALUES (?,?,?,?,?,?,?,?,?,'pending',?)`,
        [
          invite.calendarId,
          invite.name,
          invite.mode === "bounded" ? "bounded" : "continuous",
          invite.startDate ?? null,
          invite.endDate ?? null,
          count(invite.eventCount),
          count(invite.memberCount),
          invite.invitedByName.trim() === "" ? "Someone" : invite.invitedByName,
          invite.invitedAt,
          invite.requiresApproval === true ? 1 : 0,
        ],
      );
    }
  });
  notifyChanged();
}

/** An invite to a calendar that has been answered, or that the server says is gone. */
export function forgetCalendarInvite(calendarId: string): void {
  getDb().runSync("DELETE FROM pending_invites WHERE calendar_id = ?", [calendarId]);
  notifyChanged();
}

const SERVER_INVITE = "srv:";

/** The calendar a waiting invite is for, or null for one made on this phone. */
export const serverInviteCalendar = (inviteId: string): string | null =>
  inviteId.startsWith(SERVER_INVITE) ? inviteId.slice(SERVER_INVITE.length) : null;

/**
 * Keep exactly the invites the server says are waiting.
 *
 * They go in the table the People screen already draws "Event invites"
 * from, so an invite from the server appears there, and counts towards the
 * badge, with nothing new to draw. Told apart by their id, which names the
 * calendar. Replaced whole each time: one that was withdrawn, or answered on
 * another phone, is simply not in the next answer.
 */
export function replaceWaitingInvites(invites: readonly WaitingInvite[]): void {
  const db = getDb();
  db.withTransactionSync(() => {
    db.runSync("DELETE FROM event_invites WHERE invite_id LIKE ?", [`${SERVER_INVITE}%`]);
    for (const invite of invites) {
      // Both ids come from whoever made the event, and answering puts them
      // in paths. An invite with one that is not an id is not kept
      // (isMintedId). The server leaves such an invite out as well.
      if (!isAskableCalendarId(invite.calendarId) || !isMintedId(invite.eventId)) continue;
      db.runSync(
        `INSERT INTO event_invites
           (invite_id, event_id, from_user, from_name, to_user, title, start_utc, end_utc,
            tz, local_wall, precision, location_name, status, sent_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'pending',?)`,
        [
          `${SERVER_INVITE}${invite.calendarId}`,
          invite.eventId,
          "",
          invite.invitedByName.trim() === "" ? "Someone" : invite.invitedByName,
          CURRENT_USER_ID,
          invite.title,
          invite.time.startUtc,
          invite.time.endUtc ?? null,
          invite.time.tz,
          invite.time.localWall,
          invite.time.precision,
          invite.locationName ?? null,
          invite.invitedAt,
        ],
      );
    }
  });
  notifyChanged();
}

/** An invite from the server that has been answered, so it stops being drawn. */
export function forgetWaitingInvite(calendarId: string): void {
  getDb().runSync("DELETE FROM event_invites WHERE invite_id = ?", [
    `${SERVER_INVITE}${calendarId}`,
  ]);
  notifyChanged();
}

/**
 * Two people adding the same gig is the most common annoyance in a shared
 * calendar, so it is caught at the moment of typing rather than left to be
 * cleaned up later. Runs against the local mirror, so it costs nothing and works
 * offline (§3.5).
 *
 * Deliberately loose: a near miss is worth showing, because the cost of a false
 * positive is a glance and the cost of a miss is a duplicate.
 */
export function findSimilarEvents(
  calendarId: string,
  title: string,
  startUtc: string,
): EventRow[] {
  const words = title
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 3);
  if (words.length === 0) return [];

  const windowMs = 12 * 60 * 60 * 1000;
  const from = new Date(new Date(startUtc).getTime() - windowMs).toISOString();
  const to = new Date(new Date(startUtc).getTime() + windowMs).toISOString();

  return getDb()
    .getAllSync<EventRow>(
      `SELECT * FROM events
        WHERE calendar_id = ? AND status = 'active' AND start_utc BETWEEN ? AND ?`,
      [calendarId, from, to],
    )
    .filter((e) => {
      const existing = e.title.toLowerCase();
      return words.some((w) => existing.includes(w));
    });
}

/**
 * Where I stand on getting a ticket for this event.
 *
 * Only meaningful once someone is coming, so setting it implies an RSVP: nobody
 * hunts for a ticket to something they are not attending. Answering here rather
 * than making them answer twice is the whole point.
 */
export function setMyTicketStatus(
  calendarId: string,
  eventId: string,
  occurrence: string,
  ticket: TicketStatus | null,
): void {
  const db = getDb();
  const now = new Date().toISOString();

  db.withTransactionSync(() => {
    db.runSync(
      `INSERT INTO rsvps (event_id, occurrence, user_id, calendar_id, status, responded_at, ticket_status, sync_state)
       VALUES (?,?,?,?, 'going', ?, ?, 'pending')
       ON CONFLICT (event_id, occurrence, user_id)
       DO UPDATE SET ticket_status = excluded.ticket_status,
                     sync_state = 'pending'`,
      [eventId, occurrence, CURRENT_USER_ID, calendarId, now, ticket],
    );

    db.runSync(
      `INSERT INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
       VALUES (?,?, 'PUT', ?, ?, ?)`,
      [
        `ticket:${eventId}:${occurrence}:${CURRENT_USER_ID}:${now}`,
        calendarId,
        `/v1/calendars/${calendarId}/events/${eventId}/rsvp/ticket`,
        JSON.stringify({ occurrence, ticketStatus: ticket }),
        now,
      ],
    );
  });

  notifyChanged();
}

/**
 * Every ticket I am holding for this event: my own, the ones with a friend's
 * name on, and the spares.
 *
 * One write for all three, because they are one statement ("I bought three,
 * one is mine, one is Luke's") and the server replaces the extras whole. The
 * plain tap above deliberately sends only `ticketStatus`, which leaves the
 * extras exactly as they were on the server and here.
 *
 * `extra` goes through the same cleaning the server applies, so what is stored
 * locally while offline is what will come back once it has synced.
 */
export function setMyTickets(
  calendarId: string,
  eventId: string,
  occurrence: string,
  ticket: TicketStatus | null,
  extra: { ticketsFor: readonly string[]; spareTickets: number },
): void {
  const db = getDb();
  const now = new Date().toISOString();
  const members = new Set(listMembers(calendarId).map((m) => m.user_id));
  const cleaned =
    cleanExtraTickets(extra, CURRENT_USER_ID, (id) => members.has(id)) ?? NO_EXTRA_TICKETS;
  const ticketsFor =
    cleaned.ticketsFor.length > 0 ? JSON.stringify(cleaned.ticketsFor) : null;

  db.withTransactionSync(() => {
    db.runSync(
      `INSERT INTO rsvps (event_id, occurrence, user_id, calendar_id, status, responded_at, ticket_status, tickets_for, spare_tickets, sync_state)
       VALUES (?,?,?,?, 'going', ?, ?, ?, ?, 'pending')
       ON CONFLICT (event_id, occurrence, user_id)
       DO UPDATE SET ticket_status = excluded.ticket_status,
                     tickets_for = excluded.tickets_for,
                     spare_tickets = excluded.spare_tickets,
                     sync_state = 'pending'`,
      [
        eventId,
        occurrence,
        CURRENT_USER_ID,
        calendarId,
        now,
        ticket,
        ticketsFor,
        cleaned.spareTickets,
      ],
    );

    db.runSync(
      `INSERT INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
       VALUES (?,?, 'PUT', ?, ?, ?)`,
      [
        `ticket:${eventId}:${occurrence}:${CURRENT_USER_ID}:${now}`,
        calendarId,
        `/v1/calendars/${calendarId}/events/${eventId}/rsvp/ticket`,
        JSON.stringify({
          occurrence,
          ticketStatus: ticket,
          ticketsFor: cleaned.ticketsFor,
          spareTickets: cleaned.spareTickets,
        }),
        now,
      ],
    );
  });

  notifyChanged();
}

// --- approving joiners (§7.1) ----------------------------------------------

export interface JoinRequestRow {
  user_id: string;
  display_name: string;
  requested_at: string;
  via_token: string | null;
  previously_removed: number;
}

export function listJoinRequests(calendarId: string): JoinRequestRow[] {
  return getDb().getAllSync<JoinRequestRow>(
    `SELECT user_id, display_name, requested_at, via_token, previously_removed
       FROM join_requests WHERE calendar_id = ? ORDER BY requested_at`,
    [calendarId],
  );
}

/**
 * Let somebody in, or turn them away.
 *
 * Queued like every other write. The request goes from this phone at once.
 * The member does not appear at once: the server's answer to the write is the
 * membership, and that is what adds them, a moment later when there is a
 * connection. Adding them here first would leave somebody in the list whom
 * the server had refused, with nothing in the feed to take them out again.
 *
 * One queue row per person, so changing your mind before it is sent sends
 * only the last answer.
 *
 * A calendar that has never synced can only be holding a request from the
 * example data, since real ones arrive through the feed. Those are answered
 * on this phone alone, as they always were, and nothing is sent.
 */
export function answerJoinRequest(
  calendarId: string,
  userId: string,
  approve: boolean,
): void {
  const db = getDb();
  const request = db.getFirstSync<{ display_name: string; requested_at: string }>(
    "SELECT display_name, requested_at FROM join_requests WHERE calendar_id = ? AND user_id = ?",
    [calendarId, userId],
  );
  if (!request) return;

  const synced =
    (db.getFirstSync<{ last_seq: number }>(
      "SELECT last_seq FROM calendars WHERE calendar_id = ?",
      [calendarId],
    )?.last_seq ?? 0) > 0;
  const now = new Date().toISOString();

  db.withTransactionSync(() => {
    db.runSync(
      "DELETE FROM join_requests WHERE calendar_id = ? AND user_id = ?",
      [calendarId, userId],
    );
    if (synced) {
      db.runSync(
        `INSERT OR REPLACE INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
         VALUES (?,?,?,?,?,?)`,
        [
          `join-answer:${calendarId}:${userId}`,
          calendarId,
          approve ? "PUT" : "DELETE",
          approve
            ? `/v1/calendars/${calendarId}/members/${userId}`
            : `/v1/calendars/${calendarId}/join-requests/${userId}`,
          // An approval says which request it answers, by the time it was
          // made. This write can sit in the queue while the person is let
          // in and removed from another phone and asks again, and it is not
          // an answer to that request. The server refuses it then.
          approve ? JSON.stringify({ requestedAt: request.requested_at }) : "{}",
          now,
        ],
      );
    } else if (approve) {
      db.runSync(
        `INSERT INTO members (calendar_id, user_id, role, status, display_name, joined_at)
         VALUES (?,?, 'member', 'active', ?, ?)
         ON CONFLICT (calendar_id, user_id)
         DO UPDATE SET status = 'active'`,
        [calendarId, userId, request.display_name, now],
      );
    }
  });

  notifyChanged();
}

// --- app preferences -------------------------------------------------------

/**
 * Device-local display preferences, kept in the meta key/value table.
 *
 * These are not calendar state and never sync: they describe how THIS device
 * draws things. Defaults are expressed at the read site so a missing row means
 * "the default", which is what an upgrade from an older install looks like.
 */
export function getBoolPref(key: string, fallback: boolean): boolean {
  const db = getDb();
  const row = db.getFirstSync<{ value: string }>(
    "SELECT value FROM meta WHERE key = ?",
    [`pref:${key}`],
  );
  if (!row) return fallback;
  return row.value === "1";
}

export function setBoolPref(key: string, value: boolean): void {
  const db = getDb();
  db.runSync("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [
    `pref:${key}`,
    value ? "1" : "0",
  ]);
  notifyChanged();
}

/** Countdown beside each agenda day heading. On unless turned off. */
export const showCountdown = (): boolean => getBoolPref("countdown", true);

/**
 * Everything I am part of between two instants, in start order.
 *
 * The week and month views need PAST days too (a month grid that starts empty
 * until today would be a lie), so unlike listAgenda this is not anchored to now.
 */
export function listAgendaBetween(
  fromUtc: string,
  toUtc: string,
): (EventRow & { calendar_name: string })[] {
  const events = placed(
    getDb().getAllSync<EventRow & { calendar_name: string }>(
      `SELECT e.*, c.name AS calendar_name
         FROM events e
         JOIN calendars c ON c.calendar_id = e.calendar_id
         JOIN members m ON m.calendar_id = e.calendar_id AND m.user_id = ?
        WHERE m.status = 'active' AND c.status = 'active'
          AND e.start_utc >= ? AND e.start_utc < ?
        ORDER BY e.start_utc`,
      [CURRENT_USER_ID, fromUtc, toUtc],
    ),
  );
  const invited = invitedRows().filter((r) => r.start_utc >= fromUtc && r.start_utc < toUtc);
  return invited.length === 0 ? events : byStart([...events, ...invited]);
}

export interface DayRsvpCounts {
  going: number;
  maybe: number;
  not_going: number;
  none: number;
  /** Called off. Counted separately: my answer to it is no longer the point. */
  cancelled: number;
}

/**
 * My answer for every event in a range, tallied per day.
 *
 * The week view needs shape, not detail: how many things are on a day and how I
 * stand on them. Doing it in one query keeps a week of dots to a single read
 * rather than one per event, which matters because the strip redraws on every
 * RSVP.
 *
 * Occurrence is the series default, matching EventRow: recurring events get
 * per-occurrence answers when the series editor lands (§5.5).
 */
export function rsvpCountsByDay(
  fromUtc: string,
  toUtc: string,
): Record<string, DayRsvpCounts> {
  const rows = getDb().getAllSync<{
    start_utc: string;
    event_status: string;
    status: string | null;
  }>(
    `SELECT e.start_utc AS start_utc, e.status AS event_status, r.status AS status
       FROM events e
       JOIN calendars c ON c.calendar_id = e.calendar_id
       JOIN members m ON m.calendar_id = e.calendar_id AND m.user_id = ?
       LEFT JOIN rsvps r
         ON r.event_id = e.event_id AND r.user_id = ? AND r.occurrence = ?
      WHERE m.status = 'active' AND c.status = 'active'
        AND e.start_utc >= ? AND e.start_utc < ?`,
    [CURRENT_USER_ID, CURRENT_USER_ID, SERIES_DEFAULT, fromUtc, toUtc],
  );

  // A plain object, NOT a Map: useQuery compares snapshots by JSON, and every
  // Map serialises to "{}", so a Map here would silently never refresh after an
  // RSVP. Same trap for Set.
  const byDay: Record<string, DayRsvpCounts> = {};
  for (const row of rows) {
    const key = row.start_utc.slice(0, 10);
    const counts = (byDay[key] ??= {
      going: 0,
      maybe: 0,
      not_going: 0,
      none: 0,
      cancelled: 0,
    });
    if (row.event_status === "cancelled") counts.cancelled += 1;
    else if (row.status === "going") counts.going += 1;
    else if (row.status === "maybe") counts.maybe += 1;
    else if (row.status === "not_going") counts.not_going += 1;
    else counts.none += 1;
  }
  return byDay;
}

/**
 * Calendars I am allowed to add an event to.
 *
 * Owners always can; members only where the owner left it open (§8.1). Doing the
 * filter here rather than in the picker means the Add button on the agenda can
 * never offer a destination that would then reject the event.
 */
export function listCalendarsICanPostTo(): (CalendarRow & {
  my_role: "owner" | "member";
})[] {
  return listCalendars().filter(
    (c) => c.my_role === "owner" || c.allow_member_events === 1,
  );
}

// --- editing an event (§8.1) -----------------------------------------------

export interface EventEdits {
  title: string;
  description?: string | null;
  startUtc: string;
  endUtc?: string | null;
  tz: string;
  localWall: string;
  precision: "datetime" | "date" | "tbc";
  locationName?: string | null;
  locationAddress?: string | null;
  ticketsRequired: boolean;
  ticketUrl?: string | null;
  imageKey?: string | null;
}

/**
 * Edit in place, as an owner or as the person who added it.
 *
 * The version moves on every edit and the change is queued, so the sync layer
 * can order this against someone else's concurrent edit rather than having to
 * guess (§5.3). `updated_by` is recorded because a shared calendar that appears
 * to rearrange itself is one nobody trusts.
 *
 * Permission is NOT checked here: the caller knows the membership, and a
 * repository that silently no-ops on a permission failure is how a button ends
 * up doing nothing with no explanation. canEditEvent in @calder/core is the one
 * rule, used by the screens to decide whether to offer the edit at all.
 */
export function updateEvent(eventId: string, edits: EventEdits): void {
  const db = getDb();
  const now = new Date().toISOString();

  const event = db.getFirstSync<{ calendar_id: string }>(
    "SELECT calendar_id FROM events WHERE event_id = ?",
    [eventId],
  );
  if (!event) return;

  db.withTransactionSync(() => {
    db.runSync(
      `UPDATE events SET
         title = ?, description = ?, start_utc = ?, end_utc = ?, tz = ?,
         local_wall = ?, precision = ?, location_name = ?, location_address = ?,
         tickets_required = ?, ticket_url = ?, image_key = ?,
         version = version + 1, updated_by = ?, updated_at = ?,
         sync_state = 'pending'
       WHERE event_id = ?`,
      [
        edits.title.trim(),
        edits.description?.trim() || null,
        edits.startUtc,
        edits.endUtc ?? null,
        edits.tz,
        edits.localWall,
        edits.precision,
        edits.locationName?.trim() || null,
        edits.locationAddress?.trim() || null,
        edits.ticketsRequired ? 1 : 0,
        edits.ticketUrl?.trim() || null,
        edits.imageKey ?? null,
        CURRENT_USER_ID,
        now,
        eventId,
      ],
    );

    queueEventWrite(db, eventId, now);
  });

  notifyChanged();
}

/**
 * Swap an event's picked photo for the reference it was uploaded as, and
 * queue the edit that tells the server.
 *
 * Only if the row still holds the path the upload was started with: the
 * person may have picked another photo, or removed it, while this one was
 * going. False when it did not, and the uploaded picture is then left for
 * storage to clear away.
 */
export function setEventPhotoRef(eventId: string, path: string, ref: string): boolean {
  const db = getDb();
  const now = new Date().toISOString();
  let swapped = false;

  db.withTransactionSync(() => {
    const done = db.runSync(
      `UPDATE events SET image_key = ?, version = version + 1, sync_state = 'pending'
        WHERE event_id = ? AND image_key = ?`,
      [ref, eventId, path],
    );
    swapped = done.changes > 0;
    if (swapped) queueEventWrite(db, eventId, now);
  });

  if (swapped) notifyChanged();
  return swapped;
}

/**
 * Call it off, or bring it back.
 *
 * Cancelling is not deleting: the event stays, struck through, because people
 * who had already made plans around it need to see that it is off rather than
 * find a hole where it was (§8.2).
 */
export function setEventCancelled(eventId: string, cancelled: boolean): void {
  const db = getDb();
  const now = new Date().toISOString();

  db.withTransactionSync(() => {
    db.runSync(
      `UPDATE events SET status = ?, version = version + 1,
         updated_by = ?, updated_at = ?, sync_state = 'pending'
       WHERE event_id = ?`,
      [cancelled ? "cancelled" : "active", CURRENT_USER_ID, now, eventId],
    );
    // A cancel is an edit that sets status (§8.2), queued like one.
    queueEventWrite(db, eventId, now);
  });

  notifyChanged();
}

/**
 * Queue the server write for an event as it now stands.
 *
 * The body is the whole row, flattened, which is what lets several edits made
 * offline collapse into one queued write with nothing lost: the last body is
 * the current state. Two shapes, depending on whether the server has ever
 * heard of this event.
 *
 *   create still queued   the PUT has not left the phone, so its body is
 *                         replaced rather than a PATCH queued behind it. A
 *                         PATCH for an event the server has never seen would
 *                         404 and be dropped.
 *   create acknowledged   a PATCH carrying base_version, the version the
 *                         server last confirmed, so it can refuse a stale
 *                         edit (§5.4). Not the local version, which has been
 *                         bumped once per edit and would always look stale.
 */
function queueEventWrite(db: ReturnType<typeof getDb>, eventId: string, now: string): void {
  const row = db.getFirstSync<{
    calendar_id: string;
    title: string;
    description: string | null;
    start_utc: string;
    end_utc: string | null;
    tz: string;
    local_wall: string;
    precision: string;
    location_name: string | null;
    location_address: string | null;
    tickets_required: number;
    ticket_url: string | null;
    allow_suggestions: number;
    status: string;
    image_key: string | null;
    base_version: number;
  }>(
    `SELECT calendar_id, title, description, start_utc, end_utc, tz, local_wall, precision,
            location_name, location_address, tickets_required, ticket_url, allow_suggestions,
            status, image_key, base_version
       FROM events WHERE event_id = ?`,
    [eventId],
  );
  if (!row) return;

  const body = {
    title: row.title,
    description: row.description,
    startUtc: row.start_utc,
    endUtc: row.end_utc,
    tz: row.tz,
    localWall: row.local_wall,
    precision: row.precision,
    locationName: row.location_name,
    locationAddress: row.location_address,
    ticketsRequired: row.tickets_required === 1,
    ticketUrl: row.ticket_url,
    allowSuggestions: row.allow_suggestions === 1,
    status: row.status,
    // A reference, a bundled picture's key, or null for "no photo". A photo
    // still waiting to upload is a path and is left out altogether, which the
    // server reads as "the photo has not changed": the edit must not remove
    // the photo everybody else still sees while the new one is on its way.
    imageKey: sendableCover(row.image_key),
  };

  const creating = db.getFirstSync<{ n: number }>(
    "SELECT COUNT(*) AS n FROM mutation_queue WHERE mutation_id = ?",
    [`event:${eventId}`],
  );
  if ((creating?.n ?? 0) > 0) {
    db.runSync("UPDATE mutation_queue SET body = ? WHERE mutation_id = ?", [
      JSON.stringify(body),
      `event:${eventId}`,
    ]);
    return;
  }

  db.runSync(
    `INSERT OR REPLACE INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
     VALUES (?,?, 'PATCH', ?, ?, ?)`,
    [
      `event-edit:${eventId}`,
      row.calendar_id,
      `/v1/calendars/${row.calendar_id}/events/${eventId}`,
      JSON.stringify({ ...body, version: row.base_version }),
      now,
    ],
  );
}

// --- suggestions (§8.1) ----------------------------------------------------

export interface EventSuggestionRow {
  suggestion_id: string;
  event_id: string;
  calendar_id: string;
  suggested_by: string;
  suggested_by_name: string;
  created_at: string;
  note: string | null;
  changes: string;
  base_version: number;
  status: "pending" | "accepted" | "rejected";
  resolved_at: string | null;
}

/** Only the fields a suggestion is allowed to touch. */
export type SuggestedChanges = Partial<{
  title: string;
  description: string | null;
  start_utc: string;
  end_utc: string | null;
  location_name: string | null;
  location_address: string | null;
}>;

export const SUGGESTABLE_FIELDS = [
  "title",
  "start_utc",
  "end_utc",
  "location_name",
  "location_address",
  "description",
] as const;

export function getSuggestion(suggestionId: string): EventSuggestionRow | null {
  return getDb().getFirstSync<EventSuggestionRow>(
    "SELECT * FROM suggestions WHERE suggestion_id = ?",
    [suggestionId],
  );
}

/**
 * The open suggestion on an event, if there is one.
 *
 * A notification names an event rather than a suggestion, because the inbox is
 * written by the stream fan-out and the suggestion may have been withdrawn by
 * the time it is opened. Resolving it here means a stale tap lands on "nothing
 * to answer" rather than a missing row.
 */
export function pendingSuggestionForEvent(
  eventId: string,
): EventSuggestionRow | null {
  return getDb().getFirstSync<EventSuggestionRow>(
    `SELECT * FROM suggestions
      WHERE event_id = ? AND status = 'pending'
      ORDER BY created_at
      LIMIT 1`,
    [eventId],
  );
}

export function parseChanges(row: EventSuggestionRow): SuggestedChanges {
  try {
    const parsed: unknown = JSON.parse(row.changes);
    if (parsed && typeof parsed === "object") return parsed as SuggestedChanges;
  } catch {
    // A suggestion whose payload will not parse is not worth crashing a screen
    // over: it renders as "no changes" and can still be dismissed.
  }
  return {};
}

/**
 * Accept or reject, in one transaction.
 *
 * Accepting writes ONLY the fields the suggestion carries, so an owner's own
 * edits to other fields survive. The event version moves either way it is
 * touched, which is what the sync layer will use to order this against
 * concurrent edits (§5.3).
 */
export function resolveSuggestion(
  suggestionId: string,
  approve: boolean,
): void {
  const db = getDb();
  const suggestion = getSuggestion(suggestionId);
  if (!suggestion || suggestion.status !== "pending") return;

  const changes = parseChanges(suggestion);
  const now = new Date().toISOString();

  db.withTransactionSync(() => {
    if (approve) {
      const fields = SUGGESTABLE_FIELDS.filter((f) => f in changes);
      if (fields.length > 0) {
        const sets = fields.map((f) => `${f} = ?`);
        const values = fields.map((f) => changes[f] ?? null);

        // local_wall is derived, not suggested: letting it drift from start_utc
        // would show one time in the list and another on the event (§5.5).
        if ("start_utc" in changes && changes.start_utc) {
          sets.push("local_wall = ?");
          values.push(changes.start_utc.slice(0, 19));
        }

        db.runSync(
          `UPDATE events SET ${sets.join(", ")}, version = version + 1,
             sync_state = 'pending'
           WHERE event_id = ?`,
          [...values, suggestion.event_id],
        );
      }
    }

    db.runSync(
      "UPDATE suggestions SET status = ?, resolved_at = ? WHERE suggestion_id = ?",
      [approve ? "accepted" : "rejected", now, suggestionId],
    );

    // The person who suggested it hears back either way. Silence on a rejected
    // suggestion reads as the app having eaten it (§8.1).
    const event = db.getFirstSync<{ title: string }>(
      "SELECT title FROM events WHERE event_id = ?",
      [suggestion.event_id],
    );
    const calendar = db.getFirstSync<{ name: string }>(
      "SELECT name FROM calendars WHERE calendar_id = ?",
      [suggestion.calendar_id],
    );

    db.runSync(
      `INSERT INTO notifications (notification_id, kind, created_at, read_at,
         calendar_id, calendar_name, event_id, event_title, actor_id, actor_name)
       VALUES (?,?,?,NULL,?,?,?,?,?,?)`,
      [
        ulid(),
        approve ? "suggestion_accepted" : "suggestion_rejected",
        now,
        suggestion.calendar_id,
        calendar?.name ?? null,
        suggestion.event_id,
        event?.title ?? null,
        suggestion.suggested_by,
        suggestion.suggested_by_name,
      ],
    );

    // The prompt that brought me here has been answered.
    db.runSync(
      `UPDATE notifications SET read_at = ?
        WHERE kind = 'suggestion_received' AND event_id = ? AND read_at IS NULL`,
      [now, suggestion.event_id],
    );
  });

  notifyChanged();
}

// --- my profile ------------------------------------------------------------

export interface Profile {
  userId: string;
  handle: string;
  displayName: string;
  email: string | null;
  /** A file on this phone and nowhere else: profile pictures are not uploaded yet (§3.4). */
  avatar: string | null;
  /** Who can find me by handle, name or email when they search (§7.2). */
  discoverable: boolean;
  /** What a new friend gets by default, before I change it for them (§7.4). */
  defaultGrants: FriendGrants;
}

/**
 * Name and handle live in the directory, alongside everyone else's: they are
 * what other people see, and keeping my own copy somewhere separate is how a
 * rename ends up applied in one place and not the other. Avatar and the privacy
 * choices are device-local prefs for now, because nothing syncs yet.
 */
export function getProfile(): Profile {
  const db = getDb();
  const row = db.getFirstSync<{
    user_id: string;
    handle: string;
    display_name: string;
    email: string | null;
  }>("SELECT * FROM directory WHERE user_id = ?", [CURRENT_USER_ID]);

  const avatar = db.getFirstSync<{ value: string }>(
    "SELECT value FROM meta WHERE key = 'profile:avatar'",
  );

  const grants = db.getFirstSync<{ value: string }>(
    "SELECT value FROM meta WHERE key = 'profile:default_grants'",
  );

  return {
    userId: CURRENT_USER_ID,
    handle: row?.handle ?? "you",
    displayName: row?.display_name ?? "You",
    email: row?.email ?? null,
    avatar: avatar?.value ?? null,
    discoverable: getBoolPref("discoverable", true),
    defaultGrants: (grants?.value as FriendGrants) ?? "none",
  };
}

export function updateProfile(changes: {
  displayName?: string;
  handle?: string;
  avatar?: string | null;
  discoverable?: boolean;
  defaultGrants?: FriendGrants;
}): void {
  const db = getDb();
  // Normalised here as well as in the screen that offers the field. A handle
  // now travels into a URL path and back out of a scan, so the rule has to hold
  // at the point of storage rather than only at the point of typing: the screen
  // is one caller, and a handle that reaches the database malformed produces a
  // QR code for a different person.
  const handle =
    changes.handle === undefined ? undefined : normaliseHandle(changes.handle);

  db.withTransactionSync(() => {
    if (changes.displayName !== undefined || handle !== undefined) {
      const current = db.getFirstSync<{ handle: string; display_name: string }>(
        "SELECT handle, display_name FROM directory WHERE user_id = ?",
        [CURRENT_USER_ID],
      );
      db.runSync(
        `INSERT INTO directory (user_id, handle, display_name, email)
         VALUES (?,?,?,NULL)
         ON CONFLICT (user_id) DO UPDATE SET handle = ?, display_name = ?`,
        [
          CURRENT_USER_ID,
          handle ?? current?.handle ?? "you",
          changes.displayName ?? current?.display_name ?? "You",
          handle ?? current?.handle ?? "you",
          changes.displayName ?? current?.display_name ?? "You",
        ],
      );

      // My name appears against every membership as well: it is denormalised
      // there so a calendar can be listed without reading the directory (§4.3).
      // Renaming in one place only is how someone ends up with two names.
      if (changes.displayName !== undefined) {
        db.runSync("UPDATE members SET display_name = ? WHERE user_id = ?", [
          changes.displayName,
          CURRENT_USER_ID,
        ]);
      }

      // And the account holds both (§3.2), or the next phone would restore the
      // name from before the rename. Only what changed here is sent: the other
      // field may have been changed on another phone since this one last looked.
      queueProfilePut(db, {
        ...(changes.displayName === undefined ? {} : { displayName: changes.displayName }),
        ...(handle === undefined ? {} : { handle }),
      });
    }

    if (changes.avatar !== undefined) {
      if (changes.avatar === null) {
        db.runSync("DELETE FROM meta WHERE key = 'profile:avatar'");
      } else {
        db.runSync(
          "INSERT OR REPLACE INTO meta (key, value) VALUES ('profile:avatar', ?)",
          [changes.avatar],
        );
      }
    }

    if (changes.defaultGrants !== undefined) {
      db.runSync(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('profile:default_grants', ?)",
        [changes.defaultGrants],
      );
    }
  });

  if (changes.discoverable !== undefined) {
    setBoolPref("discoverable", changes.discoverable);
  }

  notifyChanged();
}

/** Is this handle free? Mine does not count as taken. */
export function handleAvailable(handle: string): boolean {
  const row = getDb().getFirstSync<{ user_id: string }>(
    "SELECT user_id FROM directory WHERE handle = ? COLLATE NOCASE",
    [handle],
  );
  return row === null || row.user_id === CURRENT_USER_ID;
}

export interface ProfileFootprint {
  calendars: number;
  ownedCalendars: number;
  soleOwnerOf: string[];
  events: number;
  friends: number;
}

/**
 * What deleting the account would touch.
 *
 * Shown before the confirmation rather than after, because "3 calendars where
 * you are the only owner" is the fact that changes someone's mind, and finding
 * out afterwards is finding out too late (§8.5).
 */
export function profileFootprint(): ProfileFootprint {
  const db = getDb();

  const one = (sql: string, args: unknown[] = []): number =>
    db.getFirstSync<{ n: number }>(sql, args as never)?.n ?? 0;

  const soleOwner = db.getAllSync<{ name: string }>(
    `SELECT c.name AS name
       FROM calendars c
       JOIN members me ON me.calendar_id = c.calendar_id
        AND me.user_id = ? AND me.role = 'owner' AND me.status = 'active'
      WHERE c.status = 'active'
        AND (SELECT COUNT(*) FROM members o
              WHERE o.calendar_id = c.calendar_id
                AND o.role = 'owner' AND o.status = 'active') = 1
      ORDER BY c.name`,
    [CURRENT_USER_ID],
  );

  return {
    calendars: one(
      "SELECT COUNT(*) AS n FROM members WHERE user_id = ? AND status = 'active'",
      [CURRENT_USER_ID],
    ),
    ownedCalendars: one(
      "SELECT COUNT(*) AS n FROM members WHERE user_id = ? AND role = 'owner' AND status = 'active'",
      [CURRENT_USER_ID],
    ),
    soleOwnerOf: soleOwner.map((r) => r.name),
    events: one("SELECT COUNT(*) AS n FROM events WHERE created_by = ?", [
      CURRENT_USER_ID,
    ]),
    friends: one(
      "SELECT COUNT(*) AS n FROM friends WHERE status = 'accepted'",
    ),
  };
}

/**
 * Delete the account, locally.
 *
 * Real deletion is a server job and is a PSEUDONYMISATION, not a purge (§8.5):
 * events someone added stay, attributed to "A former member", because deleting
 * them would tear holes in other people's calendars. This local version wipes
 * the device and returns to a fresh state, which is the honest prototype of it.
 */
export function deleteMyProfile(): void {
  const db = getDb();

  db.withTransactionSync(() => {
    for (const table of [
      "availability",
      "rsvps",
      "suggestions",
      "events",
      "members",
      "calendars",
      "notifications",
      "pending_invites",
      "friends",
      "directory",
      "mutation_queue",
      "sent_invites",
      "invite_links",
      "join_requests",
      "meta",
    ]) {
      db.runSync(`DELETE FROM ${table}`);
    }
  });

  notifyChanged();
}

/**
 * Members and RSVPs across several calendars at once, for the agenda, where a
 * day's events do not all belong to the same calendar.
 *
 * Members are deduplicated by user: the same person can be in two of your
 * calendars, and counting them twice would inflate every "going" tally on a
 * screen that mixes calendars together. Nobody can RSVP to an event outside
 * their own calendar, so the union is safe to resolve against.
 */
/**
 * Everybody else in each of my calendars, for finding a calendar by who is in
 * it. One read for all of them: the search runs on every keystroke, and a
 * read per calendar per letter is the kind of cost nobody notices until
 * somebody is in forty calendars.
 */
export function listCalendarPeople(): { calendar_id: string; display_name: string }[] {
  return getDb().getAllSync<{ calendar_id: string; display_name: string }>(
    `SELECT calendar_id, display_name FROM members
      WHERE status = 'active' AND user_id != ?
      ORDER BY display_name`,
    [CURRENT_USER_ID],
  );
}

export function listMembersForCalendars(
  calendarIds: readonly string[],
): MemberRow[] {
  if (calendarIds.length === 0) return [];
  const marks = calendarIds.map(() => "?").join(",");

  return getDb().getAllSync<MemberRow>(
    `SELECT user_id, role, status, display_name
       FROM members
      WHERE calendar_id IN (${marks}) AND status = 'active'
      GROUP BY user_id`,
    [...calendarIds],
  );
}

export function listRsvpsForCalendars(
  calendarIds: readonly string[],
): RsvpRow[] {
  if (calendarIds.length === 0) return [];
  const marks = calendarIds.map(() => "?").join(",");

  return getDb().getAllSync<RsvpRow>(
    `SELECT * FROM rsvps WHERE calendar_id IN (${marks})`,
    [...calendarIds],
  );
}

// --- deciding when (§8.1) ---------------------------------------------------

export interface SlotRow {
  slot_id: string;
  event_id: string;
  calendar_id: string;
  start_utc: string;
  end_utc: string | null;
  tz: string;
  local_wall: string;
  precision: "datetime" | "date";
  proposed_by: string;
  proposed_by_name: string;
  created_at: string;
  sync_state: "synced" | "pending" | "failed";
}

export interface SlotVoteRow {
  slot_id: string;
  event_id: string;
  user_id: string;
  response: SlotResponse;
  responded_at: string;
}

export const listSlots = (eventId: string): SlotRow[] =>
  getDb().getAllSync<SlotRow>(
    "SELECT * FROM event_slots WHERE event_id = ? ORDER BY start_utc",
    [eventId],
  );

export const listSlotVotes = (eventId: string): SlotVoteRow[] =>
  getDb().getAllSync<SlotVoteRow>("SELECT * FROM slot_votes WHERE event_id = ?", [
    eventId,
  ]);

/**
 * Closing a poll overwrites the one column that said who could add times to
 * it, so the mode is copied aside first and reopenPoll can put the poll back
 * as it was. SQLite reads the right-hand side before any column in the same
 * UPDATE is written, so this sees the mode being replaced.
 */
const REMEMBER_POLL_MODE =
  "poll_mode = CASE WHEN scheduling_mode = 'fixed' THEN poll_mode ELSE scheduling_mode END";

/**
 * Start asking rather than deciding.
 *
 * The event keeps whatever time it had: an event with no time at all cannot be
 * placed in a list, and a poll that hides the thing being planned is worse than
 * one with a provisional date on it. The date shows as provisional until a slot
 * is chosen.
 */
export function startPoll(eventId: string, mode: SchedulingMode): void {
  getDb().runSync(
    `UPDATE events SET ${REMEMBER_POLL_MODE}, scheduling_mode = ?, version = version + 1,
       updated_by = ?, updated_at = ?, sync_state = 'pending'
     WHERE event_id = ?`,
    [mode, CURRENT_USER_ID, new Date().toISOString(), eventId],
  );
  notifyChanged();
}

/**
 * Ask again, after the time was settled.
 *
 * The slots and votes were kept when the poll closed, so they come back as
 * they were. The time goes back to undecided for everybody, which is why this
 * is sent: a poll open on the organiser's phone under a time everyone else
 * still reads as final is how two people turn up on different days.
 *
 * A poll closed before the mode was kept comes back as the organiser's own
 * options, the narrower of the two, and the edit screen widens it.
 */
export function reopenPoll(eventId: string): void {
  const db = getDb();
  const now = new Date().toISOString();

  db.withTransactionSync(() => {
    db.runSync(
      `UPDATE events SET scheduling_mode = COALESCE(poll_mode, 'proposed'),
         precision = 'tbc', version = version + 1,
         updated_by = ?, updated_at = ?, sync_state = 'pending'
       WHERE event_id = ? AND scheduling_mode = 'fixed'`,
      [CURRENT_USER_ID, now, eventId],
    );
    queueEventWrite(db, eventId, now);
  });

  notifyChanged();
}

export interface NewSlot {
  startUtc: string;
  endUtc?: string | null;
  tz: string;
  localWall: string;
  precision?: "datetime" | "date";
}

/**
 * Add a candidate time.
 *
 * Duplicates are refused rather than merged: two people proposing the same
 * evening should land on one row that both can answer, not two identical rows
 * that split the vote between them. Returns the existing slot's id in that case,
 * so the caller can point at it instead.
 */
export function proposeSlot(eventId: string, input: NewSlot): string {
  const db = getDb();

  const event = db.getFirstSync<{ calendar_id: string }>(
    "SELECT calendar_id FROM events WHERE event_id = ?",
    [eventId],
  );
  if (!event) return "";

  const existing = db.getFirstSync<{ slot_id: string }>(
    "SELECT slot_id FROM event_slots WHERE event_id = ? AND start_utc = ?",
    [eventId, input.startUtc],
  );
  if (existing) return existing.slot_id;

  const me = db.getFirstSync<{ display_name: string }>(
    "SELECT display_name FROM members WHERE calendar_id = ? AND user_id = ?",
    [event.calendar_id, CURRENT_USER_ID],
  );

  const slotId = ulid();
  db.runSync(
    `INSERT INTO event_slots (slot_id, event_id, calendar_id, start_utc, end_utc,
       tz, local_wall, precision, proposed_by, proposed_by_name, created_at, sync_state)
     VALUES (?,?,?,?,?,?,?,?,?,?,?, 'pending')`,
    [
      slotId,
      eventId,
      event.calendar_id,
      input.startUtc,
      input.endUtc ?? null,
      input.tz,
      input.localWall,
      input.precision ?? "datetime",
      CURRENT_USER_ID,
      me?.display_name ?? "You",
      new Date().toISOString(),
    ],
  );

  notifyChanged();
  return slotId;
}

/** Withdraw a slot. Its votes go with it, which the foreign key handles. */
export function removeSlot(slotId: string): void {
  getDb().runSync("DELETE FROM event_slots WHERE slot_id = ?", [slotId]);
  notifyChanged();
}

/**
 * Answer one slot, or clear the answer by passing null.
 *
 * Clearing matters as much as answering: "I have not decided" is a real state,
 * and someone who mis-taps "no" on a date they could actually make needs a way
 * back that is not "say yes and hope".
 */
export function setSlotVote(
  eventId: string,
  slotId: string,
  response: SlotResponse | null,
): void {
  const db = getDb();

  if (response === null) {
    db.runSync("DELETE FROM slot_votes WHERE slot_id = ? AND user_id = ?", [
      slotId,
      CURRENT_USER_ID,
    ]);
  } else {
    db.runSync(
      `INSERT INTO slot_votes (slot_id, event_id, user_id, response, responded_at, sync_state)
       VALUES (?,?,?,?,?, 'pending')
       ON CONFLICT (slot_id, user_id)
       DO UPDATE SET response = ?, responded_at = ?, sync_state = 'pending'`,
      [
        slotId,
        eventId,
        CURRENT_USER_ID,
        response,
        new Date().toISOString(),
        response,
        new Date().toISOString(),
      ],
    );
  }

  notifyChanged();
}

/**
 * Settle it: this slot becomes the event's time and the poll closes.
 *
 * The slots and their votes are KEPT. "Why is it on the Thursday" is a question
 * people ask afterwards, and the answer is the poll; deleting it turns a
 * decision everyone took part in into one that seems to have been imposed.
 */
export function chooseSlot(eventId: string, slotId: string): void {
  const db = getDb();
  const slot = db.getFirstSync<SlotRow>(
    "SELECT * FROM event_slots WHERE slot_id = ?",
    [slotId],
  );
  if (!slot) return;

  const now = new Date().toISOString();

  db.withTransactionSync(() => {
    db.runSync(
      `UPDATE events SET start_utc = ?, end_utc = ?, tz = ?, local_wall = ?,
         precision = ?, ${REMEMBER_POLL_MODE}, scheduling_mode = 'fixed',
         version = version + 1,
         updated_by = ?, updated_at = ?, sync_state = 'pending'
       WHERE event_id = ?`,
      [
        slot.start_utc,
        slot.end_utc,
        slot.tz,
        slot.local_wall,
        slot.precision,
        CURRENT_USER_ID,
        now,
        eventId,
      ],
    );

    // The time is the one part of a poll the server holds, and it was never
    // told: the event stayed "time to be confirmed" for everybody else, and
    // the next answer the server gave about this event put that back on this
    // phone too, with the poll already closed and nothing left to tap.
    queueEventWrite(db, eventId, now);

    // Everyone who said they could make it is now going: they have already
    // answered the only question an RSVP asks, and making them answer it twice
    // is how a settled date collects no replies.
    const yes = db.getAllSync<{ user_id: string }>(
      "SELECT user_id FROM slot_votes WHERE slot_id = ? AND response = 'yes'",
      [slotId],
    );

    for (const { user_id } of yes) {
      db.runSync(
        `INSERT INTO rsvps (event_id, occurrence, user_id, calendar_id, status, responded_at, sync_state)
         VALUES (?, '-', ?, ?, 'going', ?, 'pending')
         ON CONFLICT (event_id, occurrence, user_id) DO NOTHING`,
        [eventId, user_id, slot.calendar_id, now],
      );
    }
  });

  notifyChanged();
}

/**
 * Every place already used across my calendars, most recent first.
 *
 * People go back to the same dozen places, so this is the shortlist a location
 * picker should offer before asking anyone to type. Scoped to calendars I am in,
 * because it is a convenience built from my own history and not a directory of
 * other people's haunts.
 */
export function recentPlaces(limit = 40): string[] {
  return getDb()
    .getAllSync<{ location_name: string }>(
      `SELECT e.location_name AS location_name
         FROM events e
         JOIN members m ON m.calendar_id = e.calendar_id AND m.user_id = ?
        WHERE m.status = 'active'
          AND e.location_name IS NOT NULL
          AND TRIM(e.location_name) != ''
        GROUP BY LOWER(e.location_name)
        ORDER BY MAX(e.start_utc) DESC
        LIMIT ?`,
      [CURRENT_USER_ID, limit],
    )
    .map((r) => r.location_name);
}

// --- a friend's page (§7.3, §7.4) ------------------------------------------
//
// One person, everything about the relationship: what each of us can see of the
// other, where we already overlap, when we are both free, and which of my
// private calendars they are missing from. Scattered across three screens this
// was four taps and a guess; together it is the page you would draw if you were
// asked "what is my relationship with this person in this app".

export interface FriendProfileRow extends PersonRow {
  /** What THEY let ME see. The mirror of `grants`, and not implied by it. */
  shares: FriendGrants | null;
  since: string | null;
}

export function friendProfile(userId: string): FriendProfileRow | null {
  return getDb().getFirstSync<FriendProfileRow>(
    `SELECT d.user_id, d.handle, d.display_name, d.email,
            f.status, f.grants, f.shares, f.since, f.invited_events, f.invited_calendars, ${UNSENT}
       FROM directory d
       LEFT JOIN friends f ON f.user_id = d.user_id
      WHERE d.user_id = ?`,
    [userId],
  );
}

/**
 * Calendars we are both active members of.
 *
 * The honest measure of a connection in this app: not a follower count, but the
 * things you are actually both part of.
 */
export function sharedCalendars(userId: string): (CalendarRow & {
  my_role: "owner" | "member";
})[] {
  return getDb().getAllSync<CalendarRow & { my_role: "owner" | "member" }>(
    `SELECT c.*, me.role AS my_role
       FROM calendars c
       JOIN members me ON me.calendar_id = c.calendar_id
       JOIN members them ON them.calendar_id = c.calendar_id
      WHERE me.user_id = ? AND me.status = 'active'
        AND them.user_id = ? AND them.status = 'active'
        AND c.status = 'active'
      ORDER BY c.mode, c.name`,
    [CURRENT_USER_ID, userId],
    // Calendars, so not the one behind a one-off event you both went to.
  ).filter((c) => !isOneOffCalendarId(c.calendar_id));
}

/**
 * My private calendars this person is not already part of.
 *
 * Private calendars are the ones worth offering here: a trip has its own invite
 * flow and a link, whereas "you and me" calendars are exactly the thing you
 * want to start from somebody's page. Anything they have already been asked to
 * join is excluded, because inviting twice is how an invite becomes noise.
 */
export function myPrivateCalendarsWithout(userId: string): CalendarRow[] {
  return getDb().getAllSync<CalendarRow>(
    `SELECT c.*
       FROM calendars c
       JOIN members me ON me.calendar_id = c.calendar_id
      WHERE me.user_id = ? AND me.role = 'owner' AND me.status = 'active'
        AND c.is_private = 1
        AND c.status = 'active'
        -- Only ACTIVE membership excludes a calendar: somebody who left, or was
        -- removed, is exactly the person you might want to ask back.
        AND NOT EXISTS (
              SELECT 1 FROM members m
               WHERE m.calendar_id = c.calendar_id
                 AND m.user_id = ?
                 AND m.status = 'active')
        AND NOT EXISTS (
              SELECT 1 FROM sent_invites s
               WHERE s.calendar_id = c.calendar_id AND s.user_id = ?)
      ORDER BY c.name`,
    [CURRENT_USER_ID, userId, userId],
  );
}

/**
 * When somebody is spoken for, between two instants.
 *
 * Busy means "has said yes to something", plus anything they put in a calendar
 * themselves — a plan you added to your own calendar is a plan, whether or not
 * you also ticked Going on it. Maybe is deliberately NOT busy: an undecided
 * evening is exactly the kind of evening a catch-up can win.
 *
 * An event with no stated end gets an hour, which is a guess; it is the same
 * guess the landscape hour grid makes, and erring towards busy means the worst
 * case is a suggestion the two of them decline rather than a double booking.
 */
export function busyBetween(
  userIds: readonly string[],
  fromUtc: string,
  toUtc: string,
): { start: string; end: string }[] {
  if (userIds.length === 0) return [];
  const marks = userIds.map(() => "?").join(",");

  return getDb().getAllSync<{ start: string; end: string }>(
    `SELECT e.start_utc AS start,
            COALESCE(e.end_utc, strftime('%Y-%m-%dT%H:%M:%fZ', e.start_utc, '+1 hour')) AS end
       FROM events e
       JOIN members m ON m.calendar_id = e.calendar_id AND m.status = 'active'
       LEFT JOIN rsvps r
              ON r.event_id = e.event_id
             AND r.occurrence = '-'
             AND r.user_id = m.user_id
      WHERE m.user_id IN (${marks})
        AND e.status = 'active'
        AND e.precision != 'tbc'
        AND e.start_utc < ?
        AND COALESCE(e.end_utc, strftime('%Y-%m-%dT%H:%M:%fZ', e.start_utc, '+1 hour')) > ?
        AND (r.status = 'going' OR e.created_by = m.user_id)
      ORDER BY e.start_utc`,
    [...userIds, toUtc, fromUtc],
  );
}

// --- appearance (device-local) ---------------------------------------------

/**
 * Light, dark, or whatever the phone says.
 *
 * Stored, like the other display preferences, in `meta`: it is a fact about
 * this device rather than about the person, and someone who uses the app on a
 * phone and a tablet is entitled to a different answer on each.
 *
 * The absence of a row is meaningful — it means the person has never been asked
 * — so this returns null rather than defaulting, and the caller decides whether
 * that means "ask them" or "follow the phone".
 */
export function getAppearance(): Appearance | null {
  const row = getDb().getFirstSync<{ value: string }>(
    "SELECT value FROM meta WHERE key = 'pref:appearance'",
  );
  if (!row) return null;
  return row.value === "light" || row.value === "dark" || row.value === "system"
    ? row.value
    : null;
}

export function setAppearance(value: Appearance): void {
  getDb().runSync(
    "INSERT OR REPLACE INTO meta (key, value) VALUES ('pref:appearance', ?)",
    [value],
  );
  notifyChanged();
}

/**
 * Which map app places open in (iOS only; see MAP_APPS in lib/maps).
 *
 * A fact about this phone, like the appearance: the app somebody has on their
 * phone is not necessarily the one on their tablet. No row, or a value from a
 * build that offered something this one does not, means Apple Maps, which is
 * what every phone did before there was a choice.
 */
export function getMapApp(): MapApp {
  const row = getDb().getFirstSync<{ value: string }>(
    "SELECT value FROM meta WHERE key = 'pref:maps'",
  );
  return row?.value === "google" || row?.value === "waze" ? row.value : "apple";
}

export function setMapApp(value: MapApp): void {
  getDb().runSync("INSERT OR REPLACE INTO meta (key, value) VALUES ('pref:maps', ?)", [
    value,
  ]);
  notifyChanged();
}

// --- notifications and reminders (§7.3) --------------------------------------

export function getNotifyPrefs(): NotifyPrefs {
  const row = getDb().getFirstSync<{ value: string }>(
    "SELECT value FROM meta WHERE key = 'notify:prefs'",
  );
  if (!row) return DEFAULT_NOTIFY_PREFS;
  try {
    // Spread over the defaults so a preference added in a later version is
    // present rather than undefined on a phone that saved this row before it
    // existed.
    return { ...DEFAULT_NOTIFY_PREFS, ...(JSON.parse(row.value) as Partial<NotifyPrefs>) };
  } catch {
    return DEFAULT_NOTIFY_PREFS;
  }
}

export function setNotifyPrefs(prefs: NotifyPrefs): void {
  getDb().runSync(
    "INSERT OR REPLACE INTO meta (key, value) VALUES ('notify:prefs', ?)",
    [JSON.stringify(prefs)],
  );
  notifyChanged();
}

export interface PendingNotification {
  notification_id: string;
  kind: NotificationKind;
  created_at: string;
  calendar_name: string | null;
  event_title: string | null;
  actor_name: string | null;
}

/**
 * Inbox rows that have not been shown on the lock screen yet.
 *
 * Anything the person did themselves is excluded at the query: an app that
 * tells you that you added an event is an app you turn notifications off for.
 * In this alpha every row is either seeded or written by the person's own
 * actions, so this is also what stops the fixtures announcing themselves.
 *
 * `since` keeps history quiet. A notification from last Tuesday is not news
 * just because this is the first time the app has looked at it, which happens
 * on any install that predates the feature and after clearing data.
 */
export function undeliveredNotifications(since: string): PendingNotification[] {
  return getDb().getAllSync<PendingNotification>(
    `SELECT notification_id, kind, created_at, calendar_name, event_title, actor_name
       FROM notifications
      WHERE notified_at IS NULL
        AND created_at >= ?
        AND (actor_id IS NULL OR actor_id != ?)
      ORDER BY created_at`,
    [since, CURRENT_USER_ID],
  );
}

/**
 * Written straight after handing them to the operating system, never before.
 *
 * The other order loses notifications: mark first and a failure in between
 * means it is neither shown nor ever retried. Showing one twice is a smaller
 * fault than never showing it, so the risk is taken in that direction.
 */
export function markNotified(ids: readonly string[]): void {
  if (ids.length === 0) return;
  const db = getDb();
  const now = new Date().toISOString();
  const marks = ids.map(() => "?").join(",");
  db.runSync(
    `UPDATE notifications SET notified_at = ? WHERE notification_id IN (${marks})`,
    [now, ...ids],
  );
  notifyChanged();
}

/** Everything ahead that could be worth a reminder, in the shape core wants. */
export function remindableEvents(): RemindableEvent[] {
  return getDb()
    .getAllSync<{
      event_id: string;
      title: string;
      calendar_name: string | null;
      start_utc: string;
      precision: "datetime" | "date" | "tbc";
      status: "active" | "cancelled";
    }>(
      `SELECT e.event_id, e.title, c.name AS calendar_name, e.start_utc,
              e.precision, e.status
         FROM events e
         JOIN members m ON m.calendar_id = e.calendar_id
         JOIN calendars c ON c.calendar_id = e.calendar_id
        WHERE m.user_id = ? AND m.status = 'active'
          AND e.start_utc >= ?
        ORDER BY e.start_utc`,
      // A day of slack, so an event that started this morning is still
      // available to the planner, which does its own filtering on the exact
      // firing time rather than the start.
      [CURRENT_USER_ID, new Date(Date.now() - 86_400_000).toISOString()],
    )
    .map((r) => ({
      eventId: r.event_id,
      title: r.title,
      calendarName: r.calendar_name,
      startUtc: r.start_utc,
      precision: r.precision,
      status: r.status,
    }));
}

// --- inviting one person to one thing (§8.1) ---------------------------------
//
// The third way to make a plan with somebody, after a shared calendar and a
// poll: pick a time and ask them. It is deliberately not an RSVP on an event
// they can see, because the event is in YOUR calendar, which they cannot; the
// invite carries a copy of what matters, and saying yes puts a copy of it in
// theirs. Two calendars, two events, one link between them.

export interface EventInviteRow {
  invite_id: string;
  event_id: string;
  from_user: string;
  from_name: string;
  to_user: string;
  title: string;
  start_utc: string;
  end_utc: string | null;
  tz: string;
  local_wall: string;
  precision: "datetime" | "date" | "tbc";
  location_name: string | null;
  status: "pending" | "accepted" | "declined";
  sent_at: string;
  answered_at: string | null;
  accepted_event_id: string | null;
}

export function sendEventInvite(eventId: string, toUser: string): string {
  const event = getEvent(eventId);
  if (!event) throw new Error(`no such event ${eventId}`);
  const me = getProfile();
  const inviteId = ulid();

  getDb().runSync(
    `INSERT INTO event_invites
       (invite_id, event_id, from_user, from_name, to_user, title, start_utc, end_utc,
        tz, local_wall, precision, location_name, status, sent_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'pending',?)`,
    [
      inviteId,
      eventId,
      CURRENT_USER_ID,
      me.displayName,
      toUser,
      event.title,
      event.start_utc,
      event.end_utc,
      event.tz,
      event.local_wall,
      event.precision,
      event.location_name,
      new Date().toISOString(),
    ],
  );
  notifyChanged();
  return inviteId;
}

/** Invitations waiting on ME, soonest first. */
export function listEventInvitesForMe(): EventInviteRow[] {
  return getDb().getAllSync<EventInviteRow>(
    `SELECT * FROM event_invites
      WHERE to_user = ? AND status = 'pending'
      ORDER BY start_utc`,
    [CURRENT_USER_ID],
  );
}

/** Who I asked to one of my events, and what they said. */
export function listInvitesSentForEvent(
  eventId: string,
): (EventInviteRow & { to_name: string })[] {
  return getDb().getAllSync<EventInviteRow & { to_name: string }>(
    `SELECT i.*, COALESCE(d.display_name, i.to_user) AS to_name
       FROM event_invites i
       LEFT JOIN directory d ON d.user_id = i.to_user
      WHERE i.event_id = ? AND i.from_user = ?
      ORDER BY i.sent_at`,
    [eventId, CURRENT_USER_ID],
  );
}

/**
 * Saying yes creates the event in my own calendar; saying no records the answer
 * and creates nothing. Either way the invite stays, because "Maya asked and I
 * said no" is a fact the sender is owed and a fact I might want to revisit.
 */
export function answerEventInvite(inviteId: string, accept: boolean): void {
  const db = getDb();
  const invite = db.getFirstSync<EventInviteRow>(
    "SELECT * FROM event_invites WHERE invite_id = ?",
    [inviteId],
  );
  if (!invite || invite.status !== "pending") return;

  const now = new Date().toISOString();
  // createEvent runs its own transaction, and expo-sqlite does not nest them
  // (BEGIN inside BEGIN), so the copy is made first and the answer recorded
  // after. If the second write failed the worst case is an accepted event
  // whose invite still reads pending, which the next tap corrects.
  let copyId: string | null = null;
  if (accept) {
    copyId = createEvent(OWN_PLANS_ID, {
      title: invite.title,
      startUtc: invite.start_utc,
      endUtc: invite.end_utc,
      tz: invite.tz,
      localWall: invite.local_wall,
      precision: invite.precision,
      locationName: invite.location_name,
      ticketsRequired: false,
      ticketUrl: null,
      imageKey: null,
      description: `With ${invite.from_name}.`,
    });
  }
  db.runSync(
    `UPDATE event_invites
        SET status = ?, answered_at = ?, accepted_event_id = ?
      WHERE invite_id = ?`,
    [accept ? "accepted" : "declined", now, copyId, inviteId],
  );
  notifyChanged();
}

// --- undoing things (§8.4) ----------------------------------------------------
//
// The reverse direction. Every one of these is a local write that lands at once
// and queues for the server, exactly like creating; the difference is only in
// what the queued mutation says.

/**
 * Remove an event for good.
 *
 * A hard delete locally, with everything hanging off it: answers, poll slots,
 * votes, suggestions, and any invitations it was the subject of. The server
 * keeps its own tombstones (§8.4); what the phone keeps is the mutation that
 * asks it to.
 */
export function deleteEvent(eventId: string): void {
  const db = getDb();
  const event = getEvent(eventId);
  if (!event) return;
  const now = new Date().toISOString();

  db.withTransactionSync(() => {
    for (const table of ["rsvps", "slot_votes", "event_slots", "suggestions", "event_invites"]) {
      db.runSync(`DELETE FROM ${table} WHERE event_id = ?`, [eventId]);
    }
    db.runSync("DELETE FROM events WHERE event_id = ?", [eventId]);
    // Its own writes, still queued, go with it. If the create never left the
    // phone the server has nothing to delete, and sending a create followed
    // by a delete would log two changes for a thing nobody else ever saw.
    const unsent = db.getFirstSync<{ n: number }>(
      "SELECT COUNT(*) AS n FROM mutation_queue WHERE mutation_id = ?",
      [`event:${eventId}`],
    );
    db.runSync("DELETE FROM mutation_queue WHERE mutation_id IN (?, ?)", [
      `event:${eventId}`,
      `event-edit:${eventId}`,
    ]);
    if ((unsent?.n ?? 0) > 0) return;
    db.runSync(
      `INSERT OR REPLACE INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
       VALUES (?,?, 'DELETE', ?, '{}', ?)`,
      [
        `event:${eventId}:delete`,
        event.calendar_id,
        `/v1/calendars/${event.calendar_id}/events/${eventId}`,
        now,
      ],
    );
  });
  // A one-off event's calendar holds nothing else and is drawn nowhere, so
  // it goes with the event. Left behind it would be a calendar nobody could
  // find to delete. Only whoever made it can, which is also the only person
  // who can delete the event.
  if (
    isOneOffCalendarId(event.calendar_id) &&
    myMembership(event.calendar_id)?.role === "owner"
  ) {
    deleteCalendar(event.calendar_id);
    return;
  }
  notifyChanged();
}

/** How many active owners, for the last-owner rule. */
export function ownerCount(calendarId: string): number {
  return (
    getDb().getFirstSync<{ n: number }>(
      `SELECT COUNT(*) AS n FROM members
        WHERE calendar_id = ? AND role = 'owner' AND status = 'active'`,
      [calendarId],
    )?.n ?? 0
  );
}

/**
 * Delete a calendar, for everyone in it.
 *
 * A status change rather than a row deletion: every list already filters on
 * status = 'active', and keeping the row means a departed calendar's events can
 * still be reasoned about until the server confirms the tombstone. Its
 * invitations and links are withdrawn at the same time, because a link into a
 * deleted calendar is a door painted on a wall.
 */
export function deleteCalendar(calendarId: string): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.withTransactionSync(() => {
    db.runSync("UPDATE calendars SET status = 'deleted' WHERE calendar_id = ?", [calendarId]);
    db.runSync("DELETE FROM sent_invites WHERE calendar_id = ?", [calendarId]);
    db.runSync("DELETE FROM invite_links WHERE calendar_id = ?", [calendarId]);
    db.runSync("DELETE FROM join_requests WHERE calendar_id = ?", [calendarId]);
    // As for events: a calendar the server never heard of has nothing to
    // delete there, so every queued write for it goes instead of the delete.
    const unsent = db.getFirstSync<{ n: number }>(
      "SELECT COUNT(*) AS n FROM mutation_queue WHERE mutation_id = ?",
      [`create:${calendarId}`],
    );
    if ((unsent?.n ?? 0) > 0) {
      db.runSync("DELETE FROM mutation_queue WHERE calendar_id = ?", [calendarId]);
      return;
    }
    db.runSync(
      `INSERT OR REPLACE INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
       VALUES (?,?, 'DELETE', ?, '{}', ?)`,
      [`calendar:${calendarId}:delete`, calendarId, `/v1/calendars/${calendarId}`, now],
    );
  });
  notifyChanged();
}

// --- who am I (alpha, local-only) -------------------------------------------
//
// There is no sign-in yet, so the first open asks for a name and a handle and
// keeps them on the phone. Without this every tester is the same person with
// the same handle, and nothing social can be tested at all.

/**
 * Which way in this person chose, for the day accounts are real and for the
 * Profile screen to say. Recorded even in the alpha, where it selects nothing:
 * a tester who picked Apple and later finds the app asking for a password has
 * been told something that was not true.
 */
/**
 * Become the person the server says we are.
 *
 * Called once per sign-in with the ULID from the token. Every row written
 * under the placeholder is re-keyed, the id is kept in meta so the next open
 * starts as this person, and the live binding in seed.ts follows, so the rest
 * of the app notices nothing except that "You" now matches what the server
 * echoes back.
 *
 * A DIFFERENT account signing in on the same phone starts clean. It used to
 * re-key the same way, which handed the first account's calendars, friends and
 * unsent changes to the second: wrong on a shared phone, and it made testing
 * as two people on one simulator show the first person's data as the second's.
 * "Different" is judged against the account the phone last belonged to (meta's
 * user_id), not against the placeholder, so the first sign-in on a fresh
 * install still keeps what was made before it.
 */
export function adoptServerIdentity(userId: string): void {
  const db = getDb();
  const last = db.getFirstSync<{ value: string }>(
    "SELECT value FROM meta WHERE key = 'user_id'",
  )?.value;
  if (last !== undefined && last !== userId) forgetAccount(db);
  // Before the first sync of this sign-in, so the create that goes out names
  // the calendar this account already has rather than a second one. And
  // before the user re-key below: a derived own-plans id contains a user id,
  // and re-keying the user first would rewrite it in the queue alone.
  adoptOwnPlansId(db, userId);
  const previous = CURRENT_USER_ID;
  if (previous !== userId) {
    // A name or handle still waiting to be sent was the previous account's
    // answer, and must not go out under this one's token.
    db.runSync("DELETE FROM mutation_queue WHERE mutation_id = ?", ["profile"]);
    // Nor may the last account's choice of who may invite them be drawn as
    // this one's. Off, which is the default, until the account says.
    db.runSync("DELETE FROM meta WHERE key = 'pref:open_invites'");
    rekeyUser(db, previous, userId);
    setCurrentUserId(userId);
  }
  db.runSync("INSERT OR REPLACE INTO meta (key, value) VALUES ('user_id', ?)", [userId]);
  notifyChanged();
}

/**
 * Take one account's data off this phone, because another is signing in.
 *
 * Everything the account owned goes: its calendars and what is in them, its
 * friends and invites, the names it knew, and above all its queue, since a
 * change the last person had not sent must never go out under this person's
 * token. Anything in that queue is lost; the server never had it.
 *
 * What stays is what belongs to the phone: how it looks, which map app it
 * opens, its notification choices. The phone-calendar settings go with the
 * account, because they name one of its calendars and because whether this
 * person's plans are copied to the phone is theirs to decide. Copies already
 * made there keep their 'out' links, as in clearAllData, so the next export
 * tidies them away.
 *
 * Own plans is not remade here. adoptServerIdentity goes on to give this
 * account the one its id derives, exactly as on a fresh install.
 */
function forgetAccount(db: ReturnType<typeof getDb>): void {
  db.withTransactionSync(() => {
    for (const table of [
      "availability", "rsvps", "slot_votes", "event_slots", "suggestions",
      "event_invites", "events", "members", "calendars", "notifications",
      "pending_invites", "friends", "sent_invites", "invite_links",
      "join_requests", "directory", "mutation_queue",
    ]) {
      db.runSync(`DELETE FROM ${table}`);
    }
    db.runSync("DELETE FROM device_links WHERE direction = 'in'");
    for (const key of [
      "own_plans_id", "sync:last", "last_sync_at", "friends_on_server",
      "profile:avatar", "profile:default_grants", "pref:open_invites",
      "sync:prefs", "identity_set",
    ]) {
      db.runSync("DELETE FROM meta WHERE key = ?", [key]);
    }
    db.runSync("DELETE FROM meta WHERE key LIKE 'activity:arriving:%'");
    db.runSync("INSERT OR REPLACE INTO meta (key, value) VALUES ('fixtures', '0')");
  });
}

export function setAuthProvider(provider: string): void {
  getDb().runSync(
    "INSERT OR REPLACE INTO meta (key, value) VALUES ('auth:provider', ?)",
    [provider],
  );
  notifyChanged();
}

export function getAuthProvider(): string | null {
  return (
    getDb().getFirstSync<{ value: string }>(
      "SELECT value FROM meta WHERE key = 'auth:provider'",
    )?.value ?? null
  );
}

/**
 * Put the first run back, without touching a single calendar.
 *
 * Alpha only, and the reason it exists is that the first run is the thing most
 * worth testing and the hardest to get back to: without this, seeing it again
 * means deleting the app, which also deletes everything a tester has been
 * asked to try.
 */
export function replayOnboarding(): void {
  const db = getDb();
  db.withTransactionSync(() => {
    for (const key of ["identity_set", "pref:appearance", "auth:provider"]) {
      db.runSync("DELETE FROM meta WHERE key = ?", [key]);
    }
  });
  notifyChanged();
}

/**
 * End the session on this phone, and nothing else.
 *
 * Signing out puts the first run back because that is where signing in lives,
 * but it must not forget who this person said they were: the name and handle
 * stay in the directory, keyed by the server's user id, so that signing back
 * in can skip the question. replayOnboarding is the alpha's "show me the tour
 * again" and clears more; the two were one function, which is why signing
 * out and back in used to ask for a name the phone already knew.
 */
export function endSession(): void {
  const db = getDb();
  db.withTransactionSync(() => {
    for (const key of ["identity_set", "auth:provider"]) {
      db.runSync("DELETE FROM meta WHERE key = ?", [key]);
    }
  });
  notifyChanged();
}

/**
 * The name and handle this phone already holds for the signed-in user, or
 * null when it has never been asked. Only ever a row written by setIdentity:
 * nothing seeds a directory entry for the current user.
 */
export function knownIdentity(): { displayName: string; handle: string } | null {
  const row = getDb().getFirstSync<{ handle: string; display_name: string }>(
    "SELECT handle, display_name FROM directory WHERE user_id = ?",
    [CURRENT_USER_ID],
  );
  if (!row || row.handle === "" || row.display_name.trim() === "") return null;
  return { displayName: row.display_name, handle: row.handle };
}

/**
 * Skip the name step when the answer is already here.
 *
 * Called right after a sign-in has adopted the server's user id, so the lookup
 * is by the id the server echoes back: the same person on the same phone finds
 * their own row; a different account, or a fresh install, finds nothing and
 * is asked. Returns whether anything was restored.
 */
export function restoreIdentity(): boolean {
  if (knownIdentity() === null) return false;
  getDb().runSync("INSERT OR REPLACE INTO meta (key, value) VALUES ('identity_set', '1')");
  notifyChanged();
  return true;
}

export function identityComplete(): boolean {
  return (
    getDb().getFirstSync<{ value: string }>(
      "SELECT value FROM meta WHERE key = 'identity_set'",
    )?.value === "1"
  );
}

/**
 * Where a name and handle came from, which decides whether the server is told.
 *
 *   chosen     typed on this phone and not yet sent: queue the PUT.
 *   confirmed  typed on this phone and the server has just accepted it: the
 *              queue would only send the same thing again.
 *   server     read back from the account on sign-in: the server is the
 *              source, so sending it back would be a no-op at best.
 */
export type IdentityOrigin = "chosen" | "confirmed" | "server";

/**
 * Tell the server the name and handle, through the queue like any other write.
 *
 * One fixed mutation id, so three edits before the phone is online collapse
 * into one request carrying the latest answer rather than three that each
 * claim a handle the next one releases. Merged into whatever is already
 * waiting, so a name edit does not drop a handle change that has not gone
 * yet. The queue is keyed per calendar and
 * the profile belongs to no calendar, so the column holds the empty string:
 * nothing matches it, which is the point, and the column is NOT NULL so a
 * null would need a schema rebuild for one row.
 */
function queueProfilePut(
  db: ReturnType<typeof getDb>,
  changes: { displayName?: string; handle?: string; openInvites?: boolean },
): void {
  const waiting = db.getFirstSync<{ body: string }>(
    "SELECT body FROM mutation_queue WHERE mutation_id = ?",
    ["profile"],
  );
  const body = { ...(waiting ? (JSON.parse(waiting.body) as object) : {}), ...changes };
  db.runSync(
    `INSERT OR REPLACE INTO mutation_queue (mutation_id, calendar_id, method, path, body, queued_at)
     VALUES (?, '', 'PUT', '/v1/me/profile', ?, ?)`,
    ["profile", JSON.stringify(body), new Date().toISOString()],
  );
}

// --- who may invite me (§7.3, decision 56) -----------------------------------

/**
 * "Let anyone invite me". The account holds the answer; this is the phone's
 * copy of it, so the switch can be drawn without asking. Off unless it was
 * turned on.
 */
export const openInvites = (): boolean => getBoolPref("open_invites", false);

/** Turn it on or off here, and tell the account through the queue. */
export function setOpenInvites(value: boolean): void {
  const db = getDb();
  db.withTransactionSync(() => {
    db.runSync("INSERT OR REPLACE INTO meta (key, value) VALUES ('pref:open_invites', ?)", [
      value ? "1" : "0",
    ]);
    queueProfilePut(db, { openInvites: value });
  });
  notifyChanged();
}

/**
 * What the account says the setting is.
 *
 * Taken, unless a change made here is still waiting to be sent: that is this
 * person's newer answer, as for a name (setIdentity). Anything that is not
 * exactly true is off, which is what a server from before the setting says.
 */
export function adoptOpenInvites(value: unknown): void {
  const db = getDb();
  const waiting = db.getFirstSync<{ body: string }>(
    "SELECT body FROM mutation_queue WHERE mutation_id = ?",
    ["profile"],
  );
  if (waiting && (JSON.parse(waiting.body) as { openInvites?: boolean }).openInvites !== undefined) return;
  db.runSync("INSERT OR REPLACE INTO meta (key, value) VALUES ('pref:open_invites', ?)", [
    value === true ? "1" : "0",
  ]);
  notifyChanged();
}

/**
 * Name and handle, chosen once. Also stamps the name onto every membership
 * row this person already has (their own plans was created before they were
 * asked), so nothing anywhere still says "You".
 *
 * The account holds them too (§3.2), which is what makes a reinstall land in
 * the app without asking: `origin` says which way they are travelling.
 */
export function setIdentity(
  displayName: string,
  handle: string,
  origin: IdentityOrigin = "chosen",
): void {
  const db = getDb();
  let name = displayName.trim();
  let tag = normaliseHandle(handle);
  // The directory upsert is written out here rather than through updateProfile:
  // expo-sqlite's withTransactionSync is BEGIN/COMMIT, not a savepoint, so a
  // transaction inside a transaction commits the outer one early and the outer
  // COMMIT then fails with "no transaction is active". One level, always.
  db.withTransactionSync(() => {
    if (origin === "server") {
      // A write still waiting is this account's own newer answer (another
      // account's was dropped in adoptServerIdentity), so it outranks what
      // the server holds until it has been sent.
      const waiting = db.getFirstSync<{ body: string }>(
        "SELECT body FROM mutation_queue WHERE mutation_id = ?",
        ["profile"],
      );
      const unsent = waiting ? (JSON.parse(waiting.body) as { displayName?: string; handle?: string }) : {};
      name = unsent.displayName ?? name;
      tag = unsent.handle ?? tag;
      // The account says this handle is theirs, and the directory's UNIQUE on
      // handle would otherwise refuse it when an example-data person happens
      // to hold the same one locally. The server's answer wins over a fixture.
      db.runSync("DELETE FROM directory WHERE handle = ? AND user_id != ?", [tag, CURRENT_USER_ID]);
    }
    db.runSync(
      `INSERT INTO directory (user_id, handle, display_name, email)
       VALUES (?,?,?,NULL)
       ON CONFLICT (user_id) DO UPDATE SET handle = excluded.handle,
                                          display_name = excluded.display_name`,
      [CURRENT_USER_ID, tag, name],
    );
    db.runSync("UPDATE members SET display_name = ? WHERE user_id = ?", [name, CURRENT_USER_ID]);
    db.runSync("INSERT OR REPLACE INTO meta (key, value) VALUES ('identity_set', '1')");
    if (origin === "chosen") queueProfilePut(db, { displayName: name, handle: tag });
  });
  notifyChanged();
}

// The rule lives in @calder/core: the same handle has to survive being typed
// into a field, encoded into a QR code and read back off one, and three copies
// of the regular expression is how a code that scans on one phone resolves to
// somebody else on another. Re-exported so the screens keep importing it from
// the place they already do.
export { normaliseHandle, suggestHandle } from "@calder/core";

// --- example data (alpha) ---------------------------------------------------

export function examplesLoaded(): boolean {
  return fixturesWanted(getDb());
}

/** Pull in every example calendar, person and event. */
export function loadExampleData(): void {
  loadFixtures(getDb());
  notifyChanged();
}

/**
 * Wipe every calendar, event, person and answer, keeping who you are and how
 * the app looks. Your own plans is recreated empty, because it is the one
 * calendar that must always exist.
 */
export function clearAllData(): void {
  const db = getDb();
  db.withTransactionSync(() => {
    for (const table of [
      "availability", "rsvps", "slot_votes", "event_slots", "suggestions",
      "event_invites", "events", "members", "calendars", "notifications",
      "pending_invites", "friends", "sent_invites",
      "invite_links", "join_requests",
    ]) {
      db.runSync(`DELETE FROM ${table}`);
    }
    // Who you are is kept, so the write that tells the account is kept too.
    db.runSync("DELETE FROM mutation_queue WHERE mutation_id != ?", ["profile"]);
    // Everyone but me: my own directory row is my identity, not example data.
    db.runSync("DELETE FROM directory WHERE user_id != ?", [CURRENT_USER_ID]);
    // See clearFixtures in client.ts for why only the inward links go.
    db.runSync("DELETE FROM device_links WHERE direction = 'in'");
    db.runSync("INSERT OR REPLACE INTO meta (key, value) VALUES ('fixtures', '0')");
  });
  ensureOwnPlans(db);
  notifyChanged();
}

// --- the phone's own calendar (§5.7) -------------------------------------------
//
// Everything here is bookkeeping around a copy that lives somewhere this app
// does not control. The actual talking to iOS and Android is in
// src/lib/deviceCalendar.ts; what follows is only what has to survive a
// restart, plus the query that decides what is eligible to go out at all.

/** Every copy made in one direction, in the shape @calder/core plans against. */
export function listDeviceLinks(direction: SyncDirection): SyncLink[] {
  return getDb()
    .getAllSync<{
      event_id: string;
      device_event_id: string;
      device_calendar_id: string;
      hash: string | null;
    }>(
      `SELECT event_id, device_event_id, device_calendar_id, hash
         FROM device_links WHERE direction = ?`,
      [direction],
    )
    .map((r) => ({
      eventId: r.event_id,
      deviceEventId: r.device_event_id,
      deviceCalendarId: r.device_calendar_id,
      hash: r.hash,
    }));
}

/**
 * Write down what an export actually did.
 *
 * One transaction for the whole result, because these rows only have value as
 * a set: a half-written batch would leave copies on the phone with no link to
 * them, and the next run would make a second copy of every one. The write
 * happens AFTER the phone has been touched rather than before, so a link never
 * claims a copy exists that does not.
 *
 * Removals and vanishings are treated identically here even though they mean
 * different things above: one is a copy we deleted, the other a copy somebody
 * else deleted first. Either way it is gone, and remembering it is the only
 * mistake available.
 */
export function commitExport(
  result: {
    created: readonly { eventId: string; deviceEventId: string }[];
    updated: readonly { eventId: string; deviceEventId: string }[];
    removed: readonly string[];
    vanished: readonly string[];
  },
  deviceCalendarId: string,
  events: readonly ExportableEvent[],
): void {
  const db = getDb();
  const now = new Date().toISOString();
  const hashes = new Map(events.map((e) => [e.eventId, syncHash(e)]));

  db.withTransactionSync(() => {
    for (const made of [...result.created, ...result.updated]) {
      db.runSync(
        `INSERT OR REPLACE INTO device_links
           (event_id, device_event_id, device_calendar_id, direction, hash, linked_at)
         VALUES (?,?,?,'out',?,?)`,
        [
          made.eventId,
          made.deviceEventId,
          deviceCalendarId,
          hashes.get(made.eventId) ?? null,
          now,
        ],
      );
    }
    for (const gone of [...result.removed, ...result.vanished]) {
      db.runSync(
        "DELETE FROM device_links WHERE direction = 'out' AND device_event_id = ?",
        [gone],
      );
    }
    db.runSync("INSERT OR REPLACE INTO meta (key, value) VALUES ('sync:last', ?)", [now]);
  });

  notifyChanged();
}

/** Forget a copy, once it is gone from the phone (or was never really there). */
export function forgetDeviceLink(direction: SyncDirection, deviceEventId: string): void {
  getDb().runSync(
    "DELETE FROM device_links WHERE direction = ? AND device_event_id = ?",
    [direction, deviceEventId],
  );
  notifyChanged();
}

/**
 * The events here that came FROM the phone.
 *
 * An array rather than a Set because useQuery compares snapshots with
 * JSON.stringify and a Set serialises to `{}`; callers build the Set.
 */
export function importedEventIds(): string[] {
  return getDb()
    .getAllSync<{ event_id: string }>(
      "SELECT event_id FROM device_links WHERE direction = 'in'",
    )
    .map((r) => r.event_id);
}

/**
 * What could be copied out to the phone.
 *
 * Cancelled events are included rather than filtered here, because a cancelled
 * event with an existing copy has to produce a removal: dropping it from this
 * query would leave a dinner nobody is going to sitting on somebody's work
 * calendar with no way to reach it. planExport decides; this only supplies.
 */
export function exportableEvents(): ExportableEvent[] {
  return getDb()
    .getAllSync<{
      event_id: string;
      calendar_id: string;
      title: string;
      start_utc: string;
      end_utc: string | null;
      status: "active" | "cancelled";
      precision: "datetime" | "date" | "tbc";
      updated_at: string | null;
    }>(
      `SELECT e.event_id, e.calendar_id, e.title, e.start_utc, e.end_utc,
              e.status, e.precision, e.updated_at
         FROM events e
         JOIN members m ON m.calendar_id = e.calendar_id
        WHERE m.user_id = ? AND m.status = 'active'
        ORDER BY e.start_utc`,
      [CURRENT_USER_ID],
    )
    .map((r) => ({
      eventId: r.event_id,
      calendarId: r.calendar_id,
      title: r.title,
      startUtc: r.start_utc,
      endUtc: r.end_utc,
      status: r.status,
      precision: r.precision,
      updatedAt: r.updated_at,
    }));
}

/**
 * How many people are in each calendar, counting yourself.
 *
 * A plain object rather than a Map: useQuery compares snapshots with
 * JSON.stringify, and a Map serialises to `{}`, so every result would look
 * identical to the last one and the screen would never update.
 */
export function memberCounts(): Record<string, number> {
  const rows = getDb().getAllSync<{ calendar_id: string; n: number }>(
    `SELECT calendar_id, COUNT(*) AS n FROM members
      WHERE status = 'active' GROUP BY calendar_id`,
  );
  const out: Record<string, number> = {};
  for (const r of rows) out[r.calendar_id] = r.n;
  return out;
}

/** The name of the calendar each exportable event belongs to, for grouping. */
export function calendarNames(): Record<string, string> {
  const rows = getDb().getAllSync<{ calendar_id: string; name: string }>(
    "SELECT calendar_id, name FROM calendars",
  );
  const out: Record<string, string> = {};
  for (const r of rows) out[r.calendar_id] = isOneOffCalendarId(r.calendar_id) ? "One-off events" : r.name;
  return out;
}

export function getSyncPrefs(): SyncPrefs {
  const row = getDb().getFirstSync<{ value: string }>(
    "SELECT value FROM meta WHERE key = 'sync:prefs'",
  );
  if (!row) return DEFAULT_SYNC_PREFS;
  try {
    // Spread over the defaults rather than trusting the stored object whole: a
    // preference added in a later version must not come back undefined on a
    // phone that saved this row before it existed.
    return { ...DEFAULT_SYNC_PREFS, ...(JSON.parse(row.value) as Partial<SyncPrefs>) };
  } catch {
    return DEFAULT_SYNC_PREFS;
  }
}

export function setSyncPrefs(prefs: SyncPrefs): void {
  getDb().runSync(
    "INSERT OR REPLACE INTO meta (key, value) VALUES ('sync:prefs', ?)",
    [JSON.stringify(prefs)],
  );
  notifyChanged();
}

/** When a sync last actually ran, for the line under the button. */
export function lastSyncAt(): string | null {
  return (
    getDb().getFirstSync<{ value: string }>(
      "SELECT value FROM meta WHERE key = 'sync:last'",
    )?.value ?? null
  );
}

export function markSyncRun(): void {
  getDb().runSync(
    "INSERT OR REPLACE INTO meta (key, value) VALUES ('sync:last', ?)",
    [new Date().toISOString()],
  );
}

export interface ImportedEvent {
  readonly deviceEventId: string;
  readonly deviceCalendarId: string;
  readonly title: string;
  readonly startUtc: string;
  readonly endUtc: string | null;
  readonly localWall: string;
  readonly tz: string;
  readonly allDay: boolean;
}

/**
 * Bring events in from the phone, as one transaction.
 *
 * One transaction for the whole batch, not one per event, and the links are
 * written beside the events they describe: a crash halfway through a hundred
 * imports must not leave events with no link, because the next run would then
 * import every one of them again.
 *
 * Imported events are marked 'synced' rather than 'pending'. They did not
 * originate here and there is nothing to push: queueing them would send
 * somebody's private work meetings to the server the day sync is switched on,
 * which is the opposite of what importing them was for.
 */
export function importDeviceEvents(
  calendarId: string,
  events: readonly ImportedEvent[],
): number {
  if (events.length === 0) return 0;
  const db = getDb();
  const now = new Date().toISOString();
  let written = 0;

  db.withTransactionSync(() => {
    for (const e of events) {
      const eventId = newEventId();
      db.runSync(
        `INSERT INTO events (event_id, calendar_id, title, description, start_utc, end_utc,
           tz, local_wall, precision, location_name, location_address, tickets_required,
           ticket_url, allow_suggestions, status, created_by, created_at, version, rrule,
           image_key, sync_state)
         VALUES (?,?,?,NULL,?,?,?,?,?,NULL,NULL,0,NULL,1,'active',?,?,1,NULL,NULL,'synced')`,
        [
          eventId,
          calendarId,
          e.title.trim() || "Busy",
          e.startUtc,
          e.endUtc,
          e.tz,
          e.localWall,
          e.allDay ? "date" : "datetime",
          CURRENT_USER_ID,
          now,
        ],
      );
      db.runSync(
        `INSERT OR REPLACE INTO device_links
           (event_id, device_event_id, device_calendar_id, direction, linked_at)
         VALUES (?,?,?,'in',?)`,
        [eventId, e.deviceEventId, e.deviceCalendarId, now],
      );
      written += 1;
    }
    db.runSync("INSERT OR REPLACE INTO meta (key, value) VALUES ('sync:last', ?)", [now]);
  });

  notifyChanged();
  return written;
}
