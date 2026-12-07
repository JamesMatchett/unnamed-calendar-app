/**
 * Friends: who has asked whom, and who said yes (§7.3, decision 54).
 *
 * Until this existed a friend request never left the phone that made it, so
 * the server could not tell a friend from a stranger and could not be asked
 * to. One rule reads a friendship: who may be asked to a one-off event, and
 * when they are shown the invite (invites.ts, decision 57). It asks `between`
 * and `areFriends`.
 *
 * WHAT IS KEPT. For each pair, at most one item on each side, in the
 * partition of the person whose side it is, and a list entry for a request:
 *
 *   USER#{me} / FRIEND#{them}       my own yes to them.
 *   USER#{them} / FRIENDREQ#{me}    what they are shown while mine waits.
 *
 * WHAT MAKES TWO PEOPLE FRIENDS is each holding a side that names the other.
 * One side alone is a request not yet answered.
 *
 * A SIDE IS WRITTEN BY ITS OWNER AND NOBODY ELSE. Asking writes mine;
 * accepting writes mine. The other person can delete my side, which is how
 * removing me works, and can do nothing else to it. So nobody is made a
 * friend by what the other person does: there is no write of theirs that
 * could. It is also why there is no status on the item. A status would have
 * to be turned over by the other person's accepting, which is two writes to
 * two items with no transaction to join them, and every way of stopping
 * between the two leaves one side saying something the other does not.
 *
 * The FRIENDREQ item proves nothing and nothing rests on it. It is a list
 * entry, and the place an ignored request is remembered.
 *
 * WHAT A STRANGER LEARNS. Asking by handle answers with an id and a name,
 * which is what `holderOf` gives for a handle and what asking somebody to a
 * one-off event has answered with since decision 50. It answers that way
 * whether the request is new, was already waiting, or was ignored long ago,
 * so asking twice measures nothing. Somebody who has not said yes is shown
 * as the handle and name they had when the side was written: only a friend,
 * checked on both sides, has their profile read afresh, so nobody follows a
 * person to a new handle by leaving a request standing or by holding on to
 * a side after being removed. And nobody is ever told no. Ignoring a request
 * changes nothing the asker can see.
 *
 * NO TRANSACTIONS, for the reason createCalendar gives: the test engine has
 * none. Each operation is ordered so that stopping after any of its writes
 * leaves two people who are friends only if both said so, and so that the
 * same call sent again finishes it. The orders are on the functions.
 *
 * ONE PERSON'S OWN CALLS ARE NOT PUT IN ORDER. If my accept and my removal
 * of the same person are both in flight, whichever writes last stands. The
 * phone sends its queue one write at a time, so this takes two devices or a
 * call that outlived its timeout, and what stands is still something I sent.
 */

import type { FriendItem, FriendRequestItem, Instant, UserId } from "@calder/core";
import { HANDLE_MIN, SK, SK_PREFIX, normaliseHandle, userPk } from "@calder/core";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

import { client } from "./db.js";
import { type Person, holderOf, whoIs } from "./profile.js";

interface Fail<S extends number> {
  readonly ok: false;
  readonly status: S;
  readonly detail: string;
}

/** Somebody in one of my three lists. */
export interface FriendView {
  readonly userId: UserId;
  /** Null for somebody who had no handle when this was written down. */
  readonly handle: string | null;
  readonly displayName: string;
  /** When we became friends, or when the request was made. */
  readonly since: Instant;
}

export interface FriendLists {
  /** People I am friends with, by name. Handle and name as they are today. */
  readonly friends: FriendView[];
  /** People I have said yes to who have not. Handle and name as they were then. */
  readonly sent: FriendView[];
  /** People who asked me and are waiting for an answer, newest first. */
  readonly waiting: FriendView[];
}

export type AskResult =
  | {
      readonly ok: true;
      readonly person: {
        readonly userId: UserId;
        readonly handle: string;
        readonly displayName: string;
        /** `friends` when they had already asked me, so my asking was the yes. */
        readonly state: "requested" | "friends";
      };
    }
  | Fail<404 | 409>;

export type AcceptFriendResult =
  | { readonly ok: true; readonly friend: FriendView }
  | Fail<404>;

const isConditionFailure = (cause: unknown): boolean =>
  cause instanceof Error && cause.name === "ConditionalCheckFailedException";

/** Run a conditional write, and say whether its condition held. */
async function held(write: Promise<unknown>): Promise<boolean> {
  try {
    await write;
    return true;
  } catch (cause) {
    if (!isConditionFailure(cause)) throw cause;
    return false;
  }
}

