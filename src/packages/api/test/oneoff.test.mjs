import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

import { KEPT_INVITES_MAX, SK, calendarPk, ownPlansCalendarId, userPk } from "@calder/core";
import { TABLE, freshTable } from "./table.mjs";

/**
 * A one-off event and the people asked to it by name (decision 50), against a
 * real engine and the built bundle.
 *
 * This is a second way to become a member of something another person made,
 * so what is tested is who can use it: only somebody in the event can ask
 * (its maker, or a guest who has said yes: decision 53), only a friend or
 * somebody asked to be one can be asked unless the person has said anybody
 * may, and an invite reaches nobody who is not a friend and has not said so
 * (decision 57), only the person asked can say yes, an invite is worth nothing once the event behind it or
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
  keptInvites,
  listCalendars,
  listFriends,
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
/** Every invite somebody has to a calendar, earliest first. */
const invites = async (calendarId, userId) =>
  (
    await db.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": userPk(userId), ":sk": SK.pendingInviteForUser(calendarId) },
        ConsistentRead: true,
      }),
    )
  ).Items.sort((a, b) => (a.invitedAt < b.invitedAt ? -1 : 1));
/** The first of them, or the one a given person made. */
const invite = async (calendarId, userId, by) =>
  (await invites(calendarId, userId)).find((i) => by === undefined || i.invitedBy === by);

/**
 * A calendar from before ids were checked where one is made: every row of a
 * good one, under another id.
 */
async function planted(calendarId, from) {
  const rows = (
    await db.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": calendarPk(from) },
        ConsistentRead: true,
      }),
    )
  ).Items;
  for (const row of rows) {
    await db.send(new PutCommand({ TableName: TABLE, Item: { ...row, PK: calendarPk(calendarId), calendarId } }));
  }
}

/** A client that stops at the first command `when` picks out, until it is let go. */
function heldAt(when) {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let reached;
  const there = new Promise((resolve) => (reached = resolve));
  let once = false;
  return {
    release: () => release(),
    there,
    client: {
      send: async (command) => {
        if (!once && when(command)) {
          once = true;
          reached();
          await held;
        }
        return db.send(command);
      },
    },
  };
}
/** The first try at writing somebody's membership: every read is done by then. */
const writesMember = (command) => String(command.input?.Item?.SK ?? "").startsWith("MEMBER#");
/** The reading of one person's record in a calendar. */
const readsMember = (userId) => (command) =>
  command.input?.Key?.SK === SK.member(userId) && command.input?.ConsistentRead === true;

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

test("two people asking one person leave two invites, and the person is shown the event once", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db);
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "luke", NOW, db);

  const again = await inviteByHandle(TABLE, DINNER_CAL, SARAH, "luke", LATER, db);
  assert.equal(again.ok, true);
  // Each is their own (decision 57): neither touched the other's.
  assert.deepEqual(
    (await invites(DINNER_CAL, LUKE)).map((i) => [i.invitedBy, i.invitedAt]),
    [[JAMES, NOW], [SARAH, LATER]],
  );
  // Luke is shown one dinner, under whoever asked first.
  assert.deepEqual((await waitingInvites(TABLE, LUKE, db)).map((i) => i.invitedByName), ["James"]);

  // Saying yes uses both up, and he came by the first.
  const yes = await acceptInvite(TABLE, DINNER_CAL, LUKE, "Luke", LATER, db);
  assert.equal(yes.membership.invitedBy, JAMES);
  assert.deepEqual(await invites(DINNER_CAL, LUKE), []);
});

test("saying no is a no to the event, whoever asked", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db);
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "luke", NOW, db);
  await inviteByHandle(TABLE, DINNER_CAL, SARAH, "luke", LATER, db);
  await drinks();
  await inviteByHandle(TABLE, DRINKS_CAL, JAMES, "luke", NOW, db);

  await declineInvite(TABLE, DINNER_CAL, LUKE, db);
  assert.deepEqual(await invites(DINNER_CAL, LUKE), []);
  // And to that event only.
  assert.deepEqual((await waitingInvites(TABLE, LUKE, db)).map((i) => i.calendarId), [DRINKS_CAL]);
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
  // in: theirs is their own, beside it, and it is good.
  const again = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "luke", LATER, db);
  assert.equal(again.ok, true);
  assert.equal((await invite(DINNER_CAL, LUKE, JAMES)).invitedAt, LATER);
  const yes = await acceptInvite(TABLE, DINNER_CAL, LUKE, "Luke", LATER, db);
  assert.equal(yes.ok, true);
  // He came by the invite that counted, not the earlier one that did not.
  assert.equal(yes.membership.invitedBy, JAMES);
  assert.deepEqual(await invites(DINNER_CAL, LUKE), []);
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

test("nobody is asked by name to a person's own plans", async () => {
  // An ordinary calendar takes people by name too (decision 58), and
  // test/asked.test.mjs is about that.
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

  // To an ordinary calendar, naming himself again: he is not in it, and only
  // somebody who may hand out its link can ask (decision 58). And to
  // somebody's own plans, naming their owner.
  await createCalendar(TABLE, TRIP, JAMES, "James", NEW, NOW, db);
  await createEvent(TABLE, TRIP, DINNER, JAMES, NEW_EVENT, NOW, db);
  await forged(TRIP, LUKE);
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
  assert.equal(guest.reason, "removed");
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

  // That guest's invite counts for nothing, and is not in James's way.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "luke", LATER, db)).ok, true);
  assert.equal((await invite(DINNER_CAL, LUKE, JAMES)).invitedAt, LATER);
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

// --- who may be asked, and when they are shown it (decision 57) ------------------
//
// A friend, or somebody who has said anybody may ask them, is asked and shown
// the invite. Somebody the asker has asked to be friends is asked too, and the
// invite is kept until they say yes. Anybody else is not asked. Everything
// above is between three friends; these are about people who are not.

const FRIENDS_ONLY = {
  ok: false,
  status: 403,
  reason: "friends_only",
  detail: "they only take invites from friends",
};

const maya = () => putProfile(TABLE, MAYA, { displayName: "Maya", handle: "maya" }, NOW, db);

/** A second one-off event of James's, for when one invite is not enough. */
async function drinks() {
  assert.equal((await createCalendar(TABLE, DRINKS_CAL, JAMES, "James", NEW, NOW, db)).ok, true);
  const event = { ...NEW_EVENT, title: "Drinks" };
  assert.equal((await createEvent(TABLE, DRINKS_CAL, "01EVDRINKS000000000000000", JAMES, event, NOW, db)).ok, true);
}

/** How many invites from `from` are being kept for `me`, as the friends route would say. */
const kept = async (me, from) => (await keptInvites(TABLE, me, [from], db)).get(from)?.events ?? 0;

test("somebody who is not a friend and was never asked to be one is not asked", async () => {
  await dinner();
  await maya();

  const asked = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db);
  // The whole answer: why, and no id or name of the person it is about.
  assert.deepEqual(asked, FRIENDS_ONLY);
  assert.equal(await invite(DINNER_CAL, MAYA), undefined);
  assert.deepEqual(await waitingInvites(TABLE, MAYA, db), []);
});

test("an invite to somebody asked to be a friend is kept, and reaches them when they say yes", async () => {
  await dinner();
  await drinks();
  await maya();
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);

  // James is answered as he would be for a friend.
  const asked = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db);
  assert.deepEqual(asked, {
    ok: true,
    invited: { userId: MAYA, handle: "maya", displayName: "Maya", state: "invited" },
  });
  assert.equal((await inviteByHandle(TABLE, DRINKS_CAL, JAMES, "maya", NOW, db)).ok, true);

  // Maya is not shown either invite, and cannot use one she is not shown.
  assert.equal((await invite(DINNER_CAL, MAYA)).invitedBy, JAMES);
  assert.deepEqual(await waitingInvites(TABLE, MAYA, db), []);
  const early = await acceptInvite(TABLE, DINNER_CAL, MAYA, "Maya", NOW, db);
  assert.equal(early.ok, false);
  assert.equal(early.status, 404);
  assert.equal(await member(DINNER_CAL, MAYA), undefined);
  // What she is told is how many there are.
  assert.equal(await kept(MAYA, JAMES), 2);

  // She says yes to the request, and both are there with nothing else done.
  assert.equal((await acceptFriend(TABLE, MAYA, JAMES, LATER, db)).ok, true);
  assert.deepEqual((await waitingInvites(TABLE, MAYA, db)).map((i) => i.title).sort(), ["Dinner", "Drinks"]);
  assert.equal(await kept(MAYA, JAMES), 0, "nothing is being kept once they are shown");
  const yes = await acceptInvite(TABLE, DINNER_CAL, MAYA, "Maya", LATER, db);
  assert.equal(yes.ok, true);
  assert.equal(yes.membership.role, "member");
});

test("somebody who ignored the request is never shown the invite, and the asker cannot tell", async () => {
  await dinner();
  await drinks();
  await maya();
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
  const before = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db);

  assert.deepEqual((await listFriends(TABLE, MAYA, db)).waiting.map((p) => p.userId), [JAMES]);
  const sent = await listFriends(TABLE, JAMES, db);

  await removeFriend(TABLE, MAYA, JAMES, LATER, db);
  // She did ignore it: it is off her list. His lists are what they were.
  assert.deepEqual((await listFriends(TABLE, MAYA, db)).waiting, []);
  assert.deepEqual(await listFriends(TABLE, JAMES, db), sent);

  const after = await inviteByHandle(TABLE, DRINKS_CAL, JAMES, "maya", LATER, db);
  // The same answer as before she ignored him.
  assert.deepEqual(after, before);
  assert.equal((await invite(DRINKS_CAL, MAYA)).invitedBy, JAMES);
  assert.deepEqual(await waitingInvites(TABLE, MAYA, db), []);
  assert.equal((await acceptInvite(TABLE, DRINKS_CAL, MAYA, "Maya", LATER, db)).ok, false);

  // And the cap is where it would have been: three more, and then no.
  for (let n = 1; n <= 3; n += 1) {
    assert.equal((await inviteByHandle(TABLE, await another(n), JAMES, "maya", LATER, db)).ok, true);
  }
  assert.deepEqual(await inviteByHandle(TABLE, await another(4), JAMES, "maya", LATER, db), CAP);
});

