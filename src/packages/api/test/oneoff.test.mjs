import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";

import { SK, calendarPk, ownPlansCalendarId, userPk } from "@calder/core";
import { TABLE, freshTable } from "./table.mjs";

/**
 * A one-off event and the people asked to it by name (decision 50), against a
 * real engine and the built bundle.
 *
 * This is a second way to become a member of something another person made,
 * so what is tested is who can use it: only somebody in the event can ask
 * (its maker, or a guest who has said yes: decision 53), only a friend can
 * be asked unless the person has said anybody may (decision 57), only the
 * person asked can say yes, an invite is worth nothing once the event behind it or
 * the person who made it has gone, somebody removed comes back by the maker's
 * asking alone, and none of it works for an ordinary calendar or a person's
 * own plans.
 */

const {
  acceptFriend,
  acceptInvite,
  accessTo,
  askFriend,
  createCalendar,
  createEvent,
  declineInvite,
  deleteCalendar,
  editCalendar,
  editEvent,
  inviteByHandle,
  inviteLink,
  isLoggable,
  joinByInvite,
  listCalendars,
  previewInvite,
  putProfile,
  removeFriend,
  removeMember,
  replaceInviteLink,
  route,
  useClient,
  waitingInvites,
} = await import("../dist/index.mjs");

const JAMES = "01USERJAMES00000000000000";
const SARAH = "01USERSARAH00000000000000";
const LUKE = "01USERLUKE000000000000000";
/** Somebody with a handle who is nobody's friend. */
const MAYA = "01USERMAYA000000000000000";
const OMAR = "01USEROMAR000000000000000";
const DINNER_CAL = "ONE01CALDINNER00000000000000";
const DRINKS_CAL = "ONE01CALDRINKS00000000000000";
const TRIP = "01CALTRIP0000000000000000";
const DINNER = "01EVDINNER000000000000000";
const NOW = "2026-12-05T12:00:00.000Z";
const LATER = "2026-12-06T09:00:00.000Z";

const NEW = {
  name: "Dinner",
  mode: "continuous",
  defaultTz: "Europe/London",
  collectAvailability: true,
  allowMemberEvents: true,
  travelMode: "plane",
  isPrivate: false,
};

const NEW_EVENT = {
  title: "Dinner",
  description: null,
  startUtc: "2026-12-12T19:30:00.000Z",
  endUtc: null,
  tz: "Europe/London",
  localWall: "2026-12-12T19:30",
  precision: "datetime",
  locationName: "Dishoom",
  locationAddress: null,
  ticketsRequired: false,
  ticketUrl: null,
  imageKey: null,
};

let db;
let close;

beforeEach(async () => {
  ({ db, close } = await freshTable());
  // Three accounts, each with the handle people know them by.
  await putProfile(TABLE, JAMES, { displayName: "James", handle: "james" }, NOW, db);
  await putProfile(TABLE, SARAH, { displayName: "Sarah", handle: "sarah" }, NOW, db);
  await putProfile(TABLE, LUKE, { displayName: "Luke", handle: "luke" }, NOW, db);
  // And each a friend of the other two, because only a friend can be asked
  // (decision 57). The tests of that rule are at the end, with people who
  // are not.
  await befriend(JAMES, "sarah", SARAH);
  await befriend(JAMES, "luke", LUKE);
  await befriend(SARAH, "luke", LUKE);
});

/** One asks and the other says yes. */
async function befriend(asker, handle, asked) {
  assert.equal((await askFriend(TABLE, asker, handle, NOW, db)).ok, true);
  assert.equal((await acceptFriend(TABLE, asked, asker, NOW, db)).ok, true);
}

afterEach(() => {
  useClient(undefined);
  db?.destroy?.();
  close?.();
});

const get = async (pk, sk) =>
  (await db.send(new GetCommand({ TableName: TABLE, Key: { PK: pk, SK: sk }, ConsistentRead: true })))
    .Item;

const member = (calendarId, userId) => get(calendarPk(calendarId), SK.member(userId));
const invite = (calendarId, userId) => get(userPk(userId), SK.pendingInviteForUser(calendarId));

/** James's one-off dinner: its calendar and the one event in it. */
async function dinner() {
  const made = await createCalendar(TABLE, DINNER_CAL, JAMES, "James", NEW, NOW, db);
  assert.equal(made.ok, true);
  const event = await createEvent(TABLE, DINNER_CAL, DINNER, JAMES, NEW_EVENT, NOW, db);
  assert.equal(event.ok, true);
}

// --- what kind of calendar it is ---------------------------------------------

