import type {
  AnyItem,
  CalendarItem,
  Change,
  EventItem,
  JoinRequestItem,
  MembershipItem,
  RsvpItem,
} from "@calder/core";
import { ACTIVITY_KEEP_DAYS, activityForEvent, isDeviceOnlyCover } from "@calder/core";
import type * as SQLite from "expo-sqlite";

/**
 * Writing what the server says into the mirror.
 *
 * One function per item type, each an upsert keyed the way the table is keyed,
 * because the change feed delivers puts and deletes and nothing else (§5.1): a
 * client that missed an insert must still be able to apply the update that
 * follows it, so every put is "make the row look like this" rather than
 * "change these fields".
 *
 * The item shapes come from @calder/core, the same file the API reads them
 * from. The columns here are the only place the two vocabularies meet.
 */

const flag = (b: boolean | undefined): number => (b ? 1 : 0);

export function applyCalendar(db: SQLite.SQLiteDatabase, item: CalendarItem): void {
  // A path into some phone's storage is not a cover this phone can show. The
  // server no longer keeps them, but the ones it was sent before it learned
  // not to are still there, and one of those must not replace a cover here.
  // typeof, not a comparison with undefined: removing a cover stores null, and
  // the type saying "string or absent" does not stop the table holding it.
  const cover =
    typeof item.coverImageUrl === "string" && !isDeviceOnlyCover(item.coverImageUrl)
      ? item.coverImageUrl
      : null;

  // A cover picked on this phone and not yet uploaded is a local path, and it
  // is the newer answer: the server cannot know about it until the upload has
  // happened, so nothing the server says about the cover replaces it. Once it
  // is uploaded the row holds a reference like everybody else's, and from
  // then on the server's word is taken, including "there is no cover".
  const local = db.getFirstSync<{ cover_image: string | null }>(
    "SELECT cover_image FROM calendars WHERE calendar_id = ?",
    [item.calendarId],
  )?.cover_image;
  const awaitingUpload = typeof local === "string" && isDeviceOnlyCover(local);

  db.runSync(
    `INSERT INTO calendars (calendar_id, name, description, mode, start_date, end_date,
       default_tz, collect_availability, travel_mode, cover_image, require_approval,
       allow_member_invites, allow_member_events, status, created_by, created_at, version,
       is_private)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT (calendar_id) DO UPDATE SET
       -- Only when the server says. A calendar made before it kept the flag
       -- arrives without one, and this phone's own answer stands.
       ${item.isPrivate === undefined ? "" : "is_private = excluded.is_private,"}
       name = excluded.name,
       description = excluded.description,
       mode = excluded.mode,
       start_date = excluded.start_date,
       end_date = excluded.end_date,
       default_tz = excluded.default_tz,
       collect_availability = excluded.collect_availability,
       travel_mode = excluded.travel_mode,
       ${awaitingUpload ? "" : "cover_image = excluded.cover_image,"}
       require_approval = excluded.require_approval,
       allow_member_invites = excluded.allow_member_invites,
       allow_member_events = excluded.allow_member_events,
       status = excluded.status,
       created_by = excluded.created_by,
       created_at = excluded.created_at,
       version = excluded.version
     -- Never backwards. The feed delivers this phone's own edits back to it a
     -- moment late, so the pull that follows a second edit carries the first
     -- one's copy, and taking it undid the second on screen until the next
     -- sync. The phone never raises a calendar's version itself, so a lower
     -- one is always an older copy.
     WHERE excluded.version >= calendars.version`,
    [
      item.calendarId,
      item.name,
      item.description ?? null,
      item.mode,
      item.startDate ?? null,
      item.endDate ?? null,
      item.defaultTz,
      flag(item.collectAvailability),
      item.travelMode ?? "plane",
      cover,
      flag(item.requireApproval),
      flag(item.allowMemberInvites),
      flag(item.allowMemberEvents),
      item.status,
      item.createdBy,
      item.createdAt,
      item.version ?? 1,
      flag(item.isPrivate),
    ],
  );
}

