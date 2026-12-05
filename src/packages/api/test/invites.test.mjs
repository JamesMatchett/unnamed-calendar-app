import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

import {
  SK,
  calendarPk,
  invitePk,
  ownPlansCalendarId,
  userPk,
} from "@calder/core";
import { TABLE, freshTable } from "./table.mjs";

/**
 * The invite link and the way in, against a real engine and the built bundle.
 *
 * This is the route that makes somebody a member, so what is tested is what
 * would be expensive to get wrong and invisible in review: who may make a
 * link, that a replaced one stops working, that a token opens the calendar it
 * was made for and no other, that doing anything twice is harmless, and that
 * somebody outside a calendar is told the same nothing whatever they try.
 */

const {
  accessTo,
  approveJoin,
  changesSince,
  createCalendar,
  declineJoin,
  deleteCalendar,
  editCalendar,
  inviteIdOf,
  inviteLink,
  isLoggable,
  joinByInvite,
  listCalendars,
  logOne,
  previewInvite,
  removeMember,
  replaceInviteLink,
  route,
  useClient,
} = await import("../dist/index.mjs");

const JAMES = "01USERJAMES00000000000000";
const SARAH = "01USERSARAH00000000000000";
const LUKE = "01USERLUKE000000000000000";
const TRIP = "01CALTRIP0000000000000000";
const HOME = "01CALHOME0000000000000000";
const NOW = "2026-12-05T12:00:00.000Z";
const LATER = "2026-12-06T09:00:00.000Z";

const NEW = {
  name: "Lisbon",
  mode: "bounded",
  startDate: "2027-05-01",
  endDate: "2027-05-04",
  defaultTz: "Europe/London",
  collectAvailability: false,
  allowMemberEvents: true,
  travelMode: "plane",
  isPrivate: false,
};

let db;
let close;

beforeEach(async () => {
  ({ db, close } = await freshTable());
});

afterEach(() => {
  useClient(undefined);
  db?.destroy?.();
  close?.();
});

// --- helpers ---------------------------------------------------------------

const get = async (pk, sk) =>
  (await db.send(new GetCommand({ TableName: TABLE, Key: { PK: pk, SK: sk }, ConsistentRead: true })))
    .Item;

const member = (calendarId, userId) => get(calendarPk(calendarId), SK.member(userId));
const request = (calendarId, userId) => get(calendarPk(calendarId), SK.joinRequest(userId));

/** A calendar of James's, with a link, and with approval as given. */
async function tripWithLink({ requireApproval = true } = {}) {
  await createCalendar(TABLE, TRIP, JAMES, "James", NEW, NOW, db);
  if (!requireApproval) {
    const edited = await editCalendar(TABLE, TRIP, JAMES, { requireApproval: false, version: 1 }, NOW, db);
    assert.equal(edited.ok, true);
  }
  const made = await inviteLink(TABLE, TRIP, JAMES, NOW, db);
  assert.equal(made.ok, true);
  return made.link.token;
}

const setMeta = (calendarId, attribute, value) =>
  db.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: calendarPk(calendarId), SK: SK.meta() },
      UpdateExpression: "SET #a = :v",
      ExpressionAttributeNames: { "#a": attribute },
      ExpressionAttributeValues: { ":v": value },
    }),
  );

// --- who may make a link -----------------------------------------------------

test("an owner makes a link, and asking again gives the same one", async () => {
  await createCalendar(TABLE, TRIP, JAMES, "James", NEW, NOW, db);

  const first = await inviteLink(TABLE, TRIP, JAMES, NOW, db);
  assert.equal(first.ok, true);
  assert.equal(first.made, true);
  assert.match(first.link.token, /^[0-9a-f]{32}$/);
  assert.equal(first.link.createdBy, JAMES);
  assert.equal(first.link.uses, 0);

  // The point of asking: a second phone, or a second owner, is shown the link
  // already being handed round, and does not quietly replace it.
  const again = await inviteLink(TABLE, TRIP, JAMES, LATER, db);
  assert.equal(again.made, false);
  assert.equal(again.link.token, first.link.token);
});

test("two phones asking for the first link at once are given the same one", async () => {
  // Two owners opening the invite screen together, or one owner's two phones.
  // If each made its own, one of them would be showing a code that is dead.
  await createCalendar(TABLE, TRIP, JAMES, "James", NEW, NOW, db);

  const [a, b] = await Promise.all([
    inviteLink(TABLE, TRIP, JAMES, NOW, db),
    inviteLink(TABLE, TRIP, JAMES, NOW, db),
  ]);
  assert.equal(a.ok && b.ok, true);
  assert.equal(a.link.token, b.link.token);
  assert.equal((await get(calendarPk(TRIP), SK.meta())).inviteId, inviteIdOf(a.link.token));
});

