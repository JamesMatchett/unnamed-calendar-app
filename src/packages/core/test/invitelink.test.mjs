import assert from "node:assert/strict";
import { test } from "node:test";

import { inviteTokenFrom, isInviteToken } from "../dist/ids.js";

const TOKEN = "6033c3352a6fe50a60ca4cc3bb69f574";

test("a token is thirty-two lower-case hex characters and nothing else", () => {
  assert.equal(isInviteToken(TOKEN), true);
  assert.equal(isInviteToken(TOKEN.toUpperCase()), false);
  assert.equal(isInviteToken(TOKEN.slice(1)), false);
  assert.equal(isInviteToken(`${TOKEN}0`), false);
  assert.equal(isInviteToken(`${TOKEN.slice(0, 31)}g`), false);
  assert.equal(isInviteToken(` ${TOKEN}`), false);
  for (const junk of [undefined, null, 12, {}, [TOKEN], ""]) {
    assert.equal(isInviteToken(junk), false);
  }
});

test("the token is found in a link, whichever site or scheme is in front", () => {
  assert.equal(inviteTokenFrom(`https://calandder.com/join/${TOKEN}`), TOKEN);
  assert.equal(inviteTokenFrom(`calandder://join/${TOKEN}`), TOKEN);
  assert.equal(inviteTokenFrom(`calandder.com/join/${TOKEN}`), TOKEN);
  assert.equal(inviteTokenFrom(`https://calandder.com/join/${TOKEN}?from=share`), TOKEN);
  assert.equal(inviteTokenFrom(`https://calandder.com/join/${TOKEN}/`), TOKEN);
});

test("the token is found in what people actually paste", () => {
  // The whole message, not the link in it.
  assert.equal(
    inviteTokenFrom(`Join "Lisbon" on Cal&der: https://calandder.com/join/${TOKEN}`),
    TOKEN,
  );
  // The full stop the sentence ended on, and the line break after it.
  assert.equal(inviteTokenFrom(`Here you go https://calandder.com/join/${TOKEN}.\n`), TOKEN);
  // The code on its own, with the space a copy picked up.
  assert.equal(inviteTokenFrom(`  ${TOKEN}\n`), TOKEN);
  // A keyboard that capitalised it.
  assert.equal(inviteTokenFrom(`Https://Calandder.com/Join/${TOKEN.toUpperCase()}`), TOKEN);
});

test("anything that is not a link to join gives nothing", () => {
  assert.equal(inviteTokenFrom(""), null);
  assert.equal(inviteTokenFrom("see you there"), null);
  assert.equal(inviteTokenFrom("https://calandder.com/join/"), null);
  // A friend link, which is a different screen's business.
  assert.equal(inviteTokenFrom("https://calandder.com/add/sam"), null);
  // Cut short in the copying, or run on into something longer: not a token,
  // and guessing at one would only be told "expired" by the server.
  assert.equal(inviteTokenFrom(`https://calandder.com/join/${TOKEN.slice(0, 30)}`), null);
  assert.equal(inviteTokenFrom(`https://calandder.com/join/${TOKEN}ab`), null);
  // A token inside a sentence, with no link round it, is not picked out.
  assert.equal(inviteTokenFrom(`the code is ${TOKEN} ok`), null);
});