export function applyMembership(db: SQLite.SQLiteDatabase, item: MembershipItem): void {
  db.runSync(
    `INSERT INTO members (calendar_id, user_id, role, status, display_name, joined_at)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT (calendar_id, user_id) DO UPDATE SET
       role = excluded.role,
       status = excluded.status,
       -- An empty name is the server saying the provider never sent one. The
       -- name chosen on this phone is better than that, so it stays.
       display_name = COALESCE(NULLIF(excluded.display_name, ''), members.display_name),
       joined_at = excluded.joined_at`,
    [item.calendarId, item.userId, item.role, item.status, item.displayName ?? "", item.joinedAt],
  );
}

/**
 * `force` is for the server's answer to THIS phone's own write. The guard at
 * the bottom protects a pending local edit from an older put arriving through
 * the feed; an acknowledgement is not older, it is the outcome, and two local
 * edits collapsed into one send would otherwise leave the row pending for
 * ever with a version the server never issued.
 */
export function applyEvent(db: SQLite.SQLiteDatabase, item: EventItem, force = false): void {
  // The photo, by the cover's two rules (applyCalendar). What the server holds
  // is a reference or a bundled picture's key; anything else is not a picture
  // this phone can show.
  const photo =
    typeof item.imageKey === "string" && !isDeviceOnlyCover(item.imageKey) ? item.imageKey : null;
  // And a photo picked on this phone and not yet uploaded is a local path,
  // which is the newer answer: the server cannot know about it until the
  // upload has happened. It is kept whatever the server says, forced or not,
  // because the reply to this phone's own create is exactly such a put, with
  // no photo in it. Once uploaded the row holds a reference and the server's
  // word is taken, including "there is no photo".
  const local = db.getFirstSync<{ image_key: string | null }>(
    "SELECT image_key FROM events WHERE event_id = ?",
    [item.eventId],
  )?.image_key;
  const awaitingUpload = typeof local === "string" && isDeviceOnlyCover(local);

  db.runSync(
    `INSERT INTO events (event_id, calendar_id, title, description, start_utc, end_utc,
       tz, local_wall, precision, location_name, location_address, tickets_required,
       ticket_url, allow_suggestions, status, created_by, created_at, version,
       updated_by, updated_at, rrule, image_key, sync_state, base_version)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'synced',?)
     ON CONFLICT (event_id) DO UPDATE SET
       calendar_id = excluded.calendar_id,
       title = excluded.title,
       description = excluded.description,
       start_utc = excluded.start_utc,
       end_utc = excluded.end_utc,
       tz = excluded.tz,
       local_wall = excluded.local_wall,
       precision = excluded.precision,
       location_name = excluded.location_name,
       location_address = excluded.location_address,
       tickets_required = excluded.tickets_required,
       ticket_url = excluded.ticket_url,
       allow_suggestions = excluded.allow_suggestions,
       status = excluded.status,
       created_by = excluded.created_by,
       created_at = excluded.created_at,
       version = excluded.version,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at,
       rrule = excluded.rrule,
       ${awaitingUpload ? "" : "image_key = excluded.image_key,"}
       sync_state = 'synced',
       base_version = excluded.base_version
     -- A put the feed delivers can be OLDER than an edit still waiting in the
     -- queue: the server has not seen the edit yet, so its view is behind this
     -- phone's. Overwriting would make the edit vanish until the queue drains
     -- and the next pull brings it back. Settled rows take the server's word;
     -- pending ones take it only when it has caught up.
     WHERE ? = 1 OR events.sync_state = 'synced' OR excluded.version >= events.version`,
    [
      item.eventId,
      item.calendarId,
      item.title,
      item.description ?? null,
      item.time.startUtc,
      item.time.endUtc ?? null,
      item.time.tz,
      item.time.localWall,
      item.time.precision,
      item.location?.name ?? null,
      item.location?.address ?? null,
      flag(item.ticketsRequired),
      item.ticketUrl ?? null,
      flag(item.allowSuggestions !== false),
      item.status,
      item.createdBy,
      item.createdAt,
      item.version,
      // Attribution only once somebody has changed it: the author's own first
      // write is not "edited by the author" (§8.1).
      item.version > 1 ? item.lastUpdatedBy : null,
      item.version > 1 ? item.lastUpdatedAt : null,
      item.rrule ?? null,
      photo,
      item.version,
      force ? 1 : 0,
    ],
  );
}