test("two people replacing the link at once cannot both think theirs is live", async () => {
  await tripWithLink();

  const results = await Promise.all([
    replaceInviteLink(TABLE, TRIP, JAMES, LATER, db),
    replaceInviteLink(TABLE, TRIP, JAMES, LATER, db),
  ]);
  const live = (await get(calendarPk(TRIP), SK.meta())).inviteId;
  // Whoever was told "here is the new link" holds the one the calendar names.
  // A loser, if the two overlapped, is told 409 and asks for the link again.
  const last = results.filter((r) => r.ok).at(-1);
  assert.notEqual(last, undefined);
  for (const r of results) {
    if (r.ok) assert.equal((await previewInvite(TABLE, r.link.token, LUKE, db)).ok, inviteIdOf(r.link.token) === live);
    else assert.equal(r.status, 409);
  }
  assert.equal(results.filter((r) => r.ok && inviteIdOf(r.link.token) === live).length, 1);
});

test("the calendar is sent the link's hash and never its token", async () => {
  const token = await tripWithLink();
  const meta = await get(calendarPk(TRIP), SK.meta());

  // META goes to every member's phone through the change feed, including the
  // ones who may not invite. It names the live link by hash and nothing more.
  assert.equal(meta.inviteId, inviteIdOf(token));
  assert.equal(JSON.stringify(meta).includes(token), false);
  // And making a link is not a settings edit: a phone's queued edit against
  // version 1 must still be accepted.
  assert.equal(meta.version, 1);
});

test("the link lives outside the calendar's partition, so the feed never carries it", async () => {
  const token = await tripWithLink();
  const inviteId = inviteIdOf(token);

  assert.equal((await get(invitePk(inviteId), SK.meta())).token, token);
  assert.equal(isLoggable(invitePk(inviteId), SK.meta()), false);

  const partition = await db.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk",
      ExpressionAttributeValues: { ":pk": calendarPk(TRIP) },
    }),
  );
  assert.equal(JSON.stringify(partition.Items).includes(token), false);
});

test("a member may make a link only when the calendar lets members invite", async () => {
  const token = await tripWithLink({ requireApproval: false });
  assert.equal((await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db)).outcome, "joined");

  // Off, which is how the server makes every calendar.
  const refused = await inviteLink(TABLE, TRIP, LUKE, NOW, db);
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 403);
  // Refused means not told it either: reading the link is how it is shared.
  assert.equal("link" in refused, false);
  assert.equal((await replaceInviteLink(TABLE, TRIP, LUKE, NOW, db)).status, 403);

  const meta = await get(calendarPk(TRIP), SK.meta());
  await editCalendar(TABLE, TRIP, JAMES, { allowMemberInvites: true, version: meta.version }, NOW, db);

  const allowed = await inviteLink(TABLE, TRIP, LUKE, NOW, db);
  assert.equal(allowed.ok, true);
  assert.equal(allowed.link.token, token);
});

test("somebody outside the calendar cannot make, read or replace its link", async () => {
  const token = await tripWithLink();

  for (const attempt of [inviteLink, replaceInviteLink]) {
    const refused = await attempt(TABLE, TRIP, SARAH, NOW, db);
    assert.equal(refused.ok, false);
    // 404, as everywhere: a 403 would confirm the calendar exists.
    assert.equal(refused.status, 404);
  }
  // And nothing moved: the link James made is still the live one.
  assert.equal((await previewInvite(TABLE, token, SARAH, db)).ok, true);

  // Somebody who was removed is outside it too.
  await setMeta(TRIP, "requireApproval", false);
  await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);
  await removeMember(TABLE, TRIP, JAMES, LUKE, "removed", NOW, db);
  assert.equal((await inviteLink(TABLE, TRIP, LUKE, NOW, db)).status, 404);
});

test("a person's own plans never has a link", async () => {
  const mine = ownPlansCalendarId(JAMES);
  await createCalendar(TABLE, mine, JAMES, "James", { ...NEW, mode: "continuous" }, NOW, db);

  for (const attempt of [inviteLink, replaceInviteLink]) {
    const refused = await attempt(TABLE, mine, JAMES, NOW, db);
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 409);
  }
  assert.equal((await get(calendarPk(mine), SK.meta())).inviteId, undefined);
});