test("a one-off event's calendar takes no arrivals and no events from a guest", async () => {
  // Asked for both, as an ordinary calendar's create would.
  const made = await createCalendar(TABLE, DINNER_CAL, JAMES, "James", NEW, NOW, db);
  assert.equal(made.calendar.collectAvailability, false);
  assert.equal(made.calendar.allowMemberEvents, false);
  assert.equal(made.calendar.allowMemberInvites, false);

  // And an edit cannot switch any of them on. The rest of the edit stands.
  const edited = await editCalendar(
    TABLE,
    DINNER_CAL,
    JAMES,
    { name: "Late dinner", collectAvailability: true, allowMemberEvents: true, allowMemberInvites: true, version: 1 },
    LATER,
    db,
  );
  assert.equal(edited.ok, true);
  assert.equal(edited.calendar.name, "Late dinner");
  assert.equal(edited.calendar.collectAvailability, false);
  assert.equal(edited.calendar.allowMemberEvents, false);
  assert.equal(edited.calendar.allowMemberInvites, false);
});

test("a guest cannot add a second event for everybody else to be shown", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db);

  const added = await createEvent(TABLE, DINNER_CAL, "01EVOTHER0000000000000000", SARAH, NEW_EVENT, LATER, db);
  assert.equal(added.ok, false);
  assert.equal(added.status, 403);
});

test("a one-off event never has a link, whoever asks and whatever the table holds", async () => {
  await dinner();

  const made = await inviteLink(TABLE, DINNER_CAL, JAMES, NOW, db);
  assert.equal(made.ok, false);
  assert.equal(made.status, 409);
  assert.equal((await replaceInviteLink(TABLE, DINNER_CAL, JAMES, NOW, db)).status, 409);
  assert.equal((await get(calendarPk(DINNER_CAL), SK.meta())).inviteId, undefined);

  // A link's item put there by something else, with the calendar naming it,
  // which is everything a working link has. It still opens nothing.
  const token = "0123456789abcdef0123456789abcdef";
  const { inviteIdOf } = await import("../dist/index.mjs");
  const { invitePk } = await import("@calder/core");
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: invitePk(inviteIdOf(token)),
        SK: SK.meta(),
        entityType: "invite",
        calendarId: DINNER_CAL,
        token,
        createdBy: JAMES,
        createdAt: NOW,
        useCount: 0,
      },
    }),
  );
  const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
  await db.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: calendarPk(DINNER_CAL), SK: SK.meta() },
      UpdateExpression: "SET inviteId = :id, requireApproval = :no",
      ExpressionAttributeValues: { ":id": inviteIdOf(token), ":no": false },
    }),
  );
  assert.equal((await previewInvite(TABLE, token, LUKE, db)).ok, false);
  assert.equal((await joinByInvite(TABLE, token, LUKE, "Luke", NOW, db)).ok, false);
  assert.equal(await member(DINNER_CAL, LUKE), undefined);
});

// --- asking ------------------------------------------------------------------

test("whoever made the event asks somebody by handle, and they are kept an invite", async () => {
  await dinner();

  const asked = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  assert.equal(asked.ok, true);
  assert.deepEqual(asked.invited, { userId: SARAH, handle: "sarah", displayName: "Sarah", state: "invited" });

  // An invite and not a membership: nothing is in Sarah's agenda until she
  // says yes, and she cannot read the event's calendar.
  const kept = await invite(DINNER_CAL, SARAH);
  assert.equal(kept.invitedBy, JAMES);
  assert.equal(kept.calendarId, DINNER_CAL);
  assert.equal(await member(DINNER_CAL, SARAH), undefined);
  assert.equal((await accessTo(TABLE, DINNER_CAL, SARAH, db)).ok, false);
  assert.deepEqual(await listCalendars(TABLE, SARAH, db), []);
});

test("the handle is taken as people write it", async () => {
  await dinner();
  const asked = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "&Sarah", NOW, db);
  assert.equal(asked.ok, true);
  assert.equal(asked.invited.userId, SARAH);
});

test("asking twice leaves the first invite standing", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  const again = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", LATER, db);
  assert.equal(again.ok, true);
  assert.equal(again.invited.state, "invited");
  assert.equal((await invite(DINNER_CAL, SARAH)).invitedAt, NOW);
});

test("the invite is outside the calendar's partition, so no guest's phone is sent it", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  const kept = await invite(DINNER_CAL, SARAH);
  // The feed is the calendar's partition. Who has been asked and not yet
  // answered is between them and whoever asked.
  assert.equal(isLoggable(kept.PK, kept.SK), false);
});

test("nobody is asked by a handle nobody holds", async () => {
  await dinner();
  for (const handle of ["nobody", "", "sa", 42, null, undefined]) {
    const asked = await inviteByHandle(TABLE, DINNER_CAL, JAMES, handle, NOW, db);
    assert.equal(asked.ok, false);
    assert.equal(asked.status, 404);
  }
});