const sideKey = (owner: UserId, other: UserId) => ({ PK: userPk(owner), SK: SK.friend(other) });
const requestKey = (to: UserId, from: UserId) => ({ PK: userPk(to), SK: SK.friendRequest(from) });

/** `owner`'s side with `other`, read consistently. */
async function side(
  table: string,
  owner: UserId,
  other: UserId,
  db: DynamoDBDocumentClient,
): Promise<FriendItem | undefined> {
  const got = await db.send(
    new GetCommand({ TableName: table, Key: sideKey(owner, other), ConsistentRead: true }),
  );
  return got.Item as FriendItem | undefined;
}

/**
 * Write my side, unless I hold one already. True if this call wrote it.
 *
 * The first one stands, with its date and the handle and name it was made
 * with, so that asking again cannot be used to look at somebody afresh.
 */
const sayYes = (
  table: string,
  me: UserId,
  them: Person,
  now: Instant,
  db: DynamoDBDocumentClient,
): Promise<boolean> => {
  const mine: FriendItem = {
    ...sideKey(me, them.userId),
    entityType: "friend",
    userId: me,
    friendId: them.userId,
    since: now,
    handle: them.handle,
    displayName: them.displayName,
  };
  return held(
    db.send(
      new PutCommand({
        TableName: table,
        Item: mine,
        ConditionExpression: "attribute_not_exists(SK)",
      }),
    ),
  );
};

/**
 * What there is between two people, as `a` stands to `b`.
 *
 *   "friends"  each holds a side naming the other.
 *   "asked"    `a` holds one and `b` does not: `a` has asked, and `b` has not
 *              said yes. Whether `b` has seen the request, left it, or
 *              ignored it for good is not told apart here, on purpose:
 *              anything `a` could do that turned on the difference would
 *              tell `a` they had been ignored.
 *   "none"     `a` holds no side. That `b` may have asked `a` is not `a`
 *              having said anything.
 *
 * This is the question any rule about friends must ask. The lists a person
 * is shown are drawn from the same two items, and are not a second answer.
 */
export async function between(
  table: string,
  a: UserId,
  b: UserId,
  db: DynamoDBDocumentClient = client(),
): Promise<"friends" | "asked" | "none"> {
  if (a === b) return "none";
  const [ours, theirs] = await Promise.all([side(table, a, b, db), side(table, b, a, db)]);
  if (ours === undefined) return "none";
  return theirs === undefined ? "asked" : "friends";
}

/** Whether two people are friends: each holds a side naming the other. */
export async function areFriends(
  table: string,
  a: UserId,
  b: UserId,
  db: DynamoDBDocumentClient = client(),
): Promise<boolean> {
  return (await between(table, a, b, db)) === "friends";
}

/**
 * Take a request out of `to`'s list, unless they ignored it.
 *
 * An ignored one stays for good. It is what stops the same person asking
 * again and again, and removing it here would let a cancel followed by a new
 * request put them back in front of somebody who had already said nothing.
 */
const withdrawRequest = (
  table: string,
  to: UserId,
  from: UserId,
  db: DynamoDBDocumentClient,
): Promise<boolean> =>
  held(
    db.send(
      new DeleteCommand({
        TableName: table,
        Key: requestKey(to, from),
        ConditionExpression: "attribute_not_exists(ignoredAt)",
      }),
    ),
  );

/**
 * The two are friends, so any request between them is moot, ignored or not.
 *
 * So is what either asked the other to while they were not (decision 57):
 * that tally caps the invites kept behind an unanswered request, and there
 * is no longer one. Left behind, it would be counted against a new request
 * if the friendship ever ended.
 */
const clearRequests = (
  table: string,
  a: UserId,
  b: UserId,
  db: DynamoDBDocumentClient,
): Promise<unknown> =>
  Promise.all([
    db.send(new DeleteCommand({ TableName: table, Key: requestKey(a, b) })),
    db.send(new DeleteCommand({ TableName: table, Key: requestKey(b, a) })),
    db.send(new DeleteCommand({ TableName: table, Key: { PK: userPk(a), SK: SK.inviteTally(b) } })),
    db.send(new DeleteCommand({ TableName: table, Key: { PK: userPk(b), SK: SK.inviteTally(a) } })),
  ]);

/**
 * Ask whoever holds a handle to be friends.
 *
 * My side is written first, and it is the only thing here that counts. Then
 * their side is looked for. If they hold one, they had already asked me (or
 * never stopped wanting to be friends), my asking was the yes, and we are
 * friends from the moment my side landed: making one of two people who each
 * added the other go and find a request would be asking the same question
 * twice. If they hold none, a request is left in their list.
 *
 * Stopping after my side and before the request leaves me showing a request
 * they were never shown, and asking again leaves it. Both writes are
 * conditional on nothing being there, so the first asking stands and a
 * request they ignored stays ignored.
 *
 * Two people asking each other in the same moment each write a side and then
 * read the other's, and both reads are consistent, so at least one of them
 * sees both sides. Neither can be left waiting on the other.
 *
 * A person with no handle of their own cannot ask. The handle is how the
 * person asked can tell who this is, and a request that shows only a name
 * anybody could have typed is not one they can judge.
 */