test("nobody gets into a person's own plans, even with a link the table somehow holds", async () => {
  // Decision 48: the join route must refuse this kind whatever else is true.
  // No route can make such a link, so one is planted to prove the refusal is
  // the join's own and does not lean on there being nothing to find.
  const mine = ownPlansCalendarId(JAMES);
  await createCalendar(TABLE, mine, JAMES, "James", { ...NEW, mode: "continuous" }, NOW, db);
  const token = "0123456789abcdef0123456789abcdef";
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: invitePk(inviteIdOf(token)), SK: SK.meta(), entityType: "invite",
        calendarId: mine, token, createdBy: JAMES, createdAt: NOW, useCount: 0,
      },
    }),
  );
  await setMeta(mine, "inviteId", inviteIdOf(token));
  await setMeta(mine, "requireApproval", false);

  assert.equal((await previewInvite(TABLE, token, LUKE, db)).status, 404);
  assert.equal((await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db)).status, 404);
  assert.equal(await member(mine, LUKE), undefined);
  assert.equal(await request(mine, LUKE), undefined);

  // Nor through the owner's own door, with a request planted the same way.
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: calendarPk(mine), SK: SK.joinRequest(LUKE), entityType: "joinRequest",
        calendarId: mine, userId: LUKE, displayName: "Luke", requestedAt: NOW,
        previouslyRemoved: false,
      },
    }),
  );
  assert.equal((await approveJoin(TABLE, mine, JAMES, LUKE, NOW, db)).status, 409);
  assert.equal(await member(mine, LUKE), undefined);
});

// --- replacing ---------------------------------------------------------------

test("a replaced link stops working at once, and the new one works", async () => {
  const old = await tripWithLink();

  const replaced = await replaceInviteLink(TABLE, TRIP, JAMES, LATER, db);
  assert.equal(replaced.ok, true);
  assert.notEqual(replaced.link.token, old);

  assert.equal((await previewInvite(TABLE, old, LUKE, db)).status, 404);
  assert.equal((await joinByInvite(TABLE, old, LUKE, "Luke", LATER, db)).status, 404);
  assert.equal(await request(TRIP, LUKE), undefined);
  // Not kept: a dead link's token has no reason to sit in the table.
  assert.equal(await get(invitePk(inviteIdOf(old)), SK.meta()), undefined);

  assert.equal((await previewInvite(TABLE, replaced.link.token, LUKE, db)).ok, true);
  assert.equal((await inviteLink(TABLE, TRIP, JAMES, LATER, db)).link.token, replaced.link.token);
});

test("an old link stays dead even if its item is still in the table", async () => {
  // The tidy-up after a replacement is best effort. What makes the old link
  // dead is that the calendar no longer names it, and that must not depend on
  // the item having been removed.
  const old = await tripWithLink({ requireApproval: false });
  const stale = await get(invitePk(inviteIdOf(old)), SK.meta());
  await replaceInviteLink(TABLE, TRIP, JAMES, LATER, db);
  await db.send(new PutCommand({ TableName: TABLE, Item: stale }));

  assert.equal((await previewInvite(TABLE, old, LUKE, db)).status, 404);
  assert.equal((await joinByInvite(TABLE, old, LUKE, "Luke", LATER, db)).status, 404);
  assert.equal(await member(TRIP, LUKE), undefined);
});

test("a deleted calendar's link stops working", async () => {
  const token = await tripWithLink({ requireApproval: false });
  await deleteCalendar(TABLE, TRIP, JAMES, LATER, db);

  assert.equal((await previewInvite(TABLE, token, LUKE, db)).status, 404);
  assert.equal((await joinByInvite(TABLE, token, LUKE, "Luke", LATER, db)).status, 404);
  assert.equal(await member(TRIP, LUKE), undefined);
});

// --- one calendar, and no other ------------------------------------------------

test("a link opens the calendar it was made for and no other", async () => {
  const token = await tripWithLink({ requireApproval: false });
  await createCalendar(TABLE, HOME, SARAH, "Sarah", { ...NEW, name: "Home" }, NOW, db);
  await inviteLink(TABLE, HOME, SARAH, NOW, db);

  const joined = await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);
  assert.equal(joined.outcome, "joined");
  assert.equal(joined.calendar.calendarId, TRIP);
  assert.equal((await accessTo(TABLE, HOME, LUKE, db)).ok, false);
  assert.deepEqual(await listCalendars(TABLE, LUKE, db), [TRIP]);
});

test("a link's item rewritten to name another calendar opens nothing", async () => {
  // The join takes a token and no calendar id, so the only way to aim a token
  // at another calendar is for the table to say so. Even then the calendar has
  // to name the link back, and it does not.
  const token = await tripWithLink({ requireApproval: false });
  await createCalendar(TABLE, HOME, SARAH, "Sarah", { ...NEW, name: "Home" }, NOW, db);
  await setMeta(HOME, "requireApproval", false);
  await inviteLink(TABLE, HOME, SARAH, NOW, db);

  const invite = await get(invitePk(inviteIdOf(token)), SK.meta());
  await db.send(new PutCommand({ TableName: TABLE, Item: { ...invite, calendarId: HOME } }));

  assert.equal((await previewInvite(TABLE, token, LUKE, db)).status, 404);
  assert.equal((await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db)).status, 404);
  assert.equal(await member(HOME, LUKE), undefined);
});