test("a handle somebody gave up does not still reach them", async () => {
  await dinner();
  // The claim for the old handle is left behind when its release does not
  // run. The profile is what says whose a handle is.
  await putProfile(TABLE, SARAH, { handle: "sarah.b" }, LATER, db);
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: { PK: "HANDLE#sarah", SK: SK.meta(), entityType: "handle", handle: "sarah", userId: SARAH, claimedAt: NOW },
    }),
  );

  const stale = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", LATER, db);
  assert.equal(stale.ok, false);
  assert.equal(stale.status, 404);
  assert.equal(await invite(DINNER_CAL, SARAH), undefined);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah.b", LATER, db)).ok, true);
});

test("nobody asks themselves", async () => {
  await dinner();
  const asked = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "james", NOW, db);
  assert.equal(asked.ok, false);
  assert.equal(asked.status, 409);
});

test("anybody in the event may ask, and nobody outside it", async () => {
  await dinner();

  // Somebody outside it is told what they are told about any calendar.
  const stranger = await inviteByHandle(TABLE, DINNER_CAL, LUKE, "sarah", NOW, db);
  assert.equal(stranger.ok, false);
  assert.equal(stranger.status, 404);

  // Being asked is not being in: until she says yes she can ask nobody.
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  const early = await inviteByHandle(TABLE, DINNER_CAL, SARAH, "luke", NOW, db);
  assert.equal(early.ok, false);
  assert.equal(early.status, 404);
  assert.equal(await invite(DINNER_CAL, LUKE), undefined);

  // A guest brings a guest (decision 53).
  await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db);
  const guest = await inviteByHandle(TABLE, DINNER_CAL, SARAH, "luke", LATER, db);
  assert.equal(guest.ok, true);
  assert.equal(guest.invited.state, "invited");
  assert.equal((await invite(DINNER_CAL, LUKE)).invitedBy, SARAH);

  // Luke is told it was Sarah who asked, and comes in as she did: a member,
  // by the one way in, and never an owner.
  const [waiting] = await waitingInvites(TABLE, LUKE, db);
  assert.equal(waiting.invitedByName, "Sarah");
  const yes = await acceptInvite(TABLE, DINNER_CAL, LUKE, "Luke", LATER, db);
  assert.equal(yes.ok, true);
  assert.equal(yes.membership.role, "member");
  assert.equal(yes.membership.invitedBy, SARAH);
  assert.equal((await member(DINNER_CAL, JAMES)).role, "owner");
  assert.equal((await member(DINNER_CAL, SARAH)).role, "member");
});

test("a guest's asking does not replace an invite that stands", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db);
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "luke", NOW, db);

  const again = await inviteByHandle(TABLE, DINNER_CAL, SARAH, "luke", LATER, db);
  assert.equal(again.ok, true);
  const kept = await invite(DINNER_CAL, LUKE);
  assert.equal(kept.invitedBy, JAMES);
  assert.equal(kept.invitedAt, NOW);
});

test("a guest's invite counts only while that guest is in the event", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db);
  await inviteByHandle(TABLE, DINNER_CAL, SARAH, "luke", NOW, db);
  assert.equal((await waitingInvites(TABLE, LUKE, db)).length, 1);

  // A guest can leave. Whoever made the event cannot, being its last owner.
  const stuck = await removeMember(TABLE, DINNER_CAL, JAMES, JAMES, "left", LATER, db);
  assert.equal(stuck.ok, false);
  assert.equal(stuck.status, 409);
  const left = await removeMember(TABLE, DINNER_CAL, SARAH, SARAH, "left", LATER, db);
  assert.equal(left.ok, true);
  assert.equal((await member(DINNER_CAL, SARAH)).status, "left");
  assert.equal((await accessTo(TABLE, DINNER_CAL, SARAH, db)).ok, false);

  // Her invite to Luke went with her: it is not shown and opens nothing.
  assert.deepEqual(await waitingInvites(TABLE, LUKE, db), []);
  const tried = await acceptInvite(TABLE, DINNER_CAL, LUKE, "Luke", LATER, db);
  assert.equal(tried.ok, false);
  assert.equal(tried.status, 404);
  assert.equal(await member(DINNER_CAL, LUKE), undefined);

  // And having left, she can ask nobody.
  const after = await inviteByHandle(TABLE, DINNER_CAL, SARAH, "luke", LATER, db);
  assert.equal(after.ok, false);
  assert.equal(after.status, 404);

  // The dead invite does not stop Luke being asked again by somebody who is
  // in: it is replaced, and the new one is good.
  const again = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "luke", LATER, db);
  assert.equal(again.ok, true);
  const kept = await invite(DINNER_CAL, LUKE);
  assert.equal(kept.invitedBy, JAMES);
  assert.equal(kept.invitedAt, LATER);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, LUKE, "Luke", LATER, db)).ok, true);
});

test("removing a guest withdraws the invites that guest made", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db);
  await inviteByHandle(TABLE, DINNER_CAL, SARAH, "luke", NOW, db);

  assert.equal((await removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", LATER, db)).ok, true);
  assert.deepEqual(await waitingInvites(TABLE, LUKE, db), []);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, LUKE, "Luke", LATER, db)).ok, false);
  assert.equal(await member(DINNER_CAL, LUKE), undefined);
});

