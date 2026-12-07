/**
 * The invite link, and the way into a calendar (§7.1, §8.4, decision 49).
 *
 * This is the only code that makes somebody a member of a calendar they did
 * not create, so the rules are worth having in one paragraph:
 *
 *   - A link is made, and replaced, by whoever `canInvite` says may: an owner,
 *     or a member when the calendar lets members invite. Never for a person's
 *     own plans (decision 48).
 *   - A calendar has at most one live link, and which one is a single
 *     attribute on its META item (`inviteId`, the hash of the token). Whether
 *     a token still works is therefore one comparison, and replacing the link
 *     is one write that every older copy fails from that moment.
 *   - The joiner sends a token and nothing else. Which calendar they are
 *     asking about is whatever the token's own item says, so a token cannot
 *     be pointed at another calendar: there is nowhere to say which.
 *   - Whether they are let straight in is `joinNeedsApproval`, the same rule
 *     the phone draws from. A person who was removed before always waits.
 *   - Everything a caller outside the calendar can be told is in
 *     `InvitePreview`. Every refusal to them is the same 404.
 *   - A one-off event has no link at all (decision 50). Whoever made it asks
 *     people by their handle, each is kept an invite only they can use, and
 *     saying yes ends in the same `admit` as every other way in.
 *
 * THE TOKEN IS OPAQUE, NOT SIGNED. §7 sketched a signed token that a phone
 * could check with no network. A phone that is not in the calendar holds
 * nothing to show for it, so the check would save no request, and a signing
 * key is infrastructure this does not need. Sixteen bytes from the system's
 * random source, looked up by hash, is the whole mechanism.
 *
 * NO TRANSACTIONS, for the reason createCalendar gives: the test engine has
 * none. Each operation is instead ordered so that stopping halfway leaves
 * something harmless (a link nothing points at, a request beside a membership
 * that already exists) and repeating it finishes the job.
 */

import { createHash, randomBytes } from "node:crypto";

import type {
  CalendarId,
  CalendarItem,
  EventId,
  EventItem,
  EventTime,
  Instant,
  InviteItem,
  InviteTallyItem,
  JoinRequestItem,
  MembershipItem,
  PendingInviteItem,
  UserId,
  UserProfileItem,
} from "@calder/core";
import {
  GSI1_KEYS,
  HANDLE_MIN,
  KEPT_INVITES_MAX,
  SK,
  SK_PREFIX,
  calendarPk,
  canInvite,
  invitePk,
  isActiveMember,
  isAskableCalendarId,
  isInviteToken,
  isMintedId,
  isOneOffCalendarId,
  isOwnPlansCalendarId,
  isOwner,
  joinNeedsApproval,
  normaliseHandle,
  userPk,
} from "@calder/core";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

import { type Granted, accessTo } from "./access.js";
import { client } from "./db.js";
import { areFriends, between } from "./friends.js";
import { holderOf, takesInvitesFromAnybody } from "./profile.js";

const isConditionFailure = (cause: unknown): boolean =>
  cause instanceof Error && cause.name === "ConditionalCheckFailedException";

interface Fail<S extends number> {
  readonly ok: false;
  readonly status: S;
  readonly detail: string;
  /**
   * A word for the phone, where one status has more than one meaning and
   * whoever asked should be told which (inviteByHandle).
   */
  readonly reason?:
    | "friends_only"
    | "invite_cap"
    | "invite_rate"
    | "owners_only"
    | "removed_since"
    | "removed"
    | "handle_moved";
}

/**
 * Lower-case hex and nothing else, so the link survives being pasted into any
 * chat app: no character a messenger reads as formatting or trims off the end
 * of a link, and nothing that changes if somebody's keyboard changes its case.
 * 128 bits is far past guessing over a network.
 */
const TOKEN_BYTES = 16;

/** A link's id: what the table is keyed by and what other items refer to. */
export const inviteIdOf = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

// --- the link ----------------------------------------------------------------

/** What somebody who may invite is shown. */
export interface InviteLink {
  readonly token: string;
  readonly createdAt: Instant;
  readonly createdBy: UserId;
  readonly uses: number;
}

export type LinkResult =
  | { readonly ok: true; readonly made: boolean; readonly link: InviteLink }
  | Fail<403 | 404 | 409>;

const linkOf = (invite: InviteItem): InviteLink => ({
  token: invite.token,
  createdAt: invite.createdAt,
  createdBy: invite.createdBy,
  uses: invite.useCount,
});

/** The caller, if they may hand out this calendar's link. */
async function inviter(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  db: DynamoDBDocumentClient,
): Promise<Granted | Fail<403 | 404 | 409>> {
  const access = await accessTo(table, calendarId, actor, db);
  if (!access.ok) return { ok: false, status: 404, detail: access.detail };
  // After the membership check, so this sentence is only ever said to the
  // person whose plans they are.
  if (isOwnPlansCalendarId(calendarId)) {
    return { ok: false, status: 409, detail: "nobody can be invited to your own plans" };
  }
  // A link lets in whoever holds it, and a one-off event is for the people
  // its maker chose. They are asked by name (inviteByHandle, below).
  if (isOneOffCalendarId(calendarId)) {
    return { ok: false, status: 409, detail: "a one-off event has no link; ask people to it by name" };
  }
  if (!canInvite(access.calendar, access.membership)) {
    return { ok: false, status: 403, detail: "only an owner may invite people to this calendar" };
  }
  return access;
}

async function readInvite(
  table: string,
  inviteId: string | undefined,
  db: DynamoDBDocumentClient,
): Promise<InviteItem | undefined> {
  if (inviteId === undefined) return undefined;
  const got = await db.send(
    new GetCommand({
      TableName: table,
      Key: { PK: invitePk(inviteId), SK: SK.meta() },
      ConsistentRead: true,
    }),
  );
  return got.Item as InviteItem | undefined;
}

const forget = (table: string, inviteId: string, db: DynamoDBDocumentClient): Promise<unknown> =>
  db.send(new DeleteCommand({ TableName: table, Key: { PK: invitePk(inviteId), SK: SK.meta() } }));

/**
 * Make a link and point the calendar at it, or null when the calendar's link
 * is no longer the one this was told it was replacing.
 *
 * The link's item first and the pointer second. Stopping between the two
 * leaves an item no calendar names, which is a token that opens nothing. The
 * other order would leave a calendar naming a link that does not exist, and
 * every phone drawing a code nobody can use.
 *
 * The pointer is conditional on what it held before, so two people making or
 * replacing the link at once cannot both believe theirs is the live one.
 */
async function mint(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  replacing: string | undefined,
  now: Instant,
  db: DynamoDBDocumentClient,
): Promise<InviteItem | null> {
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  const inviteId = inviteIdOf(token);
  const invite: InviteItem = {
    PK: invitePk(inviteId),
    SK: SK.meta(),
    entityType: "invite",
    calendarId,
    token,
    createdBy: actor,
    createdAt: now,
    useCount: 0,
  };

  await db.send(
    new PutCommand({
      TableName: table,
      Item: invite,
      ConditionExpression: "attribute_not_exists(PK)",
    }),
  );

  try {
    await db.send(
      new UpdateCommand({
        TableName: table,
        Key: { PK: calendarPk(calendarId), SK: SK.meta() },
        // The version is left alone. This is not an edit of the calendar's
        // settings, and raising it would refuse whatever settings edit some
        // phone has queued against the version it last saw (§5.4).
        UpdateExpression: "SET #inviteId = :inviteId",
        ConditionExpression:
          replacing === undefined
            ? "#status = :active AND attribute_not_exists(#inviteId)"
            : "#status = :active AND #inviteId = :replacing",
        ExpressionAttributeNames: { "#inviteId": "inviteId", "#status": "status" },
        ExpressionAttributeValues: {
          ":inviteId": inviteId,
          ":active": "active",
          ...(replacing === undefined ? {} : { ":replacing": replacing }),
        },
      }),
    );
  } catch (cause) {
    await forget(table, inviteId, db).catch(() => undefined);
    if (!isConditionFailure(cause)) throw cause;
    return null;
  }

  // The one it replaced is dead already, since nothing points at it. Removing
  // it is tidying, and a failure to tidy must not undo the replacement.
  if (replacing !== undefined) await forget(table, replacing, db).catch(() => undefined);
  return invite;
}

/**
 * The calendar's link, made now if it has none.
 *
 * Asking is how a phone gets the link at all: the token is in no feed, so the
 * second owner, and the first owner's new phone, come here and are shown the
 * same link the first one is already handing round. That is also why this
 * never replaces a link that exists, however often it is asked.
 */
