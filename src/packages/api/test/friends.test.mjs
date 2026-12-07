import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";

import { SK, SK_PREFIX, userPk } from "@calder/core";
import { TABLE, freshTable } from "./table.mjs";

/**
 * Friends on the server (decision 54), against a real engine and the built
 * bundle.
 *
 * A friendship is going to decide who may put an invite in front of whom, so
 * what is tested is consent and silence: nobody becomes a friend by what the
 * other person does alone, whatever order the writes land in or stop at, and
 * nothing here tells a person asking more about a stranger than their handle
 * already does.
 *
 * Two people are friends while each holds a side naming the other, and a
 * side is written only by its owner. Most of what follows is that sentence
 * looked at from each direction.
 */

const {
  acceptFriend,
  areFriends,
  askFriend,
  isLoggable,
  listFriends,
  putProfile,
  removeFriend,
  route,
  useClient,
} = await import("../dist/index.mjs");

const JAMES = "01USERJAMES00000000000000";
const SARAH = "01USERSARAH00000000000000";
const LUKE = "01USERLUKE000000000000000";
const NOBODY = "01USERNOBODY0000000000000";
const NOW = "2026-12-06T12:00:00.000Z";
const LATER = "2026-12-07T09:00:00.000Z";
const MUCH_LATER = "2026-12-20T09:00:00.000Z";

let db;
let close;

beforeEach(async () => {
  ({ db, close } = await freshTable());
  await putProfile(TABLE, JAMES, { displayName: "James", handle: "james" }, NOW, db);
  await putProfile(TABLE, SARAH, { displayName: "Sarah", handle: "sarah" }, NOW, db);
  await putProfile(TABLE, LUKE, { displayName: "Luke", handle: "luke" }, NOW, db);
});

afterEach(() => {
  useClient(undefined);
  db?.destroy?.();
  close?.();
});

const get = async (pk, sk) =>
  (await db.send(new GetCommand({ TableName: TABLE, Key: { PK: pk, SK: sk }, ConsistentRead: true })))
    .Item;
const drop = (pk, sk) => db.send(new DeleteCommand({ TableName: TABLE, Key: { PK: pk, SK: sk } }));

/** `owner`'s side of things with `other`. */
const side = (owner, other) => get(userPk(owner), SK.friend(other));
/** The request waiting for `to`, from `from`. */
const request = (to, from) => get(userPk(to), SK.friendRequest(from));

/** Everything the friends code has written for one person, by sort key. */
async function everythingOf(userId) {
  const page = await db.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :p)",
      ExpressionAttributeValues: { ":pk": userPk(userId), ":p": "FRIEND" },
      ConsistentRead: true,
    }),
  );
  return page.Items.map((item) => item.SK).sort();
}

const ids = (views) => views.map((view) => view.userId);

/** The whole table, for saying that something changed nothing at all. */
async function everything() {
  const page = await db.send(new ScanCommand({ TableName: TABLE, ConsistentRead: true }));
  return page.Items.map((item) => JSON.stringify(item, Object.keys(item).sort())).sort();
}

/**
 * Whether a command changes the table. Told by what it carries and not by
 * its class, because the bundle has its own copy of the SDK and gives its
 * classes other names. Every read in this code is a consistent one.
 */
const isWrite = (command) =>
  command.input?.Item !== undefined ||
  command.input?.UpdateExpression !== undefined ||
  (command.input?.Key !== undefined && command.input?.ConsistentRead === undefined);

/**
 * A client that does one thing of the test's choosing just before a call's
 * nth write goes out: somebody else's request landing in the gap.
 */
function withSomethingBeforeWrite(nth, something) {
  let writes = 0;
  return {
    send: async (command) => {
      if (isWrite(command) && ++writes === nth) await something();
      return db.send(command);
    },
  };
}

/** A client that lets a call make `survive` writes and fails the next one. */
function dyingAfter(survive) {
  let writes = 0;
  return {
    send: async (command) => {
      if (isWrite(command) && ++writes > survive) throw new Error("the function stopped here");
      return db.send(command);
    },
  };
}

