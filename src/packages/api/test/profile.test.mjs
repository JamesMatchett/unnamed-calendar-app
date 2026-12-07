import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { DeleteCommand, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";

import { SK, handlePk, userPk } from "@calder/core";
import { TABLE, freshTable } from "./table.mjs";

/**
 * The profile and the handle claim, against a real engine.
 *
 * Against the BUNDLE, like every other test here, because the bundle is what
 * Lambda runs. What is worth testing is not that a put puts: it is that two
 * people cannot hold one handle, that a retry of your own handle is not a
 * conflict, that moving to a new handle frees the old one, and that the two
 * partial states the two-write design admits are both recoverable.
 */

const { acceptFriend, askFriend, getProfile, listFriends, putProfile, route, useClient, UID_CLAIM } =
  await import("../dist/index.mjs");

const JAMES = "01USERJAMES00000000000000";
const LUKE = "01USERLUKE000000000000000";
const NOW = "2026-10-25T12:00:00.000Z";
const LATER = "2026-10-25T12:05:00.000Z";

let db;
let close;

beforeEach(async () => {
  ({ db, close } = await freshTable());
  // The router reads the table name from the environment and the client from
  // db.ts, so the route-level tests need both pointed here.
  useClient(db);
  process.env.CALDER_TABLE = TABLE;
});

afterEach(() => {
  useClient(undefined);
  delete process.env.CALDER_TABLE;
  db?.destroy?.();
  close?.();
});

const claimOf = async (handle) =>
  (await db.send(new GetCommand({ TableName: TABLE, Key: { PK: handlePk(handle), SK: SK.meta() } }))).Item;

const stored = async (userId) =>
  (await db.send(new GetCommand({ TableName: TABLE, Key: { PK: userPk(userId), SK: SK.profile() } }))).Item;

/** What the Pre Token Generation trigger leaves behind for a new sign-in. */
const triggerProfile = (userId, name) =>
  db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: userPk(userId),
        SK: SK.profile(),
        entityType: "user",
        ...(name === undefined ? {} : { name }),
        createdAt: NOW,
      },
    }),
  );

// --- reading ------------------------------------------------------------------

test("no profile is a 404, not an empty profile", async () => {
  const result = await getProfile(TABLE, JAMES, db);
  assert.equal(result.ok, false);
  assert.equal(result.status, 404);
});

test("the trigger's profile reads back with the provider's name and no handle", async () => {
  // Apple's name, when it sent one, is worth prefilling the field with. The
  // handle is null because nobody has chosen one, which is what tells the app
  // to ask.
  await triggerProfile(JAMES, "James");
  const result = await getProfile(TABLE, JAMES, db);
  assert.equal(result.ok, true);
  assert.deepEqual(result.profile, { userId: JAMES, displayName: "James", handle: null, createdAt: NOW, openInvites: false });
});

// --- writing ------------------------------------------------------------------

test("choosing a name and handle writes the profile and the claim", async () => {
  await triggerProfile(JAMES, "James Matchett");
  const result = await putProfile(TABLE, JAMES, { displayName: "James", handle: "james" }, NOW, db);
  assert.equal(result.ok, true);
  assert.deepEqual(result.profile, { userId: JAMES, displayName: "James", handle: "james", createdAt: NOW, openInvites: false });

  const item = await stored(JAMES);
  assert.equal(item.displayName, "James");
  assert.equal(item.handle, "james");
  assert.equal(item.name, "James Matchett", "the provider's name survives, for the record");
  assert.equal(item.entityType, "user");

  const held = await claimOf("james");
  assert.equal(held.userId, JAMES);
  assert.equal(held.entityType, "handle");

  const read = await getProfile(TABLE, JAMES, db);
  assert.equal(read.profile.displayName, "James", "the chosen name wins over the provider's");
});

test("a PUT with no profile behind it creates one", async () => {
  // The trigger writes the mapping before the profile, so a crash between the
  // two leaves a user with an id and nothing else. Their first PUT is the repair.
  const result = await putProfile(TABLE, JAMES, { displayName: "James", handle: "james" }, NOW, db);
  assert.equal(result.ok, true);
  const item = await stored(JAMES);
  assert.equal(item.userId, JAMES);
  assert.equal(item.createdAt, NOW);
});