export async function inviteLink(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  now: Instant,
  db: DynamoDBDocumentClient = client(),
): Promise<LinkResult> {
  const access = await inviter(table, calendarId, actor, db);
  if (!access.ok) return access;

  // Twice at most. The second time is for having lost a race to make the
  // first link: the other person's is read and returned.
  let calendar: CalendarItem | undefined = access.calendar;
  for (let attempt = 0; attempt < 2 && calendar !== undefined; attempt += 1) {
    const live = await readInvite(table, calendar.inviteId, db);
    if (live !== undefined) return { ok: true, made: false, link: linkOf(live) };

    const made = await mint(table, calendarId, actor, calendar.inviteId, now, db);
    if (made !== null) return { ok: true, made: true, link: linkOf(made) };

    const again = await db.send(
      new GetCommand({
        TableName: table,
        Key: { PK: calendarPk(calendarId), SK: SK.meta() },
        ConsistentRead: true,
      }),
    );
    calendar = again.Item as CalendarItem | undefined;
  }
  return { ok: false, status: 409, detail: "the link changed while it was being made; ask again" };
}

/**
 * A new link in place of the old one, which stops working as this returns.
 *
 * Each call makes another, so a phone that never heard the answer asks for
 * the link (above) and does not send this again.
 */
export async function replaceInviteLink(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  now: Instant,
  db: DynamoDBDocumentClient = client(),
): Promise<LinkResult> {
  const access = await inviter(table, calendarId, actor, db);
  if (!access.ok) return access;

  const made = await mint(table, calendarId, actor, access.calendar.inviteId, now, db);
  if (made === null) {
    return { ok: false, status: 409, detail: "somebody else has just replaced the link" };
  }
  return { ok: true, made: true, link: linkOf(made) };
}

// --- arriving with a link ----------------------------------------------------

interface Resolved {
  readonly inviteId: string;
  readonly invite: InviteItem;
  readonly calendar: CalendarItem;
}

/**
 * The calendar a token opens, or null.
 *
 * Null for every reason alike: not a token, never issued, replaced, the
 * calendar deleted. The caller turns all of them into one 404, because the
 * difference between "replaced" and "never existed" is information about a
 * calendar the caller is not in.
 *
 * The read of META is consistent. A replaced link has to stop working when
 * the person replacing it is told it has, not a moment later.
 */
async function resolve(
  table: string,
  token: unknown,
  db: DynamoDBDocumentClient,
): Promise<Resolved | null> {
  if (!isInviteToken(token)) return null;
  const inviteId = inviteIdOf(token);

  const invite = await readInvite(table, inviteId, db);
  if (invite === undefined) return null;
  // Nobody is invited to a person's own plans (decision 48). No link can be
  // made for one, so this is only ever true of an item something else put
  // there, which is exactly when it matters.
  if (isOwnPlansCalendarId(invite.calendarId)) return null;
  // Nor to a one-off event by a link (decision 50), and for the same reason
  // this is checked although no link can be made for one.
  if (isOneOffCalendarId(invite.calendarId)) return null;

  const meta = await db.send(
    new GetCommand({
      TableName: table,
      Key: { PK: calendarPk(invite.calendarId), SK: SK.meta() },
      ConsistentRead: true,
    }),
  );
  const calendar = meta.Item as CalendarItem | undefined;
  if (calendar === undefined || calendar.status !== "active") return null;
  if (calendar.inviteId !== inviteId) return null;

  return { inviteId, invite, calendar };
}

async function read<T>(
  table: string,
  pk: string,
  sk: string,
  db: DynamoDBDocumentClient,
): Promise<T | undefined> {
  const got = await db.send(
    new GetCommand({ TableName: table, Key: { PK: pk, SK: sk }, ConsistentRead: true }),
  );
  return got.Item as T | undefined;
}

/**
 * How many items under a prefix are active. Members, and events.
 *
 * `pages` is where the counting stops, for a count shown to somebody who is
 * not in the calendar: what it holds is its members' to fill, and a megabyte
 * is read for each page. Past that the number is short, and it is a number
 * on a card.
 */
async function countActive(
  table: string,
  calendarId: CalendarId,
  prefix: string,
  db: DynamoDBDocumentClient,
  pages = Number.POSITIVE_INFINITY,
): Promise<number> {
  let count = 0;
  let cursor: Record<string, unknown> | undefined;
  let done = 0;
  do {
    const page = await db.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        FilterExpression: "#status = :active",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":pk": calendarPk(calendarId),
          ":prefix": prefix,
          ":active": "active",
        },
        Select: "COUNT",
        ...(cursor === undefined ? {} : { ExclusiveStartKey: cursor }),
      }),
    );
    count += page.Count ?? 0;
    cursor = page.LastEvaluatedKey;
    done += 1;
  } while (cursor !== undefined && done < pages);
  return count;
}

/**
 * Everything somebody holding a link is told before they are in.
 *
 * A link is forwarded and screenshotted, so this has to be safe in the hands
 * of a stranger (§3.5): the calendar's name and dates, how many people and
 * events, and the name of whoever made the link. No member list, no event,
 * and no calendar id unless the caller is already a member and so has it.
 */
export interface InvitePreview {
  readonly name: string;
  readonly mode: CalendarItem["mode"];
  readonly startDate?: string;
  readonly endDate?: string;
  readonly memberCount: number;
  readonly eventCount: number;
  /** Empty when the provider never gave them a name. */
  readonly invitedByName: string;
  /** For THIS caller: true for anybody who was removed before (§8.4). */
  readonly requiresApproval: boolean;
  readonly alreadyMember: boolean;
  readonly requestPending: boolean;
  readonly calendarId?: CalendarId;
}

export type PreviewResult =
  | { readonly ok: true; readonly invite: InvitePreview }
  | Fail<404>;

const GONE: Fail<404> = { ok: false, status: 404, detail: "no such invite" };

export async function previewInvite(
  table: string,
  token: unknown,
  actor: UserId,
  db: DynamoDBDocumentClient = client(),
): Promise<PreviewResult> {
  const found = await resolve(table, token, db);
  if (found === null) return GONE;
  const { invite, calendar } = found;
  const pk = calendarPk(invite.calendarId);

  const [members, events, mine, request, maker] = await Promise.all([
    // To a limit, as for an invite by name: whoever is reading is not in it.
    countActive(table, invite.calendarId, SK_PREFIX.member, db, 3),
    countActive(table, invite.calendarId, SK_PREFIX.event, db, 3),
    read<MembershipItem>(table, pk, SK.member(actor), db),
    read<JoinRequestItem>(table, pk, SK.joinRequest(actor), db),
    read<MembershipItem>(table, pk, SK.member(invite.createdBy), db),
  ]);

  const alreadyMember = isActiveMember(mine);
  return {
    ok: true,
    invite: {
      name: calendar.name,
      mode: calendar.mode,
      ...(calendar.startDate === undefined ? {} : { startDate: calendar.startDate }),
      ...(calendar.endDate === undefined ? {} : { endDate: calendar.endDate }),
      memberCount: members,
      eventCount: events,
      invitedByName: maker?.displayName ?? "",
      requiresApproval: joinNeedsApproval(calendar, mine),
      alreadyMember,
      requestPending: !alreadyMember && request !== undefined,
      ...(alreadyMember ? { calendarId: invite.calendarId } : {}),
    },
  };
}

/**
 * Make somebody an active member. The one place that does.
 *
 * Every way in ends here, so the rules that must hold for all of them are
 * here and not in the routes: never a person's own plans, and always as a
 * member. Somebody who owned the calendar, left and came back does not come
 * back owning it; that would make a link a way to recover a role an owner
 * may since have had good reason to be glad was gone.
 *
 * A first arrival is a conditional put. A return is an update of the item
 * that was kept for their name (§8.4): active again, the index keys back so
 * the calendar is in their list, the dates of the departure dropped, and
 * `wasRemoved` left as it was, since that is the part meant to outlast it.
 *
 * Already a member is success and changes nothing, so a repeat is harmless.
 * Null for a person's own plans, and for somebody removed since the caller
 * looked.
 *
 * That second one is `seen` and `removedIsFine`. Every caller decides from a
 * record of the person that it read a moment before (`seen`, undefined when
 * there was none), and a removed person comes back only by an owner's doing.
 * A yes or an approval that was slow to arrive, held up while the person was
 * let in by another one and then removed, would otherwise carry on from what
 * it had read and put them back. Two conditions on the write stop that.
 *
 * The record must be the one the caller read: `admissions` counts the times
 * the person has been let in, every way in adds one, and the write is made
 * only if it still holds the number that was seen. Nobody is removed without
 * having been let in first, so a removal the caller has not seen always
 * comes with a number it has not seen. This is the one that covers an owner
 * who HAS allowed for a removal (`removedIsFine`: an owner approving, or an
 * owner's own invite): the removal allowed for is the one that was read, and
 * not one made since. A count and not a time, because two things in the same
 * millisecond are told apart by it.
 *
 * And unless `removedIsFine`, there must have been no removal at all, which
 * is what it was before the count and is kept: it does not depend on the
 * caller having passed what it read.
 *
 * A removal is allowed for only by a caller that SAW it. An owner's removal
 * of somebody who had already left marks them with no admission in between
 * (removeMember), so the count alone does not show it. An approval that read
 * the person as never removed is not what brings them back once they have
 * been, whatever its caller allows for.
 *
 * The caller must have read `seen` BEFORE whatever it then found to act on
 * (the invite, or the request at the door). A removal takes those away
 * before it marks the person, so a record read first is either from before
 * the removal, and its number is stale, or from after it, and then there is
 * nothing left to act on.
 */
