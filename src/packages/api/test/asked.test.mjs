import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

import { SK, calendarPk, ownPlansCalendarId, userPk } from "@calder/core";
import { TABLE, freshTable } from "./table.mjs";

/**
 * Asking somebody by name to an ordinary calendar (decision 58), against a
 * real engine and the built bundle.
 *
 * An invite by name is the calendar's link addressed to one person, so what
 * is tested is that it is worth no more than the link: only whoever may hand
 * out the link may ask, saying yes comes to the same door with the same
 * approval, and the rule about who may be asked at all (decision 57) is the
 * one a one-off event has. test/oneoff.test.mjs has that rule's own tests;
 * these are the ones that differ for a calendar.
 */

const {
  acceptFriend,
  acceptInvite,
  approveJoin,
  askFriend,
  createCalendar,
  createEvent,
  declineInvite,
  declineJoin,
  deleteCalendar,
  editCalendar,
  inviteByHandle,
  inviteLink,
  joinByInvite,
  keptInvites,
  previewInvite,
  putProfile,
  removeMember,
  route,
  useClient,
  waitingCalendarInvites,
  waitingInvites,
} = await import("../dist/index.mjs");

const JAMES = "01USERJAMES00000000000000";
const SARAH = "01USERSARAH00000000000000";
const LUKE = "01USERLUKE000000000000000";
const MAYA = "01USERMAYA000000000000000";
const TRIP = "01CALTRIP0000000000000000";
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

const NEW_EVENT = {
  title: "Dinner",
  description: null,
  startUtc: "2027-05-02T19:30:00.000Z",
  endUtc: null,
  tz: "Europe/Lisbon",
  localWall: "2027-05-02T20:30",
  precision: "datetime",
  locationName: "Ramiro",
  locationAddress: null,
  ticketsRequired: false,
  ticketUrl: null,
  imageKey: null,
};

let db;
let close;

beforeEach(async () => {
  ({ db, close } = await freshTable());
  await putProfile(TABLE, JAMES, { displayName: "James", handle: "james" }, NOW, db);
  await putProfile(TABLE, SARAH, { displayName: "Sarah", handle: "sarah" }, NOW, db);
  await putProfile(TABLE, LUKE, { displayName: "Luke", handle: "luke" }, NOW, db);
  await putProfile(TABLE, MAYA, { displayName: "Maya", handle: "maya" }, NOW, db);
  // James, Sarah and Luke are friends. Maya is nobody's.
  await befriend(JAMES, "sarah", SARAH);
  await befriend(JAMES, "luke", LUKE);
  await befriend(LUKE, "sarah", SARAH);
});

afterEach(() => {
  useClient(undefined);
  db?.destroy?.();
  close?.();
});

async function befriend(asker, handle, asked) {
  assert.equal((await askFriend(TABLE, asker, handle, NOW, db)).ok, true);
  assert.equal((await acceptFriend(TABLE, asked, asker, NOW, db)).ok, true);
}

const get = async (pk, sk) =>
  (await db.send(new GetCommand({ TableName: TABLE, Key: { PK: pk, SK: sk }, ConsistentRead: true })))
    .Item;
const member = (calendarId, userId) => get(calendarPk(calendarId), SK.member(userId));
const request = (calendarId, userId) => get(calendarPk(calendarId), SK.joinRequest(userId));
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
const meta = (calendarId) => get(calendarPk(calendarId), SK.meta());

/** James's calendar. Approval on and only owners inviting, unless changed. */
async function trip(change = {}) {
  assert.equal((await createCalendar(TABLE, TRIP, JAMES, "James", NEW, NOW, db)).ok, true);
  if (Object.keys(change).length > 0) await set(change);
}

const set = async (change) => {
  const { version } = await meta(TRIP);
  assert.equal((await editCalendar(TABLE, TRIP, JAMES, { ...change, version }, NOW, db)).ok, true);
};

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

/** Luke comes in as an ordinary member: asked by James, and let in. */
async function lukeIsIn() {
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "luke", NOW, db)).ok, true);
  const yes = await acceptInvite(TABLE, TRIP, LUKE, "Luke", NOW, db);
  if (yes.outcome === "requested") {
    assert.equal((await approveJoin(TABLE, TRIP, JAMES, LUKE, NOW, db)).ok, true);
  }
  assert.equal((await member(TRIP, LUKE)).role, "member");
}

const as = (userId) => ({
  authorizer: { jwt: { claims: { sub: `sub-${userId}`, uid: userId, name: userId } } },
});

test("an owner asks a friend by name, and they are shown what the link would show", async () => {
  await trip();
  assert.equal((await createEvent(TABLE, TRIP, "01EVDINNER000000000000000", JAMES, NEW_EVENT, NOW, db)).ok, true);

  const asked = await inviteByHandle(TABLE, TRIP, JAMES, "sarah", NOW, db);
  assert.deepEqual(asked, {
    ok: true,
    invited: { userId: SARAH, handle: "sarah", displayName: "Sarah", state: "invited" },
  });
  assert.equal((await invite(TRIP, SARAH)).invitedBy, JAMES);
  // Asking does not let anybody in, or leave anything in the calendar.
  assert.equal(await member(TRIP, SARAH), undefined);
  assert.equal(await request(TRIP, SARAH), undefined);

  // The whole of what she is told: counts, no names but the asker's, no event.
  assert.deepEqual(await waitingCalendarInvites(TABLE, SARAH, db), [
    {
      calendarId: TRIP,
      name: "Lisbon",
      mode: "bounded",
      startDate: "2027-05-01",
      endDate: "2027-05-04",
      memberCount: 1,
      eventCount: 1,
      invitedByName: "James",
      invitedAt: NOW,
      requiresApproval: true,
    },
  ]);
  // It is not among the one-off events, where an older phone would look.
  assert.deepEqual(await waitingInvites(TABLE, SARAH, db), []);
  // And nobody else is shown it.
  assert.deepEqual(await waitingCalendarInvites(TABLE, LUKE, db), []);
});