test("being asked by somebody is not having asked them", async () => {
  await dinner();
  await putProfile(TABLE, OMAR, { displayName: "Omar", handle: "omar" }, NOW, db);

  // Omar has asked James, who has not answered. James has said nothing to
  // Omar, so James cannot ask him to an event on the strength of it.
  assert.equal((await askFriend(TABLE, OMAR, "james", NOW, db)).ok, true);
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, JAMES, "omar", NOW, db), FRIENDS_ONLY);
  assert.equal(await invite(DINNER_CAL, OMAR), undefined);

  // Once he says yes they are friends, and the invite reaches Omar at once.
  assert.equal((await acceptFriend(TABLE, JAMES, OMAR, LATER, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "omar", LATER, db)).ok, true);
  assert.equal((await waitingInvites(TABLE, OMAR, db)).length, 1);
});

test("somebody who lets anyone invite them is asked by a stranger and shown it, until they stop", async () => {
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
  assert.equal((await waitingInvites(TABLE, MAYA, db)).length, 1);

  // She switches it off. The invite she holds is no longer shown to her or
  // usable, and nobody who is not a friend can make another.
  await putProfile(TABLE, MAYA, { openInvites: false }, LATER, db);
  assert.deepEqual(await waitingInvites(TABLE, MAYA, db), []);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, MAYA, "Maya", LATER, db)).ok, false);
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", LATER, db), FRIENDS_ONLY);
  // Hidden is not gone, and a no from her does not reach what she is not
  // shown. It is there again if she takes invites from anybody again.
  await declineInvite(TABLE, DINNER_CAL, MAYA, db);
  assert.notEqual(await invite(DINNER_CAL, MAYA), undefined);
  await putProfile(TABLE, MAYA, { openInvites: true }, LATER, db);
  assert.equal((await waitingInvites(TABLE, MAYA, db)).length, 1);
  // Shown, a no removes it.
  await declineInvite(TABLE, DINNER_CAL, MAYA, db);
  assert.equal(await invite(DINNER_CAL, MAYA), undefined);
});

test("only a stored true lets a stranger ask, or shows a stranger's invite", async () => {
  await dinner();
  await maya();
  const profile = await get(userPk(MAYA), SK.profile());
  for (const stored of ["true", 1, "yes", { on: true }]) {
    await db.send(new PutCommand({ TableName: TABLE, Item: { ...profile, openInvites: stored } }));
    assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db), FRIENDS_ONLY);
  }
  assert.equal(await invite(DINNER_CAL, MAYA), undefined);

  // And one that was made while it was on is not shown under any of them.
  await db.send(new PutCommand({ TableName: TABLE, Item: { ...profile, openInvites: true } }));
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db)).ok, true);
  for (const stored of ["true", 1, "yes", { on: true }]) {
    await db.send(new PutCommand({ TableName: TABLE, Item: { ...profile, openInvites: stored } }));
    assert.deepEqual(await waitingInvites(TABLE, MAYA, db), []);
  }
});

test("an invite follows the friendship: gone when it ends, back if it is made again", async () => {
  await dinner();
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db)).ok, true);
  assert.equal((await waitingInvites(TABLE, SARAH, db)).length, 1);

  // Sarah unfriends James. The invite is still hers, but she is not shown it
  // and cannot use it, and he cannot ask her again: his side went with hers.
  await removeFriend(TABLE, SARAH, JAMES, LATER, db);
  assert.deepEqual(await waitingInvites(TABLE, SARAH, db), []);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).ok, false);
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", LATER, db), FRIENDS_ONLY);

  // James unfriending Luke is the same from the other side.
  await removeFriend(TABLE, JAMES, LUKE, LATER, db);
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, JAMES, "luke", LATER, db), FRIENDS_ONLY);
  assert.equal(await invite(DINNER_CAL, LUKE), undefined);

  // Friends again, and the invite made the first time is there, as it was.
  await befriend(SARAH, "james", JAMES);
  const again = await waitingInvites(TABLE, SARAH, db);
  assert.equal(again.length, 1);
  assert.equal(again[0].invitedAt, NOW);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).ok, true);
});

test("the number beside a request counts only invites that are being kept and are worth something", async () => {
  await dinner();
  await drinks();
  await maya();
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db);
  await inviteByHandle(TABLE, DRINKS_CAL, JAMES, "maya", NOW, db);
  assert.equal(await kept(MAYA, JAMES), 2);

  // Nobody asked about, nothing read; and somebody else's invites are theirs.
  assert.deepEqual([...(await keptInvites(TABLE, MAYA, [], db))], []);
  // Asked about Sarah alone, the answer says nothing of James.
  assert.deepEqual([...(await keptInvites(TABLE, MAYA, [SARAH], db))], []);
  assert.equal(await kept(SARAH, JAMES), 0);

  // An event called off is not counted, as it would not be listed.
  await deleteCalendar(TABLE, DRINKS_CAL, JAMES, LATER, db);
  assert.equal(await kept(MAYA, JAMES), 1);

  // With anybody allowed to invite her, the one left has reached her and is
  // listed on its own, so nothing is being kept.
  await putProfile(TABLE, MAYA, { openInvites: true }, LATER, db);
  assert.equal(await kept(MAYA, JAMES), 0);
  assert.equal((await waitingInvites(TABLE, MAYA, db)).length, 1);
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
  // removed is still the maker's alone. Asking him to be friends is the same.
  await putProfile(TABLE, LUKE, { openInvites: true }, LATER, db);
  const open = await inviteByHandle(TABLE, DINNER_CAL, SARAH, "luke", LATER, db);
  assert.equal(open.ok, false);
  assert.equal(open.status, 403);
  assert.equal(open.reason, "removed");
  await putProfile(TABLE, LUKE, { openInvites: false }, LATER, db);
  assert.equal((await askFriend(TABLE, SARAH, "luke", LATER, db)).ok, true);
  const asking = await inviteByHandle(TABLE, DINNER_CAL, SARAH, "luke", LATER, db);
  assert.equal(asking.status, 403);
  assert.equal(asking.reason, "removed");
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

test("somebody who may not ask leaves no invite, whatever is already there", async () => {
  await dinner();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db);
  await maya();
  await putProfile(TABLE, MAYA, { openInvites: true }, NOW, db);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, SARAH, "maya", NOW, db)).ok, true);
  // Sarah is removed, so the invite she made counts for nothing. Luke, a
  // stranger to Maya now that she takes invites from friends only, is
  // refused and writes nothing beside it.
  await removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", LATER, db);
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "luke", NOW, db);
  await acceptInvite(TABLE, DINNER_CAL, LUKE, "Luke", NOW, db);
  await putProfile(TABLE, MAYA, { openInvites: false }, LATER, db);
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, LUKE, "maya", LATER, db), FRIENDS_ONLY);
  assert.deepEqual((await invites(DINNER_CAL, MAYA)).map((i) => i.invitedBy), [SARAH]);
});

test("the routes: which refusal it is, a kept invite listed nowhere, and its count on the request", async () => {
  process.env.CALDER_TABLE = TABLE;
  useClient(db);
  try {
    const call = async (routeKey, uid, pathParameters = {}) => {
      const result = await route({
        version: "2.0",
        routeKey,
        pathParameters,
        requestContext: { authorizer: { jwt: { claims: { sub: `sub-${uid}`, uid, name: uid } } } },
      });
      return { status: result.statusCode, body: JSON.parse(result.body) };
    };
    const ask = (uid, handle) =>
      call("PUT /v1/calendars/{calendarId}/invited/{handle}", uid, { calendarId: DINNER_CAL, handle });
    await dinner();
    await maya();

    assert.deepEqual(await ask(JAMES, "maya"), {
      status: 403,
      body: { error: "forbidden", reason: "friends_only", detail: "they only take invites from friends" },
    });
    // Not the same as nobody holding the handle, which stays a bare 404.
    assert.deepEqual(await ask(JAMES, "nobody"), { status: 404, body: { error: "not_found" } });

    // James asks Maya to be friends, and then to dinner.
    assert.equal((await call("PUT /v1/me/friend-requests/{handle}", JAMES, { handle: "maya" })).status, 200);
    assert.equal((await ask(JAMES, "maya")).status, 200);

    // Her invites are empty, saying yes to the calendar is the 404 it is for
    // one that does not exist, and the request says how many are kept.
    assert.deepEqual((await call("GET /v1/me/invites", MAYA)).body, { invites: [], calendars: [] });
    const early = await call("PUT /v1/me/invites/{calendarId}", MAYA, { calendarId: DINNER_CAL });
    const nowhere = await call("PUT /v1/me/invites/{calendarId}", MAYA, { calendarId: DRINKS_CAL });
    assert.equal(early.status, 404);
    assert.deepEqual(early, nowhere);
    const hers = (await call("GET /v1/me/friends", MAYA)).body;
    assert.deepEqual(
      hers.waiting.map((p) => [p.userId, p.invitedToEvents]),
      [[JAMES, 1]],
    );
    // Only a request carries the number.
    const his = (await call("GET /v1/me/friends", JAMES)).body;
    assert.equal(his.sent.some((p) => "invitedToEvents" in p), false);
    assert.equal(his.friends.some((p) => "invitedToEvents" in p), false);

    assert.equal((await call("PUT /v1/me/friends/{userId}", MAYA, { userId: JAMES })).status, 200);
    assert.equal((await call("GET /v1/me/invites", MAYA)).body.invites.length, 1);

    // The other 403 has a word of its own, so a phone can tell them apart.
    for (const [handle, id, name] of [["sarah", SARAH, "Sarah"], ["luke", LUKE, "Luke"]]) {
      await inviteByHandle(TABLE, DINNER_CAL, JAMES, handle, NOW, db);
      await acceptInvite(TABLE, DINNER_CAL, id, name, NOW, db);
    }
    await removeMember(TABLE, DINNER_CAL, JAMES, LUKE, "removed", LATER, db);
    const removed = await ask(SARAH, "luke");
    assert.deepEqual(removed, {
      status: 403,
      body: { error: "forbidden", reason: "removed", detail: "only an owner may ask back somebody who was removed" },
    });
  } finally {
    delete process.env.CALDER_TABLE;
  }
});

// --- the two limits on asking somebody who is not a friend (decision 57) --------