export function applyRsvp(db: SQLite.SQLiteDatabase, item: RsvpItem): void {
  db.runSync(
    `INSERT INTO rsvps (event_id, occurrence, user_id, calendar_id, status, responded_at,
       ticket_status, tickets_for, spare_tickets, effective_from, sync_state)
     VALUES (?,?,?,?,?,?,?,?,?,?,'synced')
     ON CONFLICT (event_id, occurrence, user_id) DO UPDATE SET
       calendar_id = excluded.calendar_id,
       status = excluded.status,
       responded_at = excluded.responded_at,
       ticket_status = excluded.ticket_status,
       tickets_for = excluded.tickets_for,
       spare_tickets = excluded.spare_tickets,
       effective_from = excluded.effective_from,
       sync_state = 'synced'`,
    [
      item.eventId,
      item.occurrence,
      item.userId,
      item.calendarId,
      item.status,
      item.respondedAt,
      item.ticketStatus ?? null,
      // Absent on an answer written by a server that has not heard of them,
      // and on everybody who holds nothing extra, which is nearly everybody.
      item.ticketsFor && item.ticketsFor.length > 0 ? JSON.stringify(item.ticketsFor) : null,
      item.spareTickets ?? 0,
      item.effectiveFrom ?? null,
    ],
  );
}

/**
 * Somebody waiting to be let in (§7.1). Every member's phone is sent these,
 * since the feed is the calendar's whole partition; only an owner is shown
 * them, and only an owner's answer is accepted by the server.
 */
export function applyJoinRequest(db: SQLite.SQLiteDatabase, item: JoinRequestItem): void {
  db.runSync(
    `INSERT INTO join_requests (calendar_id, user_id, display_name, requested_at, via_token, previously_removed)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT (calendar_id, user_id) DO UPDATE SET
       display_name = excluded.display_name,
       requested_at = excluded.requested_at,
       via_token = excluded.via_token,
       previously_removed = excluded.previously_removed`,
    [
      item.calendarId,
      item.userId,
      item.displayName ?? "",
      item.requestedAt,
      item.viaInviteToken ?? null,
      flag(item.previouslyRemoved),
    ],
  );
}

/**
 * One item of any kind. The ones with no row here yet (suggestions,
 * availability) are skipped rather than failed: the feed carries
 * everything in the partition, and a client should not break because the
 * server learned a new word before it did.
 */
export function applyItem(db: SQLite.SQLiteDatabase, item: AnyItem, force = false): boolean {
  switch (item.entityType) {
    case "calendar":
      applyCalendar(db, item);
      return true;
    case "membership":
      applyMembership(db, item);
      return true;
    case "event":
      applyEvent(db, item, force);
      return true;
    case "rsvp":
      applyRsvp(db, item);
      return true;
    case "joinRequest":
      applyJoinRequest(db, item);
      return true;
    default:
      return false;
  }
}

/**
 * A delete, from the sort key alone. The tombstone carries no body (§5.1), so
 * the key is the whole message, and keys.ts is where its shape is decided.
 */
