/**
 * Calendars: create, list, read, edit.
 *
 * The first entity taken all the way through, and deliberately so — it is the
 * simplest one that still touches every hard part: an idempotent write from a
 * client that may be offline, a sparse-index list, a versioned edit that can
 * conflict, and a soft delete. Members, events and RSVPs repeat this shape
 * rather than inventing their own.
 *
 * The route SHAPES are not chosen here. The mobile app has been queueing
 * mutations against `PUT /v1/calendars/{cid}` since long before this file
 * existed, with a client-generated ULID in the path, so this implements a
 * contract that already has callers rather than proposing a new one.
 */

import type {
  CalendarId,
  CalendarItem,
  Instant,
  MembershipItem,
  PictureRef,
  UserId,
} from "@calder/core";
import {
  GSI1,
  GSI1_SK_PREFIX,
  GSI1_KEYS,
  KEY_PREFIX,
  RETENTION_DAYS,
  SK,
  SK_PREFIX,
  calendarPk,
  daysFromNow,
  isBackwards,
  isDeviceOnlyCover,
  isIsoDate,
  isStorableCover,
  looksLikePictureRef,
  parsePictureRef,
  pictureKey,
  isOneOffCalendarId,
  isMintedId,
  isOwnPlansCalendarId,
  isOwner,
  ownPlansCalendarId,
  userPk,
} from "@calder/core";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

import { accessTo } from "./access.js";
import { client } from "./db.js";
import { type PictureStore, acceptUpload, s3Pictures } from "./pictures.js";

/** ConditionExpression failures arrive as this, and are ordinary here. */
const isConditionFailure = (cause: unknown): boolean =>
  cause instanceof Error && cause.name === "ConditionalCheckFailedException";

/** What a client may set when it creates a calendar. Everything else is ours. */
export interface NewCalendar {
  readonly name: string;
  readonly mode: "bounded" | "continuous";
  readonly startDate?: string;
  readonly endDate?: string;
  readonly defaultTz: string;
  readonly collectAvailability: boolean;
  readonly allowMemberEvents: boolean;
  readonly travelMode: string;
  readonly isPrivate: boolean;
  readonly coverImage?: string | null;
}

export type Created =
  | { readonly ok: true; readonly created: boolean; readonly calendar: CalendarItem }
  | { readonly ok: false; readonly status: 400 | 409; readonly detail: string };

/**
 * Create a calendar, or notice it is already there.
 *
 * TWO CONDITIONAL WRITES RATHER THAN A TRANSACTION, which needs saying because
 * §8.3 is emphatic that a calendar with no owner is unadministrable and the two
 * items should never be separate writes.
 *
 * They are still never separately DECIDED: this is one idempotent operation
 * that the client retries until it succeeds, exactly as it retries any queued
 * mutation (§5.3), and each half is conditional so a retry is free. The meta
 * item goes first, so the failure window leaves a calendar nobody can see —
 * invisible and harmless — rather than a membership pointing at nothing, which
 * would put a broken row in somebody's list.
 *
 * The reason it is not TransactWriteItems is that the test engine does not
 * implement it, and an untested create path on the one operation that must not
 * half-happen is worse than a tested two-step whose failure mode is documented
 * and self-healing. identity.ts made the same call for the same reason.
 *
 * ONLY THE PERSON WHO MADE IT MAY REPEAT IT. The second half writes an owner's
 * membership, so a repeat from anybody else would be a way to become an owner
 * of any calendar whose id you had seen. An own-plans id is refused before
 * anything is written unless it is the caller's own, because that id is
 * derived from a user id other members can see (ownPlansCalendarId in core).
 */