/** One more one-off event of James's, numbered. Returns its calendar id. */
async function another(n) {
  const calendarId = `ONE01CALMORE${String(n).padStart(2, "0")}`.padEnd(DINNER_CAL.length, "0");
  assert.equal((await createCalendar(TABLE, calendarId, JAMES, "James", NEW, NOW, db)).ok, true);
  const eventId = `01EVMORE${String(n).padStart(2, "0")}`.padEnd(DINNER.length, "0");
  const made = await createEvent(TABLE, calendarId, eventId, JAMES, { ...NEW_EVENT, title: `More ${n}` }, NOW, db);
  assert.equal(made.ok, true);
  return calendarId;
}

const CAP = {
  ok: false,
  status: 403,
  reason: "invite_cap",
  detail: "you have asked them to 5 things already; you can ask them to more once you are friends",
};

const tally = async (asker, other) => {
  const item = await get(userPk(asker), SK.inviteTally(other));
  return item === undefined ? undefined : [...item.calendars].sort();
};

test("no more than five things are asked of one person while a friend request waits", async () => {
  assert.equal(KEPT_INVITES_MAX, 5);
  await maya();
  await putProfile(TABLE, OMAR, { displayName: "Omar", handle: "omar" }, NOW, db);
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
  assert.equal((await askFriend(TABLE, JAMES, "omar", NOW, db)).ok, true);

  const events = [];
  for (let n = 1; n <= 6; n += 1) events.push(await another(n));
  for (const calendarId of events.slice(0, 5)) {
    assert.equal((await inviteByHandle(TABLE, calendarId, JAMES, "maya", NOW, db)).ok, true);
  }
  assert.equal(await kept(MAYA, JAMES), 5);
  // It is his own record of his own asking, in his partition.
  assert.deepEqual(await tally(JAMES, MAYA), events.slice(0, 5).sort());

  // The sixth is refused, with the whole answer: why, and nobody's id or name.
  assert.deepEqual(await inviteByHandle(TABLE, events[5], JAMES, "maya", NOW, db), CAP);
  assert.deepEqual(await invites(events[5], MAYA), []);
  assert.deepEqual(await tally(JAMES, MAYA), events.slice(0, 5).sort());
  // Asking again to one of the five is not: it has its place already.
  assert.equal((await inviteByHandle(TABLE, events[0], JAMES, "maya", NOW, db)).ok, true);
  // It is five for each person, not five in all.
  assert.equal((await inviteByHandle(TABLE, events[5], JAMES, "omar", NOW, db)).ok, true);
  assert.deepEqual(await tally(JAMES, OMAR), [events[5]]);
});

test("nothing anybody else does moves the five, so a refusal says nothing about any invite", async () => {
  await maya();
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
  const events = [];
  for (let n = 1; n <= 6; n += 1) events.push(await another(n));
  for (const calendarId of events.slice(0, 5)) await inviteByHandle(TABLE, calendarId, JAMES, "maya", NOW, db);

  // What he is told at the cap: no to a sixth, yes to each of the five.
  const told = async () => {
    const answers = [];
    for (const calendarId of [events[5], ...events.slice(0, 5)]) {
      const answer = await inviteByHandle(TABLE, calendarId, JAMES, "maya", NOW, db);
      answers.push(answer.ok ? "invited" : answer.reason);
    }
    return answers;
  };
  const before = await told();
  assert.deepEqual(before, ["invite_cap", "invited", "invited", "invited", "invited", "invited"]);

  // Maya says no to one. (She cannot see it, but nothing stops the call.)
  await declineInvite(TABLE, events[0], MAYA, db);
  // Luke, her friend and a guest of another, asks her to it.
  await befriend(LUKE, "maya", MAYA);
  await inviteByHandle(TABLE, events[1], JAMES, "luke", NOW, db);
  assert.equal((await acceptInvite(TABLE, events[1], LUKE, "Luke", NOW, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, events[1], LUKE, "maya", NOW, db)).ok, true);
  // And James calls a third off altogether.
  await deleteCalendar(TABLE, events[2], JAMES, LATER, db);

  // He is told exactly what he was told before, about every one of them.
  // (The deleted one is his own doing, and is a 404 to him like any other.)
  const after = await told();
  assert.deepEqual([after[0], after[1], after[2], after[4], after[5]], [before[0], before[1], before[2], before[4], before[5]]);
  // Calling one off made no room, either.
  assert.deepEqual(await inviteByHandle(TABLE, events[5], JAMES, "maya", LATER, db), CAP);
  // The invite she declined was written again by his asking, as it always was.
  assert.equal((await invite(events[0], MAYA, JAMES)).invitedBy, JAMES);
});

test("the five cannot be got round by asking first and making the event after, or by leaving", async () => {
  await maya();
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
  assert.equal((await askFriend(TABLE, SARAH, "maya", NOW, db)).ok, true);

  // Five calendars with no event in them. None of these invites is worth
  // anything yet, so none is in the number Maya is shown, and each has still
  // taken a place.
  for (let n = 1; n <= 5; n += 1) {
    const calendarId = `ONE01CALBARE${n}`.padEnd(DINNER_CAL.length, "0");
    assert.equal((await createCalendar(TABLE, calendarId, JAMES, "James", NEW, NOW, db)).ok, true);
    assert.equal((await inviteByHandle(TABLE, calendarId, JAMES, "maya", NOW, db)).ok, true);
  }
  assert.equal(await kept(MAYA, JAMES), 0);
  assert.deepEqual(await inviteByHandle(TABLE, await another(6), JAMES, "maya", NOW, db), CAP);

  // Sarah is a guest of six of James's events. She asks Maya to five, and
  // is removed from them: her invites count for nothing while she is out,
  // and there is still no room for a sixth.
  const events = [];
  for (let n = 11; n <= 16; n += 1) {
    const calendarId = await another(n);
    await inviteByHandle(TABLE, calendarId, JAMES, "sarah", NOW, db);
    assert.equal((await acceptInvite(TABLE, calendarId, SARAH, "Sarah", NOW, db)).ok, true);
    events.push(calendarId);
  }
  for (const calendarId of events.slice(0, 5)) {
    assert.equal((await inviteByHandle(TABLE, calendarId, SARAH, "maya", NOW, db)).ok, true);
    assert.equal((await removeMember(TABLE, calendarId, SARAH, SARAH, "left", LATER, db)).ok, true);
  }
  assert.equal(await kept(MAYA, SARAH), 0);
  assert.deepEqual(await inviteByHandle(TABLE, events[5], SARAH, "maya", LATER, db), CAP);
});

test("asks made at the same moment cannot pass the five", async () => {
  await maya();
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
  const events = [];
  for (let n = 1; n <= 8; n += 1) events.push(await another(n));
  const answers = await Promise.all(
    events.map((calendarId) => inviteByHandle(TABLE, calendarId, JAMES, "maya", NOW, db)),
  );
  assert.equal(answers.filter((a) => a.ok).length, 5);
  assert.equal(answers.filter((a) => a.reason === "invite_cap").length, 3);
  assert.equal((await tally(JAMES, MAYA)).length, 5);
  assert.equal(await kept(MAYA, JAMES), 5);
});

test("the cap is only on invites that are being kept, and starts again with a friendship", async () => {
  await maya();
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
  const events = [];
  for (let n = 1; n <= 9; n += 1) events.push(await another(n));
  for (const calendarId of events.slice(0, 5)) {
    await inviteByHandle(TABLE, calendarId, JAMES, "maya", NOW, db);
  }
  assert.deepEqual(await inviteByHandle(TABLE, events[5], JAMES, "maya", NOW, db), CAP);

  // She lets anybody invite her: they all reach her, and there is no cap.
  await putProfile(TABLE, MAYA, { openInvites: true }, NOW, db);
  assert.equal((await inviteByHandle(TABLE, events[5], JAMES, "maya", NOW, db)).ok, true);
  assert.equal((await waitingInvites(TABLE, MAYA, db)).length, 6);
  // Nothing was kept, so nothing took a place, and nothing is promised.
  assert.equal((await tally(JAMES, MAYA)).length, 5);
  assert.equal(await kept(MAYA, JAMES), 0);

  // Nor once she has said yes to the request, when the tally goes.
  await putProfile(TABLE, MAYA, { openInvites: false }, NOW, db);
  assert.deepEqual(await inviteByHandle(TABLE, events[6], JAMES, "maya", NOW, db), CAP);
  // Six are hers now and the request says five: the sixth she was shown.
  assert.equal((await invites("ONE01CALMORE", MAYA)).length, 6);
  assert.equal(await kept(MAYA, JAMES), 5);
  assert.equal((await acceptFriend(TABLE, MAYA, JAMES, NOW, db)).ok, true);
  assert.equal(await tally(JAMES, MAYA), undefined);
  assert.equal((await inviteByHandle(TABLE, events[6], JAMES, "maya", NOW, db)).ok, true);
  assert.equal((await waitingInvites(TABLE, MAYA, db)).length, 7);

  // The friendship ends and he asks again: five more, counted from nothing.
  await removeFriend(TABLE, MAYA, JAMES, LATER, db);
  assert.equal((await askFriend(TABLE, JAMES, "maya", LATER, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, events[7], JAMES, "maya", LATER, db)).ok, true);
  assert.deepEqual(await tally(JAMES, MAYA), [events[7]]);
  // Seven from when they were friends are hidden. The request says one.
  assert.equal(await kept(MAYA, JAMES), 1);

  // Taking the request back and sending it again is not a way to five more.
  await removeFriend(TABLE, JAMES, MAYA, LATER, db);
  assert.equal((await askFriend(TABLE, JAMES, "maya", LATER, db)).ok, true);
  assert.deepEqual(await tally(JAMES, MAYA), [events[7]]);
});

// --- several people asking one person (decision 57) ---------------------------