test("nobody is asked by name to an ordinary calendar, or to a person's own plans", async () => {
  await createCalendar(TABLE, TRIP, JAMES, "James", NEW, NOW, db);
  const trip = await inviteByHandle(TABLE, TRIP, JAMES, "sarah", NOW, db);
  assert.equal(trip.ok, false);
  assert.equal(trip.status, 409);
  assert.equal(await invite(TRIP, SARAH), undefined);

  const mine = ownPlansCalendarId(JAMES);
  await createCalendar(TABLE, mine, JAMES, "James", NEW, NOW, db);
  const own = await inviteByHandle(TABLE, mine, JAMES, "sarah", NOW, db);
  assert.equal(own.ok, false);
  assert.equal(own.status, 409);
  assert.equal(await invite(mine, SARAH), undefined);
});

// --- being asked ---------------------------------------------------------------

test("the person asked is shown the event and who asked, and nobody else is", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);

  assert.deepEqual(await waitingInvites(TABLE, SARAH, db), [
    {
      calendarId: DINNER_CAL,
      eventId: DINNER,
      title: "Dinner",
      time: {
        startUtc: NEW_EVENT.startUtc,
        tz: "Europe/London",
        localWall: "2026-12-12T19:30",
        precision: "datetime",
      },
      locationName: "Dishoom",
      invitedByName: "James",
      invitedAt: NOW,
    },
  ]);
  assert.deepEqual(await waitingInvites(TABLE, LUKE, db), []);
  assert.deepEqual(await waitingInvites(TABLE, JAMES, db), []);
});

test("invites are listed soonest event first", async () => {
  await dinner();
  await createCalendar(TABLE, DRINKS_CAL, LUKE, "Luke", { ...NEW, name: "Drinks" }, NOW, db);
  await createEvent(
    TABLE,
    DRINKS_CAL,
    "01EVDRINKS000000000000000",
    LUKE,
    { ...NEW_EVENT, title: "Drinks", startUtc: "2026-12-08T18:00:00.000Z", localWall: "2026-12-08T18:00" },
    NOW,
    db,
  );
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  await inviteByHandle(TABLE, DRINKS_CAL, LUKE, "sarah", NOW, db);

  assert.deepEqual((await waitingInvites(TABLE, SARAH, db)).map((i) => i.title), ["Drinks", "Dinner"]);
});

test("saying yes makes a member, by the one way in, and uses the invite up", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);

  const yes = await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah from Apple", LATER, db);
  assert.equal(yes.ok, true);
  assert.equal(yes.outcome, "joined");
  assert.equal(yes.calendar.calendarId, DINNER_CAL);
  assert.equal(yes.membership.role, "member");
  assert.equal(yes.membership.invitedBy, JAMES);
  // The name they chose, not the provider's.
  assert.equal(yes.membership.displayName, "Sarah");

  assert.equal((await accessTo(TABLE, DINNER_CAL, SARAH, db)).ok, true);
  assert.deepEqual(await listCalendars(TABLE, SARAH, db), [DINNER_CAL]);
  assert.equal(await invite(DINNER_CAL, SARAH), undefined);
  assert.deepEqual(await waitingInvites(TABLE, SARAH, db), []);

  // Said twice, because the phone never heard the first answer.
  const again = await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db);
  assert.equal(again.ok, true);
  assert.equal(again.outcome, "already");
});

test("asking somebody who is already in writes nothing", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db);

  const asked = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", LATER, db);
  assert.equal(asked.ok, true);
  assert.equal(asked.invited.state, "member");
  assert.equal(await invite(DINNER_CAL, SARAH), undefined);
});

test("only the person asked can say yes", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);

  // Luke has seen the id, or guessed it. There is no invite of his.
  const luke = await acceptInvite(TABLE, DINNER_CAL, LUKE, "Luke", LATER, db);
  assert.equal(luke.ok, false);
  assert.equal(luke.status, 404);
  assert.equal(await member(DINNER_CAL, LUKE), undefined);
  // And Sarah's is still hers to use.
  assert.notEqual(await invite(DINNER_CAL, SARAH), undefined);
});