test("anything that is not a live token is the same 404", async () => {
  await tripWithLink();
  for (const junk of [
    undefined,
    null,
    "",
    42,
    { token: "x" },
    "f".repeat(32),
    "F".repeat(32),
    "f".repeat(31),
    "f".repeat(33),
    TRIP,
    inviteIdOf("f".repeat(32)),
  ]) {
    const preview = await previewInvite(TABLE, junk, LUKE, db);
    const join = await joinByInvite(TABLE, junk, LUKE, "Luke", NOW, db);
    assert.deepEqual([preview.ok, preview.status, join.ok, join.status], [false, 404, false, 404]);
  }
});

// --- what somebody outside is told ---------------------------------------------

test("the preview says what an invite is meant to show, and nothing else", async () => {
  const token = await tripWithLink();
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: calendarPk(TRIP), SK: SK.event("01EVDINNER000000000000000"), entityType: "event",
        calendarId: TRIP, title: "Secret dinner", status: "active",
      },
    }),
  );
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: calendarPk(TRIP), SK: SK.event("01EVCANCELLED000000000000"), entityType: "event",
        calendarId: TRIP, title: "Called off", status: "cancelled",
      },
    }),
  );

  const preview = await previewInvite(TABLE, token, LUKE, db);
  assert.deepEqual(preview.invite, {
    name: "Lisbon",
    mode: "bounded",
    startDate: "2027-05-01",
    endDate: "2027-05-04",
    memberCount: 1,
    eventCount: 1,
    invitedByName: "James",
    requiresApproval: true,
    alreadyMember: false,
    requestPending: false,
  });
  // Said twice on purpose. The exact shape above is the rule; these are the
  // three things it exists to keep out.
  const text = JSON.stringify(preview);
  assert.equal(text.includes(TRIP), false);
  assert.equal(text.includes(JAMES), false);
  assert.equal(text.includes("Secret dinner"), false);
});

test("the preview tells a member they are in, and only then names the calendar", async () => {
  const token = await tripWithLink();
  const preview = await previewInvite(TABLE, token, JAMES, db);
  assert.equal(preview.invite.alreadyMember, true);
  assert.equal(preview.invite.calendarId, TRIP);
});

test("looking at an invite changes nothing", async () => {
  const token = await tripWithLink({ requireApproval: false });
  await previewInvite(TABLE, token, LUKE, db);
  await previewInvite(TABLE, token, LUKE, db);

  assert.equal(await member(TRIP, LUKE), undefined);
  assert.equal(await request(TRIP, LUKE), undefined);
  assert.equal((await inviteLink(TABLE, TRIP, JAMES, NOW, db)).link.uses, 0);
});

// --- asking, and being answered ------------------------------------------------

test("with approval on, a link gets you a request and not a membership", async () => {
  const token = await tripWithLink();

  const asked = await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);
  assert.deepEqual(asked, { ok: true, outcome: "requested" });

  // Not a member in any sense that matters: no access, and not in their list.
  assert.equal(await member(TRIP, LUKE), undefined);
  assert.equal((await accessTo(TABLE, TRIP, LUKE, db)).ok, false);
  assert.deepEqual(await listCalendars(TABLE, LUKE, db), []);
  assert.equal((await changesSince(TABLE, TRIP, LUKE, 0, 500, db)).status, 404);

  const waiting = await request(TRIP, LUKE);
  assert.equal(waiting.displayName, "Luke");
  assert.equal(waiting.previouslyRemoved, false);
  assert.equal(waiting.invitedBy, JAMES);
  // The link's id, so an owner can see which link somebody came by. The token
  // itself would be handing every member the means to invite.
  assert.equal(waiting.viaInviteToken, inviteIdOf(token));

  const preview = await previewInvite(TABLE, token, LUKE, db);
  assert.equal(preview.invite.requestPending, true);
  assert.equal(preview.invite.calendarId, undefined);
});

test("asking twice is one request, counted once, with the first time kept", async () => {
  const token = await tripWithLink();
  await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);
  const again = await joinByInvite(TABLE, token, LUKE, "Luke again", LATER, db);
  assert.equal(again.outcome, "requested");

  const waiting = await request(TRIP, LUKE);
  assert.equal(waiting.requestedAt, NOW);
  assert.equal(waiting.displayName, "Luke");
  assert.equal((await inviteLink(TABLE, TRIP, JAMES, LATER, db)).link.uses, 1);
});