test("a kept invite is in nobody's way, and nobody is in its way", async () => {
  await dinner();
  await maya();
  // Sarah and Luke are guests of the dinner. Sarah and James have each asked
  // Maya to be friends and had no answer. Luke is her friend.
  for (const [handle, id, name] of [["sarah", SARAH, "Sarah"], ["luke", LUKE, "Luke"]]) {
    await inviteByHandle(TABLE, DINNER_CAL, JAMES, handle, NOW, db);
    assert.equal((await acceptInvite(TABLE, DINNER_CAL, id, name, NOW, db)).ok, true);
  }
  assert.equal((await askFriend(TABLE, SARAH, "maya", NOW, db)).ok, true);
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
  await befriend(LUKE, "maya", MAYA);

  // Sarah asks first, then James. Both are kept, and each request says one.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, SARAH, "maya", NOW, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", LATER, db)).ok, true);
  assert.deepEqual(await waitingInvites(TABLE, MAYA, db), []);
  assert.deepEqual([await kept(MAYA, SARAH), await kept(MAYA, JAMES)], [1, 1]);

  // Luke, her friend, asks. She is shown it, by him, and neither of the
  // others' invites was touched.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, LUKE, "maya", LATER, db)).ok, true);
  assert.deepEqual((await waitingInvites(TABLE, MAYA, db)).map((i) => i.invitedByName), ["Luke"]);
  assert.deepEqual(
    (await invites(DINNER_CAL, MAYA)).map((i) => i.invitedBy).sort(),
    [JAMES, LUKE, SARAH].sort(),
  );
  // The requests say what they said: a number that moved as she was shown
  // things would tell her what it had been counting.
  assert.deepEqual([await kept(MAYA, SARAH), await kept(MAYA, JAMES)], [1, 1]);

  // Luke leaves the dinner, and his invite goes with him. James's is still
  // there for when she answers him.
  assert.equal((await removeMember(TABLE, DINNER_CAL, LUKE, LUKE, "left", LATER, db)).ok, true);
  assert.deepEqual(await waitingInvites(TABLE, MAYA, db), []);
  assert.deepEqual([await kept(MAYA, SARAH), await kept(MAYA, JAMES)], [1, 1]);

  // She ignores Sarah and says yes to James. His invite reaches her, though
  // Sarah asked first and Sarah's never will.
  await removeFriend(TABLE, MAYA, SARAH, LATER, db);
  assert.equal((await acceptFriend(TABLE, MAYA, JAMES, LATER, db)).ok, true);
  assert.deepEqual((await waitingInvites(TABLE, MAYA, db)).map((i) => i.invitedByName), ["James"]);
  const yes = await acceptInvite(TABLE, DINNER_CAL, MAYA, "Maya", LATER, db);
  assert.equal(yes.membership.invitedBy, JAMES);
  // James's is used up. Sarah's, which never reached her, is not hers to
  // use up, and is worth nothing while she is in.
  assert.deepEqual((await invites(DINNER_CAL, MAYA)).map((i) => i.invitedBy), [SARAH]);
  assert.deepEqual(await waitingInvites(TABLE, MAYA, db), []);
});

test("an invite hidden by the setting going off is not in a friend's way either", async () => {
  await dinner();
  await maya();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).ok, true);
  await befriend(JAMES, "maya", MAYA);

  // Sarah, a stranger to Maya, asks while Maya takes invites from anybody.
  await putProfile(TABLE, MAYA, { openInvites: true }, NOW, db);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, SARAH, "maya", NOW, db)).ok, true);
  assert.deepEqual((await waitingInvites(TABLE, MAYA, db)).map((i) => i.invitedByName), ["Sarah"]);

  // James asks too. She is still shown one dinner, under whoever was first.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", LATER, db)).ok, true);
  assert.deepEqual((await waitingInvites(TABLE, MAYA, db)).map((i) => i.invitedByName), ["Sarah"]);

  // The setting goes off. Sarah's no longer reaches her, and James's does.
  await putProfile(TABLE, MAYA, { openInvites: false }, NOW, db);
  assert.deepEqual((await waitingInvites(TABLE, MAYA, db)).map((i) => i.invitedByName), ["James"]);
});

test("an invite kept under the key from before each asker had their own is still read", async () => {
  await dinner();
  await maya();
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: userPk(MAYA), SK: SK.pendingInviteForUser(DINNER_CAL), entityType: "pendingInvite",
        calendarId: DINNER_CAL, userId: MAYA, invitedBy: JAMES, invitedAt: NOW,
      },
    }),
  );
  // Made before anybody kept a tally, so the request does not promise it.
  assert.equal(await kept(MAYA, JAMES), 0);
  // Asked again, he has one of each key, and she is promised one dinner.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", LATER, db)).ok, true);
  assert.equal((await invites(DINNER_CAL, MAYA)).length, 2);
  assert.equal(await kept(MAYA, JAMES), 1);

  assert.equal((await acceptFriend(TABLE, MAYA, JAMES, LATER, db)).ok, true);
  assert.equal((await waitingInvites(TABLE, MAYA, db)).length, 1);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, MAYA, "Maya", LATER, db)).ok, true);
  assert.deepEqual(await invites(DINNER_CAL, MAYA), []);
});

const RATE = {
  ok: false,
  status: 429,
  reason: "invite_rate",
  detail: "too many invites to people who are not your friends in the last hour; try again later",
};
const limit = () => get(userPk(JAMES), SK.inviteLimit());

test("asking people who are not friends is limited by the hour, and asking friends is not", async () => {
  await maya();
  await putProfile(TABLE, MAYA, { openInvites: true }, NOW, db);
  const events = [];
  for (let n = 1; n <= 22; n += 1) events.push(await another(n));

  // Friends first, as many as he likes: nothing is counted.
  for (const calendarId of events) {
    assert.equal((await inviteByHandle(TABLE, calendarId, JAMES, "sarah", NOW, db)).ok, true);
  }
  assert.equal(await limit(), undefined);
  // Nor is an ask that is refused.
  await putProfile(TABLE, OMAR, { displayName: "Omar", handle: "omar" }, NOW, db);
  assert.equal((await inviteByHandle(TABLE, events[0], JAMES, "omar", NOW, db)).status, 403);
  assert.equal(await limit(), undefined);

  // Twenty to somebody who is not a friend, in one hour.
  for (const calendarId of events.slice(0, 20)) {
    assert.equal((await inviteByHandle(TABLE, calendarId, JAMES, "maya", NOW, db)).ok, true);
  }
  const counted = await limit();
  assert.equal(counted.hour, "2026-12-05T12");
  assert.equal(counted.asked, 20);
  assert.equal(counted.entityType, "inviteLimit");

  // The twenty-first is refused for now, and nothing is written.
  assert.deepEqual(await inviteByHandle(TABLE, events[20], JAMES, "maya", NOW, db), RATE);
  assert.equal(await invite(events[20], MAYA), undefined);
  assert.equal((await limit()).asked, 20);
  // Later in the same hour is the same hour.
  assert.deepEqual(await inviteByHandle(TABLE, events[20], JAMES, "maya", "2026-12-05T12:59:59.000Z", db), RATE);

  // Asking again where an invite stands is refused the same, and so is
  // asking again where she has said no: at the limit, the answer says
  // nothing about what became of an invite.
  assert.deepEqual(await inviteByHandle(TABLE, events[0], JAMES, "maya", NOW, db), RATE);
  await declineInvite(TABLE, events[1], MAYA, db);
  assert.deepEqual(await inviteByHandle(TABLE, events[1], JAMES, "maya", NOW, db), RATE);
  assert.equal(await invite(events[1], MAYA), undefined);
  // A friend can still be asked.
  assert.equal((await inviteByHandle(TABLE, events[0], JAMES, "luke", NOW, db)).ok, true);
  // It is his limit. Sarah, a guest of the first, has her own.
  await acceptInvite(TABLE, events[0], SARAH, "Sarah", NOW, db);
  await declineInvite(TABLE, events[0], MAYA, db);
  assert.equal((await inviteByHandle(TABLE, events[0], SARAH, "maya", NOW, db)).ok, true);

  // The next hour starts the count again.
  assert.equal((await inviteByHandle(TABLE, events[20], JAMES, "maya", "2026-12-05T13:00:00.000Z", db)).ok, true);
  assert.deepEqual(
    [(await limit()).hour, (await limit()).asked],
    ["2026-12-05T13", 1],
  );
  // An ask stamped in the hour before, arriving now, does not start it a
  // third time: it is refused, and the count is as it was.
  assert.deepEqual(await inviteByHandle(TABLE, events[21], JAMES, "maya", "2026-12-05T12:59:59.999Z", db), RATE);
  assert.deepEqual(
    [(await limit()).hour, (await limit()).asked],
    ["2026-12-05T13", 1],
  );
});

test("an invite kept behind a friend request counts towards the hour as well", async () => {
  await maya();
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
  const first = await another(1);
  assert.equal((await inviteByHandle(TABLE, first, JAMES, "maya", NOW, db)).ok, true);
  assert.equal((await limit()).asked, 1);
  // Asking again counts too, though nothing is written: every ask of
  // somebody who is not a friend does.
  assert.equal((await inviteByHandle(TABLE, first, JAMES, "maya", "2026-12-05T12:30:00.000Z", db)).ok, true);
  assert.equal((await invite(first, MAYA)).invitedAt, NOW);
  assert.equal((await limit()).asked, 2);
  // One refused by the cap is not counted.
  for (let n = 2; n <= 5; n += 1) await inviteByHandle(TABLE, await another(n), JAMES, "maya", NOW, db);
  assert.equal((await limit()).asked, 6);
  assert.equal((await inviteByHandle(TABLE, await another(6), JAMES, "maya", NOW, db)).reason, "invite_cap");
  assert.equal((await limit()).asked, 6);
});

test("the route says a rate refusal is for now", async () => {
  process.env.CALDER_TABLE = TABLE;
  useClient(db);
  try {
    await maya();
    await putProfile(TABLE, MAYA, { openInvites: true }, NOW, db);
    const calendarId = await another(1);
    // The route is given the clock, so the hour it counts in is known.
    const hour = NOW.slice(0, 13);
    await db.send(
      new PutCommand({
        TableName: TABLE,
        Item: { PK: userPk(JAMES), SK: SK.inviteLimit(), entityType: "inviteLimit", userId: JAMES, hour, asked: 20 },
      }),
    );
    const result = await route(
      {
        version: "2.0",
        routeKey: "PUT /v1/calendars/{calendarId}/invited/{handle}",
        pathParameters: { calendarId, handle: "maya" },
        requestContext: { authorizer: { jwt: { claims: { sub: `sub-${JAMES}`, uid: JAMES, name: JAMES } } } },
      },
      Date.parse(NOW),
    );
    assert.equal(result.statusCode, 429);
    assert.deepEqual(JSON.parse(result.body), {
      error: "too_many_requests",
      reason: "invite_rate",
      detail: RATE.detail,
    });
  } finally {
    delete process.env.CALDER_TABLE;
  }
});