test("saying yes where approval is on leaves a request, and an owner lets them in", async () => {
  await trip();
  await inviteByHandle(TABLE, TRIP, JAMES, "sarah", NOW, db);

  assert.deepEqual(await acceptInvite(TABLE, TRIP, SARAH, "Sarah", LATER, db), {
    ok: true,
    outcome: "requested",
  });
  // Named by the owner, and still not in: every joiner is approved.
  assert.equal(await member(TRIP, SARAH), undefined);
  const waiting = await request(TRIP, SARAH);
  assert.equal(waiting.invitedBy, JAMES);
  assert.equal(waiting.displayName, "Sarah");
  assert.equal(waiting.previouslyRemoved, false);
  assert.equal(waiting.requestedAt, LATER);
  assert.equal("viaInviteToken" in waiting, false);
  // The invite is used up, and saying yes again is told the same.
  assert.equal(await invite(TRIP, SARAH), undefined);
  assert.deepEqual(await waitingCalendarInvites(TABLE, SARAH, db), []);
  assert.deepEqual(await acceptInvite(TABLE, TRIP, SARAH, "Sarah", LATER, db), {
    ok: true,
    outcome: "requested",
  });
  assert.equal((await request(TRIP, SARAH)).requestedAt, LATER);

  assert.equal((await approveJoin(TABLE, TRIP, JAMES, SARAH, LATER, db)).ok, true);
  const hers = await member(TRIP, SARAH);
  assert.deepEqual([hers.role, hers.status, hers.invitedBy], ["member", "active", JAMES]);
  assert.equal((await acceptInvite(TABLE, TRIP, SARAH, "Sarah", LATER, db)).outcome, "already");
});

test("saying yes where approval is off lets them in, as a member and no more", async () => {
  await trip({ requireApproval: false });
  await inviteByHandle(TABLE, TRIP, JAMES, "sarah", NOW, db);
  assert.equal((await waitingCalendarInvites(TABLE, SARAH, db))[0].requiresApproval, false);
  // A request left from when approval was on does not outlive her arrival.
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: calendarPk(TRIP), SK: SK.joinRequest(SARAH), entityType: "joinRequest",
        calendarId: TRIP, userId: SARAH, displayName: "Sarah", requestedAt: NOW, previouslyRemoved: false,
      },
    }),
  );

  const yes = await acceptInvite(TABLE, TRIP, SARAH, "Sarah", LATER, db);
  assert.equal(yes.outcome, "joined");
  assert.deepEqual([yes.membership.role, yes.membership.invitedBy], ["member", JAMES]);
  assert.equal(await invite(TRIP, SARAH), undefined);
  assert.equal(await request(TRIP, SARAH), undefined);
});

test("saying no removes the invite and nothing else", async () => {
  await trip();
  await inviteByHandle(TABLE, TRIP, JAMES, "sarah", NOW, db);
  await declineInvite(TABLE, TRIP, SARAH, db);
  assert.equal(await invite(TRIP, SARAH), undefined);
  assert.deepEqual(await waitingCalendarInvites(TABLE, SARAH, db), []);
  assert.equal((await acceptInvite(TABLE, TRIP, SARAH, "Sarah", LATER, db)).status, 404);
  assert.equal(await request(TRIP, SARAH), undefined);
});

test("only whoever may hand out the link may ask, and an invite lasts only while they may", async () => {
  await trip();
  await lukeIsIn();

  // A member, where members may not invite: refused before anything is read
  // about the person, and told which refusal it is.
  assert.deepEqual(await inviteByHandle(TABLE, TRIP, LUKE, "sarah", NOW, db), {
    ok: false,
    status: 403,
    reason: "owners_only",
    detail: "only an owner may invite people to this calendar",
  });
  assert.deepEqual(await inviteByHandle(TABLE, TRIP, LUKE, "nobody-has-this", NOW, db), {
    ok: false,
    status: 403,
    reason: "owners_only",
    detail: "only an owner may invite people to this calendar",
  });
  assert.equal(await invite(TRIP, SARAH), undefined);
  // Somebody outside it is told what they are told about any calendar.
  assert.equal((await inviteByHandle(TABLE, TRIP, MAYA, "sarah", NOW, db)).status, 404);

  // Members may invite: Luke asks, and Sarah is shown it.
  await set({ allowMemberInvites: true });
  assert.equal((await inviteByHandle(TABLE, TRIP, LUKE, "sarah", NOW, db)).ok, true);
  assert.deepEqual((await waitingCalendarInvites(TABLE, SARAH, db)).map((i) => i.invitedByName), ["Luke"]);

  // The owner switches that off. Luke's invite is worth nothing from then.
  await set({ allowMemberInvites: false });
  assert.deepEqual(await waitingCalendarInvites(TABLE, SARAH, db), []);
  assert.equal((await acceptInvite(TABLE, TRIP, SARAH, "Sarah", LATER, db)).status, 404);
  assert.equal(await request(TRIP, SARAH), undefined);
  // And it does not stand in the owner's way.
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "sarah", LATER, db)).ok, true);
  assert.deepEqual((await waitingCalendarInvites(TABLE, SARAH, db)).map((i) => i.invitedByName), ["James"]);
});

test("an invite goes with whoever made it", async () => {
  await trip({ allowMemberInvites: true });
  await lukeIsIn();
  assert.equal((await inviteByHandle(TABLE, TRIP, LUKE, "sarah", NOW, db)).ok, true);
  assert.equal((await removeMember(TABLE, TRIP, JAMES, LUKE, "removed", LATER, db)).ok, true);
  assert.deepEqual(await waitingCalendarInvites(TABLE, SARAH, db), []);
  assert.equal((await acceptInvite(TABLE, TRIP, SARAH, "Sarah", LATER, db)).status, 404);
});