export async function createCalendar(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  displayName: string,
  input: NewCalendar,
  now: Instant,
  db: DynamoDBDocumentClient = client(),
): Promise<Created> {
  if (isOwnPlansCalendarId(calendarId) && calendarId !== ownPlansCalendarId(actor)) {
    return { ok: false, status: 409, detail: "that calendar id belongs to another account" };
  }
  // The id is the phone's to make, and other people's phones are sent it and
  // put it in paths (isMintedId). A person's own plans has that shape too:
  // it is three letters before their account's id, which the server mints.
  if (!isMintedId(calendarId)) {
    return { ok: false, status: 400, detail: "that is not a calendar id" };
  }

  // Only a bundled cover's key is kept on a create. A path into one phone's
  // storage is dropped rather than refused: the build already on testers'
  // phones sends one with every picked cover, and losing the whole calendar
  // over a picture nobody else could have opened is worse. An uploaded
  // picture's reference is dropped too, because there cannot be one yet: an
  // upload is only signed for a calendar that exists, and is set by an edit.
  const cover =
    typeof input.coverImage === "string" &&
    !looksLikePictureRef(input.coverImage) &&
    isStorableCover(input.coverImage, calendarId)
      ? input.coverImage
      : undefined;

  // A person's own plans is its own kind of calendar, told by its id: nobody
  // is invited to it, so there is nobody whose arrival could be asked for.
  const ownPlans = isOwnPlansCalendarId(calendarId);
  // So is the calendar behind a one-off event (decision 50). It is one event
  // and the people asked to it, so nobody arrives or leaves, and only whoever
  // made it adds to it: an event a guest added would turn up in every other
  // guest's agenda as a second thing they had been asked to.
  const oneOff = isOneOffCalendarId(calendarId);

  let calendar: CalendarItem = {
    PK: calendarPk(calendarId),
    SK: SK.meta(),
    entityType: "calendar",
    calendarId,
    name: input.name,
    mode: input.mode,
    defaultTz: input.defaultTz,
    collectAvailability: ownPlans || oneOff ? false : input.collectAvailability,
    travelMode: input.travelMode as CalendarItem["travelMode"],
    requireApproval: true,
    allowMemberInvites: false,
    allowMemberEvents: oneOff ? false : input.allowMemberEvents,
    icsToken: "",
    status: "active",
    createdBy: actor,
    createdAt: now,
    version: 1,
    updatedAt: now,
    lastUpdatedBy: actor,
    ...(input.startDate === undefined ? {} : { startDate: input.startDate }),
    ...(input.endDate === undefined ? {} : { endDate: input.endDate }),
    ...(cover === undefined ? {} : { coverImageUrl: cover }),
    ...(input.isPrivate === true ? { isPrivate: true } : {}),
  } as CalendarItem;

  // An id that has been a calendar before is not made into one again. A
  // deleted calendar's META goes after thirty days and the rest of what was
  // under the id stays (§8.5), so whoever made the id a calendar again would
  // be owner of what is left, and its old members would be members of
  // theirs. Anybody ever asked to it by name knows the id. A calendar that
  // is new has nobody in it yet: its maker's membership is written below.
  // One that has, with no META, is one that was deleted. A person's own
  // plans is left out: its id is theirs alone, and they are who was in it.
  if (!ownPlans) {
    const [anybody, there] = await Promise.all([
      db.send(
        new QueryCommand({
          TableName: table,
          KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
          ExpressionAttributeValues: { ":pk": calendarPk(calendarId), ":prefix": SK_PREFIX.member },
          ConsistentRead: true,
          Limit: 1,
        }),
      ),
      db.send(
        new GetCommand({
          TableName: table,
          Key: { PK: calendarPk(calendarId), SK: SK.meta() },
          ConsistentRead: true,
        }),
      ),
    ]);
    if ((anybody.Items ?? []).length > 0 && there.Item === undefined) {
      return { ok: false, status: 409, detail: "that calendar id is already in use" };
    }
  }

  let created = true;
  try {
    await db.send(
      new PutCommand({
        TableName: table,
        Item: calendar,
        ConditionExpression: "attribute_not_exists(PK)",
      }),
    );
  } catch (cause) {
    if (!isConditionFailure(cause)) throw cause;
    // Already there, which on a queue that retries forever is the ORDINARY
    // outcome rather than an error. Fall through to the membership write: the
    // whole point of doing it again is to finish a create that stopped halfway.
    created = false;

    const existing = await db.send(
      new GetCommand({
        TableName: table,
        Key: { PK: calendarPk(calendarId), SK: SK.meta() },
        ConsistentRead: true,
      }),
    );
    const stored = existing.Item as CalendarItem | undefined;
    if (stored !== undefined) {
      if (stored.createdBy !== actor) {
        return { ok: false, status: 409, detail: "that calendar id is already in use" };
      }
      // What is there, not what was asked for: the phone applies this answer
      // as the outcome of its write, and a reinstall repeating the create for
      // its own-plans calendar must get the calendar back as it now stands.
      calendar = stored;
    }
  }

  const membership: MembershipItem = {
    PK: calendarPk(calendarId),
    SK: SK.member(actor),
    entityType: "membership",
    ...GSI1_KEYS.membership(actor, calendarId),
    calendarId,
    userId: actor,
    role: "owner",
    status: "active",
    displayName,
    joinedAt: now,
    wasRemoved: false,
    lastSeenSeq: 0,
    notifyMuted: false,
  };

  try {
    await db.send(
      new PutCommand({
        TableName: table,
        Item: membership,
        ConditionExpression: "attribute_not_exists(SK)",
      }),
    );
  } catch (cause) {
    if (!isConditionFailure(cause)) throw cause;
    // The creator is already a member. Nothing to do, and in particular do NOT
    // overwrite: a retry arriving after they were demoted or left must not
    // quietly restore them to owner.
  }

  return { ok: true, created, calendar };
}

