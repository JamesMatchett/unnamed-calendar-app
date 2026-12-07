import type {
  CalendarItem,
  ChangesResponse,
  EventItem,
  MembershipItem,
  RsvpItem,
  SnapshotRequired,
} from "@calder/core";

import { Alert } from "react-native";

import { KEPT_INVITES_MAX, isDeviceOnlyCover, isOneOffCalendarId, looksLikePictureRef } from "@calder/core";

import { call, profile, type ApiFailure, type Method } from "@/lib/api";
import { idToken, uidFromToken } from "@/lib/auth";
import { pickedFile, uploadCover, uploadEventPhoto } from "@/lib/pictures";

import { applyCalendar, applyChanges, applyItem, applyMembership, pruneActivity } from "./apply";
import { getDb, notifyChanged } from "./client";
import {
  type ServerFriends,
  type WaitingCalendarInvite,
  type WaitingInvite,
  adoptAsked,
  adoptOpenInvites,
  adoptInvited,
  forgetAsked,
  forgetFriendAsk,
  knownIdentity,
  queuePhoneOnlyRequests,
  replaceFriends,
  replaceCalendarInvites,
  replaceWaitingInvites,
  setEventPhotoRef,
  setOpenInvites,
  setIdentity,
  updateCalendar,
  updateProfile,
  withdrawIfTakenBack,
} from "./repo";
import { adoptOwnPlansId } from "./seed";

/**
 * Sync (§5.2, §5.3): push whatever is queued, then pull what has changed.
 *
 * Two halves, in that order, because the pull is how this phone learns the
 * outcome of its own writes: a queued create goes up, the server logs it, and
 * the next page of the feed brings it back marked settled. Pulling first would
 * fetch a feed that does not yet contain what is about to be sent.
 *
 * Everything here reads and writes SQLite synchronously between network calls,
 * and the screens read SQLite, so there is no state to reconcile: when a page
 * lands, the next render shows it (§5.6).
 */
export interface SyncResult {
  /** Changes applied from the server. */
  applied: number;
  /** Local writes acknowledged by the server this time. */
  pushed: number;
  /** Local writes still waiting. */
  pending: number;
  /** When this attempt finished. */
  at: string;
  /** False when there is no session, or the one there is has been refused. */
  signedIn: boolean;
  /** What stopped the attempt, if anything did. Null when it ran to the end. */
  failed: string | null;
}

export interface SyncStatus {
  /** Null before the first attempt, so a fresh install does not nag. */
  readonly signedIn: boolean | null;
  readonly lastAt: string | null;
  readonly lastError: string | null;
  /** Attempts that have failed since the last one that did not. */
  readonly failures: number;
  /** When the first of those failed, in milliseconds. Null while all is well. */
  readonly failingSince: number | null;
}

/** How many pages of the feed one attempt will take for one calendar. */
const MAX_PAGES = 20;
const PAGE = 500;

let inFlight: Promise<SyncResult> | null = null;
let syncing = false;
let status: SyncStatus = {
  signedIn: null,
  lastAt: null,
  lastError: null,
  failures: 0,
  failingSince: null,
};
const listeners = new Set<() => void>();

export const isSyncing = (): boolean => syncing;
export const getSyncStatus = (): SyncStatus => status;