test("who may be asked is the rule a one-off event has", async () => {
  await trip({ requireApproval: false });

  // A stranger is refused, with the reason and nothing else.
  assert.deepEqual(await inviteByHandle(TABLE, TRIP, JAMES, "maya", NOW, db), {
    ok: false,
    status: 403,
    reason: "friends_only",
    detail: "they only take invites from friends",
  });

  // Asked to be a friend: the invite is taken and kept. She is not shown it,
  // cannot use it, and her request says there is one calendar.
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "maya", NOW, db)).ok, true);
  assert.deepEqual(await waitingCalendarInvites(TABLE, MAYA, db), []);
  assert.equal((await acceptInvite(TABLE, TRIP, MAYA, "Maya", LATER, db)).status, 404);
  assert.equal(await member(TRIP, MAYA), undefined);
  assert.equal(await request(TRIP, MAYA), undefined);
  assert.deepEqual((await keptInvites(TABLE, MAYA, [JAMES], db)).get(JAMES), { events: 0, calendars: 1 });

  // A one-off event beside it is counted as an event.
  const party = "ONE01CALPARTY000000000000000";
  await createCalendar(TABLE, party, JAMES, "James", NEW, NOW, db);
  assert.equal((await createEvent(TABLE, party, "01EVPARTY0000000000000000", JAMES, NEW_EVENT, NOW, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, party, JAMES, "maya", NOW, db)).ok, true);
  assert.deepEqual((await keptInvites(TABLE, MAYA, [JAMES], db)).get(JAMES), { events: 1, calendars: 1 });

  // She says yes to the request, and both are there.
  assert.equal((await acceptFriend(TABLE, MAYA, JAMES, LATER, db)).ok, true);
  assert.equal((await waitingCalendarInvites(TABLE, MAYA, db)).length, 1);
  assert.equal((await waitingInvites(TABLE, MAYA, db)).length, 1);
  assert.equal((await keptInvites(TABLE, MAYA, [JAMES], db)).get(JAMES), undefined);
  assert.equal((await acceptInvite(TABLE, TRIP, MAYA, "Maya", LATER, db)).outcome, "joined");
});

test("the five kept behind a request are events and calendars together", async () => {
  await putProfile(TABLE, MAYA, { openInvites: false }, NOW, db);
  assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
  const ids = [];
  for (let n = 1; n <= 6; n += 1) {
    // Three ordinary calendars and three one-off events, turn about.
    const calendarId = `${n % 2 === 0 ? "ONE" : ""}01CALMORE${n}`.padEnd(n % 2 === 0 ? 28 : 25, "0");
    assert.equal((await createCalendar(TABLE, calendarId, JAMES, "James", NEW, NOW, db)).ok, true);
    if (n % 2 === 0) {
      assert.equal((await createEvent(TABLE, calendarId, "01EVDINNER000000000000000", JAMES, NEW_EVENT, NOW, db)).ok, true);
    }
    ids.push(calendarId);
  }
  for (const calendarId of ids.slice(0, 5)) {
    assert.equal((await inviteByHandle(TABLE, calendarId, JAMES, "maya", NOW, db)).ok, true);
  }
  const sixth = await inviteByHandle(TABLE, ids[5], JAMES, "maya", NOW, db);
  assert.deepEqual([sixth.status, sixth.reason], [403, "invite_cap"]);
  // What her request says: the three calendars and the two events.
  assert.deepEqual((await keptInvites(TABLE, MAYA, [JAMES], db)).get(JAMES), { events: 2, calendars: 3 });
  await trip();
  const seventh = await inviteByHandle(TABLE, TRIP, JAMES, "maya", NOW, db);
  assert.deepEqual([seventh.status, seventh.reason], [403, "invite_cap"]);
});

test("somebody removed is asked back by an owner only, and still waits at the door", async () => {
  await trip({ requireApproval: false, allowMemberInvites: true });
  await lukeIsIn();
  await inviteByHandle(TABLE, TRIP, JAMES, "sarah", NOW, db);
  assert.equal((await acceptInvite(TABLE, TRIP, SARAH, "Sarah", NOW, db)).outcome, "joined");
  assert.equal((await removeMember(TABLE, TRIP, JAMES, SARAH, "removed", LATER, db)).ok, true);

  // Luke may invite, but not her.
  const luke = await inviteByHandle(TABLE, TRIP, LUKE, "sarah", LATER, db);
  assert.deepEqual([luke.ok, luke.status, luke.reason], [false, 403, "removed"]);
  assert.equal(await invite(TRIP, SARAH), undefined);

  // James may. Approval is off, and she is still not let straight back in.
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "sarah", LATER, db)).ok, true);
  assert.equal((await waitingCalendarInvites(TABLE, SARAH, db))[0].requiresApproval, true);
  assert.deepEqual(await acceptInvite(TABLE, TRIP, SARAH, "Sarah", LATER, db), { ok: true, outcome: "requested" });
  assert.equal((await member(TRIP, SARAH)).status === "active", false);
  assert.equal((await request(TRIP, SARAH)).previouslyRemoved, true);
});

test("nobody is asked to a person's own plans, and no invite to them opens anything", async () => {
  const mine = ownPlansCalendarId(JAMES);
  await createCalendar(TABLE, mine, JAMES, "James", NEW, NOW, db);
  const own = await inviteByHandle(TABLE, mine, JAMES, "sarah", NOW, db);
  assert.deepEqual([own.ok, own.status], [false, 409]);
  assert.equal(await invite(mine, SARAH), undefined);

  // An invite that should not exist, to his plans and to his calendar, the
  // second naming somebody who is not in it.
  await trip({ requireApproval: false });
  for (const [calendarId, invitedBy] of [[mine, JAMES], [TRIP, MAYA]]) {
    await db.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          PK: userPk(SARAH), SK: SK.pendingInviteForUser(calendarId), entityType: "pendingInvite",
          calendarId, userId: SARAH, invitedBy, invitedAt: NOW,
        },
      }),
    );
  }
  // And one under the key each asker has, in the name of somebody who is in
  // the calendar and may not invite to it.
  await lukeIsIn();
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: userPk(SARAH), SK: SK.pendingInviteForUser(TRIP, LUKE), entityType: "pendingInvite",
        calendarId: TRIP, userId: SARAH, invitedBy: LUKE, invitedAt: NOW,
      },
    }),
  );
  await putProfile(TABLE, SARAH, { openInvites: true }, NOW, db);
  assert.deepEqual(await waitingCalendarInvites(TABLE, SARAH, db), []);
  assert.equal((await acceptInvite(TABLE, mine, SARAH, "Sarah", LATER, db)).status, 404);
  assert.equal((await acceptInvite(TABLE, TRIP, SARAH, "Sarah", LATER, db)).status, 404);
  assert.equal(await member(mine, SARAH), undefined);
  assert.equal(await member(TRIP, SARAH), undefined);
  assert.equal(await request(TRIP, SARAH), undefined);
});