test("the handle is normalised on the way in", async () => {
  // The same rule the field applies, so a client that skipped it still cannot
  // store a handle the link builder would spell differently.
  const result = await putProfile(TABLE, JAMES, { displayName: "James", handle: "&James..M" }, NOW, db);
  assert.equal(result.ok, true);
  assert.equal(result.profile.handle, "james.m");
  assert.notEqual(await claimOf("james.m"), undefined);
});

test("a handle that normalises to too little is a 400", async () => {
  for (const handle of ["", "...", "jo", "Я"]) {
    const result = await putProfile(TABLE, JAMES, { displayName: "James", handle }, NOW, db);
    assert.equal(result.ok, false, `accepted ${JSON.stringify(handle)}`);
    assert.equal(result.status, 400);
  }
  assert.equal(await stored(JAMES), undefined, "nothing was written");
});

test("a blank or oversized name is a 400", async () => {
  // Not `undefined`: a name left out is now "leave it alone", tested below.
  for (const displayName of ["", "   ", "x".repeat(41), null, 7]) {
    const result = await putProfile(TABLE, JAMES, { displayName, handle: "james" }, NOW, db);
    assert.equal(result.ok, false, `accepted ${JSON.stringify(displayName)}`);
    assert.equal(result.status, 400);
  }
  assert.equal(await claimOf("james"), undefined, "no claim without a valid profile to go with it");
});

// --- uniqueness ---------------------------------------------------------------

test("claiming a handle somebody else holds is a 409, and changes nothing", async () => {
  await putProfile(TABLE, JAMES, { displayName: "James", handle: "james" }, NOW, db);
  await triggerProfile(LUKE, "Luke");

  const result = await putProfile(TABLE, LUKE, { displayName: "Luke", handle: "james" }, LATER, db);
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.match(result.detail, /&james is taken/);

  assert.equal((await claimOf("james")).userId, JAMES, "the claim is still James's");
  const luke = await stored(LUKE);
  assert.equal(luke.handle, undefined, "Luke's profile did not take a handle he was refused");
  assert.equal(luke.displayName, undefined, "nor the name that came with it");
});

test("re-claiming your own handle is fine", async () => {
  // The app retries this forever by design, and a rename keeps the handle.
  await putProfile(TABLE, JAMES, { displayName: "James", handle: "james" }, NOW, db);
  const again = await putProfile(TABLE, JAMES, { displayName: "Jim", handle: "james" }, LATER, db);
  assert.equal(again.ok, true);
  assert.equal(again.profile.displayName, "Jim");
  assert.equal(again.profile.handle, "james");
  assert.equal((await claimOf("james")).userId, JAMES);
});

test("changing handle releases the old one", async () => {
  await putProfile(TABLE, JAMES, { displayName: "James", handle: "james" }, NOW, db);
  const moved = await putProfile(TABLE, JAMES, { displayName: "James", handle: "jim" }, LATER, db);
  assert.equal(moved.ok, true);
  assert.equal(moved.profile.handle, "jim");

  assert.equal(await claimOf("james"), undefined, "the old claim is gone");
  assert.equal((await claimOf("jim")).userId, JAMES);

  const luke = await putProfile(TABLE, LUKE, { displayName: "Luke", handle: "james" }, LATER, db);
  assert.equal(luke.ok, true, "somebody else can have it now");
});

test("two people claiming one handle at the same moment: exactly one wins", async () => {
  const [a, b] = await Promise.all([
    putProfile(TABLE, JAMES, { displayName: "James", handle: "sam" }, NOW, db),
    putProfile(TABLE, LUKE, { displayName: "Luke", handle: "sam" }, NOW, db),
  ]);
  const winners = [a, b].filter((r) => r.ok);
  assert.equal(winners.length, 1);
  const holder = (await claimOf("sam")).userId;
  const winner = a.ok ? JAMES : LUKE;
  assert.equal(holder, winner);
});

// --- the two partial states ---------------------------------------------------