export function subscribeSyncState(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function emit(): void {
  for (const fn of listeners) fn();
}

function setSyncing(next: boolean): void {
  if (syncing === next) return;
  syncing = next;
  emit();
}

/**
 * Record how an attempt ended. The run of failures is counted here, in one
 * place, because the banner and the retry both read it (§5.6): the banner to
 * stay quiet until the trouble has lasted, the retry to space itself out.
 */
function setStatus(next: Pick<SyncStatus, "signedIn" | "lastAt" | "lastError">): void {
  const failing = next.lastError !== null;
  status = {
    ...next,
    failures: failing ? status.failures + 1 : 0,
    failingSince: failing ? (status.failingSince ?? Date.now()) : null,
  };
  emit();
}

export function syncNow(): Promise<SyncResult> {
  // Two attempts at once would double the work and interleave their watermark
  // updates, so callers share one. The second caller gets the first's result,
  // which is what it would have found anyway.
  inFlight ??= run().finally(() => {
    inFlight = null;
    setSyncing(false);
  });
  setSyncing(true);
  return inFlight;
}

const describe = (error: ApiFailure): string =>
  error.kind === "status" ? `${error.status}: ${error.detail}` : `${error.kind}: ${error.detail}`;

async function run(): Promise<SyncResult> {
  const db = getDb();
  const pendingNow = (): number =>
    db.getFirstSync<{ n: number }>("SELECT COUNT(*) AS n FROM mutation_queue")?.n ?? 0;

  const held = await idToken();

  if (held.token === null) {
    // No session, or one that has aged out and could not be renewed. Local
    // data stays readable and the queue stays queued (§5.6); nothing is sent
    // and nothing is dropped. Only a session that is really gone counts as
    // signed out: a renewal that did not get through leaves the answer as it
    // was, and is tried again like any other request that failed.
    const signedOut = held.why === "signed_out";
    const result: SyncResult = {
      applied: 0,
      pushed: 0,
      pending: pendingNow(),
      at: new Date().toISOString(),
      signedIn: !signedOut,
      failed: signedOut ? "not signed in" : "the session could not be renewed",
    };
    setStatus({
      signedIn: signedOut ? false : status.signedIn,
      lastAt: status.lastAt,
      lastError: result.failed,
    });
    return result;
  }
  const { token } = held;

  // Here as well as at sign-in, because a sync can come first: iOS keeps the
  // Keychain when an app is deleted, so a reinstall opens with a session and a
  // new database, and this runs before anybody is asked to sign in. Sending
  // the own-plans create under the id it was minted with is exactly the
  // duplicate the derived id exists to prevent.
  const uid = uidFromToken(token);
  if (uid !== null) adoptOwnPlansId(db, uid);

  // Before the push that sends them, and once only (decision 55).
  queuePhoneOnlyRequests();

  let pushed = await push(db, token);
  if (pushed.refused !== null) await handleRefused(db, token, pushed.refused);
  const pulled = pushed.stopped === "unauthenticated" ? { applied: 0, failed: null } : await pull(db, token);
  if (pushed.stopped !== "unauthenticated") {
    await pullInvites(token);
    await pullFriends(token);
  }

  // Pictures picked on this phone go up last, covers and then event photos,
  // and then the queue is drained once more to send the edits that set them.
  // After the push, because a calendar or an event has to exist on the server
  // before anything can be uploaded to it. After the pull, because the edit
  // carries the version this phone believes the calendar or the event is at,
  // and an edit made from a version the pull was about to replace is refused:
  // the picture would go up and never be set. Not at all if either half
  // stopped, since an upload would only fail the same way.
  if (
    pushed.stopped === null &&
    pulled.failed === null &&
    (await uploadCovers(db, token)) + (await uploadEventPhotos(db, token)) > 0
  ) {
    const again = await push(db, token);
    pushed = {
      count: pushed.count + again.count,
      failed: pushed.failed ?? again.failed,
      stopped: again.stopped,
      refused: null,
    };
  }

  const failed = pushed.failed ?? pulled.failed;
  const at = new Date().toISOString();
  db.runSync("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_sync_at', ?)", [at]);

  // Re-read is what a pull ends with, whether or not anything changed: the
  // pending count moved even when no page did.
  notifyChanged();
  setStatus({
    signedIn: pushed.stopped !== "unauthenticated",
    lastAt: at,
    lastError: failed,
  });

  return {
    applied: pulled.applied,
    pushed: pushed.count,
    pending: pendingNow(),
    at,
    signedIn: pushed.stopped !== "unauthenticated",
    failed,
  };
}

// --- covers ----------------------------------------------------------------

/**
 * Upload every cover that is still a file on this phone. Returns how many went.
 *
 * There is no list of uploads waiting. A calendar whose cover is a local path
 * IS one waiting: the path is swapped for a reference the moment the upload
 * succeeds, so whatever still holds a path has not been sent. That survives
 * the app being killed halfway with nothing to reconcile.
 *
 * Calendars whose create is still queued are left for next time, since the
 * server will not sign an upload for a calendar it has not heard of.
 */
async function uploadCovers(db: ReturnType<typeof getDb>, token: string): Promise<number> {
  const rows = db
    .getAllSync<{ calendar_id: string; cover_image: string }>(
      `SELECT c.calendar_id, c.cover_image FROM calendars c
        WHERE c.status = 'active' AND c.cover_image IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM mutation_queue q WHERE q.mutation_id = 'create:' || c.calendar_id
          )`,
    )
    .filter((row) => isDeviceOnlyCover(row.cover_image));

  // Only if the row still holds the path this was started with: the person
  // may have picked another picture, or removed it, while this one was going.
  // Then the calendar is asked for again, because clearing the path leaves
  // this phone showing no cover while everybody else still sees the one the
  // server holds, and the feed will not mention a cover that has not changed.
  const forget = async (row: { calendar_id: string; cover_image: string }): Promise<void> => {
    const cleared = db.runSync(
      "UPDATE calendars SET cover_image = NULL WHERE calendar_id = ? AND cover_image = ?",
      [row.calendar_id, row.cover_image],
    );
    if (cleared.changes === 0) return;
    const whole = await call<Snapshot>({ method: "GET", path: `/v1/calendars/${row.calendar_id}`, token });
    if (whole.ok) applyCalendar(db, whole.value.calendar);
  };

  let sent = 0;
  for (const row of rows) {
    const file = pickedFile(row.cover_image);
    if (file === null) {
      // The picture is gone from this phone, so there is nothing to send and
      // nothing to show. Cleared, so the server's cover is taken again.
      await forget(row);
      continue;
    }

    const outcome = await uploadCover(row.calendar_id, file, token);
    if (outcome.kind === "later") break;
    if (outcome.kind === "refused") {
      // Not an owner, or not a picture the server will take. Asking again
      // would be the same answer on every sync for ever.
      if (__DEV__) console.warn(`[sync] cover refused for ${row.calendar_id}: ${outcome.detail}`);
      await forget(row);
      continue;
    }

    const still = db.getFirstSync<{ cover_image: string | null }>(
      "SELECT cover_image FROM calendars WHERE calendar_id = ?",
      [row.calendar_id],
    );
    if (still?.cover_image !== row.cover_image) continue;
    // The ordinary settings write: the row takes the reference and the edit
    // that tells the server is queued behind it.
    updateCalendar(row.calendar_id, { coverImage: outcome.ref });
    sent += 1;
  }
  return sent;
}

/**
 * Upload every event photo that is still a file on this phone. Returns how
 * many went.
 *
 * uploadCovers again, for events: a row holding a path IS an upload waiting,
 * and the path is swapped for the reference when the file has gone.
 *
 * Only events the server has confirmed (base_version, which a pull or the
 * reply to this phone's own write sets). That leaves an event whose create is
 * still queued for next time, and it leaves the example calendars alone for
 * good: the server has never heard of them, and a photo picked for an example
 * event would be asked about on every sync to be told so.
 */
async function uploadEventPhotos(db: ReturnType<typeof getDb>, token: string): Promise<number> {
  const rows = db
    .getAllSync<{ event_id: string; calendar_id: string; image_key: string }>(
      `SELECT event_id, calendar_id, image_key FROM events
        WHERE image_key IS NOT NULL AND base_version > 0`,
    )
    .filter((row) => isDeviceOnlyCover(row.image_key));

  // Only if the row still holds the path this was started with, as for a
  // cover. Then the server is asked what the event shows, because clearing
  // the path leaves this phone showing no photo while everybody else still
  // sees the one the server holds, and the feed will not mention a photo that
  // has not changed.
  const forget = async (row: (typeof rows)[number]): Promise<void> => {
    const cleared = db.runSync(
      "UPDATE events SET image_key = NULL WHERE event_id = ? AND image_key = ?",
      [row.event_id, row.image_key],
    );
    if (cleared.changes > 0) await takeServersPhoto(db, token, row.calendar_id, row.event_id, null);
  };

  let sent = 0;
  for (const row of rows) {
    const file = pickedFile(row.image_key);
    if (file === null) {
      // The picture is gone from this phone: nothing to send, nothing to show.
      await forget(row);
      continue;
    }

    const outcome = await uploadEventPhoto(row.calendar_id, row.event_id, file, token);
    if (outcome.kind === "later") break;
    if (outcome.kind === "refused") {
      if (__DEV__) console.warn(`[sync] photo refused for ${row.event_id}: ${outcome.detail}`);
      // A 404 is the server not knowing the event, or not having this route
      // yet. Neither says anything about the picture, and the pull that has
      // just run would have removed an event that is really gone, so the
      // photo stays on this phone and is offered again on the next sync.
      // Anything else (not allowed, not a picture) is the same answer for
      // ever, and the photo nobody else will ever see is let go.
      if (outcome.status !== 404) await forget(row);
      continue;
    }

    // The row takes the reference and the edit that tells the server is
    // queued behind it; not, if another photo was picked in the meantime.
    if (setEventPhotoRef(row.event_id, row.image_key, outcome.ref)) sent += 1;
  }
  return sent;
}

/**
 * Make an event's row say what the server says its photo is.
 *
 * For when this phone's idea of the photo cannot be trusted and nothing in
 * the feed is coming to correct it. `held` is what the row is expected to
 * hold; a row that has moved on since (another photo picked) is left alone.
 * Nothing changes when the server cannot be reached.
 *
 * The link in the answer is not used. The reference is the point, and the
 * picture is fetched when a screen draws it.
 */
async function takeServersPhoto(
  db: ReturnType<typeof getDb>,
  token: string,
  calendarId: string,
  eventId: string,
  held: string | null,
): Promise<void> {
  const shown = await call<{ ref: string }>({
    method: "GET",
    path: `/v1/calendars/${calendarId}/events/${eventId}/photo`,
    token,
  });
  const theirs = shown.ok
    ? shown.value.ref
    : shown.error.kind === "status" && shown.error.status === 404
      ? null
      : undefined;
  if (theirs === undefined) return;
  // IS, not =, so that a row expected to hold nothing matches one that does.
  db.runSync("UPDATE events SET image_key = ? WHERE event_id = ? AND image_key IS ?", [
    theirs,
    eventId,
    held,
  ]);
}

// --- push ------------------------------------------------------------------

interface QueuedRow {
  mutation_id: string;
  calendar_id: string;
  method: Method;
  path: string;
  body: string;
  attempts: number;
}

const PROFILE_PATH = "/v1/me/profile";

interface ProfileBody {
  displayName?: string;
  handle?: string;
  openInvites?: boolean;
}

/** What the server hands back for a write: the item as it now stands. */
interface Acknowledged {
  calendar?: CalendarItem;
  membership?: MembershipItem;
  event?: EventItem;
  rsvp?: RsvpItem;
  /** Who a handle turned out to be, when somebody was asked to a one-off event. */
  invited?: { userId: string; handle: string; displayName: string };
  /** The account's profile, after a write to it. Only the setting is read from it. */
  profile?: { openInvites?: boolean };
  /** Who a handle turned out to be, when somebody was asked to be friends. */
  person?: { userId: string; handle: string; displayName: string; state: "requested" | "friends" };
}

/** The calendar and handle of a queued invite to a one-off event, from its path. */
const askedPath = (path: string): { calendarId: string; handle: string } | null => {
  const found = /^\/v1\/calendars\/([^/]+)\/invited\/([^/]+)$/.exec(path);
  return found?.[1] !== undefined && found[2] !== undefined
    ? { calendarId: found[1], handle: found[2] }
    : null;
};

/** The handle of a queued friend request, from its path. */
const friendAskPath = (path: string): string | null =>
  /^\/v1\/me\/friend-requests\/([^/]+)$/.exec(path)?.[1] ?? null;

/** A write about a friend (queueFriendWrite in the repo). It belongs to no calendar. */
const isFriendWrite = (row: QueuedRow): boolean => row.mutation_id.startsWith("friend:");

/**
 * A 404 that is the server's own answer, not the lack of a route.
 *
 * The API says `not_found`, and nothing else, in the body of every 404 it
 * means. One without it came from in front of the API, and one that also
 * names a `routeKey` came from an API too old to know the route. Either way
 * this build is talking to a server that does not have it yet.
 */
/**
 * Whether a request that failed may have been acted on all the same.
 *
 * No answer in time, an answer that could not be read, and a 5xx all leave
 * that open. An answer from the API that refuses, an answer from in front of
 * it, and no connection at all do not.
 */
const mayHaveArrived = (error: ApiFailure): boolean =>
  error.kind === "timeout" ||
  error.kind === "malformed" ||
  (error.kind === "status" && error.status >= 500);

const saidNotFound = (error: ApiFailure): boolean => {
  if (error.kind !== "status" || error.status !== 404) return false;
  const body = error.body as { error?: unknown; routeKey?: unknown } | undefined;
  return body?.error === "not_found" && body.routeKey === undefined;
};

/**
 * Drain the queue, in order, stopping at the first thing that might work later.
 *
 * Three outcomes per write, and they are treated very differently:
 *
 *   2xx    done. The row goes, and the item the server returned is applied,
 *          so the thing that was pending is drawn settled without waiting
 *          for the feed to say so.
 *   4xx    will never work. 400 is a body the server will not take, 403 a
 *          permission this phone thought it had, 404 a calendar it is no
 *          longer in, 409 an edit somebody else beat (§5.4). Retrying any of
 *          them is the same answer forever, so the row goes, and the pull
 *          that follows brings back what the server actually holds.
 *   else   might work later: offline, a timeout, a 5xx. The row stays, with
 *          the attempt counted and the reason kept, and the drain stops here
 *          rather than skipping ahead, because the writes behind it may
 *          depend on it (an RSVP to an event whose create has not landed).
 *
 * 401 is the one 4xx that is not final: the token is stale, not the write.
 * The drain stops and nothing is dropped.
 *
 * The profile write is the one row that belongs to no calendar. Nothing queued
 * behind it depends on it, so when it might work later the drain carries on
 * past it; and a 409 for it is handed back as `refused`, because a handle the
 * server gave to somebody else is something the person has to be told.
 *
 * A write about a friend is treated like any other, order included: an
 * accept that went after the removal queued behind it would undo the removal.
 * Two things differ, and both hold back every friend write still to come in
 * this drain, so that none overtakes another.
 *
 *   - When the server has no such route (saidNotFound) the write is kept and
 *     the drain carries on: dropping it would lose a friend request, and tell
 *     whoever made it that nobody has that handle, on the word of a server
 *     that was never asked.
 *   - While the profile write is still queued, wherever in the queue it is.
 *     Asking needs a handle on the account, and that write may be the one
 *     that claims it: sent first, a request would be refused and dropped.
 *
 * An invite to a one-off event that comes after a friend write held back in
 * either way is held back with it, because being friends is what lets it in.
 *
 * A friend request is counted as attempted from the moment it is sent, and
 * uncounted when the answer shows it was not acted on. That count is how a
 * cancel knows whether the request may be out there (removeFriend).
 */
async function push(
  db: ReturnType<typeof getDb>,
  token: string,
): Promise<{
  count: number;
  failed: string | null;
  stopped: "unauthenticated" | "unreachable" | null;
  refused: QueuedRow | null;
}> {
  const rows = db.getAllSync<QueuedRow>(
    "SELECT mutation_id, calendar_id, method, path, body, attempts FROM mutation_queue ORDER BY queued_at",
  );

  let count = 0;
  let failed: string | null = null;
  let refused: QueuedRow | null = null;
  let friendsHeld = false;
  const profileQueued = (): boolean =>
    (db.getFirstSync<{ n: number }>(
      "SELECT COUNT(*) AS n FROM mutation_queue WHERE path = ?",
      [PROFILE_PATH],
    )?.n ?? 0) > 0;

  for (const row of rows) {
    if (isFriendWrite(row)) {
      friendsHeld ||= profileQueued();
      if (friendsHeld) continue;
    }
    // An invite to a one-off event waits with them. Whether the server takes
    // it can turn on a friend write ahead of it in the queue: the accept that
    // makes the two of us friends (decision 57). Held back above, that accept
    // has not been sent, and the invite sent now would be refused as a
    // stranger's and dropped, with an alert saying so about somebody this
    // phone draws as a friend. It goes in the drain that sends the accept.
    if (friendsHeld && askedPath(row.path) !== null) continue;
    const asking = friendAskPath(row.path) !== null;

    let body: unknown;
    try {
      body = JSON.parse(row.body) as unknown;
    } catch {
      body = {};
    }

    if (asking) {
      db.runSync("UPDATE mutation_queue SET attempts = attempts + 1 WHERE mutation_id = ?", [
        row.mutation_id,
      ]);
    }
    const result = await call<Acknowledged>({ method: row.method, path: row.path, body, token });

    if (result.ok) {
      const { person } = result.value;
      db.withTransactionSync(() => {
        remove(db, row);
        acknowledge(db, result.value);
        if (person !== undefined) withdrawIfTakenBack(db, person);
      });
      // After the transaction: moving a person to their real id runs its own.
      if (result.value.invited !== undefined) adoptInvited(result.value.invited);
      // Who may invite me is what the account now says, not what was sent. A
      // server from before the setting takes the write and keeps nothing, and
      // the switch must not go on saying yes.
      if (row.path === PROFILE_PATH && result.value.profile !== undefined) {
        adoptOpenInvites(result.value.profile.openInvites);
      }
      if (person !== undefined) {
        const meant = adoptAsked(person);
        if (meant !== null) {
          Alert.alert(
            `${meant} wasn't added`,
            `&${person.handle} is somebody else's handle now, so the request was taken back. Ask ${meant} for their new one.`,
          );
        }
      }
      count += 1;
      continue;
    }

    const { error } = result;
    if (asking && !mayHaveArrived(error)) {
      db.runSync("UPDATE mutation_queue SET attempts = 0 WHERE mutation_id = ?", [row.mutation_id]);
    }
    if (error.kind === "status" && error.status === 401) {
      return { count, failed: "session rejected; sign in again", stopped: "unauthenticated", refused };
    }

    const noRoute =
      isFriendWrite(row) && error.kind === "status" && error.status === 404 && !saidNotFound(error);
    // An invite refused for now: too many people who are not friends asked
    // in the hour (decision 57). It is kept and sent again later, which a
    // 4xx otherwise never is.
    const notYet =
      askedPath(row.path) !== null && error.kind === "status" && error.status === 429;

    if (error.kind === "status" && error.status >= 400 && error.status < 500 && !noRoute && !notYet) {
      if (__DEV__) console.warn(`[sync] dropped ${row.method} ${row.path}: ${describe(error)}`);
      if (row.path === PROFILE_PATH && error.status === 409) {
        // Kept until handleRefused knows what the account does hold.
        refused = row;
        continue;
      }
      db.withTransactionSync(() => {
        remove(db, row);
        // The row this write was for is no longer pending anything; it is
        // whatever the server says, which the pull is about to deliver. Until
        // then it must not be drawn as waiting, and its local version must
        // not outrank the server's or the pull would refuse to overwrite it.
        settle(db, row);
      });
      // A profile write that carried who may invite me, and was refused whole
      // for something else in it. The switch shows what was asked for, which
      // the account does not hold, and turning it OFF is the case that
      // matters: it would say strangers cannot invite me while they can. So
      // the account is asked. No answer leaves it until Settings next opens.
      if (row.path === PROFILE_PATH && (body as ProfileBody | null)?.openInvites !== undefined) {
        const held = await profile(token);
        if (held.ok) adoptOpenInvites(held.value.profile.openInvites);
      }
      // Somebody asked to a one-off event whom the server would not ask. A
      // 404 is nobody holding that handle, which nothing on screen would say:
      // they would sit under "Invited" for ever, never answering. So they
      // come off the list and whoever asked is told.
      const asked = askedPath(row.path);
      if (asked !== null) {
        const name = forgetAsked(asked.calendarId, asked.handle);
        if (name !== null && error.status === 404) {
          Alert.alert(
            `${name} wasn't invited`,
            `Nobody on Cal&der has the handle &${asked.handle} yet. Ask them for their code again once they've set one.`,
          );
        }
        // A 409 with this word is a handle that is somebody else's now.
        // The ask said who was meant (ask in repo.ts), so nobody was asked.
        const why = (error.body as { reason?: unknown } | undefined)?.reason;
        if (name !== null && error.status === 409 && why === "handle_moved") {
          Alert.alert(
            `${name} wasn't invited`,
            `&${asked.handle} isn't their handle any more. Ask them for their new one, then add them again.`,
          );
        }
        // Or the person was removed between my asking and the ask arriving.
        // An ask made before a removal does not undo it (ask in repo.ts).
        if (name !== null && error.status === 409 && why === "removed_since") {
          Alert.alert(
            `${name} wasn't invited`,
            "They were removed after you invited them. Invite them again if you still want them there.",
          );
        }
        // A 403 is one of a few things, and the server says which. Somebody
        // I have not asked to be friends who does not take invites from
        // everybody (decision 57), in the words the owner chose: the handle
        // I typed, and nothing about them that the server did not say.
        // Somebody who has not answered my request and already has as many
        // invites waiting as are kept for one person. Or a guest asking back
        // somebody the event's maker removed (decision 53). Said plainly
        // each time, or the name just vanishes.
        //
        // The removal is said only when it is known to be one: by its word,
        // or, from a server older than the word, by being the API's own 403
        // with none, which on this route was only ever the removal. A 403
        // from anything in front of the API says nothing about anybody, and
        // must not be read as "they were removed".
        if (name !== null && error.status === 403) {
          const answer = error.body as { reason?: unknown; error?: unknown } | undefined;
          const reason = answer?.reason;
          const removed =
            reason === "removed" || (reason === undefined && answer?.error === "forbidden");
          // And for a calendar (decision 58), not being somebody who may
          // invite to it at all.
          Alert.alert(
            `${name} wasn't invited`,
            reason === "friends_only"
              ? `&${asked.handle} only takes invites from friends.`
              : reason === "invite_cap"
                ? `They haven't accepted your friend request yet, and you've already invited them to ${KEPT_INVITES_MAX} things. You can invite them to more once they accept.`
                : reason === "owners_only"
                  ? "Only an owner can invite people to this calendar."
                  : !removed
                    ? "Cal&der wouldn't send that invite. Try again later."
                    : isOneOffCalendarId(asked.calendarId)
                      ? "They were removed from this event, so only whoever made it can invite them back."
                      : "They were removed from this calendar, so only an owner can invite them back.",
          );
        }
      }
      // The same for a friend request: they would sit under "Asked" until the
      // server's list next replaced it, with nothing to say why they went.
      const askedHandle = friendAskPath(row.path);
      if (askedHandle !== null) {
        const name = forgetFriendAsk(askedHandle);
        if (name !== null && error.status === 404) {
          Alert.alert(
            `${name} wasn't added`,
            `Nobody on Cal&der has the handle &${askedHandle} yet. Check it with them and try again.`,
          );
        }
      }
      // An event edit that carried a photo's reference and was refused. If
      // the reference was what the server would not take (its upload never
      // arrived, or was not a picture), the row still holds it, nothing in
      // the feed will replace it, and every later edit of the event would
      // send it again and be refused the same way. So the row is put back to
      // what the server shows.
      const refusedPhoto = (body as { imageKey?: unknown } | null)?.imageKey;
      const eventId = /\/events\/([^/]+)$/.exec(row.path)?.[1];
      if (eventId !== undefined && typeof refusedPhoto === "string" && looksLikePictureRef(refusedPhoto)) {
        await takeServersPhoto(db, token, row.calendar_id, eventId, refusedPhoto);
      }
      continue;
    }

    // A friend request's attempts were counted before it went, and mean
    // something (above), so only the reason is kept for one.
    db.runSync(
      asking
        ? "UPDATE mutation_queue SET last_error = ? WHERE mutation_id = ?"
        : "UPDATE mutation_queue SET attempts = attempts + 1, last_error = ? WHERE mutation_id = ?",
      [describe(error), row.mutation_id],
    );
    if (row.path === PROFILE_PATH) {
      failed = describe(error);
      continue;
    }
    // Nothing but another friend write depends on it, and those now wait.
    // Still a failure, so that the next attempt is spaced out like any other
    // and not made at once.
    if (noRoute) {
      failed = describe(error);
      friendsHeld = true;
      continue;
    }
    // Nothing waits on an invite, so the drain carries on past one kept for
    // later. A failure all the same, so the next attempt is spaced out.
    if (notYet) {
      failed = describe(error);
      continue;
    }
    return { count, failed: describe(error), stopped: "unreachable", refused };
  }

  return { count, failed, stopped: null, refused };
}

/**
 * The handle a queued profile write asked for is somebody else's.
 *
 * Until this existed the write was dropped like any other 4xx and the phone
 * went on showing, and building codes from, a handle the account does not
 * hold. Now the phone goes back to the handle the account does hold, the name
 * (refused only for travelling with the handle) is sent again on its own, and
 * the person is told, because nothing else on screen would say so.
 */
async function handleRefused(
  db: ReturnType<typeof getDb>,
  token: string,
  row: QueuedRow,
): Promise<void> {
  const held = await profile(token);
  // No answer: the row stays queued, is refused again on the next drain, and
  // this runs again. A 404 is an answer, the account holding nothing.
  if (!held.ok && !(held.error.kind === "status" && held.error.status === 404)) return;
  const theirs = held.ok ? held.value.profile.handle : null;
  // Rewritten while we were asking: a newer answer, which goes on the next drain.
  if (!remove(db, row)) return;
  const sent = JSON.parse(row.body) as ProfileBody;
  const mine = knownIdentity();
  if (theirs !== null && mine !== null) setIdentity(mine.displayName, theirs, "server");
  if (sent.displayName !== undefined) updateProfile({ displayName: sent.displayName });
  // Refused only for travelling with the handle, like the name.
  if (sent.openInvites !== undefined) setOpenInvites(sent.openInvites);
  // shortcut: with no handle on the account the phone keeps the refused one
  // until they pick another; send them back to the Identity step if this is
  // ever more than an offline first run losing a race.
  Alert.alert(
    `&${sent.handle ?? ""} is taken`,
    theirs !== null ? `Your handle is still &${theirs}.` : "Choose another handle in your profile.",
  );
}

/**
 * Take a sent row off the queue. The profile row has one fixed id and is
 * rewritten in place by every edit, so it only goes if it still holds what was
 * sent: an edit made while the request was in flight stays for the next drain.
 */
function remove(db: ReturnType<typeof getDb>, row: QueuedRow): boolean {
  const sql =
    row.path === PROFILE_PATH
      ? "DELETE FROM mutation_queue WHERE mutation_id = ? AND body = ?"
      : "DELETE FROM mutation_queue WHERE mutation_id = ?";
  const args = row.path === PROFILE_PATH ? [row.mutation_id, row.body] : [row.mutation_id];
  return db.runSync(sql, args).changes > 0;
}

function acknowledge(db: ReturnType<typeof getDb>, ack: Acknowledged): void {
  for (const item of [ack.calendar, ack.membership, ack.event, ack.rsvp]) {
    // Forced: this is the outcome of our own write, not a stale put.
    if (item !== undefined) applyItem(db, item, true);
  }
}

/** The local row a dropped write was about stops claiming to be pending. */
function settle(db: ReturnType<typeof getDb>, row: QueuedRow): void {
  const event = row.path.match(/\/events\/([^/]+)$/)?.[1];
  const rsvp = row.path.match(/\/events\/([^/]+)\/rsvp/)?.[1];
  if (event !== undefined) {
    db.runSync(
      "UPDATE events SET sync_state = 'synced', version = MAX(base_version, 1) WHERE event_id = ?",
      [event],
    );
  } else if (rsvp !== undefined) {
    db.runSync("UPDATE rsvps SET sync_state = 'synced' WHERE event_id = ?", [rsvp]);
  }
}

// --- pull ------------------------------------------------------------------

interface Snapshot {
  calendar: CalendarItem;
  membership: MembershipItem;
}

/**
 * Every calendar this person is in, each brought up to its watermark.
 *
 * The list comes from the sparse index and holds ids alone; the content of
 * each comes through its feed. A calendar the phone has never seen is fetched
 * whole first, so its row exists before the feed's events try to attach to it.
 *
 * A 404 on the feed means the calendar has gone, or this person has: either
 * way it is drawn deleted here, and the row stays so the Calendars tab can say
 * so rather than having it vanish. A 410 means this phone's watermark predates
 * the log (§5.2); there is no snapshot yet to start again from, so the
 * watermark is moved to where the log now begins and what remains is applied.
 */
async function pull(
  db: ReturnType<typeof getDb>,
  token: string,
): Promise<{ applied: number; failed: string | null }> {
  const list = await call<{ calendarIds: string[] }>({ method: "GET", path: "/v1/calendars", token });
  if (!list.ok) return { applied: 0, failed: describe(list.error) };

  let applied = 0;
  let failed: string | null = null;

  // Activity is made from what the feed brings (decision 62), for whoever the
  // token says this is.
  const me = uidFromToken(token);
  const now = new Date().toISOString();
  const fresh = new Set<string>();
  pruneActivity(db, now);

  for (const calendarId of list.value.calendarIds) {
    const local = db.getFirstSync<{ last_seq: number }>(
      "SELECT last_seq FROM calendars WHERE calendar_id = ?",
      [calendarId],
    );

    // A calendar this phone has nothing of yet is about to arrive whole, and
    // how it came to be as it is must not turn up in Activity as news. The
    // mark is kept until the feed has been read to its end, not for this run
    // alone: a first download that stops halfway is still a first download
    // when the next run picks it up.
    const arriving = `activity:arriving:${calendarId}`;
    if (local === null || local.last_seq === 0) {
      db.runSync("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')", [arriving]);
    }
    const history =
      db.getFirstSync<{ value: string }>("SELECT value FROM meta WHERE key = ?", [arriving]) !== null;

    if (local === null) {
      const whole = await call<Snapshot>({ method: "GET", path: `/v1/calendars/${calendarId}`, token });
      if (!whole.ok) {
        failed ??= describe(whole.error);
        continue;
      }
      db.withTransactionSync(() => {
        applyCalendar(db, whole.value.calendar);
        applyMembership(db, whole.value.membership);
      });
      applied += 2;
    }

    let since = local?.last_seq ?? 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const feed = await call<ChangesResponse>({
        method: "GET",
        path: `/v1/calendars/${calendarId}/changes?since=${since}&limit=${PAGE}`,
        token,
      });

      if (!feed.ok) {
        const { error } = feed;
        if (error.kind === "status" && error.status === 404) {
          db.runSync("UPDATE calendars SET status = 'deleted' WHERE calendar_id = ?", [calendarId]);
          break;
        }
        if (error.kind === "status" && error.status === 410) {
          const gone = error.body as Partial<SnapshotRequired> | undefined;
          const floor = typeof gone?.asOfSeq === "number" ? gone.asOfSeq - 1 : null;
          if (floor !== null && floor > since) {
            since = floor;
            continue;
          }
        }
        failed ??= describe(error);
        break;
      }

      applied += applyChanges(
        db,
        calendarId,
        feed.value.changes,
        me === null
          ? undefined
          : { me, now, history, ownPlans: isOneOffCalendarId(calendarId), fresh },
      );
      since = feed.value.nextSeq;
      db.runSync("UPDATE calendars SET last_seq = ? WHERE calendar_id = ?", [since, calendarId]);
      if (!feed.value.hasMore) {
        db.runSync("DELETE FROM meta WHERE key = ?", [arriving]);
        break;
      }
    }
  }

  return { applied, failed };
}

