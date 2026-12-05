/**
 * Holding more than your own ticket: cleaning what is sent, who counts as
 * sorted, and the sentence. `npm run build` first; this imports from dist/.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_EXTRA_TICKETS,
  cleanExtraTickets,
  describeHolding,
  effectiveTicket,
  tallyRsvps,
  ticketHolding,
  ticketsGiven,
} from "../dist/index.js";

const JAMES = "u-james";
const LUKE = "u-luke";
const PRIYA = "u-priya";
const SAM = "u-sam";
const GONE = "u-gone";

const MEMBERS = new Set([JAMES, LUKE, PRIYA, SAM]);
const isMember = (id) => MEMBERS.has(id);
const NAMES = { [JAMES]: "James", [LUKE]: "Luke", [PRIYA]: "Priya", [SAM]: "Sam" };
const nameOf = (id) => NAMES[id] ?? "Someone";

/** The sentence for what James is holding, as Sam reads it unless told otherwise. */
const says = (item, viewer = SAM) =>
  describeHolding(ticketHolding(JAMES, item, isMember), nameOf, viewer);

// --- cleaning --------------------------------------------------------------

test("nothing sent is nothing held", () => {
  assert.deepEqual(cleanExtraTickets({}, JAMES, isMember), { ticketsFor: [], spareTickets: 0 });
  assert.deepEqual(
    cleanExtraTickets({ ticketsFor: null, spareTickets: null }, JAMES, isMember),
    { ticketsFor: [], spareTickets: 0 },
  );
});

test("a ticket for a member and some spares are kept as sent", () => {
  assert.deepEqual(
    cleanExtraTickets({ ticketsFor: [LUKE, PRIYA], spareTickets: 2 }, JAMES, isMember),
    { ticketsFor: [LUKE, PRIYA], spareTickets: 2 },
  );
});

test("your own ticket is not an extra, and a name twice is one ticket", () => {
  assert.deepEqual(
    cleanExtraTickets({ ticketsFor: [JAMES, LUKE, LUKE], spareTickets: 0 }, JAMES, isMember),
    { ticketsFor: [LUKE], spareTickets: 0 },
  );
});

test("a ticket for somebody outside the calendar becomes a spare, so the count stays true", () => {
  assert.deepEqual(
    cleanExtraTickets({ ticketsFor: [LUKE, GONE], spareTickets: 1 }, JAMES, isMember),
    { ticketsFor: [LUKE], spareTickets: 2 },
  );
});

test("the wrong shape is refused, not guessed at", () => {
  assert.equal(cleanExtraTickets({ ticketsFor: "u-luke" }, JAMES, isMember), null);
  assert.equal(cleanExtraTickets({ ticketsFor: [LUKE, 7] }, JAMES, isMember), null);
  assert.equal(cleanExtraTickets({ spareTickets: -1 }, JAMES, isMember), null);
  assert.equal(cleanExtraTickets({ spareTickets: 1.5 }, JAMES, isMember), null);
  assert.equal(cleanExtraTickets({ spareTickets: "2" }, JAMES, isMember), null);
});

test("there is a ceiling on how many one person can claim to hold", () => {
  assert.notEqual(
    cleanExtraTickets({ ticketsFor: [LUKE], spareTickets: MAX_EXTRA_TICKETS - 1 }, JAMES, isMember),
    null,
  );
  assert.equal(
    cleanExtraTickets({ ticketsFor: [LUKE], spareTickets: MAX_EXTRA_TICKETS }, JAMES, isMember),
    null,
  );
});

// --- who counts as sorted --------------------------------------------------

test("a ticket somebody else is holding for you counts as yours", () => {
  const given = ticketsGiven([
    { userId: JAMES, item: { ticketStatus: "have", ticketsFor: [LUKE] } },
    { userId: LUKE, item: { ticketStatus: "looking" } },
    { userId: PRIYA, item: null },
  ]);
  assert.equal(effectiveTicket(LUKE, "looking", given), "have");
  assert.equal(effectiveTicket(PRIYA, null, given), null);
  assert.equal(effectiveTicket(SAM, "looking", given), "looking");
});

test("naming yourself does not make you sorted", () => {
  const given = ticketsGiven([{ userId: JAMES, item: { ticketsFor: [JAMES] } }]);
  assert.equal(effectiveTicket(JAMES, null, given), null);
});

test("the tally counts a given ticket, and stops counting that person as looking", () => {
  const tally = tallyRsvps(
    [
      { userId: JAMES, status: "going", item: { ticketStatus: "have", ticketsFor: [LUKE, PRIYA], spareTickets: 1 } },
      { userId: LUKE, status: "going", item: { ticketStatus: "looking" } },
      // Coming, has said nothing about a ticket, and has been given one.
      { userId: PRIYA, status: "maybe", item: {} },
      { userId: SAM, status: "going", item: { ticketStatus: "looking" } },
    ],
    4,
  );
  assert.deepEqual(tally.tickets, { have: 3, looking: 1, none: 0, unsaid: 0 });
});