// --- what a fourth review found (decisions 57 and 58) --------------------------

test("the number on a request is never more than five: not by asking while she takes invites from anybody", async () => {
  await maya();
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
  await putProfile(TABLE, MAYA, { openInvites: true }, NOW, db);
  const events = [];
  for (let n = 1; n <= 13; n += 1) events.push(await another(n));
  for (const calendarId of events.slice(0, 7)) {
    assert.equal((await inviteByHandle(TABLE, calendarId, JAMES, "maya", NOW, db)).ok, true);
  }
  assert.equal((await waitingInvites(TABLE, MAYA, db)).length, 7);

  // She stops. The seven were shown to her and are hidden now. They are not
  // what the request is keeping for her, so it promises none of them.
  await putProfile(TABLE, MAYA, { openInvites: false }, NOW, db);
  assert.deepEqual(await waitingInvites(TABLE, MAYA, db), []);
  assert.equal(await kept(MAYA, JAMES), 0);

  // From here he has five, and the request says five.
  for (const calendarId of events.slice(7, 12)) {
    assert.equal((await inviteByHandle(TABLE, calendarId, JAMES, "maya", NOW, db)).ok, true);
  }
  assert.deepEqual(await inviteByHandle(TABLE, events[12], JAMES, "maya", NOW, db), CAP);
  assert.equal(await kept(MAYA, JAMES), 5);

  // Saying yes brings back what she had been shown, with the five.
  assert.equal((await acceptFriend(TABLE, MAYA, JAMES, LATER, db)).ok, true);
  assert.equal((await waitingInvites(TABLE, MAYA, db)).length, 12);
});

test("nor by asking as a friend, ending it, and asking again", async () => {
  await maya();
  await befriend(JAMES, "maya", MAYA);
  const events = [];
  for (let n = 1; n <= 13; n += 1) events.push(await another(n));
  for (const calendarId of events.slice(0, 7)) {
    assert.equal((await inviteByHandle(TABLE, calendarId, JAMES, "maya", NOW, db)).ok, true);
  }
  assert.equal((await waitingInvites(TABLE, MAYA, db)).length, 7);

  await removeFriend(TABLE, JAMES, MAYA, LATER, db);
  assert.equal((await askFriend(TABLE, JAMES, "maya", LATER, db)).ok, true);
  assert.deepEqual(await waitingInvites(TABLE, MAYA, db), []);
  assert.equal(await kept(MAYA, JAMES), 0);

  for (const calendarId of events.slice(7, 12)) {
    assert.equal((await inviteByHandle(TABLE, calendarId, JAMES, "maya", LATER, db)).ok, true);
  }
  assert.deepEqual(await inviteByHandle(TABLE, events[12], JAMES, "maya", LATER, db), CAP);
  assert.equal(await kept(MAYA, JAMES), 5);
});

test("nothing the person asked does moves the number on a request", async () => {
  await dinner();
  await maya();
  // Sarah and Luke are guests of the dinner. Sarah has asked Maya to be
  // friends and had no answer. Luke is her friend.
  for (const [handle, id, name] of [["sarah", SARAH, "Sarah"], ["luke", LUKE, "Luke"]]) {
    await inviteByHandle(TABLE, DINNER_CAL, JAMES, handle, NOW, db);
    assert.equal((await acceptInvite(TABLE, DINNER_CAL, id, name, NOW, db)).ok, true);
  }
  assert.equal((await askFriend(TABLE, SARAH, "maya", NOW, db)).ok, true);
  await befriend(LUKE, "maya", MAYA);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, SARAH, "maya", NOW, db)).ok, true);
  assert.equal(await kept(MAYA, SARAH), 1);
  const hers = async () => (await invites(DINNER_CAL, MAYA)).map((i) => i.invitedBy);

  // A friend asks her to the same dinner and she is shown it.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, LUKE, "maya", LATER, db)).ok, true);
  assert.deepEqual((await waitingInvites(TABLE, MAYA, db)).map((i) => i.invitedByName), ["Luke"]);
  assert.equal(await kept(MAYA, SARAH), 1);

  // She says no. Luke's goes. Sarah's, which she was never shown, does not.
  await declineInvite(TABLE, DINNER_CAL, MAYA, db);
  assert.deepEqual(await hers(), [SARAH]);
  assert.deepEqual(await waitingInvites(TABLE, MAYA, db), []);
  assert.equal(await kept(MAYA, SARAH), 1);
  // And again with only Sarah's there: it is not hers to remove.
  await declineInvite(TABLE, DINNER_CAL, MAYA, db);
  assert.deepEqual(await hers(), [SARAH]);
  assert.equal(await kept(MAYA, SARAH), 1);

  // Asked again by Luke, she says yes. Then she leaves.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, LUKE, "maya", LATER, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, MAYA, "Maya", LATER, db)).outcome, "joined");
  assert.deepEqual(await hers(), [SARAH]);
  assert.equal(await kept(MAYA, SARAH), 1);
  assert.equal((await removeMember(TABLE, DINNER_CAL, MAYA, MAYA, "left", LATER, db)).ok, true);
  assert.deepEqual(await hers(), [SARAH]);
  assert.equal(await kept(MAYA, SARAH), 1);

  // Saying yes to Sarah is what shows it, asked by Sarah.
  assert.equal((await acceptFriend(TABLE, MAYA, SARAH, LATER, db)).ok, true);
  assert.deepEqual((await waitingInvites(TABLE, MAYA, db)).map((i) => i.invitedByName), ["Sarah"]);
});

test("something she is in already is not something she is asked to", async () => {
  await dinner();
  await maya();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).ok, true);
  assert.equal((await askFriend(TABLE, SARAH, "maya", NOW, db)).ok, true);
  await befriend(JAMES, "maya", MAYA);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, SARAH, "maya", NOW, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", LATER, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, MAYA, "Maya", LATER, db)).outcome, "joined");

  // Sarah's invite outlived that. Saying yes to Sarah lists nothing, and a
  // yes to the dinner finds her in and tidies it.
  assert.equal((await acceptFriend(TABLE, MAYA, SARAH, LATER, db)).ok, true);
  assert.deepEqual(await waitingInvites(TABLE, MAYA, db), []);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, MAYA, "Maya", LATER, db)).outcome, "already");
  assert.deepEqual(await invites(DINNER_CAL, MAYA), []);
});

test("an owner removing somebody takes every invite they have, shown or not", async () => {
  await dinner();
  await maya();
  await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).ok, true);
  assert.equal((await askFriend(TABLE, SARAH, "maya", NOW, db)).ok, true);
  await befriend(JAMES, "maya", MAYA);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, SARAH, "maya", NOW, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", LATER, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, MAYA, "Maya", LATER, db)).outcome, "joined");
  assert.equal((await invites(DINNER_CAL, MAYA)).length, 1);
  assert.equal((await removeMember(TABLE, DINNER_CAL, JAMES, MAYA, "removed", LATER, db)).ok, true);
  assert.deepEqual(await invites(DINNER_CAL, MAYA), []);
});

test("a calendar id that is not an id is asked to by nobody, listed for nobody and answered as nothing", async () => {
  // Maya takes invites from anybody: an ask of her is counted in the hour.
  await maya();
  await putProfile(TABLE, MAYA, { openInvites: true }, NOW, db);
  // Omar has James's friend request and has not answered: an ask of him is
  // kept, and takes one of James's five places as well.
  await putProfile(TABLE, OMAR, { displayName: "Omar", handle: "omar" }, NOW, db);
  assert.equal((await askFriend(TABLE, JAMES, "omar", NOW, db)).ok, true);
  await dinner();
  const odd = [
    "ONE../friends/01USERJAMES00000000000000",
    "ONE01CALODD?x=10000000000000",
    "ONE01CALODD#0000000000000000",
    "ONE01calodd00000000000000000",
    "ONE01CALODD%2F00000000000000",
    // As long as will still fit in an invite's key, so the invite below is
    // one that could be found.
    `ONE${"0".repeat(900)}`,
  ];
  for (const calendarId of odd) {
    // Nobody makes a calendar with such an id now. This one is every row of
    // the dinner under it, as a calendar from before that was checked.
    assert.equal((await createCalendar(TABLE, calendarId, JAMES, "James", NEW, NOW, db)).status, 400);
    await planted(calendarId, DINNER_CAL);
    assert.equal((await accessTo(TABLE, calendarId, JAMES, db)).ok, true);

    for (const handle of ["maya", "omar"]) {
      const asked = await inviteByHandle(TABLE, calendarId, JAMES, handle, NOW, db);
      assert.deepEqual([asked.ok, asked.status, asked.reason], [false, 404, undefined]);
    }

    // And an invite to it written before ids were checked, under its own key.
    await db.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          PK: userPk(MAYA), SK: SK.pendingInviteForUser(calendarId, JAMES), entityType: "pendingInvite",
          calendarId, userId: MAYA, invitedBy: JAMES, invitedAt: NOW,
        },
      }),
    );
    assert.equal((await invites(calendarId, MAYA)).length, 1);
    assert.equal((await acceptInvite(TABLE, calendarId, MAYA, "Maya", LATER, db)).status, 404);
    assert.equal(await member(calendarId, MAYA), undefined);
    assert.deepEqual(await declineInvite(TABLE, calendarId, MAYA, db), { ok: true });
  }
  assert.deepEqual(await waitingInvites(TABLE, MAYA, db), []);
  // Refused before anything was counted.
  assert.equal(await limit(), undefined);
  assert.equal(await tally(JAMES, OMAR), undefined);
  // The same asks of the dinner itself are counted, so both of those are
  // things that would have been otherwise.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "omar", NOW, db)).ok, true);
  assert.equal((await limit()).asked, 1);
  assert.deepEqual(await tally(JAMES, OMAR), [DINNER_CAL]);
});