/**
 * Invites to one-off events that are waiting for this person's answer.
 *
 * Asked for on every sync because nothing else would bring them: an invite is
 * to an event this person is not in yet, so it is in no feed they are sent
 * (decision 50). No answer leaves what the phone already holds alone, which
 * covers being offline and a server that does not have the route yet.
 */
async function pullInvites(token: string): Promise<void> {
  const waiting = await call<{ invites: WaitingInvite[]; calendars?: WaitingCalendarInvite[] }>({
    method: "GET",
    path: "/v1/me/invites",
    token,
  });
  if (waiting.ok && Array.isArray(waiting.value.invites)) replaceWaitingInvites(waiting.value.invites);
  // Calendars are beside them (decision 58). A server from before that sends
  // none, and what the phone holds is then left as it is.
  if (waiting.ok && Array.isArray(waiting.value.calendars)) replaceCalendarInvites(waiting.value.calendars);
}

/**
 * Who my friends are, whom I have asked and who has asked me.
 *
 * Asked for on every sync, like the invites and for the same reason: a
 * request from somebody, or their yes to mine, is in no feed. No answer
 * leaves what the phone holds alone. So does an answer that arrives while a
 * friend write of mine is still queued (replaceFriends), which the next sync
 * sends first.
 */
async function pullFriends(token: string): Promise<void> {
  const lists = await call<ServerFriends>({ method: "GET", path: "/v1/me/friends", token });
  if (!lists.ok) return;
  const { friends, sent, waiting } = lists.value;
  if (Array.isArray(friends) && Array.isArray(sent) && Array.isArray(waiting)) {
    replaceFriends({ friends, sent, waiting });
  }
}

// --- labels ----------------------------------------------------------------

export function lastSyncedLabel(at: string | null): string {
  if (!at) return "Not synced yet";
  const mins = Math.round((Date.now() - new Date(at).getTime()) / 60_000);
  if (mins < 1) return "Updated just now";
  if (mins === 1) return "Updated a minute ago";
  if (mins < 60) return `Updated ${mins} minutes ago`;
  const hours = Math.round(mins / 60);
  return hours === 1 ? "Updated an hour ago" : `Updated ${hours} hours ago`;
}
