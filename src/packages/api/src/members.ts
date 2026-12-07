/**
 * Leaving, and being removed. The same write, with different permission (§8.4).
 *
 * A SOFT delete: the membership item stays so the person's name still resolves
 * on events they created, and the sparse index keys come off so the calendar
 * drops out of their list (§4.5, pattern 1). Existence is not permission, and
 * accessTo tests status rather than presence for exactly this reason.
 */

import type { CalendarId, Instant, MemberStatus, MembershipItem, UserId } from "@calder/core";
import { SK, SK_PREFIX, calendarPk, isOwner, leavingWouldOrphan, userPk } from "@calder/core";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DeleteCommand, GetCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

import { accessTo } from "./access.js";
import { client } from "./db.js";
import { forgetInvites, forgetReached } from "./invites.js";

type FailStatus = 400 | 403 | 404 | 409;

export type MemberResult =
  | { readonly ok: true; readonly membership: MembershipItem }
  | { readonly ok: false; readonly status: FailStatus; readonly detail: string };

/**
 * Take somebody out of a calendar.
 *
 * Yourself: leaving, unless you are the last owner, because a calendar with
 * no owner is unadministrable (§8.3) and the client already refuses to offer
 * it. Somebody else: removal, owners only, and never another owner, since
 * ownership is flat and demotion is a separate act (§8.3).
 *
 * `wasRemoved` persists across a rejoin, so a removed person is forced through
 * approval next time whatever the calendar's setting (§8.4). Leaving does not
 * set it; walking out is not being thrown out. An owner's removal of somebody
 * who has already walked out does: the owner asked for them to be kept out,
 * and their having gone a moment sooner does not answer that.
 */