test("the name on a request is the one they chose, not the sign-in provider's", async () => {
  const token = await tripWithLink();
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: userPk(LUKE), SK: SK.profile(), entityType: "user", userId: LUKE,
        displayName: "Lukey", handle: "luke",
      },
    }),
  );
  // Apple sends a name once, if at all, so the claim is usually blank.
  await joinByInvite(TABLE, token, LUKE, "", NOW, db);
  assert.equal((await request(TRIP, LUKE)).displayName, "Lukey");
});

test("an owner lets somebody in, and letting them in twice is the same membership", async () => {
  const token = await tripWithLink();
  await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);

  const let1 = await approveJoin(TABLE, TRIP, JAMES, LUKE, LATER, db);
  assert.equal(let1.ok, true);
  assert.equal(let1.membership.role, "member");
  assert.equal(let1.membership.status, "active");
  assert.equal(let1.membership.displayName, "Luke");
  assert.equal(let1.membership.joinedAt, LATER);
  assert.equal(let1.membership.invitedBy, JAMES);
  assert.equal(let1.membership.viaInviteToken, inviteIdOf(token));
  assert.equal(let1.membership.wasRemoved, false);

  assert.equal(await request(TRIP, LUKE), undefined);
  assert.equal((await accessTo(TABLE, TRIP, LUKE, db)).ok, true);
  assert.deepEqual(await listCalendars(TABLE, LUKE, db), [TRIP]);

  // The queue repeats a write until it hears a success (§5.3).
  const let2 = await approveJoin(TABLE, TRIP, JAMES, LUKE, "2026-12-07T09:00:00.000Z", db);
  assert.equal(let2.ok, true);
  assert.equal(let2.membership.joinedAt, LATER);

  // And the person themselves using the link again is told they are in.
  const back = await joinByInvite(TABLE, token, LUKE, "Luke", LATER, db);
  assert.equal(back.outcome, "already");
  assert.equal(back.membership.joinedAt, LATER);
});

test("a repeat that finds a request beside a member tidies it away", async () => {
  // What a crash between the two writes of letting somebody in leaves behind.
  const token = await tripWithLink();
  await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);
  const waiting = await request(TRIP, LUKE);
  await approveJoin(TABLE, TRIP, JAMES, LUKE, LATER, db);
  await db.send(new PutCommand({ TableName: TABLE, Item: waiting }));

  assert.equal((await approveJoin(TABLE, TRIP, JAMES, LUKE, LATER, db)).ok, true);
  assert.equal(await request(TRIP, LUKE), undefined);
});

test("an owner cannot add somebody who never asked", async () => {
  // A membership puts a calendar in a person's list. That is theirs to want.
  await tripWithLink();
  const refused = await approveJoin(TABLE, TRIP, JAMES, LUKE, NOW, db);
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 404);
  assert.equal(await member(TRIP, LUKE), undefined);
});

test("an owner turns somebody away, twice if the queue insists, and they are not let in after", async () => {
  const token = await tripWithLink();
  await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);

  assert.equal((await declineJoin(TABLE, TRIP, JAMES, LUKE, db)).ok, true);
  assert.equal((await declineJoin(TABLE, TRIP, JAMES, LUKE, db)).ok, true);
  assert.equal(await request(TRIP, LUKE), undefined);
  assert.equal(await member(TRIP, LUKE), undefined);

  // A "let them in" that was queued behind the "no" finds nothing to act on.
  assert.equal((await approveJoin(TABLE, TRIP, JAMES, LUKE, LATER, db)).status, 404);
  assert.equal(await member(TRIP, LUKE), undefined);

  // Being turned away is not being removed: they may ask again, unmarked.
  await joinByInvite(TABLE, token, LUKE, "Luke", LATER, db);
  assert.equal((await request(TRIP, LUKE)).previouslyRemoved, false);
});

test("only an owner answers a request", async () => {
  const token = await tripWithLink();
  await setMeta(TRIP, "requireApproval", false);
  await joinByInvite(TABLE, token, SARAH, "Sarah", NOW, db);
  await setMeta(TRIP, "requireApproval", true);
  // Even with members allowed to invite. Inviting and admitting are separate
  // acts (§7.1), and only the second one is an owner's alone.
  await setMeta(TRIP, "allowMemberInvites", true);
  await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);

  // A member: they can see the calendar, so the answer is that they may not.
  assert.equal((await approveJoin(TABLE, TRIP, SARAH, LUKE, NOW, db)).status, 403);
  assert.equal((await declineJoin(TABLE, TRIP, SARAH, LUKE, db)).status, 403);
  // The person waiting cannot let themselves in. To them it does not exist.
  assert.equal((await approveJoin(TABLE, TRIP, LUKE, LUKE, NOW, db)).status, 404);
  assert.equal((await declineJoin(TABLE, TRIP, LUKE, LUKE, db)).status, 404);

  assert.notEqual(await request(TRIP, LUKE), undefined);
  assert.equal(await member(TRIP, LUKE), undefined);
});