test("the routes: listed apart from events, answered with where it left them, counted on a request", async () => {
  process.env.CALDER_TABLE = TABLE;
  useClient(db);
  try {
    await trip();
    await lukeIsIn();
    const call = (routeKey, userId, pathParameters = {}) =>
      route({ version: "2.0", routeKey, pathParameters, requestContext: as(userId) });

    // A member who may not invite: the whole refusal.
    const no = await call("PUT /v1/calendars/{calendarId}/invited/{handle}", LUKE, { calendarId: TRIP, handle: "sarah" });
    assert.equal(no.statusCode, 403);
    assert.deepEqual(JSON.parse(no.body), {
      error: "forbidden",
      reason: "owners_only",
      detail: "only an owner may invite people to this calendar",
    });

    const yes = await call("PUT /v1/calendars/{calendarId}/invited/{handle}", JAMES, { calendarId: TRIP, handle: "sarah" });
    assert.equal(yes.statusCode, 200);

    const listed = JSON.parse((await call("GET /v1/me/invites", SARAH)).body);
    assert.deepEqual(listed.invites, []);
    assert.deepEqual(listed.calendars.map((c) => [c.calendarId, c.name, c.requiresApproval]), [[TRIP, "Lisbon", true]]);

    // Waiting for an owner: the answer says so and carries nothing else.
    const answered = await call("PUT /v1/me/invites/{calendarId}", SARAH, { calendarId: TRIP });
    assert.equal(answered.statusCode, 200);
    assert.deepEqual(JSON.parse(answered.body), { outcome: "requested" });

    // Kept behind a request, it is a number beside the request.
    assert.equal((await askFriend(TABLE, JAMES, "maya", NOW, db)).ok, true);
    await call("PUT /v1/calendars/{calendarId}/invited/{handle}", JAMES, { calendarId: TRIP, handle: "maya" });
    const hers = JSON.parse((await call("GET /v1/me/friends", MAYA)).body);
    assert.deepEqual(
      hers.waiting.map((p) => [p.userId, p.invitedToEvents, p.invitedToCalendars]),
      [[JAMES, 0, 1]],
    );
    assert.deepEqual(JSON.parse((await call("GET /v1/me/invites", MAYA)).body), { invites: [], calendars: [] });
  } finally {
    delete process.env.CALDER_TABLE;
  }
});

// --- what a fourth review found -------------------------------------------------

test("saying yes again is about their own request, whatever else is waiting unseen", async () => {
  await trip({ allowMemberInvites: true });
  // Maya is a member, so she may ask. Sarah has not answered her request.
  await befriend(JAMES, "maya", MAYA);
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "maya", NOW, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, TRIP, MAYA, "Maya", NOW, db)).outcome, "requested");
  assert.equal((await approveJoin(TABLE, TRIP, JAMES, MAYA, NOW, db)).ok, true);
  assert.equal((await askFriend(TABLE, MAYA, "sarah", NOW, db)).ok, true);

  // Sarah, asked by James, says yes and waits for an owner.
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "sarah", NOW, db)).ok, true);
  assert.deepEqual(await acceptInvite(TABLE, TRIP, SARAH, "Sarah", NOW, db), { ok: true, outcome: "requested" });
  assert.deepEqual(await acceptInvite(TABLE, TRIP, SARAH, "Sarah", NOW, db), { ok: true, outcome: "requested" });

  // Maya asks her too, and that one is kept. The answer is as it was: it
  // used to become a 404, which told Sarah an invite she is not shown exists.
  assert.equal((await inviteByHandle(TABLE, TRIP, MAYA, "sarah", LATER, db)).ok, true);
  assert.equal((await invites(TRIP, SARAH)).length, 1);
  assert.deepEqual(await acceptInvite(TABLE, TRIP, SARAH, "Sarah", LATER, db), { ok: true, outcome: "requested" });
  assert.equal((await invites(TRIP, SARAH)).length, 1);
  assert.notEqual((await member(TRIP, SARAH))?.status, "active");
});

test("a yes that was slow to arrive does not put back somebody removed in the meantime", async () => {
  await trip({ requireApproval: false });
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "sarah", NOW, db)).ok, true);

  // A second yes, held just as it goes to write her membership.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let reached;
  const atTheWrite = new Promise((resolve) => (reached = resolve));
  const slow = {
    send: async (command) => {
      if (String(command.input?.Item?.SK ?? "").startsWith("MEMBER#")) {
        reached();
        await held;
      }
      return db.send(command);
    },
  };
  const second = acceptInvite(TABLE, TRIP, SARAH, "Sarah", NOW, slow);
  await atTheWrite;

  // Meanwhile the first yes lands, and James removes her.
  assert.equal((await acceptInvite(TABLE, TRIP, SARAH, "Sarah", NOW, db)).outcome, "joined");
  assert.equal((await removeMember(TABLE, TRIP, JAMES, SARAH, "removed", LATER, db)).ok, true);
  release();

  const late = await second;
  assert.deepEqual([late.ok, late.status], [false, 404]);
  const now = await member(TRIP, SARAH);
  assert.deepEqual([now.status, now.wasRemoved], ["removed", true]);
  assert.equal(await request(TRIP, SARAH), undefined);

  // The same yes, held, when nothing happened in between is still a yes.
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "luke", NOW, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, TRIP, LUKE, "Luke", NOW, db)).outcome, "joined");
  assert.equal((await acceptInvite(TABLE, TRIP, LUKE, "Luke", NOW, db)).outcome, "already");
});