test("tickets still count when the person holding them is not coming", () => {
  const tally = tallyRsvps(
    [
      { userId: JAMES, status: "not_going", item: { ticketsFor: [LUKE] } },
      { userId: LUKE, status: "going", item: { ticketStatus: "none" } },
    ],
    2,
  );
  assert.deepEqual(tally.tickets, { have: 1, looking: 0, none: 0, unsaid: 0 });
});

test("a ticket for somebody who is not coming is not counted as a ticket sorted", () => {
  const tally = tallyRsvps(
    [
      { userId: JAMES, status: "going", item: { ticketStatus: "have", ticketsFor: [LUKE] } },
      { userId: LUKE, status: "not_going", item: {} },
    ],
    2,
  );
  assert.deepEqual(tally.tickets, { have: 1, looking: 0, none: 0, unsaid: 0 });
});

test("answers with no id on them tally exactly as before", () => {
  const tally = tallyRsvps(
    [
      { status: "going", item: { ticketStatus: "have" } },
      { status: "going", item: { ticketStatus: "looking" } },
    ],
    2,
  );
  assert.deepEqual(tally.tickets, { have: 1, looking: 1, none: 0, unsaid: 0 });
});

// --- what one person is holding --------------------------------------------

test("a holding adds up: mine, named, spare", () => {
  assert.deepEqual(
    ticketHolding(JAMES, { ticketStatus: "have", ticketsFor: [LUKE], spareTickets: 1 }, isMember),
    { userId: JAMES, mine: true, ticketsFor: [LUKE], spareTickets: 1, total: 3 },
  );
});

test("a ticket for somebody who has left reads as a spare", () => {
  assert.deepEqual(
    ticketHolding(JAMES, { ticketStatus: "have", ticketsFor: [GONE, LUKE] }, isMember),
    { userId: JAMES, mine: true, ticketsFor: [LUKE], spareTickets: 1, total: 3 },
  );
});

test("no answer is holding nothing", () => {
  assert.equal(ticketHolding(JAMES, null, isMember).total, 0);
  assert.equal(says(null), null);
  assert.equal(says({ ticketStatus: "looking" }), null);
});

// --- the sentence ----------------------------------------------------------

test("one ticket, for themselves", () => {
  assert.equal(says({ ticketStatus: "have" }), "James has a ticket.");
});

test("a ticket and spares", () => {
  assert.equal(says({ ticketStatus: "have", spareTickets: 2 }), "James has a ticket and 2 spares.");
  assert.equal(says({ ticketStatus: "have", spareTickets: 1 }), "James has a ticket and a spare.");
});

test("a ticket and tickets for named people", () => {
  assert.equal(
    says({ ticketStatus: "have", ticketsFor: [LUKE, PRIYA] }),
    "James has a ticket, and tickets for Luke and Priya.",
  );
  assert.equal(
    says({ ticketStatus: "have", ticketsFor: [LUKE] }),
    "James has a ticket, and a ticket for Luke.",
  );
});

test("a mix of named and spare", () => {
  assert.equal(
    says({ ticketStatus: "have", ticketsFor: [LUKE], spareTickets: 1 }),
    "James has a ticket, a ticket for Luke, and a spare.",
  );
  assert.equal(
    says({ ticketStatus: "have", ticketsFor: [LUKE, PRIYA], spareTickets: 3 }),
    "James has a ticket, tickets for Luke and Priya, and 3 spares.",
  );
});

test("tickets held only for other people", () => {
  assert.equal(says({ ticketsFor: [LUKE] }), "James has a ticket for Luke.");
  assert.equal(says({ ticketsFor: [LUKE, PRIYA] }), "James has tickets for Luke and Priya.");
  assert.equal(
    says({ ticketStatus: "none", ticketsFor: [LUKE], spareTickets: 2 }),
    "James has a ticket for Luke, and 2 spares.",
  );
  assert.equal(
    says({ ticketsFor: [LUKE, PRIYA], spareTickets: 1 }),
    "James has tickets for Luke and Priya, and a spare.",
  );
});

test("only spares", () => {
  assert.equal(says({ spareTickets: 1 }), "James has a spare ticket.");
  assert.equal(says({ spareTickets: 2 }), "James has 2 spare tickets.");
});

test("three names read as a list", () => {
  assert.equal(
    describeHolding(
      ticketHolding(SAM, { ticketsFor: [JAMES, LUKE, PRIYA] }, isMember),
      nameOf,
    ),
    "Sam has tickets for James, Luke and Priya.",
  );
});

test("the person reading is 'you', holding or being held for", () => {
  assert.equal(
    says({ ticketStatus: "have", spareTickets: 2 }, JAMES),
    "You have a ticket and 2 spares.",
  );
  assert.equal(
    says({ ticketStatus: "have", ticketsFor: [LUKE] }, LUKE),
    "James has a ticket, and a ticket for you.",
  );
  assert.equal(
    says({ ticketsFor: [PRIYA, LUKE] }, LUKE),
    "James has tickets for you and Priya.",
  );
});