async function admit(
  table: string,
  calendarId: CalendarId,
  userId: UserId,
  displayName: string,
  via: { readonly invitedBy?: UserId | undefined; readonly inviteId?: string | undefined },
  seen: MembershipItem | undefined,
  removedIsFine: boolean,
  now: Instant,
  db: DynamoDBDocumentClient,
): Promise<MembershipItem | null> {
  if (isOwnPlansCalendarId(calendarId)) return null;
  const allowsForRemoval = removedIsFine && seen?.wasRemoved === true;

  const key = { PK: calendarPk(calendarId), SK: SK.member(userId) };
  const index = GSI1_KEYS.membership(userId, calendarId);
  const fresh: MembershipItem = {
    ...key,
    entityType: "membership",
    ...index,
    calendarId,
    userId,
    role: "member",
    status: "active",
    displayName,
    joinedAt: now,
    admissions: 1,
    wasRemoved: false,
    lastSeenSeq: 0,
    notifyMuted: false,
    ...(via.invitedBy === undefined ? {} : { invitedBy: via.invitedBy }),
    ...(via.inviteId === undefined ? {} : { viaInviteToken: via.inviteId }),
  };

  try {
    await db.send(
      new PutCommand({
        TableName: table,
        Item: fresh,
        ConditionExpression: "attribute_not_exists(SK)",
      }),
    );
    return fresh;
  } catch (cause) {
    if (!isConditionFailure(cause)) throw cause;
  }

  const sets = [
    "#status = :active",
    "#role = :member",
    "#joinedAt = :now",
    "GSI1PK = :gsi1pk",
    "GSI1SK = :gsi1sk",
  ];
  const names: Record<string, string> = {
    "#status": "status",
    "#role": "role",
    "#joinedAt": "joinedAt",
    "#leftAt": "leftAt",
    "#removedAt": "removedAt",
    "#admissions": "admissions",
    ...(allowsForRemoval ? {} : { "#wasRemoved": "wasRemoved" }),
  };
  // A record from before the count has none, and is seen as having none.
  const seenAdmissions = seen?.admissions;
  const values: Record<string, unknown> = {
    ":active": "active",
    ":member": "member",
    ":now": now,
    ":one": 1,
    ":gsi1pk": index.GSI1PK,
    ":gsi1sk": index.GSI1SK,
    ...(seenAdmissions === undefined ? {} : { ":seen": seenAdmissions }),
    ...(allowsForRemoval ? {} : { ":removed": true }),
  };
  const asSeen =
    seenAdmissions === undefined ? "attribute_not_exists(#admissions)" : "#admissions = :seen";
  // The name they go by now, unless there is none to give, in which case the
  // one the item already holds is better than a blank.
  const optional: [string, string | undefined][] = [
    ["displayName", displayName === "" ? undefined : displayName],
    ["invitedBy", via.invitedBy],
    ["viaInviteToken", via.inviteId],
  ];
  for (const [attribute, value] of optional) {
    if (value === undefined) continue;
    sets.push(`#${attribute} = :${attribute}`);
    names[`#${attribute}`] = attribute;
    values[`:${attribute}`] = value;
  }

  try {
    const done = await db.send(
      new UpdateCommand({
        TableName: table,
        Key: key,
        UpdateExpression: `SET ${sets.join(", ")} REMOVE #leftAt, #removedAt ADD #admissions :one`,
        ConditionExpression: allowsForRemoval
          ? `#status <> :active AND ${asSeen}`
          : `#status <> :active AND ${asSeen} AND (attribute_not_exists(#wasRemoved) OR #wasRemoved <> :removed)`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: "ALL_NEW",
      }),
    );
    return done.Attributes as MembershipItem;
  } catch (cause) {
    if (!isConditionFailure(cause)) throw cause;
    // Active already: somebody let them in a moment ago. Theirs stands.
    // Anything else is somebody let in and gone again since the caller
    // looked, and whichever way they went, this is not what puts them back.
    const held = await read<MembershipItem>(table, key.PK, key.SK, db);
    return held !== undefined && isActiveMember(held) ? held : null;
  }
}

/**
 * Count a use of the link. Best effort: by now the person is in, or at the
 * door, and a count that is one short is not worth failing that for. The
 * condition is so a link replaced a moment ago is not brought back as an
 * item holding nothing but a number.
 */
/**
 * Leave a request for an owner to answer, for somebody who may not walk in.
 * True when it is a new one.
 *
 * The one place a request is written, whether a link brought the person or
 * somebody named them (acceptInvite): the owner is shown the same thing
 * either way, and decides the same way.
 *
 * The first request stands, with the time it was first made, but never
 * without the mark. Whatever left an older request here, an owner must not be
 * shown somebody who was removed as though they were new.
 *
 * `prior` is what the caller read before it decided to come here, and the
 * person may have been removed since. So the record is read again once the
 * request is written, and the mark is set from that too. Written first and
 * read second because a removal marks the person and THEN takes away what
 * they left at the door (removeMember): a request that was not taken away
 * was written after the mark, and this reading comes after the writing.
 */
async function askAtTheDoor(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  displayName: string,
  via: { readonly invitedBy: UserId; readonly inviteId?: string },
  prior: MembershipItem | undefined,
  now: Instant,
  db: DynamoDBDocumentClient,
): Promise<boolean> {
  const pk = calendarPk(calendarId);
  const request: JoinRequestItem = {
    PK: pk,
    SK: SK.joinRequest(actor),
    entityType: "joinRequest",
    ...GSI1_KEYS.joinRequest(actor, calendarId),
    calendarId,
    userId: actor,
    displayName,
    requestedAt: now,
    ...(via.inviteId === undefined ? {} : { viaInviteToken: via.inviteId }),
    invitedBy: via.invitedBy,
    previouslyRemoved: prior?.wasRemoved === true,
  };
  let made = true;
  try {
    await db.send(
      new PutCommand({
        TableName: table,
        Item: request,
        ConditionExpression: "attribute_not_exists(SK)",
      }),
    );
  } catch (cause) {
    if (!isConditionFailure(cause)) throw cause;
    made = false;
  }
  const since = await read<MembershipItem>(table, pk, SK.member(actor), db);
  const marked = made && request.previouslyRemoved;
  if (!marked && (request.previouslyRemoved || since?.wasRemoved === true)) {
    await db
      .send(
        new UpdateCommand({
          TableName: table,
          Key: { PK: pk, SK: SK.joinRequest(actor) },
          UpdateExpression: "SET #mark = :yes",
          ConditionExpression: "attribute_exists(SK)",
          ExpressionAttributeNames: { "#mark": "previouslyRemoved" },
          ExpressionAttributeValues: { ":yes": true },
        }),
      )
      .catch((again: unknown) => {
        if (!isConditionFailure(again)) throw again;
      });
  }
  return made;
}

const countUse = (table: string, inviteId: string, db: DynamoDBDocumentClient): Promise<unknown> =>
  db
    .send(
      new UpdateCommand({
        TableName: table,
        Key: { PK: invitePk(inviteId), SK: SK.meta() },
        UpdateExpression: "ADD useCount :one",
        ConditionExpression: "attribute_exists(PK)",
        ExpressionAttributeValues: { ":one": 1 },
      }),
    )
    .catch(() => undefined);

export type JoinResult =
  | {
      readonly ok: true;
      readonly outcome: "joined" | "already";
      readonly calendar: CalendarItem;
      readonly membership: MembershipItem;
    }
  | { readonly ok: true; readonly outcome: "requested" }
  | Fail<404>;

/**
 * Use a link: come in, or ask to.
 *
 * `claimedName` is the sign-in provider's name for the caller, used only when
 * their profile has none. The profile's is the one they chose, and it is what
 * an owner has to recognise in "Waiting to join"; Apple's is often blank.
 *
 * Repeating this is harmless at every step. Already in: told so. Already
 * waiting: the first request stands, with the time it was first made. A link
 * is counted as used once for each person it brings to the door.
 */
export async function joinByInvite(
  table: string,
  token: unknown,
  actor: UserId,
  claimedName: string,
  now: Instant,
  db: DynamoDBDocumentClient = client(),
): Promise<JoinResult> {
  const found = await resolve(table, token, db);
  if (found === null) return GONE;
  const { inviteId, invite, calendar } = found;
  const calendarId = invite.calendarId;
  // A link hands the calendar's id to somebody outside it, as an invite by
  // name does, and their phone puts it in paths (isMintedId says why).
  if (!isAskableCalendarId(calendarId)) return GONE;
  const pk = calendarPk(calendarId);

  const [prior, profile] = await Promise.all([
    read<MembershipItem>(table, pk, SK.member(actor), db),
    read<UserProfileItem>(table, userPk(actor), SK.profile(), db),
  ]);
  if (prior !== undefined && isActiveMember(prior)) {
    return { ok: true, outcome: "already", calendar, membership: prior };
  }

  const chosen = typeof profile?.displayName === "string" ? profile.displayName.trim() : "";
  const displayName = chosen === "" ? claimedName : chosen;

  if (joinNeedsApproval(calendar, prior)) {
    const via = { invitedBy: invite.createdBy, inviteId };
    if (await askAtTheDoor(table, calendarId, actor, displayName, via, prior, now, db)) {
      await countUse(table, inviteId, db);
    }
    return { ok: true, outcome: "requested" };
  }

  const membership = await admit(
    table,
    calendarId,
    actor,
    displayName,
    { invitedBy: invite.createdBy, inviteId },
    prior,
    // Not somebody removed: they would have been sent to the door above.
    false,
    now,
    db,
  );
  if (membership === null) return GONE;
  // Somebody who asked while approval was on, and walks in now it is off, is
  // no longer waiting. Left behind, the request would sit in every owner's
  // list beside a member, and after a removal it would be one tap from
  // letting them back in without their asking again.
  await db.send(
    new DeleteCommand({ TableName: table, Key: { PK: pk, SK: SK.joinRequest(actor) } }),
  );
  await countUse(table, inviteId, db);
  return { ok: true, outcome: "joined", calendar, membership };
}