test("an invite somebody wrote for themselves lets them into nothing", async () => {
  // Nobody can write to the table but the API. If an invite turned up that
  // the event's maker did not make, it still has to be worth nothing.
  await dinner();
  const forged = (calendarId, invitedBy) =>
    db.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          PK: userPk(LUKE),
          SK: SK.pendingInviteForUser(calendarId),
          entityType: "pendingInvite",
          calendarId,
          userId: LUKE,
          invitedBy,
          invitedAt: NOW,
        },
      }),
    );

  // Naming himself as the one who asked: he does not own the event.
  await forged(DINNER_CAL, LUKE);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, LUKE, "Luke", LATER, db)).ok, false);
  assert.deepEqual(await waitingInvites(TABLE, LUKE, db), []);

  // To an ordinary calendar, and to somebody's own plans, naming their owner.
  await createCalendar(TABLE, TRIP, JAMES, "James", NEW, NOW, db);
  await createEvent(TABLE, TRIP, DINNER, JAMES, NEW_EVENT, NOW, db);
  await forged(TRIP, JAMES);
  const mine = ownPlansCalendarId(JAMES);
  await createCalendar(TABLE, mine, JAMES, "James", NEW, NOW, db);
  await createEvent(TABLE, mine, DINNER, JAMES, NEW_EVENT, NOW, db);
  await forged(mine, JAMES);
  for (const calendarId of [TRIP, mine]) {
    const tried = await acceptInvite(TABLE, calendarId, LUKE, "Luke", LATER, db);
    assert.equal(tried.ok, false);
    assert.equal(await member(calendarId, LUKE), undefined);
  }
  assert.deepEqual(await waitingInvites(TABLE, LUKE, db), []);
});

test("saying no removes the invite and leaves no mark", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);

  assert.equal((await declineInvite(TABLE, DINNER_CAL, SARAH, db)).ok, true);
  assert.equal(await invite(DINNER_CAL, SARAH), undefined);
  assert.equal(await member(DINNER_CAL, SARAH), undefined);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).ok, false);
  // Nothing to decline is success, and she can be asked again.
  assert.equal((await declineInvite(TABLE, DINNER_CAL, SARAH, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", LATER, db)).invited.state, "invited");
});

// --- an invite is only as good as the event behind it ----------------------------

test("calling the event off withdraws every invite to it", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);

  const off = await editEvent(TABLE, DINNER_CAL, DINNER, JAMES, { status: "cancelled", version: 1 }, LATER, db);
  assert.equal(off.ok, true);

  assert.deepEqual(await waitingInvites(TABLE, SARAH, db), []);
  const yes = await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db);
  assert.equal(yes.ok, false);
  assert.equal(yes.status, 404);
  assert.equal(await member(DINNER_CAL, SARAH), undefined);
});

test("an invite to an event that was never made, or whose calendar is deleted, is worth nothing", async () => {
  // The calendar's create reached the server and the event's did not.
  await createCalendar(TABLE, DINNER_CAL, JAMES, "James", NEW, NOW, db);
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  assert.deepEqual(await waitingInvites(TABLE, SARAH, db), []);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).ok, false);

  await createEvent(TABLE, DINNER_CAL, DINNER, JAMES, NEW_EVENT, NOW, db);
  assert.equal((await waitingInvites(TABLE, SARAH, db)).length, 1);

  assert.equal((await deleteCalendar(TABLE, DINNER_CAL, JAMES, LATER, db)).ok, true);
  assert.deepEqual(await waitingInvites(TABLE, SARAH, db), []);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).ok, false);
  assert.equal(await member(DINNER_CAL, SARAH), undefined);
});

// --- removal -------------------------------------------------------------------

test("somebody removed comes back only if they are asked again", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db);

  // An invite left beside the membership, which the ordering of the writes
  // allows if the tidy-up after saying yes never ran.
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: userPk(SARAH),
        SK: SK.pendingInviteForUser(DINNER_CAL),
        entityType: "pendingInvite",
        calendarId: DINNER_CAL,
        userId: SARAH,
        invitedBy: JAMES,
        invitedAt: NOW,
      },
    }),
  );

  const removed = await removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", LATER, db);
  assert.equal(removed.ok, true);
  // The invite went with her, so being removed is not one tap from undone.
  assert.equal(await invite(DINNER_CAL, SARAH), undefined);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).ok, false);
  assert.equal((await accessTo(TABLE, DINNER_CAL, SARAH, db)).ok, false);

  // James naming her again is his decision at the door, already made.
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", LATER, db);
  const back = await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db);
  assert.equal(back.ok, true);
  assert.equal(back.membership.role, "member");
  // The mark of having been removed outlasts the return.
  assert.equal(back.membership.wasRemoved, true);
});