test("an owner approving is still how somebody removed comes back", async () => {
  await trip({ requireApproval: false });
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "sarah", NOW, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, TRIP, SARAH, "Sarah", NOW, db)).outcome, "joined");
  assert.equal((await removeMember(TABLE, TRIP, JAMES, SARAH, "removed", LATER, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "sarah", LATER, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, TRIP, SARAH, "Sarah", LATER, db)).outcome, "requested");
  assert.equal((await approveJoin(TABLE, TRIP, JAMES, SARAH, LATER, db)).ok, true);
  const now = await member(TRIP, SARAH);
  assert.deepEqual([now.status, now.role, now.wasRemoved], ["active", "member", true]);
});

test("an invite to an id that is not an id is not listed among the calendars", async () => {
  await putProfile(TABLE, SARAH, { openInvites: true }, NOW, db);
  await trip();
  // The longest is as long as will still fit in an invite's key.
  for (const calendarId of ["../friends/01USERJAMES00000000000000", "01CALODD?x=10000000000000", "0".repeat(900)]) {
    // Nobody makes a calendar with such an id now. This one is every row of
    // the trip under it, as a calendar from before that was checked.
    assert.equal((await createCalendar(TABLE, calendarId, JAMES, "James", NEW, NOW, db)).status, 400);
    await planted(calendarId, TRIP);
    assert.equal((await meta(calendarId)).name, NEW.name);
    const asked = await inviteByHandle(TABLE, calendarId, JAMES, "sarah", NOW, db);
    assert.deepEqual([asked.ok, asked.status], [false, 404]);
    await db.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          PK: userPk(SARAH), SK: SK.pendingInviteForUser(calendarId, JAMES), entityType: "pendingInvite",
          calendarId, userId: SARAH, invitedBy: JAMES, invitedAt: NOW,
        },
      }),
    );
    assert.equal((await invites(calendarId, SARAH)).length, 1);
    assert.equal((await acceptInvite(TABLE, calendarId, SARAH, "Sarah", LATER, db)).status, 404);
    assert.equal(await member(calendarId, SARAH), undefined);
    assert.equal(await request(calendarId, SARAH), undefined);
  }
  assert.deepEqual(await waitingCalendarInvites(TABLE, SARAH, db), []);
  // The trip itself is listed once she is asked to it.
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "sarah", NOW, db)).ok, true);
  assert.deepEqual((await waitingCalendarInvites(TABLE, SARAH, db)).map((i) => i.calendarId), [TRIP]);
});

// --- what a fifth review found --------------------------------------------------

/**
 * Luke is made an owner beside James, by hand. No route changes a role yet,
 * so two owners stand here for what one owner's two phones can do as well.
 */
async function lukeOwnsToo() {
  await lukeIsIn();
  await db.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: calendarPk(TRIP), SK: SK.member(LUKE) },
      UpdateExpression: "SET #role = :owner",
      ExpressionAttributeNames: { "#role": "role" },
      ExpressionAttributeValues: { ":owner": "owner" },
    }),
  );
}

for (const [where, when] of [
  ["as it goes to write", writesMember],
  ["as it reads her record", readsMember(SARAH)],
]) {
  test(`one owner's slow approval does not put back somebody another owner let in and removed (held ${where})`, async () => {
    await trip();
    await lukeOwnsToo();
    assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "sarah", NOW, db)).ok, true);
    assert.equal((await acceptInvite(TABLE, TRIP, SARAH, "Sarah", NOW, db)).outcome, "requested");

    const slow = heldAt(when);
    const jamess = approveJoin(TABLE, TRIP, JAMES, SARAH, NOW, slow.client);
    await slow.there;
    // Luke lets her in and then removes her, in the same instant.
    assert.equal((await approveJoin(TABLE, TRIP, LUKE, SARAH, NOW, db)).ok, true);
    assert.equal((await removeMember(TABLE, TRIP, LUKE, SARAH, "removed", NOW, db)).ok, true);
    slow.release();

    const late = await jamess;
    assert.deepEqual([late.ok, late.status], [false, 404]);
    const now = await member(TRIP, SARAH);
    assert.deepEqual([now.status, now.wasRemoved], ["removed", true]);
    assert.equal(await request(TRIP, SARAH), undefined);
  });
}

test("a request written by a yes that was slow to arrive is marked if they were removed in the meantime", async () => {
  await trip();
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "sarah", NOW, db)).ok, true);
  // A second yes, held as it goes to leave its request. It has read a record
  // of somebody never in the calendar.
  const slow = heldAt((command) => command.input?.Item?.SK === SK.joinRequest(SARAH));
  const second = acceptInvite(TABLE, TRIP, SARAH, "Sarah", NOW, slow.client);
  await slow.there;
  // The first lands, James lets her in, and then removes her.
  assert.equal((await acceptInvite(TABLE, TRIP, SARAH, "Sarah", NOW, db)).outcome, "requested");
  assert.equal((await approveJoin(TABLE, TRIP, JAMES, SARAH, NOW, db)).ok, true);
  assert.equal((await removeMember(TABLE, TRIP, JAMES, SARAH, "removed", NOW, db)).ok, true);
  assert.equal(await request(TRIP, SARAH), undefined);
  slow.release();

  assert.equal((await second).outcome, "requested");
  // James is shown somebody he removed, and not somebody new.
  assert.equal((await request(TRIP, SARAH)).previouslyRemoved, true);
});

test("a request written while its writer is being removed goes with them", async () => {
  await trip();
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "sarah", NOW, db)).ok, true);
  const slowYes = heldAt((command) => command.input?.Item?.SK === SK.joinRequest(SARAH));
  const second = acceptInvite(TABLE, TRIP, SARAH, "Sarah", NOW, slowYes.client);
  await slowYes.there;
  assert.equal((await acceptInvite(TABLE, TRIP, SARAH, "Sarah", NOW, db)).outcome, "requested");
  assert.equal((await approveJoin(TABLE, TRIP, JAMES, SARAH, NOW, db)).ok, true);

  // The removal has taken away what she left at the door and is held as it
  // goes to mark her. Her slow yes writes its request into that gap, and
  // reads a record that still shows nobody removed.
  const slowRemoval = heldAt(
    (command) => command.input?.Key?.SK === SK.member(SARAH) && command.input?.UpdateExpression !== undefined,
  );
  const removing = removeMember(TABLE, TRIP, JAMES, SARAH, "removed", NOW, slowRemoval.client);
  await slowRemoval.there;
  slowYes.release();
  assert.equal((await second).outcome, "requested");
  assert.equal((await request(TRIP, SARAH)).previouslyRemoved, false);

  slowRemoval.release();
  assert.equal((await removing).ok, true);
  assert.equal(await request(TRIP, SARAH), undefined);
  assert.equal((await member(TRIP, SARAH)).status, "removed");
});