// --- approval off --------------------------------------------------------------

test("with approval off, a link makes you a member at once, once", async () => {
  const token = await tripWithLink({ requireApproval: false });

  const joined = await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);
  assert.equal(joined.outcome, "joined");
  assert.equal(joined.calendar.name, "Lisbon");
  assert.equal(joined.membership.role, "member");
  assert.equal(joined.membership.invitedBy, JAMES);
  assert.equal(await request(TRIP, LUKE), undefined);
  assert.deepEqual(await listCalendars(TABLE, LUKE, db), [TRIP]);

  const again = await joinByInvite(TABLE, token, LUKE, "Luke", LATER, db);
  assert.equal(again.outcome, "already");
  assert.equal(again.membership.joinedAt, NOW);
  assert.equal((await inviteLink(TABLE, TRIP, JAMES, LATER, db)).link.uses, 1);

  const preview = await previewInvite(TABLE, token, SARAH, db);
  assert.equal(preview.invite.requiresApproval, false);
  assert.equal(preview.invite.memberCount, 2);
});

// --- coming back ---------------------------------------------------------------

test("somebody who was removed waits to be let in, even with approval off, and the owner is told", async () => {
  const token = await tripWithLink({ requireApproval: false });
  await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);
  await removeMember(TABLE, TRIP, JAMES, LUKE, "removed", NOW, db);
  assert.deepEqual(await listCalendars(TABLE, LUKE, db), []);

  // Removal is not a ban (decision 15): the link still gets them to the door.
  assert.equal((await previewInvite(TABLE, token, LUKE, db)).invite.requiresApproval, true);
  const asked = await joinByInvite(TABLE, token, LUKE, "Luke", LATER, db);
  assert.equal(asked.outcome, "requested");
  assert.equal((await accessTo(TABLE, TRIP, LUKE, db)).ok, false);
  assert.equal((await request(TRIP, LUKE)).previouslyRemoved, true);

  const back = await approveJoin(TABLE, TRIP, JAMES, LUKE, LATER, db);
  assert.equal(back.membership.status, "active");
  assert.equal(back.membership.joinedAt, LATER);
  assert.equal(back.membership.removedAt, undefined);
  // What is meant to outlast the return, so the next time is at the door too.
  assert.equal(back.membership.wasRemoved, true);
  // The index keys are back, or the calendar would not be in their list.
  assert.deepEqual(await listCalendars(TABLE, LUKE, db), [TRIP]);
  assert.equal((await accessTo(TABLE, TRIP, LUKE, db)).ok, true);
});

test("a request does not outlive getting in another way, or being removed", async () => {
  // Asked while approval was on; the owner switched it off without answering.
  const token = await tripWithLink();
  await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);
  assert.notEqual(await request(TRIP, LUKE), undefined);
  const edited = await editCalendar(TABLE, TRIP, JAMES, { requireApproval: false, version: 1 }, NOW, db);
  assert.equal(edited.ok, true);

  // In by the link now. Still listed as waiting, they would be one tap from
  // being let back in after a removal, without asking and without the mark.
  assert.equal((await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db)).outcome, "joined");
  assert.equal(await request(TRIP, LUKE), undefined);

  // And should a request be there anyway (a write that stopped halfway),
  // removing the person takes it with them.
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: calendarPk(TRIP),
        SK: SK.joinRequest(LUKE),
        entityType: "joinRequest",
        calendarId: TRIP,
        userId: LUKE,
        displayName: "Luke",
        requestedAt: NOW,
        previouslyRemoved: false,
      },
    }),
  );
  await removeMember(TABLE, TRIP, JAMES, LUKE, "removed", NOW, db);
  assert.equal(await request(TRIP, LUKE), undefined);
  const refused = await approveJoin(TABLE, TRIP, JAMES, LUKE, LATER, db);
  assert.equal(refused.status, 404);
  assert.equal((await accessTo(TABLE, TRIP, LUKE, db)).ok, false);
});

test("an older request left standing is still marked when a removed person asks again", async () => {
  const token = await tripWithLink({ requireApproval: false });
  await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);
  await removeMember(TABLE, TRIP, JAMES, LUKE, "removed", NOW, db);
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: calendarPk(TRIP),
        SK: SK.joinRequest(LUKE),
        entityType: "joinRequest",
        calendarId: TRIP,
        userId: LUKE,
        displayName: "Luke",
        requestedAt: NOW,
        previouslyRemoved: false,
      },
    }),
  );

  assert.equal((await joinByInvite(TABLE, token, LUKE, "Luke", LATER, db)).outcome, "requested");
  const waiting = await request(TRIP, LUKE);
  assert.equal(waiting.previouslyRemoved, true);
  assert.equal(waiting.requestedAt, NOW);
});