/** James asks, Sarah says yes. */
async function befriend() {
  assert.equal((await askFriend(TABLE, JAMES, "sarah", NOW, db)).ok, true);
  assert.equal((await acceptFriend(TABLE, SARAH, JAMES, LATER, db)).ok, true);
}

// --- asking ------------------------------------------------------------------

test("asking leaves my side pending and a request in their list", async () => {
  const asked = await askFriend(TABLE, JAMES, "sarah", NOW, db);
  assert.deepEqual(asked, {
    ok: true,
    person: { userId: SARAH, handle: "sarah", displayName: "Sarah", state: "requested" },
  });

  assert.equal((await side(JAMES, SARAH)).friendId, SARAH);
  assert.equal(await side(SARAH, JAMES), undefined);
  assert.equal((await request(SARAH, JAMES)).fromUserId, JAMES);
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false);

  const mine = await listFriends(TABLE, JAMES, db);
  assert.deepEqual(mine.friends, []);
  assert.deepEqual(mine.waiting, []);
  assert.deepEqual(mine.sent, [
    { userId: SARAH, handle: "sarah", displayName: "Sarah", since: NOW },
  ]);

  const theirs = await listFriends(TABLE, SARAH, db);
  assert.deepEqual(theirs.friends, []);
  assert.deepEqual(theirs.sent, []);
  assert.deepEqual(theirs.waiting, [
    { userId: JAMES, handle: "james", displayName: "James", since: NOW },
  ]);

  // And nobody else is told anything.
  assert.deepEqual(await listFriends(TABLE, LUKE, db), { friends: [], sent: [], waiting: [] });
});

test("a handle is found however it is written, and a wrong one finds nobody", async () => {
  assert.equal((await askFriend(TABLE, JAMES, "&Sarah", NOW, db)).person.userId, SARAH);

  for (const handle of ["nobody.here", "", "s", 42, null, undefined]) {
    const asked = await askFriend(TABLE, JAMES, handle, NOW, db);
    assert.equal(asked.ok, false, String(handle));
    assert.equal(asked.status, 404, String(handle));
  }
  assert.deepEqual(await everythingOf(LUKE), []);
});

test("a handle somebody has given up does not reach them", async () => {
  await putProfile(TABLE, SARAH, { handle: "sarah.b" }, LATER, db);
  const stale = await askFriend(TABLE, JAMES, "sarah", LATER, db);
  assert.equal(stale.status, 404);
  assert.deepEqual(await everythingOf(SARAH), []);
  assert.equal((await askFriend(TABLE, JAMES, "sarah.b", LATER, db)).ok, true);
});

test("my own handle is refused, and so is asking with no handle of my own", async () => {
  const self = await askFriend(TABLE, JAMES, "james", NOW, db);
  assert.equal(self.status, 409);
  assert.deepEqual(await everythingOf(JAMES), []);

  // Somebody who has a name and never chose a handle.
  const NAMELESS = "01USERNOHANDLE00000000000";
  await putProfile(TABLE, NAMELESS, { displayName: "Somebody" }, NOW, db);
  const asked = await askFriend(TABLE, NAMELESS, "sarah", NOW, db);
  assert.equal(asked.status, 409);
  assert.deepEqual(await everythingOf(SARAH), []);
  assert.deepEqual(await everythingOf(NAMELESS), []);
});

test("asking twice is one request, with the date it was first made", async () => {
  const first = await askFriend(TABLE, JAMES, "sarah", NOW, db);
  const again = await askFriend(TABLE, JAMES, "sarah", LATER, db);
  assert.deepEqual(again, first);
  assert.equal((await side(JAMES, SARAH)).since, NOW);
  assert.equal((await request(SARAH, JAMES)).requestedAt, NOW);
  assert.equal((await listFriends(TABLE, SARAH, db)).waiting.length, 1);
});

// --- saying yes --------------------------------------------------------------