test("a claim left behind by a crash does not lock its own holder out", async () => {
  // Claim written, profile not: exactly what a crash between the two writes
  // leaves. The retry the client is already making must finish the job.
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: { PK: handlePk("james"), SK: SK.meta(), entityType: "handle", handle: "james", userId: JAMES, claimedAt: NOW },
    }),
  );
  const result = await putProfile(TABLE, JAMES, { displayName: "James", handle: "james" }, LATER, db);
  assert.equal(result.ok, true);
  assert.equal((await stored(JAMES)).handle, "james");
});

test("a claim whose holder has moved on is stale, and can be taken", async () => {
  // Profile written, old claim not released. Simulated by deleting nothing and
  // rewriting the profile underneath the claim, which is the state a crash
  // after the UpdateCommand leaves.
  await putProfile(TABLE, JAMES, { displayName: "James", handle: "james" }, NOW, db);
  await putProfile(TABLE, JAMES, { displayName: "James", handle: "jim" }, LATER, db);
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: { PK: handlePk("james"), SK: SK.meta(), entityType: "handle", handle: "james", userId: JAMES, claimedAt: NOW },
    }),
  );
  assert.equal((await claimOf("james")).userId, JAMES, "the stale claim is in place");

  const luke = await putProfile(TABLE, LUKE, { displayName: "Luke", handle: "james" }, LATER, db);
  assert.equal(luke.ok, true, "a lock nobody is using is not a lock");
  assert.equal((await claimOf("james")).userId, LUKE);
  assert.equal((await stored(JAMES)).handle, "jim", "James is untouched");
});

test("a claim still in flight is not stale, however empty the profile behind it", async () => {
  // James's PUT has written its claim and not yet its profile. That is also
  // what an abandoned claim looks like, so only its age can tell them apart:
  // taking it over now would leave James and Luke both holding "james" once
  // James's profile write lands.
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: { PK: handlePk("james"), SK: SK.meta(), entityType: "handle", handle: "james", userId: JAMES, claimedAt: NOW },
    }),
  );
  const soon = "2026-10-25T12:00:05.000Z";
  const luke = await putProfile(TABLE, LUKE, { displayName: "Luke", handle: "james" }, soon, db);
  assert.equal(luke.ok, false);
  assert.equal(luke.status, 409);
  assert.equal((await claimOf("james")).userId, JAMES);

  const james = await putProfile(TABLE, JAMES, { displayName: "James", handle: "james" }, soon, db);
  assert.equal(james.ok, true, "and the PUT it belonged to still finishes");
  assert.equal((await stored(LUKE))?.handle, undefined);
});

test("a takeover loses to the holder's own retry arriving first", async () => {
  // Luke has read James's old, unbacked claim and judged it stale. Before
  // Luke's takeover lands, James's retry claims it afresh. The takeover is
  // conditioned on the claim Luke actually read, so it must now fail.
  const stale = { PK: handlePk("james"), SK: SK.meta(), entityType: "handle", handle: "james", userId: JAMES, claimedAt: NOW };
  await db.send(new PutCommand({ TableName: TABLE, Item: stale }));
  const racing = {
    send: async (command) => {
      const out = await db.send(command);
      // Straight after Luke reads the claim, James's retry rewrites it.
      // The read of the claim: the one command keyed on it that carries no item.
      if (command.input.Key?.PK === handlePk("james")) {
        await db.send(new PutCommand({ TableName: TABLE, Item: { ...stale, claimedAt: LATER } }));
      }
      return out;
    },
  };
  const luke = await putProfile(TABLE, LUKE, { displayName: "Luke", handle: "james" }, LATER, racing);
  assert.equal(luke.status, 409);
  assert.equal((await claimOf("james")).userId, JAMES);
});