test("leaving as an owner removes you does not turn the removal into a departure", async () => {
  const token = await tripWithLink({ requireApproval: false });
  await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);

  // Luke's leave has read him as active; the owner's removal lands before
  // his write does. Without a condition on that write he would be recorded
  // as having left, unmarked, and the link would let him straight back in.
  let raced = false;
  const racing = {
    send: async (command) => {
      if (!raced && command.constructor.name.startsWith("UpdateCommand")) {
        raced = true;
        await removeMember(TABLE, TRIP, JAMES, LUKE, "removed", NOW, db);
      }
      return db.send(command);
    },
  };
  const left = await removeMember(TABLE, TRIP, LUKE, LUKE, "left", LATER, racing);
  assert.equal(raced, true);
  assert.equal(left.ok, true);
  assert.equal(left.membership.status, "removed");

  const after = await member(TRIP, LUKE);
  assert.equal(after.status, "removed");
  assert.equal(after.wasRemoved, true);
  assert.equal(after.leftAt, undefined);
  assert.equal((await joinByInvite(TABLE, token, LUKE, "Luke", LATER, db)).outcome, "requested");
});

test("leaving does not wipe the mark of an earlier removal", async () => {
  const token = await tripWithLink({ requireApproval: false });
  await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);
  await removeMember(TABLE, TRIP, JAMES, LUKE, "removed", NOW, db);
  await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);
  await approveJoin(TABLE, TRIP, JAMES, LUKE, NOW, db);

  const left = await removeMember(TABLE, TRIP, LUKE, LUKE, "left", LATER, db);
  assert.equal(left.membership.status, "left");
  assert.equal(left.membership.wasRemoved, true);
  assert.equal((await joinByInvite(TABLE, token, LUKE, "Luke", LATER, db)).outcome, "requested");
});

test("somebody who left comes straight back when approval is off", async () => {
  const token = await tripWithLink({ requireApproval: false });
  await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);
  await removeMember(TABLE, TRIP, LUKE, LUKE, "left", NOW, db);

  const back = await joinByInvite(TABLE, token, LUKE, "Luke", LATER, db);
  assert.equal(back.outcome, "joined");
  assert.equal(back.membership.status, "active");
  assert.equal(back.membership.leftAt, undefined);
  assert.equal(back.membership.wasRemoved, false);
  assert.deepEqual(await listCalendars(TABLE, LUKE, db), [TRIP]);
});

test("a blank name on the way back does not wipe the one the calendar knew them by", async () => {
  const token = await tripWithLink({ requireApproval: false });
  await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);
  await removeMember(TABLE, TRIP, LUKE, LUKE, "left", NOW, db);

  const back = await joinByInvite(TABLE, token, LUKE, "", LATER, db);
  assert.equal(back.membership.displayName, "Luke");
});

test("an owner who left does not come back as an owner", async () => {
  // There is no route that makes a second owner yet, so one is written in.
  // When there is, a link must not be a way to get the role back.
  const token = await tripWithLink({ requireApproval: false });
  await joinByInvite(TABLE, token, SARAH, "Sarah", NOW, db);
  await db.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: calendarPk(TRIP), SK: SK.member(SARAH) },
      UpdateExpression: "SET #r = :owner",
      ExpressionAttributeNames: { "#r": "role" },
      ExpressionAttributeValues: { ":owner": "owner" },
    }),
  );
  assert.equal((await removeMember(TABLE, TRIP, SARAH, SARAH, "left", NOW, db)).ok, true);

  const back = await joinByInvite(TABLE, token, SARAH, "Sarah", LATER, db);
  assert.equal(back.outcome, "joined");
  assert.equal(back.membership.role, "member");
  assert.equal((await editCalendar(TABLE, TRIP, SARAH, { name: "Mine now", version: 2 }, LATER, db)).status, 403);
});

// --- through the feed, and through the router ----------------------------------

test("a request reaches the owner's phone through the change feed, and so does its answer", async () => {
  const token = await tripWithLink();
  await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db);

  // What the stream consumer does with the two writes, in order.
  const waiting = await request(TRIP, LUKE);
  assert.equal(isLoggable(waiting.PK, waiting.SK), true);
  await logOne(TABLE, streamRecord("INSERT", waiting), NOW, db);
  await logOne(TABLE, streamRecord("REMOVE", waiting), NOW, db);

  const feed = await changesSince(TABLE, TRIP, JAMES, 0, 500, db);
  assert.deepEqual(
    feed.body.changes.map((c) => [c.op, c.targetType, c.targetId]),
    [
      ["put", "joinRequest", SK.joinRequest(LUKE)],
      ["delete", "joinRequest", SK.joinRequest(LUKE)],
    ],
  );
  assert.equal(feed.body.changes[0].item.displayName, "Luke");
  // The feed goes to every member, so nothing in it may be the token.
  assert.equal(JSON.stringify(feed.body).includes(token), false);
});