test("saying yes writes my own side and clears the request", async () => {
  await askFriend(TABLE, JAMES, "sarah", NOW, db);
  const accepted = await acceptFriend(TABLE, SARAH, JAMES, LATER, db);
  assert.deepEqual(accepted, {
    ok: true,
    friend: { userId: JAMES, handle: "james", displayName: "James", since: LATER },
  });

  // The asker's side is exactly as it was: accepting wrote nothing to it.
  assert.equal((await side(JAMES, SARAH)).since, NOW);
  assert.equal((await side(SARAH, JAMES)).since, LATER);
  assert.equal(await request(SARAH, JAMES), undefined);
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), true);
  assert.equal(await areFriends(TABLE, SARAH, JAMES, db), true);

  const mine = await listFriends(TABLE, JAMES, db);
  assert.deepEqual(mine.friends, [
    { userId: SARAH, handle: "sarah", displayName: "Sarah", since: LATER },
  ]);
  assert.deepEqual(mine.sent, []);
  const theirs = await listFriends(TABLE, SARAH, db);
  assert.deepEqual(ids(theirs.friends), [JAMES]);
  assert.deepEqual(theirs.waiting, []);
});

test("saying yes twice is one friendship, with the date it began", async () => {
  await befriend();
  const again = await acceptFriend(TABLE, SARAH, JAMES, MUCH_LATER, db);
  assert.equal(again.ok, true);
  assert.equal(again.friend.since, LATER);
  assert.equal((await side(JAMES, SARAH)).since, NOW);
  assert.equal((await side(SARAH, JAMES)).since, LATER);
});

test("there is nothing to say yes to unless that person asked", async () => {
  await askFriend(TABLE, JAMES, "sarah", NOW, db);

  // The asker cannot accept their own request, a third person cannot accept
  // it for anybody, and an id that is nobody's is the same answer.
  const attempts = [
    [JAMES, SARAH],
    [LUKE, JAMES],
    [LUKE, SARAH],
    [SARAH, LUKE],
    [SARAH, NOBODY],
    [SARAH, SARAH],
  ];
  for (const [me, them] of attempts) {
    const result = await acceptFriend(TABLE, me, them, LATER, db);
    assert.deepEqual(
      result,
      { ok: false, status: 404, detail: "no request from them to accept" },
      `${me} accepting ${them}`,
    );
  }

  // And none of it wrote a side for anybody, or disturbed the real request.
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false);
  assert.deepEqual(await everythingOf(JAMES), [SK.friend(SARAH)]);
  assert.deepEqual(await everythingOf(SARAH), [SK.friendRequest(JAMES)]);
  assert.deepEqual(await everythingOf(LUKE), []);
});

test("two people who each ask the other are friends at once", async () => {
  await askFriend(TABLE, JAMES, "sarah", NOW, db);
  const back = await askFriend(TABLE, SARAH, "james", LATER, db);
  assert.equal(back.person.state, "friends");
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), true);
  assert.deepEqual(await everythingOf(JAMES), [SK.friend(SARAH)]);
  assert.deepEqual(await everythingOf(SARAH), [SK.friend(JAMES)]);

  // Asking somebody who is a friend already says so and changes nothing.
  const again = await askFriend(TABLE, JAMES, "sarah", MUCH_LATER, db);
  assert.equal(again.person.state, "friends");
  assert.equal((await side(JAMES, SARAH)).since, NOW);
});

test("a yes to a request cancelled a moment ago makes nobody a friend", async () => {
  await askFriend(TABLE, JAMES, "sarah", NOW, db);
  await removeFriend(TABLE, JAMES, SARAH, LATER, db);

  assert.equal((await acceptFriend(TABLE, SARAH, JAMES, LATER, db)).status, 404);
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false);
  assert.deepEqual(await everythingOf(JAMES), []);
  assert.deepEqual(await everythingOf(SARAH), []);
});

// --- calls that cross ------------------------------------------------------------

