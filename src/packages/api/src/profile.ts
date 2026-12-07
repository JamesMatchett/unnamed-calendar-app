/**
 * The profile: the name and &handle a person chose, held by the account.
 *
 * Until this existed both lived only in the phone's SQLite, so a fresh install
 * asked for them again and two phones could disagree about who somebody was.
 * The Pre Token Generation trigger (identity.ts) creates the PROFILE item with
 * whatever name the provider sent, which for Apple is usually nothing; this is
 * where the person's own answer lands.
 *
 * HOW A HANDLE IS MADE UNIQUE. A `HANDLE#{handle}` item, one per handle in use,
 * written with a condition. There is no index on the profile's handle attribute
 * and there should not be: an index is eventually consistent, so two people
 * claiming one handle in the same second would both read it as free and both
 * succeed. A conditional put on a key that IS the handle cannot do that. The
 * cost is a second item per user and a two-step write, below.
 *
 * Two conditional writes rather than a transaction, for the reason identity.ts
 * gives: the engine the tests run against does not implement TransactWriteItems,
 * and an untested transaction is worth less than a tested pair of writes whose
 * partial states are written down. The order is claim, then profile, then
 * release, and each partial state is recoverable:
 *
 *   claim written, profile not   a claim with no profile behind it. The claim
 *                                condition admits its own holder, so the retry
 *                                the client is already making finishes the job.
 *   profile written, old claim   a handle nobody can take because its holder
 *   not released                 has moved on. Repaired on demand: a refused
 *                                claim checks whether the holder's profile still
 *                                says that handle, and takes a stale one over.
 *
 * A claim is only stale once it is older than any request could still be
 * running (CLAIM_GRACE_MS). Without that, the first state above is also what a
 * PUT in flight looks like, and a second person asking in that window would
 * take the handle from under it and both would end up holding it.
 *
 * The profile is therefore the truth and the claim is the lock, which is also
 * why a claim is never believed on its own word: `holderOf`, the one place a
 * handle is turned into a person, checks it against the profile it names.
 */

import type { Instant, UserId, UserProfileItem } from "@calder/core";
import { HANDLE_MIN, SK, handleFault, handlePk, normaliseHandle, userPk } from "@calder/core";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DeleteCommand, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

import { client } from "./db.js";

/** What the app is told. Nulls where the trigger has not yet been given an answer. */
export interface ProfileView {
  readonly userId: UserId;
  readonly displayName: string | null;
  readonly handle: string | null;
  readonly createdAt: string | null;
  /**
   * "Let anyone invite me" (decision 56). Off unless they turned it on. Here
   * because this view is only ever the caller's own: `Person`, below, is what
   * anybody else is shown, and it must never carry this.
   */
  readonly openInvites: boolean;
}

export type GetProfileResult =
  | { readonly ok: true; readonly profile: ProfileView }
  | { readonly ok: false; readonly status: 404; readonly detail: string };

export type PutProfileResult =
  | { readonly ok: true; readonly profile: ProfileView }
  | { readonly ok: false; readonly status: 400 | 409; readonly detail: string };

/** The longest a display name can be. Matches the field in the app. */
export const DISPLAY_NAME_MAX = 40;

/**
 * How old a claim must be before its holder's profile is allowed to disown it.
 * Well past the function's 10 second timeout and API Gateway's 30, so a claim
 * this old cannot belong to a PUT that is about to write its profile.
 */
export const CLAIM_GRACE_MS = 60_000;

/**
 * The stored item, which may predate this module.
 *
 * `name` is what the Pre Token Generation trigger writes: the provider's name,
 * when there was one. `displayName` is what the person chose here. The chosen
 * one wins, and the provider's is the fallback so the app can prefill a field
 * with it, exactly as /v1/me does from the token.
 */
type StoredProfile = Partial<UserProfileItem> & { readonly name?: string };

function view(userId: UserId, item: StoredProfile | undefined): ProfileView {
  return {
    userId,
    displayName: item?.displayName ?? item?.name ?? null,
    handle: item?.handle ?? null,
    createdAt: item?.createdAt ?? null,
    // Exactly true, so that nothing else stored there could read as on.
    openInvites: item?.openInvites === true,
  };
}

const lostTheRace = (cause: unknown): boolean =>
  cause instanceof Error && cause.name === "ConditionalCheckFailedException";

async function readProfile(
  table: string,
  userId: UserId,
  db: DynamoDBDocumentClient,
): Promise<StoredProfile | undefined> {
  const got = await db.send(
    new GetCommand({ TableName: table, Key: { PK: userPk(userId), SK: SK.profile() } }),
  );
  return got.Item as StoredProfile | undefined;
}

/**
 * The profile as it stands, or 404 when the trigger has not created one.
 *
 * A 404 here is unusual but not impossible: the trigger writes the mapping
 * before the profile, and a crash between the two leaves a user with an id and
 * no profile until their first PUT fills it in.
 */