export function applyDelete(db: SQLite.SQLiteDatabase, calendarId: string, targetId: string): boolean {
  const [kind, ...rest] = targetId.split("#");
  switch (kind) {
    case "EVENT":
      db.runSync("DELETE FROM events WHERE event_id = ?", [rest[0] ?? ""]);
      return true;
    case "RSVP": {
      // RSVP#{eventId}#{occurrence}#{userId}. An occurrence is an instant or
      // "-", neither of which contains "#", so the split is safe.
      const [eventId, occurrence, userId] = rest;
      db.runSync(
        "DELETE FROM rsvps WHERE event_id = ? AND occurrence = ? AND user_id = ?",
        [eventId ?? "", occurrence ?? "", userId ?? ""],
      );
      return true;
    }
    case "MEMBER":
      db.runSync("DELETE FROM members WHERE calendar_id = ? AND user_id = ?", [calendarId, rest[0] ?? ""]);
      return true;
    case "JOINREQ":
      // Answered, either way. Let in, they arrive as a member in the same feed.
      db.runSync("DELETE FROM join_requests WHERE calendar_id = ? AND user_id = ?", [
        calendarId,
        rest[0] ?? "",
      ]);
      return true;
    case "META":
      // The thirty days are up (§8.5). Locally the calendar was already
      // deleted by the status change that preceded this; make sure.
      db.runSync("UPDATE calendars SET status = 'deleted' WHERE calendar_id = ?", [calendarId]);
      return true;
    default:
      return false;
  }
}

/**
 * What the phone needs to know to turn a page of the feed into Activity
 * (decision 62). Left out, a page is applied and nothing is said about it.
 */
export interface News {
  /** Whose phone this is. */
  readonly me: string;
  readonly now: string;
  /** The calendar is still arriving here for the first time. */
  readonly history: boolean;
  /** The calendar is drawn among my own plans. */
  readonly ownPlans: boolean;
  /**
   * Events first heard of during this sync, kept by the caller for the whole
   * of it. Somebody who was away while an event was added and then moved
   * never knew the old time, so "added" is all there is to tell them.
   */
  readonly fresh: Set<string>;
}

type HeldEvent = {
  status: "active" | "cancelled";
  start_utc: string;
  end_utc: string | null;
  local_wall: string;
  precision: string;
  location_name: string | null;
  version: number;
};

const heldEvent = (db: SQLite.SQLiteDatabase, eventId: string): HeldEvent | null =>
  db.getFirstSync<HeldEvent>(
    `SELECT status, start_utc, end_utc, local_wall, precision, location_name, version
       FROM events WHERE event_id = ?`,
    [eventId],
  );

/**
 * The Activity item, if any, for an event the feed has just delivered.
 *
 * `before` is the row as it stood until this change was applied, which is why
 * it is read by the caller first. What counts as news is core's to say
 * (activityForEvent); this finds what it asks about and writes the row.
 *
 * The row's id is the change's own place in the feed, so a page that is
 * applied twice cannot say a thing twice.
 */