test("a calendar somebody is waiting at the door of is not asked of them again", async () => {
  await trip({ allowMemberInvites: true });
  await lukeIsIn();
  await putProfile(TABLE, MAYA, { displayName: "Maya", handle: "maya" }, NOW, db);
  await befriend(JAMES, "maya", MAYA);
  // Luke's invite is kept behind his friend request. James's is shown, and
  // Maya says yes to it and waits for an owner.
  assert.equal((await askFriend(TABLE, LUKE, "maya", NOW, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, TRIP, LUKE, "maya", NOW, db)).ok, true);
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "maya", NOW, db)).ok, true);
  assert.equal((await acceptInvite(TABLE, TRIP, MAYA, "Maya", NOW, db)).outcome, "requested");
  assert.deepEqual(await waitingCalendarInvites(TABLE, MAYA, db), []);

  // She accepts Luke's request, and his invite reaches her. It is to the
  // calendar she is already waiting for.
  assert.equal((await acceptFriend(TABLE, MAYA, LUKE, LATER, db)).ok, true);
  assert.equal((await invites(TRIP, MAYA)).length, 1);
  assert.deepEqual(await waitingCalendarInvites(TABLE, MAYA, db), []);
  // Saying yes to it is the same request, still waiting.
  assert.deepEqual(await acceptInvite(TABLE, TRIP, MAYA, "Maya", LATER, db), { ok: true, outcome: "requested" });

  // James turns her away. Luke's invite is hers to answer.
  assert.equal((await inviteByHandle(TABLE, TRIP, LUKE, "maya", LATER, db)).ok, true);
  assert.equal((await declineJoin(TABLE, TRIP, JAMES, MAYA, db)).ok, true);
  assert.deepEqual((await waitingCalendarInvites(TABLE, MAYA, db)).map((i) => i.invitedByName), ["Luke"]);
});

test("the counts on calendars asked to are read together, and each stops after three pages", async () => {
  // Six calendars of James's, and Sarah asked to each.
  const ids = [];
  for (let n = 0; n < 6; n += 1) {
    const calendarId = `01CALMANY${n}`.padEnd(TRIP.length, "0");
    assert.equal((await createCalendar(TABLE, calendarId, JAMES, "James", NEW, NOW, db)).ok, true);
    assert.equal((await inviteByHandle(TABLE, calendarId, JAMES, "sarah", NOW, db)).ok, true);
    ids.push(calendarId);
  }
  // The first holds twelve events of over a third of a megabyte each: five
  // pages, were they all read.
  for (let n = 0; n < 12; n += 1) {
    const eventId = `01EVBIG${String(n).padStart(2, "0")}`.padEnd(25, "0");
    const made = await createEvent(TABLE, ids[0], eventId, JAMES, { ...NEW_EVENT, description: "x".repeat(380_000) }, NOW, db);
    assert.equal(made.ok, true);
  }

  let inFlight = 0;
  let atOnce = 0;
  const counted = new Map();
  const watching = {
    send: async (command) => {
      if (command.input?.Select !== "COUNT") return db.send(command);
      const what = `${command.input.ExpressionAttributeValues[":pk"]} ${command.input.ExpressionAttributeValues[":prefix"]}`;
      counted.set(what, (counted.get(what) ?? 0) + 1);
      inFlight += 1;
      atOnce = Math.max(atOnce, inFlight);
      try {
        return await db.send(command);
      } finally {
        inFlight -= 1;
      }
    },
  };
  const listed = await waitingCalendarInvites(TABLE, SARAH, watching);
  assert.equal(listed.length, 6);
  // Not one calendar after another, which was two at once.
  assert.ok(atOnce > 2, `at most ${atOnce} counts at once`);
  // Three pages of the big calendar's events and no more, and one for the rest.
  assert.equal(counted.get(`${calendarPk(ids[0])} EVENT#`), 3);
  assert.equal(counted.get(`${calendarPk(ids[1])} EVENT#`), 1);
  const big = listed.find((i) => i.calendarId === ids[0]);
  assert.ok(big.eventCount > 0 && big.eventCount < 12, `counted ${big.eventCount}`);
  assert.equal(big.memberCount, 1);

  // The same for what its link shows to whoever opens it.
  const link = await inviteLink(TABLE, ids[0], JAMES, NOW, db);
  counted.clear();
  const shown = await previewInvite(TABLE, link.link.token, SARAH, watching);
  assert.equal(shown.ok, true);
  assert.equal(counted.get(`${calendarPk(ids[0])} EVENT#`), 3);
  assert.equal(counted.get(`${calendarPk(ids[0])} MEMBER#`), 1);
});

test("a link to a calendar whose id is not an id lets nobody in", async () => {
  await trip({ requireApproval: false });
  const odd = "../me/friends/01USERJAMES00000000000000?";
  await planted(odd, TRIP);
  const link = await inviteLink(TABLE, odd, JAMES, NOW, db);
  assert.equal(link.ok, true);
  const joined = await joinByInvite(TABLE, link.link.token, SARAH, "Sarah", NOW, db);
  assert.deepEqual([joined.ok, joined.status], [false, 404]);
  assert.equal(await member(odd, SARAH), undefined);
  assert.equal(await request(odd, SARAH), undefined);

  // The trip's own link does.
  const good = await inviteLink(TABLE, TRIP, JAMES, NOW, db);
  assert.equal((await joinByInvite(TABLE, good.link.token, SARAH, "Sarah", NOW, db)).outcome, "joined");
  assert.equal((await member(TRIP, SARAH)).admissions, 1);
});

// --- what a sixth review found --------------------------------------------------