test("somebody removed is asked back by whoever made the event, and by no guest", async () => {
  await dinner();
  for (const [handle, id, name] of [["sarah", SARAH, "Sarah"], ["luke", LUKE, "Luke"]]) {
    await inviteByHandle(TABLE, DINNER_CAL, JAMES, handle, NOW, db);
    await acceptInvite(TABLE, DINNER_CAL, id, name, NOW, db);
  }
  assert.equal((await removeMember(TABLE, DINNER_CAL, JAMES, LUKE, "removed", LATER, db)).ok, true);

  // Saying yes to an invite skips approval, so a guest naming Luke again
  // would undo James's removing him without James.
  const guest = await inviteByHandle(TABLE, DINNER_CAL, SARAH, "luke", LATER, db);
  assert.equal(guest.ok, false);
  assert.equal(guest.status, 403);
  // Sarah and Luke are friends, so this is the removal and not that rule.
  assert.equal(guest.reason, undefined);
  assert.equal(await invite(DINNER_CAL, LUKE), undefined);

  // The same invite turning up some other way is still worth nothing.
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: userPk(LUKE),
        SK: SK.pendingInviteForUser(DINNER_CAL),
        entityType: "pendingInvite",
        calendarId: DINNER_CAL,
        userId: LUKE,
        invitedBy: SARAH,
        invitedAt: LATER,
      },
    }),
  );
  assert.deepEqual(await waitingInvites(TABLE, LUKE, db), []);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, LUKE, "Luke", LATER, db)).ok, false);
  assert.equal((await member(DINNER_CAL, LUKE)).status, "removed");

  // That guest's invite counts for nothing, so James's asking replaces it.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "luke", LATER, db)).ok, true);
  assert.equal((await invite(DINNER_CAL, LUKE)).invitedBy, JAMES);
  const back = await acceptInvite(TABLE, DINNER_CAL, LUKE, "Luke", LATER, db);
  assert.equal(back.ok, true);
  assert.equal(back.membership.role, "member");
  assert.equal(back.membership.wasRemoved, true);
});

test("somebody who left of their own accord can be asked back by a guest", async () => {
  await dinner();
  for (const [handle, id, name] of [["sarah", SARAH, "Sarah"], ["luke", LUKE, "Luke"]]) {
    await inviteByHandle(TABLE, DINNER_CAL, JAMES, handle, NOW, db);
    await acceptInvite(TABLE, DINNER_CAL, id, name, NOW, db);
  }
  assert.equal((await removeMember(TABLE, DINNER_CAL, LUKE, LUKE, "left", LATER, db)).ok, true);

  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, SARAH, "luke", LATER, db)).ok, true);
  const back = await acceptInvite(TABLE, DINNER_CAL, LUKE, "Luke", LATER, db);
  assert.equal(back.ok, true);
  assert.equal(back.membership.role, "member");
  assert.equal(back.membership.status, "active");
});

// --- the routes ------------------------------------------------------------------

test("the routes ask, list, accept and decline, and say one thing to a stranger", async () => {
  process.env.CALDER_TABLE = TABLE;
  useClient(db);
  try {
    const call = (routeKey, uid, path = {}) =>
      route({
        version: "2.0",
        routeKey,
        pathParameters: path,
        requestContext: { authorizer: { jwt: { claims: { sub: `sub-${uid}`, uid, name: uid } } } },
      });
    const read = (result) => JSON.parse(result.body);

    await dinner();

    const asked = await call("PUT /v1/calendars/{calendarId}/invited/{handle}", JAMES, {
      calendarId: DINNER_CAL,
      handle: "sarah",
    });
    assert.equal(asked.statusCode, 200);
    assert.equal(read(asked).invited.userId, SARAH);

    // A handle nobody holds, and a calendar the caller is not in, are the
    // same bare 404: neither says which ids or handles are real.
    const nobody = await call("PUT /v1/calendars/{calendarId}/invited/{handle}", JAMES, {
      calendarId: DINNER_CAL,
      handle: "nobody",
    });
    const outside = await call("PUT /v1/calendars/{calendarId}/invited/{handle}", LUKE, {
      calendarId: DINNER_CAL,
      handle: "sarah",
    });
    assert.equal(nobody.statusCode, 404);
    assert.equal(outside.statusCode, 404);
    assert.deepEqual(read(nobody), { error: "not_found" });
    assert.deepEqual(read(outside), read(nobody));

    const waiting = await call("GET /v1/me/invites", SARAH);
    assert.equal(waiting.statusCode, 200);
    assert.equal(read(waiting).invites.length, 1);
    assert.equal(read(waiting).invites[0].title, "Dinner");
    assert.deepEqual(read(await call("GET /v1/me/invites", LUKE)).invites, []);

    // Luke saying yes to Sarah's invite, and to a calendar that does not
    // exist, are told the same thing.
    const luke = await call("PUT /v1/me/invites/{calendarId}", LUKE, { calendarId: DINNER_CAL });
    const nowhere = await call("PUT /v1/me/invites/{calendarId}", LUKE, { calendarId: DRINKS_CAL });
    assert.equal(luke.statusCode, 404);
    assert.deepEqual(read(luke), read(nowhere));

    const yes = await call("PUT /v1/me/invites/{calendarId}", SARAH, { calendarId: DINNER_CAL });
    assert.equal(yes.statusCode, 200);
    assert.equal(read(yes).outcome, "joined");
    assert.equal(read(yes).membership.userId, SARAH);

    const second = await call("PUT /v1/calendars/{calendarId}/invited/{handle}", JAMES, {
      calendarId: DINNER_CAL,
      handle: "luke",
    });
    assert.equal(second.statusCode, 200);
    assert.equal(read(await call("GET /v1/me/invites", LUKE)).invites.length, 1);
    const no = await call("DELETE /v1/me/invites/{calendarId}", LUKE, { calendarId: DINNER_CAL });
    assert.equal(no.statusCode, 200);
    assert.deepEqual(read(await call("GET /v1/me/invites", LUKE)).invites, []);

    // No token, no route: the authoriser is what says who is asking.
    const anonymous = await route({ version: "2.0", routeKey: "GET /v1/me/invites", requestContext: {} });
    assert.equal(anonymous.statusCode, 401);
  } finally {
    delete process.env.CALDER_TABLE;
  }
});