function noteEvent(
  db: SQLite.SQLiteDatabase,
  change: Change,
  item: EventItem,
  before: HeldEvent | null,
  news: News,
): void {
  // An older copy than the one held: the feed catching up with an edit made
  // on this phone. It describes the past, so it is not compared with anything.
  if (before !== null && item.version <= before.version) return;

  const answers = db.getAllSync<{ status: "going" | "maybe" | "not_going" }>(
    "SELECT status FROM rsvps WHERE event_id = ? AND user_id = ?",
    [item.eventId, news.me],
  );
  // An event that repeats has an answer for each time it happens. Only "no"
  // to every one of them is somebody who is not coming.
  const myAnswer =
    answers.length === 0
      ? null
      : (answers.find((a) => a.status !== "not_going")?.status ?? "not_going");

  const kind = activityForEvent({
    me: news.me,
    actorId: change.actorId,
    serverTs: change.serverTs,
    now: news.now,
    history: news.history,
    ownPlans: news.ownPlans,
    before:
      before === null
        ? null
        : {
            status: before.status,
            startUtc: before.start_utc,
            endUtc: before.end_utc,
            localWall: before.local_wall,
            precision: before.precision,
            locationName: before.location_name,
          },
    after: {
      status: item.status,
      startUtc: item.time.startUtc,
      endUtc: item.time.endUtc ?? null,
      localWall: item.time.localWall,
      precision: item.time.precision,
      locationName: item.location?.name ?? null,
    },
    myAnswer,
  });
  if (kind === null) return;

  const unread = (was: string): void => {
    db.runSync(
      `DELETE FROM notifications
        WHERE kind = ? AND event_id = ? AND read_at IS NULL AND notification_id LIKE 'chg:%'`,
      [was, item.eventId],
    );
  };

  if (kind === "event_added") news.fresh.add(item.eventId);
  if (kind === "event_changed") {
    if (news.fresh.has(item.eventId)) return;
    // Moved twice before anybody looked is one thing to know, the latest, not
    // two lines saying the same about the same event.
    unread("event_changed");
  }
  if (kind === "event_cancelled") {
    // Where it had moved to no longer matters. And an event that came and
    // went while this phone was away was never on it to be missed.
    unread("event_changed");
    if (news.fresh.has(item.eventId)) {
      unread("event_added");
      return;
    }
  }

  const calendar = db.getFirstSync<{ name: string }>(
    "SELECT name FROM calendars WHERE calendar_id = ?",
    [item.calendarId],
  );
  const actor = db.getFirstSync<{ display_name: string }>(
    "SELECT display_name FROM members WHERE calendar_id = ? AND user_id = ?",
    [item.calendarId, change.actorId],
  );

  db.runSync(
    `INSERT OR IGNORE INTO notifications (notification_id, kind, created_at, read_at,
       calendar_id, calendar_name, event_id, event_title, actor_id, actor_name)
     VALUES (?,?,?,NULL,?,?,?,?,?,?)`,
    [
      `chg:${item.calendarId}:${change.seq}`,
      kind,
      change.serverTs,
      item.calendarId,
      calendar?.name ?? null,
      item.eventId,
      item.title,
      change.actorId,
      // Empty is a member whose name the server was never given. Null lets
      // the screen say "Someone" rather than nothing at all.
      actor?.display_name || null,
    ],
  );
}

/**
 * Activity made from the feed is kept as long as it could have been made
 * (ACTIVITY_KEEP_DAYS). Only those rows: the id says which they are.
 */
export function pruneActivity(db: SQLite.SQLiteDatabase, now: string): void {
  const before = new Date(Date.parse(now) - ACTIVITY_KEEP_DAYS * 24 * 60 * 60 * 1000);
  db.runSync(
    "DELETE FROM notifications WHERE notification_id LIKE 'chg:%' AND created_at < ?",
    [before.toISOString()],
  );
}

/**
 * One page of the feed, in order, in one transaction.
 *
 * Returns how many changes were applied. A row that cannot be written, an
 * answer to an event this phone does not have, say, is skipped rather than
 * allowed to stop the page: the feed is replayable, but a page that fails
 * halfway and is retried whole re-applies what already landed, and a page
 * that is never completed stops this calendar syncing for good.
 */
export function applyChanges(
  db: SQLite.SQLiteDatabase,
  calendarId: string,
  changes: readonly Change[],
  news?: News,
): number {
  let applied = 0;
  db.withTransactionSync(() => {
    for (const change of changes) {
      try {
        if (change.op === "delete") {
          if (applyDelete(db, calendarId, change.targetId)) applied += 1;
        } else if (change.item !== undefined) {
          const { item } = change;
          const telling = news !== undefined && item.entityType === "event";
          const before = telling ? heldEvent(db, item.eventId) : null;
          if (applyItem(db, item)) applied += 1;
          if (telling) noteEvent(db, change, item, before, news);
        }
      } catch (cause) {
        if (__DEV__) console.warn(`[sync] could not apply ${change.op} ${change.targetId}`, cause);
      }
    }
  });
  return applied;
}