test("a yes that crosses a cancel on the way makes nobody a friend", async () => {
  await askFriend(TABLE, JAMES, "sarah", NOW, db);
  // Sarah's yes has seen James's side. Before it writes hers, he cancels.
  const crossing = withSomethingBeforeWrite(1, () => removeFriend(TABLE, JAMES, SARAH, LATER, db));
  assert.equal((await acceptFriend(TABLE, SARAH, JAMES, LATER, crossing)).status, 404);

  // Her side was written and taken back: left standing, it would make them
  // friends the moment he next asked, on a yes to a request he had withdrawn.
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false);
  assert.deepEqual(await everythingOf(JAMES), []);
  assert.deepEqual(await everythingOf(SARAH), []);
});

test("a cancel that lands just after a yes still ends it for both", async () => {
  await askFriend(TABLE, JAMES, "sarah", NOW, db);
  // Sarah's side is written and she has seen his. He cancels before she tidies.
  const crossing = withSomethingBeforeWrite(2, () => removeFriend(TABLE, JAMES, SARAH, LATER, db));
  await acceptFriend(TABLE, SARAH, JAMES, LATER, crossing);

  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false);
  assert.deepEqual(await everythingOf(JAMES), []);
  assert.deepEqual(await everythingOf(SARAH), []);
});

test("asking back somebody who cancels on the way becomes a request of my own", async () => {
  await askFriend(TABLE, JAMES, "sarah", NOW, db);
  const crossing = withSomethingBeforeWrite(1, () => removeFriend(TABLE, JAMES, SARAH, LATER, db));
  const back = await askFriend(TABLE, SARAH, "james", LATER, crossing);
  assert.equal(back.person.state, "requested");

  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false);
  assert.equal(await side(JAMES, SARAH), undefined);
  assert.notEqual(await side(SARAH, JAMES), undefined);
  assert.deepEqual(ids((await listFriends(TABLE, JAMES, db)).waiting), [SARAH]);
});

test("asking again while the other person is saying yes does not undo the yes", async () => {
  await askFriend(TABLE, JAMES, "sarah", NOW, db);
  // James's phone sends the request again. It has looked for Sarah's side and
  // found none; before it writes the request, she accepts.
  const crossing = withSomethingBeforeWrite(2, () => acceptFriend(TABLE, SARAH, JAMES, LATER, db));
  await askFriend(TABLE, JAMES, "sarah", LATER, crossing);

  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), true);
  // The request that was written late is not shown to somebody already a friend.
  const hers = await listFriends(TABLE, SARAH, db);
  assert.deepEqual(ids(hers.friends), [JAMES]);
  assert.deepEqual(hers.waiting, []);
  assert.deepEqual(ids((await listFriends(TABLE, JAMES, db)).friends), [SARAH]);
});

test("two people asking each other in the same moment are both answered", async () => {
  // Each has written a side and neither has yet looked for the other's.
  const crossing = withSomethingBeforeWrite(2, async () => {
    assert.equal((await askFriend(TABLE, SARAH, "james", NOW, db)).person.state, "friends");
  });
  await askFriend(TABLE, JAMES, "sarah", NOW, crossing);
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), true);
  assert.deepEqual((await listFriends(TABLE, JAMES, db)).waiting, []);
  assert.deepEqual((await listFriends(TABLE, SARAH, db)).waiting, []);
});

// --- calls that stop halfway -------------------------------------------------------

test("asking that stops after my side is a request nobody was shown, and asking again sends it", async () => {
  await assert.rejects(askFriend(TABLE, JAMES, "sarah", NOW, dyingAfter(1)));
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false);
  assert.deepEqual(ids((await listFriends(TABLE, JAMES, db)).sent), [SARAH]);
  assert.deepEqual((await listFriends(TABLE, SARAH, db)).waiting, []);

  await askFriend(TABLE, JAMES, "sarah", LATER, db);
  assert.deepEqual(ids((await listFriends(TABLE, SARAH, db)).waiting), [JAMES]);
});

test("a yes that stops after my side is already a friendship, and tidies when sent again", async () => {
  await askFriend(TABLE, JAMES, "sarah", NOW, db);
  await assert.rejects(acceptFriend(TABLE, SARAH, JAMES, LATER, dyingAfter(1)));

  // Both have said yes, so they are friends. The request is left behind and
  // is not shown.
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), true);
  assert.notEqual(await request(SARAH, JAMES), undefined);
  assert.deepEqual((await listFriends(TABLE, SARAH, db)).waiting, []);

  assert.equal((await acceptFriend(TABLE, SARAH, JAMES, MUCH_LATER, db)).ok, true);
  assert.equal(await request(SARAH, JAMES), undefined);
});