test("the event that stands is found pages further on, and the looking stops at three pages", async () => {
  await dinner();
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db)).ok, true);
  // Each one called off is over a third of what is read at a time, and its
  // id sorts before the dinner's.
  const long = "x".repeat(380_000);
  const callOff = async (n) => {
    const eventId = `01EVA${String(n).padStart(4, "0")}`.padEnd(DINNER.length, "0");
    const made = await createEvent(
      TABLE, DINNER_CAL, eventId, JAMES, { ...NEW_EVENT, description: long, status: "cancelled" }, NOW, db,
    );
    assert.equal(made.event?.status, "cancelled");
  };
  // Five are two pages before the dinner, and it is found.
  for (let n = 0; n < 5; n += 1) await callOff(n);
  assert.deepEqual((await waitingInvites(TABLE, SARAH, db)).map((i) => i.eventId), [DINNER]);
  // Nine are more than three, and the looking has stopped. Only James can do
  // this, and only to his own event's invites: the reading is in the request
  // of whoever he asked, and has to end.
  for (let n = 5; n < 9; n += 1) await callOff(n);
  assert.deepEqual(await waitingInvites(TABLE, SARAH, db), []);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).status, 404);
  assert.equal(await member(DINNER_CAL, SARAH), undefined);
});

test("a dozen cancelled events before it do not hide the one that stands", async () => {
  await dinner();
  // Twelve more, each called off, with ids that sort before the dinner's.
  for (let n = 0; n < 12; n += 1) {
    const eventId = `01EVAOLD${String(n).padStart(2, "0")}`.padEnd(DINNER.length, "0");
    assert.equal((await createEvent(TABLE, DINNER_CAL, eventId, JAMES, NEW_EVENT, NOW, db)).ok, true);
    assert.equal(
      (await editEvent(TABLE, DINNER_CAL, eventId, JAMES, { status: "cancelled", version: 1 }, NOW, db)).ok,
      true,
    );
  }
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db)).ok, true);
  assert.deepEqual((await waitingInvites(TABLE, SARAH, db)).map((i) => i.eventId), [DINNER]);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).outcome, "joined");
});

test("an ask the hour refuses keeps its place, for when it is sent again", async () => {
  await maya();
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
  const first = await another(1);
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: userPk(JAMES), SK: SK.inviteLimit(), entityType: "inviteLimit", userId: JAMES,
        hour: NOW.slice(0, 13), asked: 20,
      },
    }),
  );
  assert.deepEqual(await inviteByHandle(TABLE, first, JAMES, "maya", NOW, db), RATE);
  assert.equal(await invite(first, MAYA), undefined);
  assert.deepEqual(await tally(JAMES, MAYA), [first]);
  assert.equal(await kept(MAYA, JAMES), 0);

  // The phone keeps an ask refused for now and sends it again. The next
  // hour it is written, in the place it already had.
  assert.equal((await inviteByHandle(TABLE, first, JAMES, "maya", "2026-12-05T13:00:00.000Z", db)).ok, true);
  assert.notEqual(await invite(first, MAYA), undefined);
  assert.deepEqual(await tally(JAMES, MAYA), [first]);
  assert.equal(await kept(MAYA, JAMES), 1);
});

test("an ask that says who it means is refused when the handle is somebody else's now", async () => {
  await dinner();
  // Luke takes a new handle, and somebody who takes invites from anybody
  // takes his old one.
  await putProfile(TABLE, LUKE, { displayName: "Luke", handle: "lucas" }, NOW, db);
  await putProfile(TABLE, MAYA, { displayName: "Maya", handle: "luke", openInvites: true }, NOW, db);

  const moved = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "luke", NOW, db, LUKE);
  assert.deepEqual(moved, {
    ok: false,
    status: 409,
    reason: "handle_moved",
    detail: "that handle belongs to somebody else now",
  });
  assert.equal(await invite(DINNER_CAL, MAYA), undefined);
  // Luke is James's friend, and that a handle is no longer a friend's is
  // told for nothing: nothing is counted, though Maya is a stranger.
  assert.equal(await limit(), undefined);
  assert.equal(await tally(JAMES, MAYA), undefined);

  // The route takes it from the body.
  process.env.CALDER_TABLE = TABLE;
  useClient(db);
  try {
    const ask = async (body) => {
      const result = await route(
        {
          version: "2.0",
          routeKey: "PUT /v1/calendars/{calendarId}/invited/{handle}",
          pathParameters: { calendarId: DINNER_CAL, handle: "luke" },
          ...(body === undefined ? {} : { body }),
          requestContext: { authorizer: { jwt: { claims: { sub: `sub-${JAMES}`, uid: JAMES, name: JAMES } } } },
        },
        Date.parse(NOW),
      );
      return { status: result.statusCode, body: JSON.parse(result.body) };
    };
    assert.deepEqual(await ask(JSON.stringify({ userId: LUKE })), {
      status: 409,
      body: { error: "conflict", reason: "handle_moved", detail: "that handle belongs to somebody else now" },
    });
    assert.equal(await invite(DINNER_CAL, MAYA), undefined);
    // Said to mean her, it is hers. So is one that says nothing, as a build
    // from before this sends, and one whose body is not one.
    assert.equal((await ask(JSON.stringify({ userId: MAYA }))).body.invited.userId, MAYA);
    assert.equal((await ask(undefined)).body.invited.userId, MAYA);
    assert.equal((await ask("{")).body.invited.userId, MAYA);
  } finally {
    delete process.env.CALDER_TABLE;
  }
});

test("thirty people's requests each say their own number", async () => {
  await maya();
  const people = [];
  for (let n = 0; n < 30; n += 1) {
    const tag = String(n).padStart(2, "0");
    const id = `01USERCROWD${tag}`.padEnd(JAMES.length, "0");
    await putProfile(TABLE, id, { displayName: `Person ${n}`, handle: `crowd${tag}` }, NOW, db);
    const calendarId = `ONE01CALCROWD${tag}`.padEnd(DINNER_CAL.length, "0");
    assert.equal((await createCalendar(TABLE, calendarId, id, `Person ${n}`, NEW, NOW, db)).ok, true);
    assert.equal((await createEvent(TABLE, calendarId, DINNER, id, NEW_EVENT, NOW, db)).ok, true);
    assert.equal((await askFriend(TABLE, id, "maya", NOW, db)).ok, true);
    assert.equal((await inviteByHandle(TABLE, calendarId, id, "maya", NOW, db)).ok, true);
    people.push(id);
  }
  const counts = await keptInvites(TABLE, MAYA, people, db);
  assert.equal(counts.size, 30);
  assert.ok([...counts.values()].every((c) => c.events === 1 && c.calendars === 0));
  assert.deepEqual(await waitingInvites(TABLE, MAYA, db), []);

  // And all thirty are listed once she takes invites from anybody.
  await putProfile(TABLE, MAYA, { openInvites: true }, NOW, db);
  assert.equal((await waitingInvites(TABLE, MAYA, db)).length, 30);
});

// --- what a fifth review found --------------------------------------------------

/** Sarah came to the dinner, was removed, and James has asked her back. */
async function askedBack() {
  await dinner();
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).outcome, "joined");
  assert.equal((await removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", NOW, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db)).ok, true);
}

for (const [where, when] of [
  ["as it goes to write", writesMember],
  ["as it reads her record", readsMember(SARAH)],
]) {
  test(`a slow yes does not put back somebody asked back and removed again in the meantime (held ${where})`, async () => {
    await askedBack();
    const slow = heldAt(when);
    const second = acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, slow.client);
    await slow.there;

    // Her other yes lands, and James removes her a second time. All in the
    // same instant as everything before it: it is not the clock that tells
    // this removal from the one James asked her back after.
    assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).outcome, "joined");
    assert.equal((await removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", NOW, db)).ok, true);
    slow.release();

    const late = await second;
    assert.deepEqual([late.ok, late.status], [false, 404]);
    const now = await member(DINNER_CAL, SARAH);
    assert.deepEqual([now.status, now.wasRemoved], ["removed", true]);
    assert.equal((await accessTo(TABLE, DINNER_CAL, SARAH, db)).ok, false);
  });
}

test("a yes held up with nothing in between still brings back somebody asked back", async () => {
  await askedBack();
  const slow = heldAt(writesMember);
  const yes = acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, slow.client);
  await slow.there;
  slow.release();
  assert.equal((await yes).outcome, "joined");
  const now = await member(DINNER_CAL, SARAH);
  // In twice, and the mark of the removal kept.
  assert.deepEqual([now.status, now.wasRemoved, now.admissions], ["active", true, 2]);
});

test("a record from before admissions were counted is let in, and counted from then", async () => {
  // She came, and was removed, before anything was counted. Asked back now.
  await dinner();
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).outcome, "joined");
  assert.equal((await removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", NOW, db)).ok, true);
  await db.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: calendarPk(DINNER_CAL), SK: SK.member(SARAH) },
      UpdateExpression: "REMOVE admissions",
    }),
  );
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db)).ok, true);
  // Two yeses read the old record. One is let in; the other, held while she
  // is removed again, is not.
  const slow = heldAt(writesMember);
  const second = acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, slow.client);
  await slow.there;
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).outcome, "joined");
  assert.equal((await member(DINNER_CAL, SARAH)).admissions, 1);
  assert.equal((await removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", NOW, db)).ok, true);
  slow.release();
  assert.equal((await second).status, 404);
  assert.equal((await member(DINNER_CAL, SARAH)).status, "removed");
});

test("two yeses at once are both told they are in", async () => {
  await dinner();
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db)).ok, true);
  // The second is held as it works out whether the invite stands: at its
  // second reading of her record, the first having found her not yet in.
  let readings = 0;
  const slow = heldAt((command) => readsMember(SARAH)(command) && (readings += 1) === 2);
  const second = acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, slow.client);
  await slow.there;
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).outcome, "joined");
  slow.release();
  const late = await second;
  assert.deepEqual([late.ok, late.outcome, late.membership?.status], [true, "already", "active"]);
  assert.equal((await member(DINNER_CAL, SARAH)).admissions, 1);
});