export async function getProfile(
  table: string,
  userId: UserId,
  db: DynamoDBDocumentClient = client(),
): Promise<GetProfileResult> {
  const item = await readProfile(table, userId, db);
  if (item === undefined) return { ok: false, status: 404, detail: "no profile yet" };
  return { ok: true, profile: view(userId, item) };
}

/**
 * Take a handle for this user, or say who stands in the way.
 *
 * The condition admits the handle being free OR already ours, so a retry after
 * a crash between the claim and the profile write is a success rather than a
 * refusal of our own handle.
 */
async function claim(
  table: string,
  handle: string,
  userId: UserId,
  now: Instant,
  db: DynamoDBDocumentClient,
): Promise<boolean> {
  const item = {
    PK: handlePk(handle),
    SK: SK.meta(),
    entityType: "handle",
    handle,
    userId,
    claimedAt: now,
  };
  try {
    await db.send(
      new PutCommand({
        TableName: table,
        Item: item,
        ConditionExpression: "attribute_not_exists(PK) OR userId = :me",
        ExpressionAttributeValues: { ":me": userId },
      }),
    );
    return true;
  } catch (cause) {
    if (!lostTheRace(cause)) throw cause;
  }

  // Somebody holds it. Is the claim still backed by their profile? A holder
  // whose profile has moved to another handle left this one behind when the
  // release step did not run, and a lock nobody is using is not a lock.
  const held = await db.send(
    new GetCommand({ TableName: table, Key: { PK: handlePk(handle), SK: SK.meta() } }),
  );
  const holder = held.Item?.["userId"];
  if (typeof holder !== "string") return false;
  const theirs = await readProfile(table, holder as UserId, db);
  if (theirs?.handle === handle) return false;
  // Young enough to be a PUT that has claimed and not yet written its profile.
  const seen = held.Item?.["claimedAt"];
  const age = Date.parse(now) - Date.parse(String(seen));
  if (!(age >= CLAIM_GRACE_MS)) return false;

  try {
    await db.send(
      new PutCommand({
        TableName: table,
        Item: item,
        // Still theirs and still the claim we judged: if a third party took it
        // in between, or the holder's own retry has just claimed it afresh,
        // the condition fails and the answer is an honest 409.
        ConditionExpression: "userId = :stale AND claimedAt = :seen",
        ExpressionAttributeValues: { ":stale": holder, ":seen": seen },
      }),
    );
    return true;
  } catch (cause) {
    if (!lostTheRace(cause)) throw cause;
    return false;
  }
}

/**
 * Set the name, the handle, who may invite me, or any of them together.
 * Creates the profile when the trigger did not.
 *
 * A field left out is left alone. A phone that only changed the name must not
 * send the handle it last saw, or a rename made on another phone is undone by
 * the next edit here. The same goes for `openInvites`: a rename must never
 * switch it either way.
 *
 * `openInvites` is taken only as true or false. Anything else is refused and
 * not guessed at, because a setting that widens who can reach somebody should
 * not be turned on by a client's mistake.
 *
 * Idempotent, because the app queues this and retries it: the same body twice
 * is one profile and one claim. Re-sending your own handle is the ordinary
 * retry path, not a conflict.
 */
export async function putProfile(
  table: string,
  userId: UserId,
  body: {
    readonly displayName?: unknown;
    readonly handle?: unknown;
    readonly openInvites?: unknown;
  },
  now: Instant,
  db: DynamoDBDocumentClient = client(),
): Promise<PutProfileResult> {
  if (body.displayName === undefined && body.handle === undefined && body.openInvites === undefined) {
    return { ok: false, status: 400, detail: "displayName, handle or openInvites is required" };
  }

  let open: boolean | undefined;
  if (body.openInvites !== undefined) {
    if (typeof body.openInvites !== "boolean") {
      return { ok: false, status: 400, detail: "openInvites must be true or false" };
    }
    open = body.openInvites;
  }

  let name: string | undefined;
  if (body.displayName !== undefined) {
    name = typeof body.displayName === "string" ? body.displayName.trim() : "";
    if (name.length === 0 || name.length > DISPLAY_NAME_MAX) {
      return {
        ok: false,
        status: 400,
        detail: `displayName must be 1 to ${DISPLAY_NAME_MAX} characters`,
      };
    }
  }

  let handle: string | undefined;
  if (body.handle !== undefined) {
    if (typeof body.handle !== "string") {
      return { ok: false, status: 400, detail: "handle must be a string" };
    }
    // Normalised here, whatever the client did: the same rule the field applies,
    // so a client that skipped it still cannot store a handle the link builder
    // would spell differently.
    handle = normaliseHandle(body.handle);
    const fault = handleFault(handle, false);
    if (fault !== null) {
      return {
        ok: false,
        status: 400,
        detail:
          fault === "empty"
            ? "handle needs letters or digits"
            : `handle must be at least ${HANDLE_MIN} characters`,
      };
    }
  }

  const current = await readProfile(table, userId, db);
  const previous = current?.handle;

  if (handle !== undefined && previous !== handle) {
    const claimed = await claim(table, handle, userId, now, db);
    if (!claimed) return { ok: false, status: 409, detail: `&${handle} is taken` };
  }

  // An update rather than a put, so the trigger's `name` and `createdAt`, and
  // anything else that comes to live on the profile, survive a rename.
  await db.send(
    new UpdateCommand({
      TableName: table,
      Key: { PK: userPk(userId), SK: SK.profile() },
      UpdateExpression:
        "SET updatedAt = :now, " +
        (name === undefined ? "" : "displayName = :name, ") +
        (handle === undefined ? "" : "handle = :handle, ") +
        (open === undefined ? "" : "openInvites = :open, ") +
        "entityType = if_not_exists(entityType, :type), " +
        "userId = if_not_exists(userId, :me), " +
        "createdAt = if_not_exists(createdAt, :now)",
      ExpressionAttributeValues: {
        ...(name === undefined ? {} : { ":name": name }),
        ...(handle === undefined ? {} : { ":handle": handle }),
        ...(open === undefined ? {} : { ":open": open }),
        ":now": now,
        ":type": "user",
        ":me": userId,
      },
    }),
  );

  if (handle !== undefined && previous !== undefined && previous !== handle) {
    // Only if it is still ours. If the repair path above has already handed it
    // to somebody else, deleting it would unlock their handle.
    try {
      await db.send(
        new DeleteCommand({
          TableName: table,
          Key: { PK: handlePk(previous), SK: SK.meta() },
          ConditionExpression: "userId = :me",
          ExpressionAttributeValues: { ":me": userId },
        }),
      );
    } catch (cause) {
      if (!lostTheRace(cause)) throw cause;
    }
  }

  return {
    ok: true,
    profile: view(userId, {
      ...current,
      ...(name === undefined ? {} : { displayName: name }),
      ...(handle === undefined ? {} : { handle }),
      ...(open === undefined ? {} : { openInvites: open }),
      createdAt: current?.createdAt ?? now,
    }),
  };
}