// --- who may be asked (decision 57) ----------------------------------------------
//
// A friend, or somebody who has said anybody may ask them. Everything above
// is between three friends; these are about people who are not.

const FRIENDS_ONLY = {
  ok: false,
  status: 403,
  reason: "friends_only",
  detail: "they only take invites from friends",
};

const maya = () => putProfile(TABLE, MAYA, { displayName: "Maya", handle: "maya" }, NOW, db);

test("somebody who is not a friend is not asked, and the refusal names nobody", async () => {
  await dinner();
  await maya();

  const asked = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db);
  // The whole answer: why, and no id or name of the person it is about.
  assert.deepEqual(asked, FRIENDS_ONLY);
  assert.equal(await invite(DINNER_CAL, MAYA), undefined);
  assert.deepEqual(await waitingInvites(TABLE, MAYA, db), []);
});

test("a request nobody answered, or one that was ignored, is not friendship", async () => {
  await dinner();
  await maya();
  await putProfile(TABLE, OMAR, { displayName: "Omar", handle: "omar" }, NOW, db);

  // James has asked Maya. Only his side exists.
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db), FRIENDS_ONLY);

  // She ignores it. He is not told, and is no nearer.
  await removeFriend(TABLE, MAYA, JAMES, LATER, db);
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", LATER, db), FRIENDS_ONLY);

  // Omar has asked James, who has not answered: being asked is not a yes
  // from the person asked, so James cannot invite Omar on the strength of it.
  assert.equal((await askFriend(TABLE, OMAR, "james", NOW, db)).ok, true);
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, JAMES, "omar", NOW, db), FRIENDS_ONLY);
  assert.equal(await invite(DINNER_CAL, OMAR), undefined);

  // Once he says yes they are friends, and the same asking is taken.
  assert.equal((await acceptFriend(TABLE, JAMES, OMAR, LATER, db)).ok, true);
  const now = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "omar", LATER, db);
  assert.equal(now.ok, true);
  assert.equal((await invite(DINNER_CAL, OMAR)).invitedBy, JAMES);
});

test("somebody who lets anyone invite them can be asked by a stranger, until they stop", async () => {
  await dinner();
  await maya();

  // The setting is the invited person's. James having it on is about who may
  // ask James.
  await putProfile(TABLE, JAMES, { openInvites: true }, NOW, db);
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db), FRIENDS_ONLY);

  await putProfile(TABLE, MAYA, { openInvites: true }, NOW, db);
  const asked = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db);
  assert.equal(asked.ok, true);
  assert.equal(asked.invited.state, "invited");
  assert.equal((await invite(DINNER_CAL, MAYA)).invitedBy, JAMES);

  // She says no and switches it off. The next asking is refused.
  await declineInvite(TABLE, DINNER_CAL, MAYA, db);
  await putProfile(TABLE, MAYA, { openInvites: false }, LATER, db);
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", LATER, db), FRIENDS_ONLY);
  assert.equal(await invite(DINNER_CAL, MAYA), undefined);
});

test("only a stored true lets a stranger ask", async () => {
  await dinner();
  await maya();
  const profile = await get(userPk(MAYA), SK.profile());
  for (const stored of ["true", 1, "yes", { on: true }]) {
    await db.send(new PutCommand({ TableName: TABLE, Item: { ...profile, openInvites: stored } }));
    assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db), FRIENDS_ONLY);
  }
  assert.equal(await invite(DINNER_CAL, MAYA), undefined);
});

test("when a friendship ends so does the asking, whoever ended it", async () => {
  await dinner();
  // Asked while they were friends.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db)).ok, true);

  // Sarah unfriends James. He cannot ask her again...
  await removeFriend(TABLE, SARAH, JAMES, LATER, db);
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", LATER, db), FRIENDS_ONLY);
  // ...and the invite she already holds is hers still, to take or leave.
  assert.equal((await invite(DINNER_CAL, SARAH)).invitedAt, NOW);
  assert.equal((await waitingInvites(TABLE, SARAH, db)).length, 1);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).ok, true);

  // James unfriends Luke. It is not for James to ask him either: Luke's yes
  // was to a friend.
  await removeFriend(TABLE, JAMES, LUKE, LATER, db);
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, JAMES, "luke", LATER, db), FRIENDS_ONLY);
  assert.equal(await invite(DINNER_CAL, LUKE), undefined);
});