test("an event id that is not an id is made by nobody, and one from before is shown to nobody outside", async () => {
  await dinner();
  const odd = [
    "x/../../../me/friends/01USERJAMES00000000000000?",
    "01EVODD?x=100000000000000",
    "01evdinner000000000000000",
    "0".repeat(900),
  ];
  for (const eventId of odd) {
    const made = await createEvent(TABLE, DINNER_CAL, eventId, JAMES, NEW_EVENT, NOW, db);
    assert.deepEqual([made.ok, made.status], [false, 400]);
  }

  // Drinks, whose one event is a row from before that was checked.
  assert.equal((await createCalendar(TABLE, DRINKS_CAL, JAMES, "James", NEW, NOW, db)).ok, true);
  const row = await get(calendarPk(DINNER_CAL), SK.event(DINNER));
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...row, PK: calendarPk(DRINKS_CAL), SK: SK.event(odd[0]), calendarId: DRINKS_CAL, eventId: odd[0] },
    }),
  );
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, DRINKS_CAL, JAMES, "sarah", NOW, db)).ok, true);
  // The dinner is listed. The drinks are not, and cannot be said yes to.
  assert.deepEqual((await waitingInvites(TABLE, SARAH, db)).map((i) => i.eventId), [DINNER]);
  assert.equal((await acceptInvite(TABLE, DRINKS_CAL, SARAH, "Sarah", LATER, db)).status, 404);
  assert.equal(await member(DRINKS_CAL, SARAH), undefined);
});

test("saying who is meant tells a stranger nothing, and is counted for anybody else", async () => {
  await dinner();
  await maya();
  // Maya is nobody's friend and has not said anybody may ask. Whoever James
  // says he means who is not a friend of his, he is told what a stranger is
  // told, and nothing is counted.
  for (const meant of [OMAR, MAYA, undefined, "../friends/x", ""]) {
    const asked = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db, meant);
    assert.deepEqual([asked.status, asked.reason], [403, "friends_only"]);
  }
  // Meaning a friend of his own, he is told the handle is not theirs: he is
  // shown his friends' handles anyway, and "they only take invites from
  // friends" would be said about somebody who is one.
  const friends = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db, LUKE);
  assert.deepEqual([friends.status, friends.reason], [409, "handle_moved"]);
  assert.equal(await limit(), undefined);

  // Now she takes invites from anybody, so an ask of her would go through.
  // That the handle is not Luke's is said, and each time is one of the
  // hour's twenty.
  await putProfile(TABLE, MAYA, { openInvites: true }, NOW, db);
  for (let n = 1; n <= 20; n += 1) {
    const asked = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db, OMAR);
    assert.deepEqual([asked.status, asked.reason], [409, "handle_moved"]);
    assert.equal((await limit()).asked, n);
  }
  const over = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "maya", NOW, db, OMAR);
  assert.deepEqual([over.status, over.reason], [429, "invite_rate"]);
  // Nobody was asked, and no place among the five was taken.
  assert.equal(await invite(DINNER_CAL, MAYA), undefined);
  assert.equal(await tally(JAMES, MAYA), undefined);

  // A friend's id is no secret from a friend: where the handle's holder is
  // one, it is said and not counted, whoever was meant.
  for (const meant of [LUKE, OMAR]) {
    const friend = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db, meant);
    assert.deepEqual([friend.status, friend.reason], [409, "handle_moved"]);
  }
  assert.equal(await invite(DINNER_CAL, SARAH), undefined);
  assert.equal((await limit()).asked, 20);

  // Nor is who is in the event from somebody else in it.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db, SARAH)).ok, true);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).outcome, "joined");
  const inIt = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db, LUKE);
  assert.deepEqual([inIt.status, inIt.reason], [409, "handle_moved"]);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db, SARAH)).invited.state, "member");
});

// --- what a sixth review found --------------------------------------------------

const SINCE = {
  ok: false,
  status: 409,
  reason: "removed_since",
  detail: "they were removed after this was asked; ask again",
};

/** Luke is at the dinner, and may ask people to it. */
async function lukeIsAtDinner() {
  await dinner();
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "luke", NOW, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, LUKE, "Luke", NOW, db)).outcome, "joined");
}

test("an owner's ask made before somebody was removed does not bring them back when it arrives after", async () => {
  await lukeIsAtDinner();
  // James picks Sarah, and the ask waits on his phone. She is not in the
  // dinner, so it says she was not removed as far as it knew. Meanwhile Luke
  // asks her, she comes, and James removes her.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, LUKE, "sarah", NOW, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).outcome, "joined");
  assert.equal((await removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", NOW, db)).ok, true);

  // The ask arrives. Nobody is asked and nothing is counted.
  assert.deepEqual(await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", LATER, db, SARAH, false), SINCE);
  assert.equal(await invite(DINNER_CAL, SARAH), undefined);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).status, 404);
  assert.equal((await member(DINNER_CAL, SARAH)).status, "removed");

  // The route takes it from the body.
  process.env.CALDER_TABLE = TABLE;
  useClient(db);
  try {
    const ask = async (body) => {
      const result = await route(
        {
          version: "2.0",
          routeKey: "PUT /v1/calendars/{calendarId}/invited/{handle}",
          pathParameters: { calendarId: DINNER_CAL, handle: "sarah" },
          body: JSON.stringify(body),
          requestContext: { authorizer: { jwt: { claims: { sub: `sub-${JAMES}`, uid: JAMES, name: JAMES } } } },
        },
        Date.parse(LATER),
      );
      return { status: result.statusCode, body: JSON.parse(result.body) };
    };
    assert.deepEqual(await ask({ userId: SARAH, removed: false }), {
      status: 409,
      body: { error: "conflict", reason: "removed_since", detail: SINCE.detail },
    });
    assert.equal(await invite(DINNER_CAL, SARAH), undefined);
    // An ask made knowing she was removed is James asking her back.
    assert.equal((await ask({ userId: SARAH, removed: true })).body.invited.state, "invited");
  } finally {
    delete process.env.CALDER_TABLE;
  }
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).outcome, "joined");
});

test("an ask that says nothing of what it knew is taken at its word, as a build from before sends it", async () => {
  await askedBack();
  // askedBack's own asks say nothing, and the last of them brought her an
  // invite she can use. Anything that is not a plain false is the same.
  assert.equal((await invite(DINNER_CAL, SARAH)).invitedBy, JAMES);
  for (const said of [undefined, null, "false", 0]) {
    assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db, SARAH, said)).ok, true);
  }
});

test("an ask on its way while somebody comes and is removed leaves no invite", async () => {
  await lukeIsAtDinner();
  // James's ask has read that Sarah is not in the dinner, and is held as it
  // goes to write her invite.
  const slow = heldAt((command) => command.input?.Item?.SK === SK.pendingInviteForUser(DINNER_CAL, JAMES));
  const asking = inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, slow.client);
  await slow.there;
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, LUKE, "sarah", NOW, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).outcome, "joined");
  assert.equal((await removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", NOW, db)).ok, true);
  slow.release();

  assert.deepEqual(await asking, SINCE);
  assert.equal(await invite(DINNER_CAL, SARAH), undefined);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).status, 404);
});

test("an invite written while its person is being removed goes with them", async () => {
  await lukeIsAtDinner();
  const slowAsk = heldAt((command) => command.input?.Item?.SK === SK.pendingInviteForUser(DINNER_CAL, JAMES));
  const asking = inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, slowAsk.client);
  await slowAsk.there;
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, LUKE, "sarah", NOW, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).outcome, "joined");

  // The removal has taken her invites away and is held as it goes to mark
  // her. The ask writes its invite into that gap, and reads a record that
  // still shows nobody removed.
  const slowRemoval = heldAt(
    (command) => command.input?.Key?.SK === SK.member(SARAH) && command.input?.UpdateExpression !== undefined,
  );
  const removing = removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", NOW, slowRemoval.client);
  await slowRemoval.there;
  slowAsk.release();
  assert.equal((await asking).ok, true);
  assert.equal((await invite(DINNER_CAL, SARAH)).invitedBy, JAMES);

  slowRemoval.release();
  assert.equal((await removing).ok, true);
  assert.equal(await invite(DINNER_CAL, SARAH), undefined);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).status, 404);
});

test("an owner asking back somebody removed is not taken for a removal since", async () => {
  await askedBack();
  // The ordinary case, said the way a phone that knows says it: she was
  // removed, James knew, and nothing has happened since.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", LATER, db, SARAH, true)).ok, true);
  assert.equal((await invite(DINNER_CAL, SARAH)).invitedBy, JAMES);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).outcome, "joined");
});

// --- what a seventh review found ------------------------------------------------

/**
 * A client that stops before each command the given tests pick out, in
 * order, one stop for each, until that stop is let go.
 */
function heldAtEach(tests) {
  const stops = tests.map((when) => {
    let release;
    let reached;
    const held = new Promise((resolve) => (release = resolve));
    const there = new Promise((resolve) => (reached = resolve));
    return { when, held, there, release, reached };
  });
  let at = 0;
  return {
    stops,
    client: {
      send: async (command) => {
        const stop = stops[at];
        if (stop !== undefined && stop.when(command)) {
          at += 1;
          stop.reached();
          await stop.held;
        }
        return db.send(command);
      },
    },
  };
}
const writesJamesInvite = (command) => command.input?.Item?.SK === SK.pendingInviteForUser(DINNER_CAL, JAMES);
const deletesJamesInvite = (command) =>
  command.input?.Key?.SK === SK.pendingInviteForUser(DINNER_CAL, JAMES) && command.input?.Item === undefined;
const marks = (userId) => (command) =>
  command.input?.Key?.SK === SK.member(userId) && command.input?.UpdateExpression !== undefined;
const looksForInvitesOf = (userId) => (command) =>
  command.input?.KeyConditionExpression !== undefined &&
  command.input?.ExpressionAttributeValues?.[":pk"] === userPk(userId) &&
  String(command.input?.ExpressionAttributeValues?.[":prefix"] ?? "").startsWith("PENDINV#");