// --- asked by name (decisions 50 and 58) --------------------------------------
//
// A one-off event is in none of anybody's calendars. Its maker picks people,
// and each of them is kept an invite in their own partition: a record, not a
// link, so there is nothing to forward and nobody but the person named can
// use it. Saying yes is the same `admit` as every other way in.
//
// An ordinary calendar takes them too (decision 58, §7.1 B), and there an
// invite by name is worth exactly what the calendar's link is worth, to one
// person: whoever may hand out the link may ask, and saying yes brings the
// person to the same door, where "every joiner is approved" holds for
// somebody an owner named as it does for anybody else (§7.1). Nobody is ever
// asked to a person's own plans.

/** Who was asked, as the person asking is told. */
export interface Invited {
  readonly userId: UserId;
  readonly handle: string;
  /** Empty when they have never given a name. */
  readonly displayName: string;
  /** "member" when they were in already and nothing was written. */
  readonly state: "invited" | "member";
}

export type InviteByNameResult =
  | { readonly ok: true; readonly invited: Invited }
  | Fail<403 | 404 | 409 | 429>;

/**
 * How many people who are not their friends one person may ask to events in
 * an hour (decision 57).
 *
 * Friends are not counted: asking a friend is what the app is for. This is
 * for the two ways of reaching somebody who is not one, a friend request
 * they have not answered and "Let anyone invite me", where the only other
 * brake is the API's throttle, which is far above anything a person does.
 * Twenty covers an evening's planning with a handful of people just added.
 */
export const NON_FRIEND_INVITES_PER_HOUR = 20;

/**
 * Count one more non-friend asked by this person this hour, unless that
 * would be over the limit. False when it would.
 *
 * One item in their own partition, and no transaction. Starting a new hour
 * and counting on in the same one are each one conditional write, so two
 * asks at once cannot both take the last place. The new hour is tried first:
 * of two asks at the turn of the hour one starts it, and the other, finding
 * it started, counts on. Only a later hour starts the count again: an ask
 * stamped in the hour before, arriving after the turn, would otherwise put
 * the new hour's count back to one, so it is refused. Hours are counted by
 * the clock and not from the first ask, so a burst across the turn of the
 * hour can reach twice the limit. It is a brake and not a meter.
 */
async function spendNonFriendInvite(
  table: string,
  actor: UserId,
  now: Instant,
  db: DynamoDBDocumentClient,
): Promise<boolean> {
  const hour = now.slice(0, 13);
  const Key = { PK: userPk(actor), SK: SK.inviteLimit() };
  const names = { "#hour": "hour", "#asked": "asked" };
  const tried = async (command: UpdateCommand): Promise<boolean> => {
    try {
      await db.send(command);
      return true;
    } catch (cause) {
      if (!isConditionFailure(cause)) throw cause;
      return false;
    }
  };
  const countOn = (): Promise<boolean> =>
    tried(
      new UpdateCommand({
        TableName: table,
        Key,
        UpdateExpression: "SET #asked = #asked + :one",
        ConditionExpression: "#hour = :hour AND #asked < :max",
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: { ":one": 1, ":hour": hour, ":max": NON_FRIEND_INVITES_PER_HOUR },
      }),
    );
  const newHour = (): Promise<boolean> =>
    tried(
      new UpdateCommand({
        TableName: table,
        Key,
        UpdateExpression: "SET #hour = :hour, #asked = :one, entityType = :type, userId = :me",
        ConditionExpression: "attribute_not_exists(#hour) OR #hour < :hour",
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: { ":one": 1, ":hour": hour, ":type": "inviteLimit", ":me": actor },
      }),
    );
  return (await newHour()) || (await countOn());
}

/**
 * Ask somebody to a one-off event, by their handle.
 *
 * Anybody who is in the event may (decision 53): whoever made it, and any
 * guest who has said yes. Nobody outside it can, and what a guest can do
 * stops at asking: the person asked comes in as a member like them, by the
 * same `admit`, and no asking makes anybody an owner.
 *
 * The person is not added: they are kept an invite, and they come in when
 * they say yes, because a membership puts something in a person's agenda and
 * that is theirs to want (approveJoin says the same of a calendar).
 *
 * ONE THING STAYS WITH WHOEVER MADE THE EVENT: asking back somebody who was
 * removed from it. Saying yes to an invite skips approval, because being
 * named is the decision at the door. Removing somebody was the maker's
 * decision too, and a guest naming them again would undo it without the
 * maker. So a guest is refused, and `standing` refuses the same invite again
 * if one ever turned up.
 *
 * Asking twice is harmless. The first invite stands with the time it was
 * first made, and somebody already in is reported as in with nothing written.
 *
 * EACH ASKER'S INVITE IS THEIR OWN. Two people asking one person to the same
 * event leave two invites, and the person is shown the event once, under
 * whichever of them reaches (`reachedOf`). It was one invite for each event
 * at first, and whose it was then decided whether the person saw it: a
 * guest they had not said yes to could ask first and leave a friend's
 * asking with nothing to write, and making the friend's replace it only
 * moved the fault, since the friend could then leave and take it with them.
 * With one each there is nothing to replace, and an invite that has stopped
 * counting is in nobody's way.
 *
 * WHO CAN BE ASKED (decision 57). A friend, or somebody who has said that
 * anybody may ask them (decision 56): their invite is shown to them at once.
 * And somebody the asker has asked to be friends, who has not said yes: the
 * invite is kept for them and they are not shown it until they do (`reaching`
 * below says how). Anybody else is refused. Without this, one account could
 * put an event's name and its own in front of any other, as often as it
 * liked, and a handle is not hard to come by.
 *
 * Somebody asked and somebody who is a friend are answered alike, with
 * nothing to say the invite is being kept. An asker who had been ignored
 * would otherwise learn it here.
 *
 * The refusal says why, because the owner chose that it should (6 December
 * 2026): a name that vanished from "Invited" with no reason would be read as
 * a fault. What it gives away is that the handle is somebody's, which asking
 * them to be friends already tells anyone, and that they have not switched
 * on being asked by anybody. It carries no id and no name.
 *
 * It is asked after "they are already in", which is about the event and is
 * something whoever asks can see for themselves, and before everything else,
 * so that somebody who may not ask learns nothing more about the person.
 *
 * TWO LIMITS, both on asking somebody who is not a friend. No more than
 * KEPT_INVITES_MAX events and calendars may be asked of one person while a
 * friend request to them is unanswered: they are not shown those invites, so
 * nothing else would stop a request arriving with fifty. And no more than
 * NON_FRIEND_INVITES_PER_HOUR asks in an hour across everybody. The cap is
 * refused for good and the rate for now, so they are told apart by status as
 * well as by reason.
 *
 * NEITHER SAYS ANYTHING ABOUT WHAT BECAME OF AN INVITE, because neither is
 * worked out from invites. The cap is the asker's own tally of what they
 * have asked this person to (`keepPlace`), which only grows; the hour is
 * every ask, written or not. Counted from the invites still waiting, as both
 * first were, an asker at a limit could ask again and read off which of
 * their invites had been declined.
 */