test("a removal that stops anywhere has ended it, and the one removed cannot undo it", async () => {
  for (const survive of [1, 2, 3]) {
    // A table of its own for each, and the last one closed first: an engine
    // left listening keeps the test run from ever ending.
    db.destroy?.();
    close();
    ({ db, close } = await freshTable());
    await putProfile(TABLE, JAMES, { displayName: "James", handle: "james" }, NOW, db);
    await putProfile(TABLE, SARAH, { displayName: "Sarah", handle: "sarah" }, NOW, db);
    await befriend();

    // Sarah removes James, and the function stops after so many writes.
    await assert.rejects(removeFriend(TABLE, SARAH, JAMES, MUCH_LATER, dyingAfter(survive)));
    assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false, `after ${survive}`);
    assert.equal(await side(SARAH, JAMES), undefined, `after ${survive}`);

    // Everything James can send: asking again, and accepting a request she
    // never made. Neither makes them friends.
    const asked = await askFriend(TABLE, JAMES, "sarah", MUCH_LATER, db);
    assert.equal(asked.person.state, "requested", `after ${survive}`);
    assert.equal((await acceptFriend(TABLE, JAMES, SARAH, MUCH_LATER, db)).status, 404);
    assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false, `after ${survive}`);
    assert.equal(await side(SARAH, JAMES), undefined, `after ${survive}`);

    // And the same removal sent again leaves them not friends.
    await removeFriend(TABLE, SARAH, JAMES, MUCH_LATER, db);
    assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false, `after ${survive}`);
  }
});

test("a removal that fails before its first write has removed nothing", async () => {
  await befriend();
  await assert.rejects(removeFriend(TABLE, SARAH, JAMES, MUCH_LATER, dyingAfter(0)));
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), true);
});

// --- friends means both sides --------------------------------------------------

test("one side saying accepted is not a friendship", async () => {
  assert.equal(await areFriends(TABLE, JAMES, JAMES, db), false);
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false);

  await askFriend(TABLE, JAMES, "sarah", NOW, db);
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false);

  await acceptFriend(TABLE, SARAH, JAMES, LATER, db);
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), true);

  for (const [gone, kept] of [
    [JAMES, SARAH],
    [SARAH, JAMES],
  ]) {
    const held = await side(gone, kept);
    await drop(userPk(gone), SK.friend(kept));
    assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false);
    assert.equal(await areFriends(TABLE, SARAH, JAMES, db), false);
    await db.send(new PutCommand({ TableName: TABLE, Item: held }));
    assert.equal(await areFriends(TABLE, JAMES, SARAH, db), true);
  }
});

// --- removing, cancelling, ignoring --------------------------------------------

test("removing a friend ends it on both sides, and asking again starts from nothing", async () => {
  await befriend();
  await removeFriend(TABLE, SARAH, JAMES, MUCH_LATER, db);

  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false);
  assert.deepEqual(await everythingOf(JAMES), []);
  assert.deepEqual(await everythingOf(SARAH), []);

  // The person removed may ask again, and it is a request like any other:
  // nothing of the old friendship lets them back without a new yes.
  const again = await askFriend(TABLE, JAMES, "sarah", MUCH_LATER, db);
  assert.equal(again.person.state, "requested");
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false);
});

test("whoever removed can come back, and it takes only their asking", async () => {
  await befriend();
  // Sarah removed James and it stopped after her own side went. James never
  // left, so his side still stands, as a request she has not been shown.
  await drop(userPk(SARAH), SK.friend(JAMES));
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false);
  assert.deepEqual((await listFriends(TABLE, SARAH, db)).waiting, []);

  // Sent again, the removal finds no side of hers, so it reads as ignoring
  // him. They stay not friends, and his side stays where it is.
  await removeFriend(TABLE, SARAH, JAMES, MUCH_LATER, db);
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), false);
  assert.deepEqual(await everythingOf(SARAH), []);
  assert.deepEqual(await everythingOf(JAMES), [SK.friend(SARAH)]);

  // She is the one who left, and she may come back by asking.
  assert.equal((await askFriend(TABLE, SARAH, "james", MUCH_LATER, db)).person.state, "friends");
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), true);
});