/**
 * Access pattern 1: which calendars am I in?
 *
 * Returns IDS, and only ids, which is not a shortcut — it is what the index can
 * honestly answer. GSI1 is an INCLUDE projection with a deliberately narrow
 * attribute list (§4.2: a fat projection is how a DynamoDB bill doubles
 * quietly), and `role`, `joinedAt` and `lastSeenSeq` are not in it. A query
 * that read them would compile, pass review, and return undefined for every
 * one of them in production. The test suite caught exactly that.
 *
 * Widening the projection would fix it and cost a write on every indexed item
 * forever, and replace the index to do it. Not needed: the membership item
 * lives in the calendar's own partition, so it arrives through the change feed
 * with everything on it. This endpoint answers "which calendars", the feed
 * answers "and what is in them", and neither duplicates the other.
 *
 * The id itself comes from GSI1SK rather than an attribute, because the key is
 * always there by definition — it is what made the row appear in the index.
 *
 * Departed and removed memberships carry no GSI1 keys at all, so leaving a
 * calendar removes it from this list without deleting the item that still
 * resolves the person's name on events they created (§8.4). There is no status
 * test in this function because the sparse index has already done it.
 */
export async function listCalendars(
  table: string,
  actor: UserId,
  db: DynamoDBDocumentClient = client(),
): Promise<CalendarId[]> {
  const out: CalendarId[] = [];
  let cursor: Record<string, unknown> | undefined;

  do {
    const page = await db.send(
      new QueryCommand({
        TableName: table,
        IndexName: GSI1,
        KeyConditionExpression: "GSI1PK = :pk AND begins_with(GSI1SK, :prefix)",
        ExpressionAttributeValues: {
          ":pk": userPk(actor),
          ":prefix": GSI1_SK_PREFIX.calendarsForUser,
        },
        // Only the keys are read, so nothing here can come to depend on an
        // attribute the projection does not carry.
        ProjectionExpression: "GSI1SK",
        ...(cursor === undefined ? {} : { ExclusiveStartKey: cursor }),
      }),
    );

    for (const item of (page.Items ?? []) as { GSI1SK?: string }[]) {
      if (item.GSI1SK === undefined) continue;
      out.push(item.GSI1SK.slice(KEY_PREFIX.calendar.length) as CalendarId);
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor !== undefined);

  return out;
}

export type EditResult =
  | { readonly ok: true; readonly calendar: CalendarItem }
  | { readonly ok: false; readonly status: 400 | 404 | 403 | 409; readonly detail: string };

/** The settings an owner may change after the fact. */
export interface CalendarEdit {
  readonly name?: string;
  readonly collectAvailability?: boolean;
  readonly allowMemberEvents?: boolean;
  readonly allowMemberInvites?: boolean;
  readonly requireApproval?: boolean;
  readonly coverImage?: string | null;
  readonly isPrivate?: boolean;
  /** Both or neither, and only for a calendar that has dates. */
  readonly startDate?: string;
  readonly endDate?: string;
  /** The version the client believes it is editing. Required (§5.4). */
  readonly version: number;
}

const EDITABLE = {
  name: "name",
  collectAvailability: "collectAvailability",
  allowMemberEvents: "allowMemberEvents",
  allowMemberInvites: "allowMemberInvites",
  requireApproval: "requireApproval",
  coverImage: "coverImageUrl",
  isPrivate: "isPrivate",
  startDate: "startDate",
  endDate: "endDate",
} as const;

/**
 * Edit settings, refusing a stale write.
 *
 * The ConditionExpression on `version` is the whole mechanism from §5.4, and it
 * is cheap enough that skipping it would only ever be laziness: two owners
 * editing at once is a real path, because ownership is flat and any owner may
 * change anything. Without this the second write wins silently and the first
 * owner's change is gone with nothing to show it ever happened.
 */
export async function editCalendar(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  edit: CalendarEdit,
  now: Instant,
  db: DynamoDBDocumentClient = client(),
  pictures: PictureStore = s3Pictures,
): Promise<EditResult> {
  const access = await accessTo(table, calendarId, actor, db);
  if (!access.ok) return { ok: false, status: 404, detail: access.detail };

  // Settings belong to owners. A member editing them is a 403 rather than a
  // 404: they can see the calendar, so there is nothing to hide by pretending
  // it is absent, and "you are not an owner" is the answer that helps.
  if (!isOwner(access.membership)) {
    return { ok: false, status: 403, detail: "only an owner may change settings" };
  }

  const sets: string[] = ["#version = :next", "#updatedAt = :now", "#lastUpdatedBy = :actor"];
  const names: Record<string, string> = {
    "#version": "version",
    "#updatedAt": "updatedAt",
    "#lastUpdatedBy": "lastUpdatedBy",
  };
  const values: Record<string, unknown> = {
    ":next": edit.version + 1,
    ":expected": edit.version,
    ":now": now,
    ":actor": actor,
  };

  // Dates are checked here and nowhere else on the way in. Both together,
  // because one end alone can leave a calendar that ends before it starts,
  // and the stored other end may not be the one the sender was looking at.
  // Only for a calendar that has dates: giving an ongoing one a pair of
  // dates would leave it ongoing with dates nothing reads.
  if (edit.startDate !== undefined || edit.endDate !== undefined) {
    if (access.calendar.mode !== "bounded") {
      return { ok: false, status: 400, detail: "this calendar has no dates to change" };
    }
    if (
      !isIsoDate(edit.startDate) ||
      !isIsoDate(edit.endDate) ||
      isBackwards({ start: edit.startDate, end: edit.endDate })
    ) {
      return {
        ok: false,
        status: 400,
        detail: "dates must be a start and an end, both real days, the end not before the start",
      };
    }
  }

  // A picture this edit took in. If the edit then fails, nothing points at it.
  let accepted: PictureRef | null = null;

  for (const [field, attribute] of Object.entries(EDITABLE)) {
    const value = edit[field as keyof typeof EDITABLE];
    if (value === undefined) continue;
    // Dropped, not refused, for a person's own plans: builds 1 to 4 show both
    // switches on it, and the rest of an edit that carries one should stand.
    // The phone applies the answer, so its switch goes back by itself.
    if (
      isOwnPlansCalendarId(calendarId) &&
      (field === "collectAvailability" || field === "allowMemberInvites")
    ) {
      continue;
    }
    // Dropped for a one-off event too, with the third switch that would let
    // a guest add to it or ask others. Nothing in the app sends these for
    // one; an edit that does is carrying the rest of what it changes.
    if (
      isOneOffCalendarId(calendarId) &&
      (field === "collectAvailability" ||
        field === "allowMemberInvites" ||
        field === "allowMemberEvents")
    ) {
      continue;
    }
    if (field === "coverImage" && typeof value === "string") {
      // Dropped, as on create: a path into one phone's storage is not a cover.
      if (isDeviceOnlyCover(value)) continue;
      // Refused, not dropped. Nothing in the field sends a web address or
      // another calendar's picture, so one arriving is somebody trying it.
      if (!isStorableCover(value, calendarId)) {
        return { ok: false, status: 400, detail: "that cannot be used as this calendar's cover" };
      }
      // The moment a picture starts to matter: until a calendar points at it
      // nobody can fetch it. So this is where the upload is taken in and has
      // to be what it says it is. Not for the cover the calendar already has:
      // that was taken in when it was set, and its upload is long gone.
      const ref = parsePictureRef(value);
      if (ref !== null && value !== access.calendar.coverImageUrl) {
        const taken = await acceptUpload(ref, pictures);
        if (!taken.ok) return { ok: false, status: 400, detail: taken.detail };
        accepted = ref;
      }
    }
    sets.push(`#${attribute} = :${attribute}`);
    names[`#${attribute}`] = attribute;
    values[`:${attribute}`] = value;
  }

  try {
    const done = await db.send(
      new UpdateCommand({
        TableName: table,
        Key: { PK: calendarPk(calendarId), SK: SK.meta() },
        UpdateExpression: `SET ${sets.join(", ")}`,
        ConditionExpression: "#version = :expected",
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: "ALL_NEW",
      }),
    );
    const calendar = done.Attributes as CalendarItem;

    // The picture this edit replaced or removed. Nothing points at it now, so
    // no member can fetch it, but it would sit in the bucket for ever. Best
    // effort: the edit has happened, and a failed tidy-up must not undo it.
    const before = parsePictureRef(access.calendar.coverImageUrl);
    if (
      before !== null &&
      before.calendarId === calendarId &&
      calendar.coverImageUrl !== access.calendar.coverImageUrl
    ) {
      await pictures.remove(pictureKey(before)).catch(() => undefined);
    }
    return { ok: true, calendar };
  } catch (cause) {
    // The picture was taken in for an edit that did not happen.
    if (accepted !== null) await pictures.remove(pictureKey(accepted)).catch(() => undefined);
    if (!isConditionFailure(cause)) throw cause;
    // Somebody else got there first. 409 rather than an overwrite, and the
    // client re-syncs and re-applies rather than being told it succeeded.
    return {
      ok: false,
      status: 409,
      detail: `calendar has moved on from version ${edit.version}`,
    };
  }
}

export type DeleteCalendarResult =
  | { readonly ok: true; readonly calendar: CalendarItem }
  | { readonly ok: false; readonly status: 403 | 404 | 409; readonly detail: string };

/**
 * Delete a calendar, for everyone in it.
 *
 * A status change rather than a removal, restorable for thirty days (§8.5): the
 * META item takes `status: deleted`, a `deletedAt`, and an `expiresAt` thirty
 * days out, so the table's TTL does the eventual removal and nothing here has
 * to. Every other item in the partition stays where it is; accessTo answers
 * 404 for a deleted calendar, which is what makes them unreachable.
 *
 * The one write that is NOT a version check. A delete is not an edit that can
 * be stale: whichever version an owner was looking at, deleting it is what
 * they meant. Already deleted is success, because the queue retries until it
 * is.
 */
export async function deleteCalendar(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  now: Instant,
  db: DynamoDBDocumentClient = client(),
): Promise<DeleteCalendarResult> {
  // The one calendar an account always has. Every install asks for it by the
  // same id, so a deleted one would be handed back, deleted, to the next
  // install that asked, and that install would have nowhere to put anything.
  if (isOwnPlansCalendarId(calendarId)) {
    return { ok: false, status: 409, detail: "your own plans cannot be deleted" };
  }
  const access = await accessTo(table, calendarId, actor, db);
  if (!access.ok) {
    // accessTo cannot tell "deleted" from "not yours" to a caller, but it can
    // to us, and a retry of a delete that already happened must succeed.
    if (access.detail === "calendar is deleted") {
      const gone = await db.send(
        new GetCommand({ TableName: table, Key: { PK: calendarPk(calendarId), SK: SK.meta() } }),
      );
      return { ok: true, calendar: gone.Item as CalendarItem };
    }
    return { ok: false, status: 404, detail: access.detail };
  }
  if (!isOwner(access.membership)) {
    return { ok: false, status: 403, detail: "only an owner may delete a calendar" };
  }

  const done = await db.send(
    new UpdateCommand({
      TableName: table,
      Key: { PK: calendarPk(calendarId), SK: SK.meta() },
      UpdateExpression:
        "SET #status = :deleted, #deletedAt = :now, #expiresAt = :expires, " +
        "#updatedAt = :now, #lastUpdatedBy = :actor, #version = #version + :one",
      ExpressionAttributeNames: {
        "#status": "status",
        "#deletedAt": "deletedAt",
        "#expiresAt": "expiresAt",
        "#updatedAt": "updatedAt",
        "#lastUpdatedBy": "lastUpdatedBy",
        "#version": "version",
      },
      ExpressionAttributeValues: {
        ":deleted": "deleted",
        ":now": now,
        ":expires": daysFromNow(RETENTION_DAYS.deletedCalendar),
        ":actor": actor,
        ":one": 1,
      },
      ReturnValues: "ALL_NEW",
    }),
  );
  return { ok: true, calendar: done.Attributes as CalendarItem };
}