export async function inviteByHandle(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  rawHandle: unknown,
  now: Instant,
  db: DynamoDBDocumentClient = client(),
  /**
   * Who the asker means, when their phone knows. A handle can change hands
   * between the moment somebody is picked and the moment the ask arrives,
   * and an invite cannot be taken back.
   */
  meant?: unknown,
  /**
   * Whether the asker's phone knew the person as removed when it asked.
   * False is "not as far as I knew", and an owner's ask that says so is not
   * what brings back somebody removed since. A build from before this says
   * nothing, and is taken at its word as it always was.
   */
  knewRemoved?: unknown,
): Promise<InviteByNameResult> {
  // Before anything is read or counted (isAskableCalendarId says why).
  if (!isAskableCalendarId(calendarId)) {
    return { ok: false, status: 404, detail: "that is not a calendar anybody can be asked to" };
  }
  const access = await accessTo(table, calendarId, actor, db);
  if (!access.ok) return { ok: false, status: 404, detail: access.detail };
  // After the membership check, so this is only ever said to the person
  // whose plans they are.
  if (isOwnPlansCalendarId(calendarId)) {
    return { ok: false, status: 409, detail: "nobody can be invited to your own plans" };
  }
  // Anybody in a one-off event may ask (decision 53). To an ordinary
  // calendar, whoever may hand out its link, and nobody else (`inviter`).
  const oneOff = isOneOffCalendarId(calendarId);
  if (!oneOff && !canInvite(access.calendar, access.membership)) {
    return {
      ok: false,
      status: 403,
      reason: "owners_only",
      detail: "only an owner may invite people to this calendar",
    };
  }
  const handle = typeof rawHandle === "string" ? normaliseHandle(rawHandle) : "";
  const holder = handle.length < HANDLE_MIN ? null : await holderOf(table, handle, db);
  if (holder === null) return { ok: false, status: 404, detail: "nobody has that handle" };
  if (holder.userId === actor) {
    return { ok: false, status: 409, detail: "that handle is your own" };
  }
  // The handle is somebody else's now, and nobody is asked. Who is told so,
  // and what it costs them, is decided below, so that it cannot be used to
  // try ids against a handle for nothing.
  const moved = typeof meant === "string" && meant !== "" && meant !== holder.userId;
  const MOVED = {
    ok: false,
    status: 409,
    reason: "handle_moved",
    detail: "that handle belongs to somebody else now",
  } as const;

  const invited = { userId: holder.userId, handle, displayName: holder.displayName };
  const theirs = await read<MembershipItem>(
    table,
    calendarPk(calendarId),
    SK.member(holder.userId),
    db,
  );
  // Somebody in the calendar already. Whoever is asking can see who is in
  // it, so which of the two answers they get tells them nothing new.
  if (isActiveMember(theirs)) {
    return moved ? MOVED : { ok: true, invited: { ...invited, state: "member" } };
  }
  // Nor does it tell anybody anything about their own friend: a friend's
  // handle is shown in the list of friends. This is the usual case, a friend
  // who has changed their handle, and whoever holds the old one now may be a
  // stranger to the asker, who would otherwise be told "they only take
  // invites from friends" about somebody who is one.
  if (moved && isMintedId(meant) && (await between(table, actor, meant as UserId, db)) === "friends") {
    return MOVED;
  }
  // A friend is the usual case, and the setting is then never read. Somebody
  // who has asked ME and had no answer is not somebody I have asked.
  const they = await between(table, actor, holder.userId, db);
  const open = they !== "friends" && (await takesInvitesFromAnybody(table, holder.userId, db));
  if (they === "none" && !open) {
    return {
      ok: false,
      status: 403,
      reason: "friends_only",
      detail: "they only take invites from friends",
    };
  }
  const TOO_MANY = {
    ok: false,
    status: 429,
    reason: "invite_rate",
    detail: "too many invites to people who are not your friends in the last hour; try again later",
  } as const;
  // Anybody else who is not a stranger to the holder is told, and for one
  // who is not the holder's friend it is one of the hour's asks.
  if (moved) {
    if (they !== "friends" && !(await spendNonFriendInvite(table, actor, now, db))) return TOO_MANY;
    return MOVED;
  }
  if (theirs?.wasRemoved === true && !isOwner(access.membership)) {
    return {
      ok: false,
      status: 403,
      reason: "removed",
      detail: "only an owner may ask back somebody who was removed",
    };
  }
  // An owner's ask is how somebody removed comes back, so it has to be an
  // ask made knowing of the removal. One that was made before it, and waited
  // on a phone or on the way here while the person was let in by somebody
  // else and removed, says it did not know, and is refused. Before the
  // limits: nothing is asked, so nothing is counted.
  const REMOVED_SINCE = {
    ok: false,
    status: 409,
    reason: "removed_since",
    detail: "they were removed after this was asked; ask again",
  } as const;
  if (knewRemoved === false && theirs?.status === "removed") return REMOVED_SINCE;

  // The limits on asking somebody who is not a friend.
  if (they !== "friends") {
    // Kept behind a friend request, so nothing they can see is growing. Only
    // then: for somebody open to anybody nothing is kept.
    if (!open && !(await keepPlace(table, actor, holder.userId, calendarId, db))) {
      return {
        ok: false,
        status: 403,
        reason: "invite_cap",
        detail: `you have asked them to ${KEPT_INVITES_MAX} things already; you can ask them to more once you are friends`,
      };
    }
    if (!(await spendNonFriendInvite(table, actor, now, db))) return TOO_MANY;
  }

  // What this ask knew goes on the invite, and is checked when the invite is
  // USED (`standing`): an ask back is one whose reading above found the
  // person removed, and it carries the count of admissions that reading
  // found. Nothing that happens between here and their yes can then make an
  // invite into an ask back: not the person being let in and removed while
  // this was on its way, and not a removal's taking-away arriving a moment
  // before or after the write. Only an owner gets this far for somebody who
  // has been removed.
  const askBack = theirs?.wasRemoved === true;
  const invite: PendingInviteItem = {
    PK: userPk(holder.userId),
    SK: SK.pendingInviteForUser(calendarId, actor),
    entityType: "pendingInvite",
    calendarId,
    userId: holder.userId,
    invitedBy: actor,
    invitedAt: now,
    ...(askBack ? { askedBack: theirs.admissions ?? 0 } : {}),
  };
  try {
    // The asker's own, and only if they have none: the first stands, with
    // the time it was first made. An ask back replaces whatever of theirs is
    // there, since an invite of theirs from before the removal says nothing
    // of it and would not be one.
    await db.send(
      new PutCommand({
        TableName: table,
        Item: invite,
        ...(askBack ? {} : { ConditionExpression: "attribute_not_exists(SK)" }),
      }),
    );
  } catch (cause) {
    if (!isConditionFailure(cause)) throw cause;
  }
  // The person may have been removed between the reading above and the
  // writing. The invite is then worth nothing to them, which is what keeps
  // them out; this second reading is so that whoever asked is TOLD, and is
  // not left looking at "Invited". Their own invite goes, since it could
  // never be used.
  const since = await read<MembershipItem>(table, calendarPk(calendarId), SK.member(holder.userId), db);
  if (since?.wasRemoved === true && !isActiveMember(since) && !madeKnowing(invite, since)) {
    await db.send(new DeleteCommand({ TableName: table, Key: { PK: invite.PK, SK: invite.SK } }));
    return REMOVED_SINCE;
  }
  return { ok: true, invited: { ...invited, state: "invited" } };
}

/**
 * Whether an invite was made knowing of the removal now on its person's
 * record: it says so, with the count of admissions its ask read, and the
 * record still holds that count. Let in and removed again since, and the
 * count has moved; made before any removal, and it says nothing.
 */
export const madeKnowing = (invite: PendingInviteItem, theirs: MembershipItem): boolean =>
  invite.askedBack !== undefined && invite.askedBack === (theirs.admissions ?? 0);

/**
 * Take a place among the few things one person may ask another to while
 * their friend request is unanswered. False when there is none left.
 *
 * One item in the ASKER's partition, holding the calendars asked to, and one
 * conditional write: there is room, or this calendar already has its place.
 * So asking again to the same thing is always let through, the count cannot
 * be passed by asks made at the same moment, and nothing the other person
 * does moves it: declining an invite, or somebody else's invite arriving,
 * leaves it as it was. Nor does calling an event off, or leaving it, make
 * room. It is a count of asking, and it starts again when the two become
 * friends (`clearRequests` in friends.ts), which is when it stops being
 * asked for.
 */
async function keepPlace(
  table: string,
  asker: UserId,
  invitee: UserId,
  calendarId: CalendarId,
  db: DynamoDBDocumentClient,
): Promise<boolean> {
  try {
    await db.send(
      new UpdateCommand({
        TableName: table,
        Key: { PK: userPk(asker), SK: SK.inviteTally(invitee) },
        UpdateExpression: "ADD #asked :this SET entityType = :type, userId = :me, otherId = :them",
        ConditionExpression:
          "attribute_not_exists(#asked) OR contains(#asked, :id) OR size(#asked) < :max",
        ExpressionAttributeNames: { "#asked": "calendars" },
        ExpressionAttributeValues: {
          ":this": new Set([calendarId]),
          ":id": calendarId,
          ":type": "inviteTally",
          ":me": asker,
          ":them": invitee,
          ":max": KEPT_INVITES_MAX,
        },
      }),
    );
    return true;
  } catch (cause) {
    if (!isConditionFailure(cause)) throw cause;
    return false;
  }
}

/**
 * An invite that can still be used, with what it is to: the calendar, and
 * the event it holds. Null for one that cannot.
 *
 * An invite is only as good as the event behind it. The calendar has to be a
 * one-off event's and still there, whoever asked has to be in it still, and
 * it has to hold an event that has not been called off. So cancelling or
 * deleting the event withdraws every invite to it at once, with nothing to
 * tidy: the records stay where they are and stop meaning anything. A guest
 * who leaves, or is removed, takes the invites they made with them the same
 * way, which is also how whoever made the event withdraws a guest's invites.
 *
 * And somebody who was removed from the event is let back by its maker's
 * invite and nobody else's (inviteByHandle says why), and by that only if it
 * was made knowing of the removal (`madeKnowing`). It is checked HERE, where
 * the invite is used and where it is listed, and not only where it is made
 * or when a removal tidies up, so that it holds whatever order the asking
 * and the removing happened in and however close together.
 */