test("cancelling my request takes it out of their list", async () => {
  await askFriend(TABLE, JAMES, "sarah", NOW, db);
  await removeFriend(TABLE, JAMES, SARAH, LATER, db);
  assert.deepEqual(await everythingOf(JAMES), []);
  assert.deepEqual(await everythingOf(SARAH), []);
  assert.deepEqual(await listFriends(TABLE, SARAH, db), { friends: [], sent: [], waiting: [] });
});

test("an ignored request looks the same to whoever sent it, for good", async () => {
  const first = await askFriend(TABLE, JAMES, "sarah", NOW, db);
  const before = await listFriends(TABLE, JAMES, db);

  await removeFriend(TABLE, SARAH, JAMES, LATER, db);

  // Sarah is no longer shown it.
  assert.deepEqual(await listFriends(TABLE, SARAH, db), { friends: [], sent: [], waiting: [] });
  // James sees exactly what he saw before: still sent, same date.
  assert.deepEqual(await listFriends(TABLE, JAMES, db), before);
  assert.equal((await side(JAMES, SARAH)).since, NOW);

  // Asking again is answered as the first time was, and does nothing.
  const again = await askFriend(TABLE, JAMES, "sarah", MUCH_LATER, db);
  assert.deepEqual(again, first);
  assert.deepEqual(await listFriends(TABLE, SARAH, db), { friends: [], sent: [], waiting: [] });
  assert.equal((await request(SARAH, JAMES)).ignoredAt, LATER);
  assert.equal((await request(SARAH, JAMES)).requestedAt, NOW);

  // Cancelling and asking afresh does not get round it either.
  await removeFriend(TABLE, JAMES, SARAH, MUCH_LATER, db);
  assert.equal((await request(SARAH, JAMES)).ignoredAt, LATER);
  const afresh = await askFriend(TABLE, JAMES, "sarah", MUCH_LATER, db);
  assert.deepEqual(afresh, first);
  assert.deepEqual((await listFriends(TABLE, SARAH, db)).waiting, []);

  // And ignoring it a second time keeps the first date.
  await removeFriend(TABLE, SARAH, JAMES, MUCH_LATER, db);
  assert.equal((await request(SARAH, JAMES)).ignoredAt, LATER);
});

test("somebody who ignored a request can still add that person themselves", async () => {
  await askFriend(TABLE, JAMES, "sarah", NOW, db);
  await removeFriend(TABLE, SARAH, JAMES, LATER, db);

  const back = await askFriend(TABLE, SARAH, "james", MUCH_LATER, db);
  assert.equal(back.person.state, "friends");
  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), true);
  // The mark went with the request, so it does not outlive the friendship.
  assert.deepEqual(await everythingOf(SARAH), [SK.friend(JAMES)]);
});

test("removing answers for anybody and touches nobody else", async () => {
  await befriend();
  for (const them of [JAMES, SARAH, NOBODY, LUKE]) {
    assert.equal(await removeFriend(TABLE, LUKE, them, MUCH_LATER, db), undefined);
  }
  await removeFriend(TABLE, JAMES, JAMES, MUCH_LATER, db);

  assert.equal(await areFriends(TABLE, JAMES, SARAH, db), true);
  assert.deepEqual(await everythingOf(LUKE), []);
  assert.deepEqual(await everythingOf(JAMES), [SK.friend(SARAH)]);
  assert.deepEqual(await everythingOf(SARAH), [SK.friend(JAMES)]);
});

// --- what is shown of whom ------------------------------------------------------