test("a name on its own leaves the handle alone, and a handle on its own leaves the name", async () => {
  // The second phone still believes the handle is "james". If its name edit
  // carried that along, the rename to "jim" made on the first phone is undone.
  await putProfile(TABLE, JAMES, { displayName: "James", handle: "james" }, NOW, db);
  await putProfile(TABLE, JAMES, { handle: "jim" }, LATER, db);
  const renamed = await putProfile(TABLE, JAMES, { displayName: "Jim M" }, LATER, db);
  assert.equal(renamed.ok, true);
  assert.deepEqual(
    { displayName: renamed.profile.displayName, handle: renamed.profile.handle },
    { displayName: "Jim M", handle: "jim" },
  );
  assert.equal((await claimOf("jim")).userId, JAMES);
  assert.equal(await claimOf("james"), undefined);

  const neither = await putProfile(TABLE, JAMES, {}, LATER, db);
  assert.equal(neither.status, 400);
});

test("releasing the old handle does not unlock one that has since been repaired away", async () => {
  // James moves james -> jim but the release is lost; Luke takes the stale
  // "james"; James then moves jim -> jimmy. The release of "jim" is fine, but
  // nothing James does may delete Luke's claim on "james".
  await putProfile(TABLE, JAMES, { displayName: "James", handle: "james" }, NOW, db);
  await putProfile(TABLE, JAMES, { displayName: "James", handle: "jim" }, LATER, db);
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: { PK: handlePk("james"), SK: SK.meta(), entityType: "handle", handle: "james", userId: JAMES, claimedAt: NOW },
    }),
  );
  await putProfile(TABLE, LUKE, { displayName: "Luke", handle: "james" }, LATER, db);

  // James's own stale claim reappears under Luke's? No: a release is
  // conditional on the claim still being the releaser's.
  await db.send(new DeleteCommand({ TableName: TABLE, Key: { PK: handlePk("jim"), SK: SK.meta() } }));
  const result = await putProfile(TABLE, JAMES, { displayName: "James", handle: "jimmy" }, LATER, db);
  assert.equal(result.ok, true);
  assert.equal((await claimOf("james")).userId, LUKE);
});

// --- through the router -------------------------------------------------------

const request = (routeKey, body) => ({
  version: "2.0",
  routeKey,
  requestContext: {
    requestId: "test",
    http: { method: routeKey.split(" ")[0], path: routeKey.split(" ")[1] },
    authorizer: { jwt: { claims: { sub: "apple-000", [UID_CLAIM]: JAMES } } },
  },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

// --- who may invite me (decision 56) ----------------------------------------------

test("anyone-may-invite-me is off until turned on, and goes off again", async () => {
  await triggerProfile(JAMES, "James");
  assert.equal((await getProfile(TABLE, JAMES, db)).profile.openInvites, false);

  const on = await putProfile(TABLE, JAMES, { openInvites: true }, NOW, db);
  assert.equal(on.ok, true);
  assert.equal(on.profile.openInvites, true);
  assert.equal((await stored(JAMES)).openInvites, true);
  assert.equal((await getProfile(TABLE, JAMES, db)).profile.openInvites, true);
  // Nothing else on the profile moved, and no handle was claimed by it.
  assert.equal(on.profile.displayName, "James");
  assert.equal(on.profile.handle, null);

  const off = await putProfile(TABLE, JAMES, { openInvites: false }, LATER, db);
  assert.equal(off.profile.openInvites, false);
  assert.equal((await getProfile(TABLE, JAMES, db)).profile.openInvites, false);
});

test("it is taken only as true or false, and a wrong value changes nothing", async () => {
  await putProfile(TABLE, JAMES, { displayName: "James", handle: "james" }, NOW, db);
  for (const wrong of ["true", "false", 1, 0, null, {}, []]) {
    const result = await putProfile(TABLE, JAMES, { openInvites: wrong }, LATER, db);
    assert.equal(result.status, 400, `${JSON.stringify(wrong)} should be refused`);
  }
  // Refused whole: a good name sent with a bad setting is not half applied.
  const mixed = await putProfile(TABLE, JAMES, { displayName: "Jim", openInvites: "yes" }, LATER, db);
  assert.equal(mixed.status, 400);
  const now = (await getProfile(TABLE, JAMES, db)).profile;
  assert.equal(now.openInvites, false);
  assert.equal(now.displayName, "James");
  assert.equal("openInvites" in (await stored(JAMES)), false);
});

test("a rename or a new handle leaves it as it was, on or off", async () => {
  await putProfile(TABLE, JAMES, { displayName: "James", handle: "james", openInvites: true }, NOW, db);
  await putProfile(TABLE, JAMES, { displayName: "Jim" }, LATER, db);
  const moved = await putProfile(TABLE, JAMES, { handle: "jim" }, LATER, db);
  assert.equal(moved.profile.openInvites, true);
  assert.equal((await getProfile(TABLE, JAMES, db)).profile.openInvites, true);

  await putProfile(TABLE, JAMES, { openInvites: false }, LATER, db);
  const again = await putProfile(TABLE, JAMES, { displayName: "James" }, LATER, db);
  assert.equal(again.profile.openInvites, false);
});

test("a stored value that is not exactly true reads as off", async () => {
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: { PK: userPk(JAMES), SK: SK.profile(), entityType: "user", createdAt: NOW, openInvites: "true" },
    }),
  );
  assert.equal((await getProfile(TABLE, JAMES, db)).profile.openInvites, false);
});