async function standing(
  table: string,
  invite: PendingInviteItem,
  /** Whose invite it is: whoever's partition it was read from. */
  invitee: UserId,
  db: DynamoDBDocumentClient,
): Promise<{
  readonly calendar: CalendarItem;
  readonly asker: MembershipItem;
  /** The invitee's own record in the calendar, if they were ever in it. */
  readonly prior: MembershipItem | undefined;
  /** The event of a one-off. Null for an ordinary calendar. */
  readonly event: EventItem | null;
} | null> {
  if (isOwnPlansCalendarId(invite.calendarId)) return null;
  const oneOff = isOneOffCalendarId(invite.calendarId);
  const pk = calendarPk(invite.calendarId);
  const [calendar, asker, prior, event] = await Promise.all([
    read<CalendarItem>(table, pk, SK.meta(), db),
    read<MembershipItem>(table, pk, SK.member(invite.invitedBy), db),
    read<MembershipItem>(table, pk, SK.member(invitee), db),
    oneOff ? activeEventOf(table, pk, db) : undefined,
  ]);
  if (calendar === undefined || calendar.status !== "active") return null;
  if (asker === undefined || !isActiveMember(asker)) return null;
  if (prior?.wasRemoved === true && (!isOwner(asker) || !madeKnowing(invite, prior))) return null;
  if (!oneOff) {
    // An ordinary calendar (decision 58): the invite is worth something
    // while whoever made it may still hand out the calendar's link. So an
    // owner switching off "members may invite" withdraws every member's
    // invite at once, as replacing the link withdraws every copy of it.
    return canInvite(calendar, asker) ? { calendar, asker, prior, event: null } : null;
  }
  // The event's id is sent to the person asked, who is not in the calendar,
  // and their phone answers with it in a path (isMintedId).
  if (event === undefined || !isMintedId(event.eventId)) return null;
  return { calendar, asker, prior, event };
}

/**
 * The event a one-off calendar holds that has not been called off, if any.
 *
 * The app puts one event in such a calendar, but the API lets its maker add
 * more and cancel them, so the one that stands may have any number of dead
 * ones before it. The table does the looking (the filter), a page at a time.
 * Three pages is some thousands of events of an ordinary size, and the
 * reading stops there: the calendar is its maker's to fill, and this runs in
 * the request of whoever they asked. A page is a megabyte, so a maker who
 * puts three megabytes of cancelled events before the one that stands has
 * hidden it, from the people they asked themselves and nobody else.
 */
async function activeEventOf(
  table: string,
  pk: string,
  db: DynamoDBDocumentClient,
): Promise<EventItem | undefined> {
  let cursor: Record<string, unknown> | undefined;
  for (let page = 0; page < 3; page += 1) {
    const got = await db.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        FilterExpression: "#status = :active",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":pk": pk, ":prefix": SK_PREFIX.event, ":active": "active" },
        ConsistentRead: true,
        ...(cursor === undefined ? {} : { ExclusiveStartKey: cursor }),
      }),
    );
    const [event] = (got.Items ?? []) as EventItem[];
    if (event !== undefined) return event;
    cursor = got.LastEvaluatedKey;
    if (cursor === undefined) break;
  }
  return undefined;
}

/**
 * Do something for each of a list, a few at a time and not one after
 * another. What somebody is shown is worked out from every invite they hold,
 * and anybody may add to that, so reading them in turn would let a crowd of
 * strangers make one person's own list too slow to answer.
 */
async function eachOf<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>,
  atOnce = 25,
): Promise<R[]> {
  const out: R[] = [];
  for (let at = 0; at < items.length; at += atOnce) {
    out.push(...(await Promise.all(items.slice(at, at + atOnce).map(work))));
  }
  return out;
}

/**
 * Whether an invite has reached the person it is for: whether they are shown
 * it, and can say yes to it (decision 57).
 *
 * It has when whoever made it is their friend, or when they take invites
 * from anybody. An invite from somebody who has only asked to be friends is
 * kept and has not reached them. Saying yes to the request is what delivers
 * it, with nothing to write: this is asked afresh each time.
 *
 * So it follows the friendship both ways. An invite from somebody who stops
 * being a friend stops being shown, and is shown again if they are friends
 * again while the event still stands.
 *
 * The answer for one person is worked out once however many of their invites
 * are read, and the setting is read only if somebody is not a friend.
 */
const reaching = (
  table: string,
  invitee: UserId,
  db: DynamoDBDocumentClient,
): ((asker: UserId) => Promise<boolean>) => {
  let open: Promise<boolean> | undefined;
  const friends = new Map<UserId, Promise<boolean>>();
  return async (asker) => {
    let friend = friends.get(asker);
    if (friend === undefined) {
      friend = areFriends(table, invitee, asker, db);
      friends.set(asker, friend);
    }
    if (await friend) return true;
    open ??= takesInvitesFromAnybody(table, invitee, db);
    return open;
  };
};

/**
 * Every invite by name in somebody's own partition, whatever it is worth, or
 * only those to one calendar. Both keys an invite has had are found: the one
 * for each asker, and the older one for each calendar.
 */
async function invitesFor(
  table: string,
  invitee: UserId,
  db: DynamoDBDocumentClient,
  only?: CalendarId,
): Promise<PendingInviteItem[]> {
  const mine: PendingInviteItem[] = [];
  let cursor: Record<string, unknown> | undefined;
  do {
    const page = await db.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        ExpressionAttributeValues: {
          ":pk": userPk(invitee),
          ":prefix": only === undefined ? SK_PREFIX.pendingInviteForUser : SK.pendingInviteForUser(only),
        },
        // An invite made a moment ago has to be in it.
        ConsistentRead: true,
        ...(cursor === undefined ? {} : { ExclusiveStartKey: cursor }),
      }),
    );
    mine.push(...((page.Items ?? []) as PendingInviteItem[]));
    cursor = page.LastEvaluatedKey;
  } while (cursor !== undefined);
  // The prefix is the calendar's id, which is of one length for its kind,
  // so the second test drops nothing. It is here so that being wrong about
  // that could not hand somebody an invite to another calendar. The first
  // is for an invite written before ids were checked where they are asked:
  // one naming an id that is not an id is never read (isAskableCalendarId).
  return mine.filter(
    (invite) =>
      isAskableCalendarId(invite.calendarId) && (only === undefined || invite.calendarId === only),
  );
}

const forgetThese = (
  table: string,
  invites: readonly PendingInviteItem[],
  db: DynamoDBDocumentClient,
): Promise<unknown> =>
  eachOf(invites, (invite) =>
    db.send(new DeleteCommand({ TableName: table, Key: { PK: invite.PK, SK: invite.SK } })),
  );

/**
 * Take away every invite somebody has to one calendar, whoever made each.
 * Given the record of somebody removed, those made knowing of that removal
 * are left: they are what an owner did about it afterwards.
 */
export async function forgetInvites(
  table: string,
  invitee: UserId,
  calendarId: CalendarId,
  db: DynamoDBDocumentClient,
  removed?: MembershipItem,
): Promise<void> {
  const theirs = await invitesFor(table, invitee, db, calendarId);
  await forgetThese(
    table,
    removed === undefined ? theirs : theirs.filter((invite) => !madeKnowing(invite, removed)),
    db,
  );
}

/**
 * Take away the invites somebody has to one calendar that have reached them,
 * and leave any that has not.
 *
 * This is what the person's OWN doing removes: saying yes, saying no, and
 * leaving. One being kept for a friend request they have not answered is not
 * theirs to remove, because they have never been shown it. If it went, the
 * number beside that request would drop as they answered, and they could
 * work out what they had been asked to by answering one thing at a time and
 * watching it. It stays, and is shown if they accept the request.
 */
export async function forgetReached(
  table: string,
  invitee: UserId,
  calendarId: CalendarId,
  db: DynamoDBDocumentClient,
): Promise<void> {
  const theirs = await invitesFor(table, invitee, db, calendarId);
  await forgetThese(table, await reachedAmong(table, invitee, theirs, db), db);
}

/** Of these invites, the ones whose maker has reached the person (`reaching`). */
async function reachedAmong(
  table: string,
  invitee: UserId,
  invites: readonly PendingInviteItem[],
  db: DynamoDBDocumentClient,
): Promise<PendingInviteItem[]> {
  const reaches = reaching(table, invitee, db);
  const askers = [...new Set(invites.map((invite) => invite.invitedBy))];
  const does = new Map(
    await eachOf(askers, async (asker) => [asker, await reaches(asker)] as const),
  );
  return invites.filter((invite) => does.get(invite.invitedBy) === true);
}

type Standing = NonNullable<Awaited<ReturnType<typeof standing>>>;

/**
 * Of these invites, the ones that have reached the person and can be used:
 * one for each calendar, the earliest that counts. Several people may have
 * asked somebody to the same thing, and they are shown it once.
 *
 * Something they are in already is not something they are asked to. An
 * invite to it can be left over, since their saying yes to one person's
 * invite leaves another's that had not reached them (forgetReached).
 */