test("a request not yet accepted does not follow a person to a new handle or name", async () => {
  await askFriend(TABLE, JAMES, "sarah", NOW, db);
  await putProfile(TABLE, SARAH, { displayName: "Sarah B", handle: "sarah.b" }, LATER, db);
  await putProfile(TABLE, JAMES, { displayName: "Jim", handle: "jim" }, LATER, db);

  // Each still sees who the other was on the day of asking.
  assert.deepEqual((await listFriends(TABLE, JAMES, db)).sent, [
    { userId: SARAH, handle: "sarah", displayName: "Sarah", since: NOW },
  ]);
  assert.deepEqual((await listFriends(TABLE, SARAH, db)).waiting, [
    { userId: JAMES, handle: "james", displayName: "James", since: NOW },
  ]);

  // Asking again does not refresh it: the old handle is nobody's now.
  assert.equal((await askFriend(TABLE, JAMES, "sarah", LATER, db)).status, 404);

  // A friend is shown as they are today.
  await acceptFriend(TABLE, SARAH, JAMES, MUCH_LATER, db);
  assert.deepEqual((await listFriends(TABLE, JAMES, db)).friends, [
    { userId: SARAH, handle: "sarah.b", displayName: "Sarah B", since: MUCH_LATER },
  ]);
  assert.deepEqual((await listFriends(TABLE, SARAH, db)).friends, [
    { userId: JAMES, handle: "jim", displayName: "Jim", since: MUCH_LATER },
  ]);
});

test("somebody who has been removed does not follow the person who removed them", async () => {
  await befriend();
  assert.deepEqual(ids((await listFriends(TABLE, JAMES, db)).friends), [SARAH]);

  // Sarah removed James and only her own side went. Then she changed her
  // handle and her name.
  await drop(userPk(SARAH), SK.friend(JAMES));
  await putProfile(TABLE, SARAH, { displayName: "Sarah B", handle: "sarah.b" }, MUCH_LATER, db);

  // James's side is still there. It shows her as she was on the day he
  // asked, as a request, and her profile is not read for him.
  const his = await listFriends(TABLE, JAMES, db);
  assert.deepEqual(his.friends, []);
  assert.deepEqual(his.sent, [{ userId: SARAH, handle: "sarah", displayName: "Sarah", since: NOW }]);

  // The same from the other direction: a side written by accepting holds
  // who the asker was that day, and shows no more once he has gone.
  await putProfile(TABLE, LUKE, { displayName: "Luke" }, NOW, db);
  await askFriend(TABLE, LUKE, "james", NOW, db);
  await acceptFriend(TABLE, JAMES, LUKE, LATER, db);
  await drop(userPk(LUKE), SK.friend(JAMES));
  await putProfile(TABLE, LUKE, { displayName: "Lucas", handle: "lucas" }, MUCH_LATER, db);
  const shown = (await listFriends(TABLE, JAMES, db)).sent.find((view) => view.userId === LUKE);
  assert.deepEqual(shown, { userId: LUKE, handle: "luke", displayName: "Luke", since: LATER });
});

test("an id made to look like another key reaches nothing", async () => {
  await befriend();
  await askFriend(TABLE, LUKE, "james", NOW, db);
  const before = await everything();

  const odd = [
    "PROFILE",
    "#",
    `${SARAH}#`,
    `${SARAH}#PROFILE`,
    `x#FRIEND#${SARAH}`,
    `${LUKE}#x`,
    "REQ#" + LUKE,
    "../" + SARAH,
    "",
  ];
  for (const them of odd) {
    await removeFriend(TABLE, JAMES, them, MUCH_LATER, db);
    assert.equal((await acceptFriend(TABLE, JAMES, them, MUCH_LATER, db)).status, 404, them);
  }
  assert.deepEqual(await everything(), before);
});