export async function askFriend(
  table: string,
  me: UserId,
  rawHandle: unknown,
  now: Instant,
  db: DynamoDBDocumentClient = client(),
): Promise<AskResult> {
  const handle = typeof rawHandle === "string" ? normaliseHandle(rawHandle) : "";
  const holder = handle.length < HANDLE_MIN ? null : await holderOf(table, handle, db);
  if (holder === null) return { ok: false, status: 404, detail: "nobody has that handle" };
  if (holder.userId === me) return { ok: false, status: 409, detail: "that handle is your own" };
  const them: Person = { userId: holder.userId, handle, displayName: holder.displayName };

  const asker = await whoIs(table, me, db);
  if (asker === null || asker.handle === null) {
    return { ok: false, status: 409, detail: "choose a handle of your own before adding people" };
  }

  await sayYes(table, me, them, now, db);
  const person = { userId: them.userId, handle, displayName: them.displayName };

  if ((await side(table, them.userId, me, db)) !== undefined) {
    await clearRequests(table, me, them.userId, db);
    return { ok: true, person: { ...person, state: "friends" } };
  }

  const request: FriendRequestItem = {
    ...requestKey(them.userId, me),
    entityType: "friendRequest",
    userId: them.userId,
    fromUserId: me,
    handle: asker.handle,
    displayName: asker.displayName,
    requestedAt: now,
  };
  await held(
    db.send(
      new PutCommand({
        TableName: table,
        Item: request,
        ConditionExpression: "attribute_not_exists(SK)",
      }),
    ),
  );
  return { ok: true, person: { ...person, state: "requested" } };
}

/**
 * Say yes to the request one person sent me.
 *
 * By their id, which the list gave, and not by handle: a handle can change
 * hands between the list being drawn and the button being pressed, and a yes
 * must go to the person who asked. It never makes a request of its own. With
 * no side of theirs to answer, the reply is one 404, whether they never
 * asked, have cancelled, or the id is nobody's, and any entry of theirs still
 * in my list is taken out so it is not offered again.
 *
 * Their side is looked for, mine is written, and theirs is looked for again.
 * The second look is for a cancel that crossed this call: without it my side
 * would be left standing for somebody who has withdrawn, and they would be
 * friends with me the moment they next asked, on a yes I gave to a request
 * that no longer existed. If theirs has gone, the side this call wrote is
 * taken back. A side of mine from before this call is left: that one is a
 * request I made myself.
 */
export async function acceptFriend(
  table: string,
  me: UserId,
  them: UserId,
  now: Instant,
  db: DynamoDBDocumentClient = client(),
): Promise<AcceptFriendResult> {
  const none: Fail<404> = { ok: false, status: 404, detail: "no request from them to accept" };
  if (them === me) return none;
  if ((await side(table, them, me, db)) === undefined) {
    await withdrawRequest(table, me, them, db);
    return none;
  }

  // They asked me, so who they are today is theirs to have shown me.
  const person = (await whoIs(table, them, db)) ?? { userId: them, handle: null, displayName: "" };
  const wrote = await sayYes(table, me, person, now, db);
  const theirs = await side(table, them, me, db);
  if (theirs === undefined) {
    if (wrote) await db.send(new DeleteCommand({ TableName: table, Key: sideKey(me, them) }));
    await withdrawRequest(table, me, them, db);
    return none;
  }

  await clearRequests(table, me, them, db);
  const mine = wrote ? now : ((await side(table, me, them, db))?.since ?? now);
  return {
    ok: true,
    friend: {
      userId: them,
      handle: person.handle,
      displayName: person.displayName,
      since: mine > theirs.since ? mine : theirs.since,
    },
  };
}