async function reachedOf(
  table: string,
  invitee: UserId,
  invites: readonly PendingInviteItem[],
  db: DynamoDBDocumentClient,
): Promise<Array<{ readonly invite: PendingInviteItem; readonly found: Standing }>> {
  const toEach = new Map<CalendarId, PendingInviteItem[]>();
  const reached = await reachedAmong(table, invitee, invites, db);
  for (const invite of reached.sort((a, b) => (a.invitedAt < b.invitedAt ? -1 : 1))) {
    toEach.set(invite.calendarId, [...(toEach.get(invite.calendarId) ?? []), invite]);
  }
  const picked = await eachOf([...toEach.values()], async (inOrder) => {
    for (const invite of inOrder) {
      const found = await standing(table, invite, invitee, db);
      if (found === null) continue;
      if (found.prior !== undefined && isActiveMember(found.prior)) return null;
      return { invite, found };
    }
    return null;
  });
  return picked.filter((one): one is NonNullable<typeof one> => one !== null);
}

/**
 * How many invites each of these people has made me that are being kept
 * until I say yes to their friend request.
 *
 * This is the one thing I am told about them: a number beside the request,
 * "they have invited you to 2 events". Not which events, or when, or where.
 * Those come with the invites themselves once we are friends.
 *
 * What is counted is what the cap counts: the things in that person's own
 * tally of what they have asked me to (`keepPlace`), for which I still hold
 * their invite and it would still be worth something (`standing`). So the
 * number is never more than the cap, whatever else of theirs I hold: an
 * invite made while we were friends, or while I took invites from anybody,
 * was shown to me then, is hidden now, and comes back with the friendship
 * without being promised here.
 *
 * And nothing I do moves it. It does not go down when somebody else's invite
 * to the same thing reaches me, when I say yes or no to that one, or when I
 * leave (`forgetReached`). It did, as first built, and a number that answers
 * to what I do is a way to find out what it is counting. It goes down when
 * its sender calls the event off or leaves it, and it is nought for somebody
 * who takes invites from anybody, whose invites are listed on their own.
 */
export async function keptInvites(
  table: string,
  me: UserId,
  from: readonly UserId[],
  db: DynamoDBDocumentClient = client(),
): Promise<Map<UserId, KeptCount>> {
  const counts = new Map<UserId, KeptCount>();
  if (from.length === 0) return counts;
  const asked = new Set(from);
  const theirs = new Map<UserId, PendingInviteItem[]>();
  for (const invite of await invitesFor(table, me, db)) {
    if (!asked.has(invite.invitedBy)) continue;
    theirs.set(invite.invitedBy, [...(theirs.get(invite.invitedBy) ?? []), invite]);
  }
  const reaches = reaching(table, me, db);
  await eachOf([...theirs], async ([asker, invites]) => {
    if (await reaches(asker)) return;
    const tally = await read<InviteTallyItem>(table, userPk(asker), SK.inviteTally(me), db);
    if (tally === undefined) return;
    // One for each thing in the tally, whichever key its invite has.
    const kept = new Map<CalendarId, PendingInviteItem>();
    for (const invite of invites) {
      if (tally.calendars.has(invite.calendarId)) kept.set(invite.calendarId, invite);
    }
    let events = 0;
    let calendars = 0;
    for (const found of await Promise.all(
      [...kept.values()].map((invite) => standing(table, invite, me, db)),
    )) {
      if (found === null) continue;
      if (found.event === null) calendars += 1;
      else events += 1;
    }
    if (events + calendars > 0) counts.set(asker, { events, calendars });
  });
  return counts;
}

/** How many of each kind one person's kept invites are to. */
export interface KeptCount {
  readonly events: number;
  readonly calendars: number;
}

/**
 * What somebody asked to a one-off event is told before they answer.
 *
 * More than a link's preview gives, and deliberately: this person was chosen
 * by name, so they are shown what they are being asked to. Still not who else
 * is coming, which is for people who are.
 */
export interface WaitingInvite {
  readonly calendarId: CalendarId;
  readonly eventId: EventId;
  readonly title: string;
  readonly time: EventTime;
  readonly locationName?: string;
  /** Empty when they have never given a name. */
  readonly invitedByName: string;
  readonly invitedAt: Instant;
}

/**
 * The caller's own invites that have reached them and can still be used,
 * soonest event first. One being kept for a friend request they have not
 * answered is not here (`reaching`); `keptInvites` counts those.
 */
export async function waitingInvites(
  table: string,
  actor: UserId,
  db: DynamoDBDocumentClient = client(),
): Promise<WaitingInvite[]> {
  const out: WaitingInvite[] = [];
  // An ordinary calendar's are listed on their own (waitingCalendarInvites).
  const mine = (await invitesFor(table, actor, db)).filter((i) => isOneOffCalendarId(i.calendarId));
  for (const { invite, found } of await reachedOf(table, actor, mine, db)) {
    if (found.event === null) continue;
    const { asker, event } = found;
    out.push({
      calendarId: invite.calendarId,
      eventId: event.eventId,
      title: event.title,
      time: event.time,
      ...(event.location?.name === undefined ? {} : { locationName: event.location.name }),
      invitedByName: asker.displayName,
      invitedAt: invite.invitedAt,
    });
  }
  return out.sort((a, b) => (a.time.startUtc < b.time.startUtc ? -1 : 1));
}

/**
 * What somebody asked by name to an ordinary calendar is told before they
 * answer (decision 58).
 *
 * Exactly what the calendar's link would tell them (InvitePreview): its name
 * and dates, how many people and events, who asked, and whether saying yes
 * lets them in or leaves them waiting for an owner. No member list and no
 * event. The calendar's id as well, which a link's preview holds back: it is
 * what they answer with, and it opens nothing to somebody who is not in.
 */
export interface WaitingCalendarInvite {
  readonly calendarId: CalendarId;
  readonly name: string;
  readonly mode: CalendarItem["mode"];
  readonly startDate?: string;
  readonly endDate?: string;
  readonly memberCount: number;
  readonly eventCount: number;
  /** Empty when they have never given a name. */
  readonly invitedByName: string;
  readonly invitedAt: Instant;
  readonly requiresApproval: boolean;
}

/**
 * The caller's own invites to ordinary calendars that have reached them and
 * can still be used, newest first. Kept apart from the one-off events so
 * that a phone from before decision 58 is sent nothing it does not expect.
 */
export async function waitingCalendarInvites(
  table: string,
  actor: UserId,
  db: DynamoDBDocumentClient = client(),
): Promise<WaitingCalendarInvite[]> {
  const mine = (await invitesFor(table, actor, db)).filter((i) => !isOneOffCalendarId(i.calendarId));
  const usable = (await reachedOf(table, actor, mine, db)).filter((one) => one.found.event === null);
  // A few at a time, like the rest of what somebody is shown (eachOf), and
  // each count stops after three pages: the calendar is somebody else's.
  const each = await eachOf(usable, async ({ invite, found }) => {
    const { calendar, asker, prior } = found;
    const [memberCount, eventCount, atTheDoor] = await Promise.all([
      countActive(table, invite.calendarId, SK_PREFIX.member, db, 3),
      countActive(table, invite.calendarId, SK_PREFIX.event, db, 3),
      read<JoinRequestItem>(table, calendarPk(invite.calendarId), SK.joinRequest(actor), db),
    ]);
    // They have asked to join this calendar already and an owner has not
    // answered. Another invite to it is not a second thing to answer while
    // saying yes would only bring them to the same door. If the owner says
    // no it is shown again. And it is shown where yes would let them
    // straight in: approval switched off since they asked.
    if (atTheDoor !== undefined && joinNeedsApproval(calendar, prior)) return null;
    return {
      calendarId: invite.calendarId,
      name: calendar.name,
      mode: calendar.mode,
      ...(calendar.startDate === undefined ? {} : { startDate: calendar.startDate }),
      ...(calendar.endDate === undefined ? {} : { endDate: calendar.endDate }),
      memberCount,
      eventCount,
      invitedByName: asker.displayName,
      invitedAt: invite.invitedAt,
      requiresApproval: joinNeedsApproval(calendar, prior),
    };
  });
  return each
    .filter((one): one is WaitingCalendarInvite => one !== null)
    .sort((a, b) => (a.invitedAt > b.invitedAt ? -1 : 1));
}

export type AcceptResult =
  | {
      readonly ok: true;
      readonly outcome: "joined" | "already";
      readonly calendar: CalendarItem;
      readonly membership: MembershipItem;
    }
  /** An ordinary calendar that approves who joins: asked, and waiting. */
  | { readonly ok: true; readonly outcome: "requested" }
  | Fail<404>;

