import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";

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
  editCalendar,
  inviteByHandle,
  keptInvites,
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
  for (const calendarId of ["../friends/01USERJAMES00000000000000", "01CALODD?x=10000000000000", "0".repeat(1000)]) {
    assert.equal((await createCalendar(TABLE, calendarId, JAMES, "James", NEW, NOW, db)).ok, true);
    const asked = await inviteByHandle(TABLE, calendarId, JAMES, "sarah", NOW, db);
    assert.deepEqual([asked.ok, asked.status], [false, 404]);
    await db.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          PK: userPk(SARAH), SK: `PENDINV#${calendarId.slice(0, 100)}#${JAMES}`, entityType: "pendingInvite",
          calendarId, userId: SARAH, invitedBy: JAMES, invitedAt: NOW,
        },
      }),
    );
    assert.equal((await acceptInvite(TABLE, calendarId, SARAH, "Sarah", LATER, db)).status, 404);
    assert.equal(await member(calendarId, SARAH), undefined);
    assert.equal(await request(calendarId, SARAH), undefined);
  }
  assert.deepEqual(await waitingCalendarInvites(TABLE, SARAH, db), []);
});