/** Sarah has asked to join the trip, and the request is waiting. */
async function sarahAsks(now = NOW) {
  const link = await inviteLink(TABLE, TRIP, JAMES, NOW, db);
  assert.equal((await joinByInvite(TABLE, link.link.token, SARAH, "Sarah", now, db)).outcome, "requested");
  return (await request(TRIP, SARAH)).requestedAt;
}

test("an approval that arrives late does not answer a request made since by somebody removed", async () => {
  await trip();
  // James approves on a phone that is offline: it has been shown this request.
  const first = await sarahAsks(NOW);
  // On another he lets her in and then removes her, and she asks again.
  assert.equal((await approveJoin(TABLE, TRIP, JAMES, SARAH, NOW, db, first)).ok, true);
  assert.equal((await removeMember(TABLE, TRIP, JAMES, SARAH, "removed", NOW, db)).ok, true);
  const second = await sarahAsks(LATER);
  assert.notEqual(second, first);
  assert.equal((await request(TRIP, SARAH)).previouslyRemoved, true);

  // The first phone's approval arrives. It is not an answer to this request.
  const late = await approveJoin(TABLE, TRIP, JAMES, SARAH, LATER, db, first);
  assert.deepEqual([late.ok, late.status], [false, 404]);
  assert.equal((await member(TRIP, SARAH)).status, "removed");
  assert.equal((await request(TRIP, SARAH)).requestedAt, second);

  // The route takes it from the body, and an approval of the request that
  // is there, marked as it is, lets her in.
  process.env.CALDER_TABLE = TABLE;
  useClient(db);
  try {
    const approve = async (body) => {
      const result = await route(
        {
          version: "2.0",
          routeKey: "PUT /v1/calendars/{calendarId}/members/{userId}",
          pathParameters: { calendarId: TRIP, userId: SARAH },
          ...(body === undefined ? {} : { body }),
          requestContext: as(JAMES),
        },
        Date.parse(LATER),
      );
      return { status: result.statusCode, body: JSON.parse(result.body) };
    };
    assert.deepEqual(await approve(JSON.stringify({ requestedAt: first })), { status: 404, body: { error: "not_found" } });
    assert.equal((await member(TRIP, SARAH)).status, "removed");
    assert.equal((await approve(JSON.stringify({ requestedAt: second }))).body.membership.status, "active");
    // Said again, as the queue does: she is in, and it is success.
    assert.equal((await approve(JSON.stringify({ requestedAt: second }))).status, 200);
    assert.equal((await approve(JSON.stringify({ requestedAt: first }))).status, 200);
  } finally {
    delete process.env.CALDER_TABLE;
  }
});

test("an approval that starts after she was let in, removed and asked again does not let her in", async () => {
  await trip();
  const first = await sarahAsks(NOW);
  const slow = heldAt(readsMember(SARAH));
  const held = approveJoin(TABLE, TRIP, JAMES, SARAH, NOW, slow.client, first);
  await slow.there;
  assert.equal((await approveJoin(TABLE, TRIP, JAMES, SARAH, NOW, db, first)).ok, true);
  assert.equal((await removeMember(TABLE, TRIP, JAMES, SARAH, "removed", NOW, db)).ok, true);
  await sarahAsks(LATER);
  slow.release();
  const late = await held;
  assert.deepEqual([late.ok, late.status], [false, 404]);
  assert.equal((await member(TRIP, SARAH)).status, "removed");
});

test("an approval that does not say which request it answers is taken at its word, as a build from before sends it", async () => {
  await trip();
  await sarahAsks(NOW);
  for (const said of [undefined, "", 7, null]) {
    assert.equal((await approveJoin(TABLE, TRIP, JAMES, SARAH, NOW, db, said)).ok, true);
  }
  assert.equal((await member(TRIP, SARAH)).status, "active");
});

test("an invite that would let somebody straight in is listed though an old request of theirs waits", async () => {
  await trip();
  await sarahAsks(NOW);
  // James never answered. He switches approval off and asks her by name.
  await set({ requireApproval: false });
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "sarah", LATER, db)).ok, true);
  const listed = await waitingCalendarInvites(TABLE, SARAH, db);
  assert.deepEqual(listed.map((i) => [i.calendarId, i.requiresApproval]), [[TRIP, false]]);
  assert.equal((await acceptInvite(TABLE, TRIP, SARAH, "Sarah", LATER, db)).outcome, "joined");
  assert.equal(await request(TRIP, SARAH), undefined);
});

test("an id that has been a calendar is not made into one again by somebody who was only asked to it", async () => {
  await trip();
  assert.equal((await createEvent(TABLE, TRIP, "01EVDINNER000000000000000", JAMES, NEW_EVENT, NOW, db)).ok, true);
  await lukeIsIn();
  // Sarah is asked by name, which is how she knows the id. She never answers.
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "sarah", NOW, db)).ok, true);
  assert.deepEqual((await waitingCalendarInvites(TABLE, SARAH, db)).map((i) => i.calendarId), [TRIP]);

  // James deletes the trip, and in time its META row goes. The rest stays.
  assert.equal((await deleteCalendar(TABLE, TRIP, JAMES, NOW, db)).ok, true);
  await db.send(new DeleteCommand({ TableName: TABLE, Key: { PK: calendarPk(TRIP), SK: SK.meta() } }));
  assert.equal((await member(TRIP, LUKE)).status, "active");

  const made = await createCalendar(TABLE, TRIP, SARAH, "Sarah", NEW, LATER, db);
  assert.deepEqual([made.ok, made.status], [false, 409]);
  assert.equal(await meta(TRIP), undefined);
  assert.equal(await member(TRIP, SARAH), undefined);
  // Nor by whoever made it the first time.
  assert.equal((await createCalendar(TABLE, TRIP, JAMES, "James", NEW, LATER, db)).status, 409);
});