test("somebody already in is said to be in, friend or not, and nothing is written", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db);
  await removeFriend(TABLE, SARAH, JAMES, LATER, db);

  // Who is in the event is something anybody in it is shown.
  const asked = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", LATER, db);
  assert.equal(asked.ok, true);
  assert.equal(asked.invited.state, "member");
  assert.equal(await invite(DINNER_CAL, SARAH), undefined);
});

test("somebody who may not ask is told that and nothing else", async () => {
  await dinner();
  for (const [handle, id, name] of [["sarah", SARAH, "Sarah"], ["luke", LUKE, "Luke"]]) {
    await inviteByHandle(TABLE, DINNER_CAL, JAMES, handle, NOW, db);
    await acceptInvite(TABLE, DINNER_CAL, id, name, NOW, db);
  }
  await removeMember(TABLE, DINNER_CAL, JAMES, LUKE, "removed", LATER, db);
  await removeFriend(TABLE, LUKE, SARAH, LATER, db);

  // Sarah is refused twice over: she is not Luke's friend, and he was removed
  // by the event's maker. She hears the first, which is about her and him,
  // and not the second.
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, SARAH, "luke", LATER, db), FRIENDS_ONLY);

  // Luke letting anybody invite him gets her past the first and no further:
  // the setting is about who may ask him, and asking back somebody the maker
  // removed is still the maker's alone.
  await putProfile(TABLE, LUKE, { openInvites: true }, LATER, db);
  const open = await inviteByHandle(TABLE, DINNER_CAL, SARAH, "luke", LATER, db);
  assert.equal(open.ok, false);
  assert.equal(open.status, 403);
  assert.equal(open.reason, undefined);
  assert.equal(await invite(DINNER_CAL, LUKE), undefined);

  // A stranger's asking does not disturb an invite that stands, either.
  await maya();
  await putProfile(TABLE, MAYA, { openInvites: true }, NOW, db);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db)).ok, true);
  await putProfile(TABLE, MAYA, { openInvites: false }, LATER, db);
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, SARAH, "maya", LATER, db), FRIENDS_ONLY);
  assert.equal((await invite(DINNER_CAL, MAYA)).invitedBy, JAMES);
  assert.equal((await invite(DINNER_CAL, MAYA)).invitedAt, NOW);
});

test("somebody who may not ask does not replace an invite that has lapsed", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, SARAH, "luke", NOW, db)).ok, true);
  // Sarah is removed, so the invite she made counts for nothing and anybody
  // in the event who may ask Luke would replace it.
  await removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", LATER, db);
  assert.deepEqual(await waitingInvites(TABLE, LUKE, db), []);

  // James may not: Luke has unfriended him. The lapsed invite is left as it
  // was, still worth nothing, and not turned into one of James's.
  await removeFriend(TABLE, LUKE, JAMES, LATER, db);
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, JAMES, "luke", LATER, db), FRIENDS_ONLY);
  assert.equal((await invite(DINNER_CAL, LUKE)).invitedBy, SARAH);
  assert.deepEqual(await waitingInvites(TABLE, LUKE, db), []);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, LUKE, "Luke", LATER, db)).ok, false);
});

test("the route says which refusal it is, and nothing about the person", async () => {
  process.env.CALDER_TABLE = TABLE;
  useClient(db);
  try {
    const ask = async (uid, handle) => {
      const result = await route({
        version: "2.0",
        routeKey: "PUT /v1/calendars/{calendarId}/invited/{handle}",
        pathParameters: { calendarId: DINNER_CAL, handle },
        requestContext: { authorizer: { jwt: { claims: { sub: `sub-${uid}`, uid, name: uid } } } },
      });
      return { status: result.statusCode, body: JSON.parse(result.body) };
    };
    await dinner();
    await maya();

    assert.deepEqual(await ask(JAMES, "maya"), {
      status: 403,
      body: { error: "forbidden", reason: "friends_only", detail: "they only take invites from friends" },
    });
    // Not the same as nobody holding the handle, which stays a bare 404.
    assert.deepEqual(await ask(JAMES, "nobody"), { status: 404, body: { error: "not_found" } });

    // The other 403 carries no reason, so a phone can tell them apart.
    for (const [handle, id, name] of [["sarah", SARAH, "Sarah"], ["luke", LUKE, "Luke"]]) {
      await inviteByHandle(TABLE, DINNER_CAL, JAMES, handle, NOW, db);
      await acceptInvite(TABLE, DINNER_CAL, id, name, NOW, db);
    }
    await removeMember(TABLE, DINNER_CAL, JAMES, LUKE, "removed", LATER, db);
    const removed = await ask(SARAH, "luke");
    assert.equal(removed.status, 403);
    assert.equal("reason" in removed.body, false);
  } finally {
    delete process.env.CALDER_TABLE;
  }
});