test("nobody else is shown it: not by asking, not as a friend", async () => {
  await putProfile(TABLE, JAMES, { displayName: "James", handle: "james", openInvites: true }, NOW, db);
  await putProfile(TABLE, LUKE, { displayName: "Luke", handle: "luke" }, NOW, db);

  const asked = await askFriend(TABLE, LUKE, "james", NOW, db);
  assert.deepEqual(asked.person, { userId: JAMES, handle: "james", displayName: "James", state: "requested" });

  await acceptFriend(TABLE, JAMES, LUKE, LATER, db);
  const lists = await listFriends(TABLE, LUKE, db);
  assert.deepEqual(Object.keys(lists.friends[0]).sort(), ["displayName", "handle", "since", "userId"]);
  assert.equal(JSON.stringify(lists).includes("openInvites"), false);
  // And Luke's own profile says nothing of James's choice.
  assert.equal((await getProfile(TABLE, LUKE, db)).profile.openInvites, false);
});

const parse = (result) => JSON.parse(result.body);

test("GET /v1/me/profile is 404 until the trigger or a PUT has written one", async () => {
  const result = await route(request("GET /v1/me/profile"));
  assert.equal(result.statusCode, 404);
  assert.equal(parse(result).error, "not_found");
});

test("PUT then GET /v1/me/profile round-trips, and a conflict is a 409 the app can switch on", async () => {
  const put = await route(request("PUT /v1/me/profile", { displayName: "James", handle: "James" }));
  assert.equal(put.statusCode, 200);
  assert.equal(parse(put).profile.handle, "james");

  const get = await route(request("GET /v1/me/profile"));
  assert.equal(get.statusCode, 200);
  assert.deepEqual(parse(get).profile, { userId: JAMES, displayName: "James", handle: "james", createdAt: parse(get).profile.createdAt, openInvites: false });

  await putProfile(TABLE, LUKE, { displayName: "Luke", handle: "luke" }, NOW, db);
  const clash = await route(request("PUT /v1/me/profile", { displayName: "James", handle: "luke" }));
  assert.equal(clash.statusCode, 409);
  assert.equal(parse(clash).error, "conflict");
});

test("PUT /v1/me/profile takes the setting on its own, and it is the caller's alone", async () => {
  const put = await route(request("PUT /v1/me/profile", { openInvites: true }));
  assert.equal(put.statusCode, 200);
  assert.equal(parse(put).profile.openInvites, true);
  assert.equal(parse(await route(request("GET /v1/me/profile"))).profile.openInvites, true);

  const bad = await route(request("PUT /v1/me/profile", { openInvites: "true" }));
  assert.equal(bad.statusCode, 400);
  assert.equal(parse(await route(request("GET /v1/me/profile"))).profile.openInvites, true);
});

test("a token without a uid cannot read or write a profile", async () => {
  const bare = request("GET /v1/me/profile");
  bare.requestContext.authorizer.jwt.claims = { sub: "apple-000" };
  const result = await route(bare);
  assert.equal(result.statusCode, 401);
});