/**
 * End whatever there is between me and somebody: a friendship, a request I
 * sent, or a request of theirs that I do not want.
 *
 * One call for all three because from my side they are one wish, and so that
 * the answer cannot say which it was. It answers the same for a friend, a
 * stranger and an id that is nobody's.
 *
 * My side is deleted first, and whether there was one decides the rest.
 *
 * I HELD A SIDE, so this is the end of a friendship or of my own request:
 *   their side goes too, my request leaves their list (unless they ignored
 *   it), and a request of theirs still in mine is taken out.
 * I HELD NONE, so the most this can be is their request to me:
 *   their side is left exactly as it is, and their request in my list is
 *   marked ignored and kept. They go on seeing a request that was sent, and
 *   are never shown a refusal.
 *
 * My own side first because of what each order leaves if it stops there.
 * This one leaves their side standing alone, which is a request, to somebody
 * who has just left: nothing they can do with it makes us friends. The other
 * order would leave MINE standing with theirs gone, and then their asking
 * again would find it and make us friends without my saying so.
 *
 * A removal that stopped after its first delete is not the same call when it
 * is sent again: by then I hold no side, so it is read as ignoring them.
 * Their side stays, where finishing the first call would have removed it.
 * Either way we are not friends, and they cannot change that alone.
 */
export async function removeFriend(
  table: string,
  me: UserId,
  them: UserId,
  now: Instant,
  db: DynamoDBDocumentClient = client(),
): Promise<void> {
  if (them === me) return;
  const gone = await db.send(
    new DeleteCommand({ TableName: table, Key: sideKey(me, them), ReturnValues: "ALL_OLD" }),
  );
  if (gone.Attributes !== undefined) {
    await db.send(new DeleteCommand({ TableName: table, Key: sideKey(them, me) }));
    await withdrawRequest(table, them, me, db);
    await withdrawRequest(table, me, them, db);
    return;
  }
  await held(
    db.send(
      new UpdateCommand({
        TableName: table,
        Key: requestKey(me, them),
        UpdateExpression: "SET ignoredAt = if_not_exists(ignoredAt, :now)",
        ConditionExpression: "attribute_exists(SK)",
        ExpressionAttributeValues: { ":now": now },
      }),
    ),
  );
}

/** Everything of mine under one prefix. Consistent, so a write just made is in it. */
async function mine<T>(
  table: string,
  me: UserId,
  prefix: string,
  db: DynamoDBDocumentClient,
): Promise<T[]> {
  const out: T[] = [];
  let cursor: Record<string, unknown> | undefined;
  do {
    const page = await db.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        ExpressionAttributeValues: { ":pk": userPk(me), ":prefix": prefix },
        ConsistentRead: true,
        ...(cursor === undefined ? {} : { ExclusiveStartKey: cursor }),
      }),
    );
    out.push(...((page.Items ?? []) as T[]));
    cursor = page.LastEvaluatedKey;
  } while (cursor !== undefined);
  return out;
}

const newestFirst = (a: FriendView, b: FriendView): number => (a.since < b.since ? 1 : -1);

/**
 * My friends, the people I have said yes to who have not, and the requests
 * waiting for me.
 *
 * Each side of mine is checked against the other person's before anything of
 * theirs is read. With theirs there, they are a friend, and their handle and
 * name come from their profile as it is today. Without it they are somebody
 * I asked, or somebody who has removed me and whose removal has not reached
 * my side: either way they are shown as they were when my side was written,
 * and their profile is not read (the top of the file says why).
 *
 * A request I ignored is left out. So is one from somebody I hold a side
 * for, which is what asking and accepting leave behind when they cross.
 */
export async function listFriends(
  table: string,
  me: UserId,
  db: DynamoDBDocumentClient = client(),
): Promise<FriendLists> {
  const [sides, requests] = await Promise.all([
    mine<FriendItem>(table, me, SK_PREFIX.friend, db),
    mine<FriendRequestItem>(table, me, SK_PREFIX.friendRequest, db),
  ]);

  const friends: FriendView[] = [];
  const sent: FriendView[] = [];
  await Promise.all(
    sides.map(async (item) => {
      const theirs = await side(table, item.friendId, me, db);
      const person = theirs === undefined ? null : await whoIs(table, item.friendId, db);
      if (theirs === undefined || person === null) {
        sent.push({
          userId: item.friendId,
          handle: item.handle,
          displayName: item.displayName,
          since: item.since,
        });
        return;
      }
      friends.push({
        userId: item.friendId,
        handle: person.handle,
        displayName: person.displayName,
        since: item.since > theirs.since ? item.since : theirs.since,
      });
    }),
  );
  const answered = new Set(sides.map((item) => item.friendId));

  return {
    friends: friends.sort((a, b) =>
      a.displayName === b.displayName
        ? a.userId < b.userId
          ? -1
          : 1
        : a.displayName.localeCompare(b.displayName),
    ),
    sent: sent.sort(newestFirst),
    waiting: requests
      .filter((item) => item.ignoredAt === undefined && !answered.has(item.fromUserId))
      .map((item) => ({
        userId: item.fromUserId,
        handle: item.handle,
        displayName: item.displayName,
        since: item.requestedAt,
      }))
      .sort(newestFirst),
  };
}