// --- who a handle is ---------------------------------------------------------

/** A person as somebody else may be shown them: a handle and a name. */
export interface Person {
  readonly userId: UserId;
  /** Null until they have chosen one. */
  readonly handle: string | null;
  /** Empty when they have never given a name. */
  readonly displayName: string;
}

/** A consistent read, so a handle given up a moment ago is already gone. */
async function readProfileNow(
  table: string,
  userId: UserId,
  db: DynamoDBDocumentClient,
): Promise<StoredProfile | undefined> {
  const got = await db.send(
    new GetCommand({
      TableName: table,
      Key: { PK: userPk(userId), SK: SK.profile() },
      ConsistentRead: true,
    }),
  );
  return got.Item as StoredProfile | undefined;
}

const personOf = (userId: UserId, profile: StoredProfile): Person => {
  const name = profile.displayName ?? profile.name;
  return {
    userId,
    handle: profile.handle ?? null,
    displayName: typeof name === "string" ? name.trim() : "",
  };
};

/** The handle and name an account goes by today, or null for no such account. */
export async function whoIs(
  table: string,
  userId: UserId,
  db: DynamoDBDocumentClient,
): Promise<Person | null> {
  const profile = await readProfileNow(table, userId, db);
  return profile === undefined ? null : personOf(userId, profile);
}

/**
 * Whether this person has said that anybody may ask them to an event
 * (decision 56).
 *
 * Read on its own and never carried on a `Person`, so that no answer about
 * somebody can come to include it by accident. It shows in one place, the
 * answer to asking them to an event: somebody who is not their friend learns
 * it is off by being refused, and that it is on by not being. The owner chose
 * a refusal that says why (decision 57), and this is what that costs.
 *
 * A consistent read: somebody who has just switched it off is not asked on
 * the strength of a copy that has not caught up. And exactly `true`, as `view`
 * reads it, so that nothing else stored there could count as a yes.
 */
export async function takesInvitesFromAnybody(
  table: string,
  userId: UserId,
  db: DynamoDBDocumentClient,
): Promise<boolean> {
  const profile = await readProfileNow(table, userId, db);
  return profile?.openInvites === true;
}

/**
 * Whose handle this is, or null.
 *
 * The claim says who took the handle and the profile says whether they still
 * hold it: a claim can outlive a change of handle (above), and reaching the
 * person a stale claim names would send an invite or a friend request to
 * somebody who no longer answers to that handle. Both reads are consistent,
 * so a handle given up a moment ago does not still reach its last holder.
 *
 * This is everything a handle gives away to somebody signed in: an id and a
 * name. Whatever is built on it must not answer with more.
 */
export async function holderOf(
  table: string,
  handle: string,
  db: DynamoDBDocumentClient,
): Promise<{ readonly userId: UserId; readonly displayName: string } | null> {
  const got = await db.send(
    new GetCommand({
      TableName: table,
      Key: { PK: handlePk(handle), SK: SK.meta() },
      ConsistentRead: true,
    }),
  );
  const holder = got.Item?.["userId"];
  if (typeof holder !== "string") return null;
  const profile = await readProfileNow(table, holder as UserId, db);
  if (profile?.handle !== handle) return null;
  const { userId, displayName } = personOf(holder as UserId, profile);
  return { userId, displayName };
}