test("the three lists are kept apart, and friends are in order of name", async () => {
  // James: friends with Sarah and Luke, has asked Zed, and Amy is waiting.
  const ZED = "01USERZED0000000000000000";
  const AMY = "01USERAMY0000000000000000";
  await putProfile(TABLE, ZED, { displayName: "Zed", handle: "zed" }, NOW, db);
  await putProfile(TABLE, AMY, { displayName: "Amy", handle: "amy" }, NOW, db);
  await befriend();
  await askFriend(TABLE, LUKE, "james", NOW, db);
  await acceptFriend(TABLE, JAMES, LUKE, LATER, db);
  await askFriend(TABLE, JAMES, "zed", LATER, db);
  await askFriend(TABLE, AMY, "james", LATER, db);

  const lists = await listFriends(TABLE, JAMES, db);
  assert.deepEqual(ids(lists.friends), [LUKE, SARAH]);
  assert.deepEqual(ids(lists.sent), [ZED]);
  assert.deepEqual(ids(lists.waiting), [AMY]);

  // The prefix for one kind of item does not also read the other.
  const sides = await db.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :p)",
      ExpressionAttributeValues: { ":pk": userPk(JAMES), ":p": SK_PREFIX.friend },
    }),
  );
  assert.deepEqual(
    sides.Items.map((item) => item.entityType),
    ["friend", "friend", "friend"],
  );
});

test("nothing about friends reaches a calendar's change feed", () => {
  assert.equal(isLoggable(userPk(JAMES), SK.friend(SARAH)), false);
  assert.equal(isLoggable(userPk(SARAH), SK.friendRequest(JAMES)), false);
});

// --- the routes -----------------------------------------------------------------

test("the routes ask, list, accept and remove, and say one thing to a stranger", async () => {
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

    const asked = await call("PUT /v1/me/friend-requests/{handle}", JAMES, { handle: "sarah" });
    assert.equal(asked.statusCode, 200);
    assert.deepEqual(read(asked).person, {
      userId: SARAH,
      handle: "sarah",
      displayName: "Sarah",
      state: "requested",
    });
    assert.equal(
      (await call("PUT /v1/me/friend-requests/{handle}", JAMES, { handle: "nobody.here" })).statusCode,
      404,
    );
    assert.equal(
      (await call("PUT /v1/me/friend-requests/{handle}", JAMES, { handle: "james" })).statusCode,
      409,
    );

    const waiting = read(await call("GET /v1/me/friends", SARAH));
    assert.deepEqual(ids(waiting.waiting), [JAMES]);
    assert.deepEqual(waiting.friends, []);

    // A yes with nothing behind it is a bare 404 that gives no reason,
    // whoever is named.
    for (const userId of [SARAH, LUKE, NOBODY]) {
      const refused = await call("PUT /v1/me/friends/{userId}", JAMES, { userId });
      assert.equal(refused.statusCode, 404);
      assert.deepEqual(read(refused), { error: "not_found" });
    }

    const accepted = await call("PUT /v1/me/friends/{userId}", SARAH, { userId: JAMES });
    assert.equal(accepted.statusCode, 200);
    assert.equal(read(accepted).friend.userId, JAMES);
    assert.deepEqual(ids(read(await call("GET /v1/me/friends", JAMES)).friends), [SARAH]);

    // Removing says the same of a friend, a stranger and nobody at all.
    const answers = [];
    for (const userId of [LUKE, NOBODY, SARAH]) {
      const removed = await call("DELETE /v1/me/friends/{userId}", JAMES, { userId });
      assert.equal(removed.statusCode, 200);
      answers.push(removed.body);
    }
    assert.equal(new Set(answers).size, 1);
    assert.deepEqual(read(await call("GET /v1/me/friends", SARAH)), {
      friends: [],
      sent: [],
      waiting: [],
    });

    // None of it without a token.
    for (const routeKey of [
      "PUT /v1/me/friend-requests/{handle}",
      "GET /v1/me/friends",
      "PUT /v1/me/friends/{userId}",
      "DELETE /v1/me/friends/{userId}",
    ]) {
      const anonymous = await route({
        version: "2.0",
        routeKey,
        pathParameters: { handle: "sarah", userId: SARAH },
        requestContext: {},
      });
      assert.equal(anonymous.statusCode, 401, routeKey);
    }
    assert.deepEqual(await everythingOf(SARAH), []);
  } finally {
    delete process.env.CALDER_TABLE;
  }
});