test("the routes carry the token in the body, and say one thing to a stranger", async () => {
  process.env.CALDER_TABLE = TABLE;
  useClient(db);
  try {
    const call = (routeKey, uid, { path = {}, body } = {}) =>
      route({
        version: "2.0",
        routeKey,
        pathParameters: path,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        requestContext: { authorizer: { jwt: { claims: { sub: `sub-${uid}`, uid, name: uid } } } },
      });
    const read = (result) => JSON.parse(result.body);

    await createCalendar(TABLE, TRIP, JAMES, "James", NEW, NOW, db);

    const made = await call("PUT /v1/calendars/{calendarId}/invite", JAMES, { path: { calendarId: TRIP } });
    assert.equal(made.statusCode, 201);
    const token = read(made).link.token;
    const same = await call("PUT /v1/calendars/{calendarId}/invite", JAMES, { path: { calendarId: TRIP } });
    assert.equal(same.statusCode, 200);
    assert.equal(read(same).link.token, token);

    const preview = await call("POST /v1/invites/preview", LUKE, { body: { token } });
    assert.equal(preview.statusCode, 200);
    assert.equal(read(preview).invite.name, "Lisbon");

    const asked = await call("POST /v1/invites/join", LUKE, { body: { token } });
    assert.deepEqual(read(asked), { outcome: "requested" });

    const admitted = await call("PUT /v1/calendars/{calendarId}/members/{userId}", JAMES, {
      path: { calendarId: TRIP, userId: LUKE },
    });
    assert.equal(admitted.statusCode, 200);
    assert.equal(read(admitted).membership.userId, LUKE);

    const replaced = await call("POST /v1/calendars/{calendarId}/invite", JAMES, { path: { calendarId: TRIP } });
    assert.equal(replaced.statusCode, 201);
    assert.notEqual(read(replaced).link.token, token);

    // A dead link, no token at all, and a body that is not JSON's idea of an
    // object with one: all the same answer, with nothing in it to tell apart.
    for (const body of [{ token }, {}, { token: TRIP }]) {
      for (const key of ["POST /v1/invites/preview", "POST /v1/invites/join"]) {
        const gone = await call(key, SARAH, { body });
        assert.equal(gone.statusCode, 404);
        assert.deepEqual(read(gone), { error: "not_found" });
      }
    }

    const declined = await call("DELETE /v1/calendars/{calendarId}/join-requests/{userId}", JAMES, {
      path: { calendarId: TRIP, userId: SARAH },
    });
    assert.deepEqual(read(declined), { declined: true });
    const notTheirs = await call("DELETE /v1/calendars/{calendarId}/join-requests/{userId}", SARAH, {
      path: { calendarId: TRIP, userId: SARAH },
    });
    assert.equal(notTheirs.statusCode, 404);

    // Somebody outside a calendar is told the same thing about one that
    // exists and one that does not, on every route that names a calendar.
    // The reason goes to the log; in the answer it would say which.
    const quiet = console.info;
    console.info = () => {};
    try {
      for (const calendarId of [TRIP, HOME, ownPlansCalendarId(JAMES)]) {
        const path = { calendarId, userId: SARAH };
        for (const key of [
          "PUT /v1/calendars/{calendarId}/invite",
          "POST /v1/calendars/{calendarId}/invite",
          "PUT /v1/calendars/{calendarId}/members/{userId}",
          "DELETE /v1/calendars/{calendarId}/join-requests/{userId}",
          "DELETE /v1/calendars/{calendarId}/members/{userId}",
        ]) {
          const answer = await call(key, SARAH, { path });
          assert.equal(answer.statusCode, 404, key);
          assert.deepEqual(read(answer), { error: "not_found" }, key);
        }
      }
    } finally {
      console.info = quiet;
    }
  } finally {
    delete process.env.CALDER_TABLE;
  }
});

/** A stream record for an item, in the AttributeValue shape the consumer gets. */
function streamRecord(eventName, item) {
  const image = Object.fromEntries(
    Object.entries(item).map(([k, v]) => [
      k,
      typeof v === "number" ? { N: String(v) } : typeof v === "boolean" ? { BOOL: v } : { S: String(v) },
    ]),
  );
  return {
    eventID: `ev-${Math.random()}`,
    eventName,
    dynamodb: {
      Keys: { PK: { S: item.PK }, SK: { S: item.SK } },
      ...(eventName === "REMOVE" ? { OldImage: image } : { NewImage: image }),
    },
  };
}