test("a create that stopped halfway is still finished by its repeat, and a new id is still a new calendar", async () => {
  const other = "01CALOTHER000000000000000";
  assert.equal((await createCalendar(TABLE, other, JAMES, "James", NEW, NOW, db)).created, true);
  // As if the first try had written the calendar and not its maker.
  await db.send(new DeleteCommand({ TableName: TABLE, Key: { PK: calendarPk(other), SK: SK.member(JAMES) } }));
  const again = await createCalendar(TABLE, other, JAMES, "James", NEW, LATER, db);
  assert.deepEqual([again.ok, again.created], [true, false]);
  assert.equal((await member(other, JAMES)).role, "owner");
  // And once more, with everything there.
  assert.deepEqual((await createCalendar(TABLE, other, JAMES, "James", NEW, LATER, db)).created, false);

  // A person's own plans is made again whatever is left under it.
  const mine = ownPlansCalendarId(JAMES);
  assert.equal((await createCalendar(TABLE, mine, JAMES, "James", NEW, NOW, db)).created, true);
  await db.send(new DeleteCommand({ TableName: TABLE, Key: { PK: calendarPk(mine), SK: SK.meta() } }));
  assert.equal((await createCalendar(TABLE, mine, JAMES, "James", NEW, LATER, db)).created, true);
});

// --- what a seventh review found ------------------------------------------------

test("removing again somebody already removed takes what was left from before, and leaves what was done since", async () => {
  await trip();
  await sarahAsks(NOW);
  assert.equal((await approveJoin(TABLE, TRIP, JAMES, SARAH, NOW, db)).ok, true);
  assert.equal((await removeMember(TABLE, TRIP, JAMES, SARAH, "removed", NOW, db)).ok, true);

  // A request from before the removal, as one that stopped halfway leaves
  // it: it does not say she was removed. The removal said again takes it.
  const link = await inviteLink(TABLE, TRIP, JAMES, NOW, db);
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: calendarPk(TRIP),
        SK: SK.joinRequest(SARAH),
        entityType: "joinRequest",
        calendarId: TRIP,
        userId: SARAH,
        displayName: "Sarah",
        requestedAt: NOW,
        previouslyRemoved: false,
        viaInviteToken: link.link.token,
      },
    }),
  );
  assert.equal((await removeMember(TABLE, TRIP, JAMES, SARAH, "removed", LATER, db)).ok, true);
  assert.equal(await request(TRIP, SARAH), undefined);

  // She asks again, and James asks her back by name. Both know of the
  // removal. A removal from another phone, made before either, takes neither.
  await sarahAsks(LATER);
  assert.equal((await request(TRIP, SARAH)).previouslyRemoved, true);
  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "sarah", LATER, db, SARAH, true)).ok, true);
  const late = await removeMember(TABLE, TRIP, JAMES, SARAH, "removed", LATER, db);
  assert.deepEqual([late.ok, late.membership.status], [true, "removed"]);
  assert.equal((await request(TRIP, SARAH)).previouslyRemoved, true);
  assert.deepEqual((await invites(TRIP, SARAH)).map((i) => [i.invitedBy, i.askedBack]), [[JAMES, 1]]);
  assert.equal((await approveJoin(TABLE, TRIP, JAMES, SARAH, LATER, db)).ok, true);
  assert.equal((await member(TRIP, SARAH)).status, "active");
});

test("an approval that read somebody as gone does not bring them back once an owner has removed them", async () => {
  await trip();
  await sarahAsks(NOW);
  assert.equal((await approveJoin(TABLE, TRIP, JAMES, SARAH, NOW, db)).ok, true);
  // She leaves, and asks to come back. Nobody has removed her.
  assert.equal((await removeMember(TABLE, TRIP, SARAH, SARAH, "left", NOW, db)).ok, true);
  const asked = await sarahAsks(LATER);
  assert.equal((await request(TRIP, SARAH)).previouslyRemoved, false);

  // James's approval has read all that, and is held as it goes to let her
  // in. From another phone he removes her: she had left, so nothing has let
  // her in between, and the count is as the approval read it.
  const slow = heldAt(
    (command) => command.input?.Key?.SK === SK.member(SARAH) && command.input?.UpdateExpression !== undefined,
  );
  const approving = approveJoin(TABLE, TRIP, JAMES, SARAH, LATER, slow.client, asked);
  await slow.there;
  const removal = await removeMember(TABLE, TRIP, JAMES, SARAH, "removed", LATER, db);
  assert.deepEqual([removal.membership.status, removal.membership.wasRemoved], ["removed", true]);
  slow.release();

  const late = await approving;
  assert.deepEqual([late.ok, late.status], [false, 404]);
  const now = await member(TRIP, SARAH);
  assert.deepEqual([now.status, now.wasRemoved, now.admissions], ["removed", true, 1]);
  // The removal took her request, and one made now says she was removed.
  assert.equal(await request(TRIP, SARAH), undefined);
  await sarahAsks(LATER);
  assert.equal((await request(TRIP, SARAH)).previouslyRemoved, true);
});

test("somebody removed and asked by name to a calendar is listed only for an ask back, and still waits at the door", async () => {
  await trip();
  await sarahAsks(NOW);
  assert.equal((await approveJoin(TABLE, TRIP, JAMES, SARAH, NOW, db)).ok, true);
  assert.equal((await removeMember(TABLE, TRIP, JAMES, SARAH, "removed", NOW, db)).ok, true);
  // An invite of James's that says nothing of the removal.
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: userPk(SARAH),
        SK: SK.pendingInviteForUser(TRIP, JAMES),
        entityType: "pendingInvite",
        calendarId: TRIP,
        userId: SARAH,
        invitedBy: JAMES,
        invitedAt: NOW,
      },
    }),
  );
  assert.deepEqual(await waitingCalendarInvites(TABLE, SARAH, db), []);
  assert.equal((await acceptInvite(TABLE, TRIP, SARAH, "Sarah", LATER, db)).status, 404);
  assert.equal(await request(TRIP, SARAH), undefined);

  assert.equal((await inviteByHandle(TABLE, TRIP, JAMES, "sarah", LATER, db)).ok, true);
  assert.deepEqual(
    (await waitingCalendarInvites(TABLE, SARAH, db)).map((i) => [i.calendarId, i.requiresApproval]),
    [[TRIP, true]],
  );
  assert.equal((await acceptInvite(TABLE, TRIP, SARAH, "Sarah", LATER, db)).outcome, "requested");
  assert.equal((await request(TRIP, SARAH)).previouslyRemoved, true);
  assert.equal((await member(TRIP, SARAH)).status, "removed");
});