/** Luke asks Sarah to the dinner, she comes, and James removes her. */
async function sarahComesAndIsRemoved() {
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, LUKE, "sarah", NOW, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).outcome, "joined");
  assert.equal((await removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", NOW, db)).ok, true);
}
const stillRemoved = async () => {
  const now = await member(DINNER_CAL, SARAH);
  assert.deepEqual([now.status, now.admissions, now.wasRemoved], ["removed", 1, true]);
  assert.equal((await accessTo(TABLE, DINNER_CAL, SARAH, db)).ok, false);
};

for (const [where, second] of [
  ["before the ask reads her again", readsMember(SARAH)],
  ["before the ask takes its invite back", deletesJamesInvite],
]) {
  test(`the invite of an ask that did not know of a removal cannot be used, even for a moment (a yes ${where})`, async () => {
    await lukeIsAtDinner();
    // James's ask has read that Sarah is not in. It is stopped as it goes to
    // write her invite, and again further on.
    const slow = heldAtEach([writesJamesInvite, second]);
    const asking = inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, slow.client, SARAH, false);
    await slow.stops[0].there;
    await sarahComesAndIsRemoved();
    assert.equal(await invite(DINNER_CAL, SARAH), undefined);

    // The invite is written, and for this moment it is there: an owner's.
    slow.stops[0].release();
    await slow.stops[1].there;
    const written = await invite(DINNER_CAL, SARAH);
    assert.deepEqual([written.invitedBy, written.askedBack], [JAMES, undefined]);

    // Her yes in that moment. It is not an ask back, so it is no invite.
    assert.deepEqual(await waitingInvites(TABLE, SARAH, db), []);
    assert.deepEqual(await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db), {
      ok: false,
      status: 404,
      detail: "no such invite",
    });
    await stillRemoved();

    slow.stops[1].release();
    assert.deepEqual(await asking, SINCE);
    assert.equal(await invite(DINNER_CAL, SARAH), undefined);
    await stillRemoved();
  });
}

test("an invite written while its person is being removed cannot be used before the removal has finished", async () => {
  await lukeIsAtDinner();
  const slowAsk = heldAtEach([writesJamesInvite]);
  const asking = inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, slowAsk.client, SARAH, false);
  await slowAsk.stops[0].there;
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, LUKE, "sarah", NOW, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).outcome, "joined");

  // The removal has taken her invites away once and waits to mark her; then
  // it waits again as it goes to look for her invites a second time.
  const slowRemoval = heldAtEach([marks(SARAH), looksForInvitesOf(SARAH)]);
  const removing = removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", NOW, slowRemoval.client);
  await slowRemoval.stops[0].there;
  slowAsk.stops[0].release();
  assert.equal((await asking).ok, true);

  // Marked, and the invite not yet taken away again.
  slowRemoval.stops[0].release();
  await slowRemoval.stops[1].there;
  assert.equal((await invite(DINNER_CAL, SARAH)).invitedBy, JAMES);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).status, 404);

  slowRemoval.stops[1].release();
  const removed = await removing;
  assert.deepEqual([removed.ok, removed.membership.status], [true, "removed"]);
  assert.equal(await invite(DINNER_CAL, SARAH), undefined);
  await stillRemoved();
});

test("an ask back says which removal it knew of, and is no use after another", async () => {
  await askedBack();
  assert.equal((await invite(DINNER_CAL, SARAH)).askedBack, 1);
  // A second ask back from James reads her as removed once, and is held as
  // it goes to write. She says yes to the first, and is removed again.
  const slow = heldAtEach([writesJamesInvite]);
  const again = inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, slow.client, SARAH, true);
  await slow.stops[0].there;
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).outcome, "joined");
  assert.equal((await removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", NOW, db)).ok, true);
  slow.stops[0].release();

  assert.deepEqual(await again, SINCE);
  assert.equal(await invite(DINNER_CAL, SARAH), undefined);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).status, 404);
  const now = await member(DINNER_CAL, SARAH);
  assert.deepEqual([now.status, now.admissions], ["removed", 2]);

  // One that says the wrong number, put there by hand, is no better.
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: userPk(SARAH),
        SK: SK.pendingInviteForUser(DINNER_CAL, JAMES),
        entityType: "pendingInvite",
        calendarId: DINNER_CAL,
        userId: SARAH,
        invitedBy: JAMES,
        invitedAt: NOW,
        askedBack: 1,
      },
    }),
  );
  assert.deepEqual(await waitingInvites(TABLE, SARAH, db), []);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).status, 404);
});

test("an owner's invite from before a removal is not an ask back, and asking back replaces it", async () => {
  await lukeIsAtDinner();
  await sarahComesAndIsRemoved();
  // An invite of James's that says nothing of what it knew: one written by
  // a server from before this, or left by a removal that stopped halfway.
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: userPk(SARAH),
        SK: SK.pendingInviteForUser(DINNER_CAL, JAMES),
        entityType: "pendingInvite",
        calendarId: DINNER_CAL,
        userId: SARAH,
        invitedBy: JAMES,
        invitedAt: NOW,
      },
    }),
  );
  assert.deepEqual(await waitingInvites(TABLE, SARAH, db), []);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).status, 404);
  await stillRemoved();

  // Nor for a record from before admissions were counted: saying nothing is
  // not the same as saying "none", which is what an ask back of such a
  // record says.
  const counted = { PK: calendarPk(DINNER_CAL), SK: SK.member(SARAH) };
  await db.send(new UpdateCommand({ TableName: TABLE, Key: counted, UpdateExpression: "REMOVE admissions" }));
  assert.deepEqual(await waitingInvites(TABLE, SARAH, db), []);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).status, 404);
  assert.equal((await member(DINNER_CAL, SARAH)).status, "removed");
  await db.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: counted,
      UpdateExpression: "SET admissions = :one",
      ExpressionAttributeValues: { ":one": 1 },
    }),
  );

  // James asks her back. His own invite is there already, and is replaced.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", LATER, db)).ok, true);
  assert.deepEqual(
    (await invites(DINNER_CAL, SARAH)).map((i) => [i.invitedBy, i.askedBack, i.invitedAt]),
    [[JAMES, 1, LATER]],
  );
  assert.deepEqual((await waitingInvites(TABLE, SARAH, db)).map((i) => i.calendarId), [DINNER_CAL]);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).outcome, "joined");
});

test("an invite to somebody never removed is still the first one made, with its time", async () => {
  await dinner();
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", LATER, db)).ok, true);
  assert.deepEqual(
    (await invites(DINNER_CAL, SARAH)).map((i) => [i.invitedAt, "askedBack" in i]),
    [[NOW, false]],
  );
});

test("a removal that arrives late leaves an ask back made since, and takes what was there before", async () => {
  await lukeIsAtDinner();
  await sarahComesAndIsRemoved();
  // Luke's invite from before, left behind as a removal that stopped halfway
  // would leave it.
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: userPk(SARAH),
        SK: SK.pendingInviteForUser(DINNER_CAL, LUKE),
        entityType: "pendingInvite",
        calendarId: DINNER_CAL,
        userId: SARAH,
        invitedBy: LUKE,
        invitedAt: NOW,
      },
    }),
  );
  // James asks her back, knowing. Then a removal he made on another phone,
  // before either, arrives.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", LATER, db, SARAH, true)).ok, true);
  const late = await removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", LATER, db);
  assert.deepEqual([late.ok, late.membership.status], [true, "removed"]);
  assert.deepEqual((await invites(DINNER_CAL, SARAH)).map((i) => i.invitedBy), [JAMES]);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).outcome, "joined");
});

test("an owner's removal of somebody who left first keeps them out", async () => {
  await lukeIsAtDinner();
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, LUKE, "sarah", NOW, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).outcome, "joined");
  // She leaves a moment before James's removal arrives, and Luke has asked
  // her straight back.
  assert.equal((await removeMember(TABLE, DINNER_CAL, SARAH, SARAH, "left", NOW, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, LUKE, "sarah", NOW, db)).ok, true);

  const removal = await removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", LATER, db);
  assert.equal(removal.ok, true);
  const { status, wasRemoved, removedAt, leftAt, admissions } = removal.membership;
  assert.deepEqual([status, wasRemoved, removedAt, leftAt, admissions], ["removed", true, LATER, undefined, 1]);
  assert.deepEqual(await member(DINNER_CAL, SARAH), removal.membership);

  // Luke's invite went with her, and he cannot ask again.
  assert.deepEqual(await invites(DINNER_CAL, SARAH), []);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).status, 404);
  const asked = await inviteByHandle(TABLE, DINNER_CAL, LUKE, "sarah", LATER, db);
  assert.deepEqual([asked.status, asked.reason], [403, "removed"]);
  // James can, and that is what brings her back.
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", LATER, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", LATER, db)).outcome, "joined");
  assert.equal((await member(DINNER_CAL, SARAH)).admissions, 2);

  // Leaving is still leaving: nobody who walks out is marked by it, and a
  // guest cannot remove anybody, gone or not.
  assert.equal((await removeMember(TABLE, DINNER_CAL, LUKE, LUKE, "left", LATER, db)).membership.wasRemoved, false);
  assert.equal((await removeMember(TABLE, DINNER_CAL, SARAH, LUKE, "removed", LATER, db)).status, 403);
  assert.equal((await member(DINNER_CAL, LUKE)).status, "left");
});

test("a yes that read somebody as gone is not what brings them back once an owner has removed them", async () => {
  await lukeIsAtDinner();
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, LUKE, "sarah", NOW, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, db)).outcome, "joined");
  assert.equal((await removeMember(TABLE, DINNER_CAL, SARAH, SARAH, "left", NOW, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, DINNER_CAL, LUKE, "sarah", NOW, db)).ok, true);

  // Her yes to Luke has read her as gone, and nobody removed. It is held as
  // it goes to let her in, and James removes her: no admission in between,
  // so the count is as the yes read it.
  const slow = heldAt((command) => marks(SARAH)(command));
  const yes = acceptInvite(TABLE, DINNER_CAL, SARAH, "Sarah", NOW, slow.client);
  await slow.there;
  assert.equal((await removeMember(TABLE, DINNER_CAL, JAMES, SARAH, "removed", NOW, db)).ok, true);
  slow.release();
  assert.equal((await yes).status, 404);
  await stillRemoved();
});

test("saying who is meant with something that is not an id is answered like any wrong id", async () => {
  await dinner();
  // Sarah is James's friend. What he says he means is not an id at all, and
  // one of these would not fit in a key.
  for (const meant of ["x".repeat(3000), "../friends", "01usersarah00000000000000"]) {
    const asked = await inviteByHandle(TABLE, DINNER_CAL, JAMES, "sarah", NOW, db, meant);
    assert.deepEqual([asked.status, asked.reason], [409, "handle_moved"]);
  }
  assert.equal(await invite(DINNER_CAL, SARAH), undefined);
});