/**
 * Say yes to an invite by name.
 *
 * The caller names the calendar and nothing else. What lets them in is the
 * invite in their own partition, which only somebody in that event could
 * have put there, so a calendar id seen or guessed opens nothing: with no
 * invite, the answer is the same 404 as for an id that never existed.
 *
 * `joinNeedsApproval` is not asked. Approval is an owner deciding about a
 * person a link brought; here somebody in the event named the person, which
 * the event's maker allowed by making a one-off event (decision 53). Somebody
 * removed before is the exception, and only the maker's own invite lets them
 * back: removing a person deletes any invite still waiting for them
 * (removeMember), and `standing` refuses one a guest made afterwards.
 *
 * The membership first and the invite's removal second, as for a request:
 * stopping between the two leaves an invite beside a member, and saying yes
 * again finds them in and tidies it.
 *
 * AN ORDINARY CALENDAR (decision 58) is the other case, and there approval IS
 * asked, exactly as a link asks it: an invite by name is the link addressed
 * to one person, and "every joiner is approved, even the owner's own
 * invitees" (§7.1) is what lets an owner allow members to invite at all. So
 * saying yes either lets the person in or leaves a request for an owner,
 * through the same two functions a link uses, and the invite is used up
 * either way. Saying yes again while the request waits is told "requested"
 * again, so that a lost answer does not read as the invite having gone.
 */
export async function acceptInvite(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  claimedName: string,
  now: Instant,
  db: DynamoDBDocumentClient = client(),
): Promise<AcceptResult> {
  if (isOwnPlansCalendarId(calendarId) || !isAskableCalendarId(calendarId)) return GONE;
  const pk = calendarPk(calendarId);

  // The record of them first, and what there is to act on second: `admit`
  // is told what was read here, and says why the order matters.
  const [prior, profile] = await Promise.all([
    read<MembershipItem>(table, pk, SK.member(actor), db),
    read<UserProfileItem>(table, userPk(actor), SK.profile(), db),
  ]);
  const mine = await invitesFor(table, actor, db, calendarId);
  // Every invite to it that has reached them goes once one is used, whoever
  // made each. One that has not is left where it is (forgetReached).
  const reached = await reachedAmong(table, actor, mine, db);
  const tidy = (): Promise<unknown> => forgetThese(table, reached, db);
  // In already. Said to any member, whatever invites there are or are not.
  const already = async (membership: MembershipItem): Promise<AcceptResult> => {
    const calendar = await read<CalendarItem>(table, pk, SK.meta(), db);
    if (calendar === undefined || calendar.status !== "active") return GONE;
    await tidy();
    return { ok: true, outcome: "already", calendar, membership };
  };

  if (prior !== undefined && isActiveMember(prior)) return already(prior);
  // One being kept until they answer a friend request cannot be used. They
  // are not shown it, so a yes to it could only come from a calendar id
  // learned some other way, and the answer is the one for no invite at all.
  // So it is the earliest of theirs that has reached them and still counts.
  const [usable] = await reachedOf(table, actor, reached, db);
  if (usable === undefined) {
    // Two yeses sent together: the other one has let them in since the
    // record was read, and an invite to something they are in is not one
    // they can use (reachedOf). They are in, and are told so.
    const since = await read<MembershipItem>(table, pk, SK.member(actor), db);
    if (since !== undefined && isActiveMember(since)) return already(since);
    // With nothing they can use, the answer is about their own request and
    // nothing else: one left by an earlier yes is still waiting, and whether
    // an invite they cannot use is also here changes nothing they are told.
    const waiting = isOneOffCalendarId(calendarId)
      ? undefined
      : await read<JoinRequestItem>(table, pk, SK.joinRequest(actor), db);
    return waiting === undefined ? GONE : { ok: true, outcome: "requested" };
  }
  const { invite, found } = usable;

  const chosen = typeof profile?.displayName === "string" ? profile.displayName.trim() : "";
  const displayName = chosen === "" ? claimedName : chosen;
  const ordinary = found.event === null;
  if (ordinary && joinNeedsApproval(found.calendar, prior)) {
    await askAtTheDoor(table, calendarId, actor, displayName, { invitedBy: invite.invitedBy }, prior, now, db);
    await tidy();
    return { ok: true, outcome: "requested" };
  }
  const membership = await admit(
    table,
    calendarId,
    actor,
    displayName,
    { invitedBy: invite.invitedBy },
    prior,
    // Somebody removed is let in here only by an owner's own invite, made
    // knowing of the removal, which `standing` has just checked. That is
    // the removal read above. Let in and removed again since that reading
    // is a different matter, and is refused (admit).
    prior?.wasRemoved === true,
    now,
    db,
  );
  if (membership === null) return GONE;
  // As for a link: somebody who asked while approval was on, and walks in
  // now it is off, is no longer waiting (joinByInvite says why).
  if (ordinary) {
    await db.send(
      new DeleteCommand({ TableName: table, Key: { PK: pk, SK: SK.joinRequest(actor) } }),
    );
  }
  await tidy();
  return { ok: true, outcome: "joined", calendar: found.calendar, membership };
}

/**
 * Say no. Every invite to it that they have been shown goes, whoever made
 * each, and nothing else changes; nothing to decline is success. One being
 * kept for a friend request they have not answered stays (forgetReached
 * says why), so saying yes to that request can put the same event in front
 * of them again, asked by somebody else. It deletes from the caller's own
 * partition and no other.
 */
export async function declineInvite(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  db: DynamoDBDocumentClient = client(),
): Promise<{ readonly ok: true }> {
  if (isAskableCalendarId(calendarId)) await forgetReached(table, actor, calendarId, db);
  return { ok: true };
}

// --- answering somebody at the door -------------------------------------------

export type AdmitResult =
  | { readonly ok: true; readonly membership: MembershipItem }
  | Fail<403 | 404 | 409>;

/**
 * An owner lets in somebody who asked.
 *
 * Only somebody who asked. There is no adding a person who has not, because
 * a membership puts a calendar in that person's list, and that is theirs to
 * want. Already a member is success, since the queue repeats a write until
 * it is told so (§5.3).
 *
 * The membership first and the request's removal second: stopping between
 * the two leaves a request beside an active member, which the repeat tidies.
 */
export async function approveJoin(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  userId: UserId,
  now: Instant,
  db: DynamoDBDocumentClient = client(),
  /**
   * Which request the owner is answering: the time it was made, as their
   * phone was shown it. An approval names a person, and the person may have
   * been let in, removed, and have asked again since the owner tapped. The
   * request waiting now is then a different one, made by somebody the owner
   * has since removed, and the approval is not an answer to it. A build from
   * before this says nothing and answers whatever request is there.
   */
  answering?: unknown,
): Promise<AdmitResult> {
  const access = await accessTo(table, calendarId, actor, db);
  if (!access.ok) return { ok: false, status: 404, detail: access.detail };
  if (!isOwner(access.membership)) {
    return { ok: false, status: 403, detail: "only an owner may let somebody in" };
  }

  const pk = calendarPk(calendarId);
  // One after the other, the record of them first: `admit` is told what was
  // read here, and says why the order matters.
  const target = await read<MembershipItem>(table, pk, SK.member(userId), db);
  const request = await read<JoinRequestItem>(table, pk, SK.joinRequest(userId), db);
  const tidy = (): Promise<unknown> =>
    db.send(new DeleteCommand({ TableName: table, Key: { PK: pk, SK: SK.joinRequest(userId) } }));

  if (target !== undefined && isActiveMember(target)) {
    if (request !== undefined) await tidy();
    return { ok: true, membership: target };
  }
  if (request === undefined) {
    return { ok: false, status: 404, detail: "nobody with that id has asked to join" };
  }
  if (typeof answering === "string" && answering !== "" && answering !== request.requestedAt) {
    // The answer for no request, because the one that was answered has gone.
    return { ok: false, status: 404, detail: "that request has gone; another has been made since" };
  }

  const membership = await admit(
    table,
    calendarId,
    userId,
    request.displayName,
    { invitedBy: request.invitedBy, inviteId: request.viaInviteToken },
    target,
    // An owner is letting them in, which is how somebody removed comes back:
    // from the removal read above, and not from one made since.
    true,
    now,
    db,
  );
  if (membership === null) {
    if (isOwnPlansCalendarId(calendarId)) {
      return { ok: false, status: 409, detail: "nobody can be invited to your own plans" };
    }
    // Let in by another owner and removed again while this was on its way.
    // The request it was answering went with them.
    return { ok: false, status: 404, detail: "nobody with that id has asked to join" };
  }
  await tidy();
  return { ok: true, membership };
}

export type DeclineResult = { readonly ok: true } | Fail<403 | 404>;

/**
 * An owner says no. The request goes and nothing else changes: declining is
 * not removal, so it leaves no mark on the person, and they may ask again
 * with a link that still works (§8.4). Nothing to decline is success.
 */
export async function declineJoin(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  userId: UserId,
  db: DynamoDBDocumentClient = client(),
): Promise<DeclineResult> {
  const access = await accessTo(table, calendarId, actor, db);
  if (!access.ok) return { ok: false, status: 404, detail: access.detail };
  if (!isOwner(access.membership)) {
    return { ok: false, status: 403, detail: "only an owner may turn somebody away" };
  }
  await db.send(
    new DeleteCommand({
      TableName: table,
      Key: { PK: calendarPk(calendarId), SK: SK.joinRequest(userId) },
    }),
  );
  return { ok: true };
}