export async function removeMember(
  table: string,
  calendarId: CalendarId,
  actor: UserId,
  userId: UserId,
  requested: unknown,
  now: Instant,
  db: DynamoDBDocumentClient = client(),
): Promise<MemberResult> {
  const access = await accessTo(table, calendarId, actor, db);
  if (!access.ok) return { ok: false, status: 404, detail: access.detail };

  const self = userId === actor;
  // The status the client asked for is accepted only when it matches what is
  // actually happening. A member cannot label their own departure a removal,
  // and an owner cannot record a removal as somebody leaving.
  const status: MemberStatus = self ? "left" : "removed";
  if (requested !== undefined && requested !== status) {
    return { ok: false, status: 400, detail: `this is a ${status}, not a ${String(requested)}` };
  }

  const page = await db.send(
    new QueryCommand({
      TableName: table,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: { ":pk": calendarPk(calendarId), ":prefix": SK_PREFIX.member },
      // Somebody let back in a moment ago must be found in, or removing them
      // would be answered as done with them still there.
      ConsistentRead: true,
    }),
  );
  const members = (page.Items ?? []) as MembershipItem[];
  const target = members.find((m) => m.userId === userId);

  if (self) {
    if (leavingWouldOrphan(members, actor)) {
      return { ok: false, status: 409, detail: "the last owner cannot leave; hand over first" };
    }
  } else {
    if (!isOwner(access.membership)) {
      return { ok: false, status: 403, detail: "only an owner may remove somebody" };
    }
    if (target === undefined) return { ok: false, status: 404, detail: "not a member" };
    if (target.status === "removed") {
      // Removed already. Success, because the queue retries until it is, and
      // a removal that stopped before its last step is finished by its
      // repeat: what is left from before the mark still goes. What was done
      // SINCE, knowing of the removal, stays: a request at the door that
      // says they were removed, and an owner's ask back. This removal may be
      // an old one, queued on another phone before either, and it is not an
      // answer to them.
      try {
        await db.send(
          new DeleteCommand({
            TableName: table,
            Key: { PK: calendarPk(calendarId), SK: SK.joinRequest(userId) },
            ConditionExpression: "attribute_not_exists(#marked) OR #marked <> :yes",
            ExpressionAttributeNames: { "#marked": "previouslyRemoved" },
            ExpressionAttributeValues: { ":yes": true },
          }),
        );
      } catch (cause) {
        if ((cause as { name?: string }).name !== "ConditionalCheckFailedException") throw cause;
      }
      await forgetInvites(table, userId, calendarId, db, target);
      return { ok: true, membership: target };
    }
    // Somebody who left is removed like anybody else. They walked out before
    // the owner's removal arrived, and the owner still means them kept out:
    // answered as done with no mark, any guest could ask them straight back.
    if (isOwner(target)) {
      return { ok: false, status: 403, detail: "an owner cannot be removed; demote them first" };
    }
  }

  const key = { PK: calendarPk(calendarId), SK: SK.member(userId) };

  // Anything this person left at the door goes with them. A request that
  // outlived their joining would otherwise be an owner's one tap from
  // letting them back in, unmarked and without their asking (decision 49).
  await db.send(
    new DeleteCommand({
      TableName: table,
      Key: { PK: calendarPk(calendarId), SK: SK.joinRequest(userId) },
    }),
  );
  // And an invite by name that is still waiting for them (decision 50), for
  // the same reason: it would be their own one tap from coming back. All of
  // them when an owner removes somebody. Leaving is the person's own doing,
  // and takes only what they have been shown (forgetReached says why).
  if (status === "removed") await forgetInvites(table, userId, calendarId, db);
  else await forgetReached(table, userId, calendarId, db);

  let done;
  try {
    done = await db.send(
      new UpdateCommand({
        TableName: table,
        Key: key,
        // REMOVE the index keys: that is what takes the calendar out of their
        // list without deleting the row that resolves their name (§8.4).
        //
        // `wasRemoved` is only ever raised here. Leaving does not touch it,
        // so walking out cannot wipe the mark of having been thrown out.
        UpdateExpression: self
          ? "SET #status = :status, #at = :now REMOVE GSI1PK, GSI1SK"
          : "SET #status = :status, #at = :now, #wasRemoved = :yes REMOVE GSI1PK, GSI1SK, #leftAt",
        // Only an active membership is left. Without this a leave sent as an
        // owner removes the same person would land second and record a
        // removal as a departure. A removal also ends one that was left.
        ConditionExpression: self ? "#status = :active" : "#status IN (:active, :left)",
        ExpressionAttributeNames: {
          "#status": "status",
          "#at": self ? "leftAt" : "removedAt",
          ...(self ? {} : { "#wasRemoved": "wasRemoved", "#leftAt": "leftAt" }),
        },
        ExpressionAttributeValues: {
          ":status": status,
          ":now": now,
          ":active": "active",
          ...(self ? {} : { ":yes": true, ":left": "left" }),
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    // And again what they left at the door, now the mark is on them. A yes
    // of theirs on its way could have written a request between the first
    // taking away and the mark, from a record that showed nobody removed. One
    // written after this is marked by its own writer (askAtTheDoor).
    //
    // Their invites again too, for the same reason: an ask on its way could
    // have written one in that gap, from a record that showed nobody
    // removed. One written after this is taken back by its own writer
    // (inviteByHandle).
    if (status === "removed") {
      await db.send(
        new DeleteCommand({
          TableName: table,
          Key: { PK: calendarPk(calendarId), SK: SK.joinRequest(userId) },
        }),
      );
      await forgetInvites(table, userId, calendarId, db);
    }
  } catch (cause) {
    if ((cause as { name?: string }).name !== "ConditionalCheckFailedException") throw cause;
    // Already out, by whichever write got there first. That one stands.
    const current = await db.send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }));
    if (current.Item === undefined) return { ok: false, status: 404, detail: "not a member" };
    return { ok: true, membership: current.Item as MembershipItem };
  }

  return { ok: true, membership: done.Attributes as MembershipItem };
}
