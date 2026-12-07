// Search guesses what somebody meant from a few typed letters, and on the
// Calendars tab the ORDER of its guesses is the feature (decision 59). Both are
// easy to get subtly wrong and neither shows up until a real list is searched.

import { test } from "node:test";
import assert from "node:assert/strict";

import { searchCalendars, searchDate, searchEvents, spanHasDate } from "../dist/index.js";

const TODAY = "2026-12-07";

const events = [
  { id: "gig", title: "Gig at the Roundhouse", locationName: "Roundhouse, Camden" },
  { id: "dinner", title: "Dinner", locationName: "Café Lisboa" },
  { id: "quiz", title: "Pub quiz", locationName: null },
];
const eventIds = (query) => searchEvents(events, query, (e) => e).map((e) => e.id);

test("an event is found by its name or by its place", () => {
  assert.deepEqual(eventIds("quiz"), ["quiz"]);
  assert.deepEqual(eventIds("camden"), ["gig"]);
});

test("case and accents are not held against the person typing", () => {
  assert.deepEqual(eventIds("CAFE"), ["dinner"]);
  assert.deepEqual(eventIds("café"), ["dinner"]);
});

test("every word has to be there, in any order, across name and place", () => {
  assert.deepEqual(eventIds("roundhouse gig"), ["gig"]);
  assert.deepEqual(eventIds("dinner lisboa"), ["dinner"]);
  assert.deepEqual(eventIds("dinner camden"), []);
});

test("events come back in the order they were given", () => {
  assert.deepEqual(eventIds("i"), ["gig", "dinner", "quiz"]);
});

test("nothing typed finds nothing, rather than everything", () => {
  assert.deepEqual(eventIds("   "), []);
  assert.deepEqual(searchCalendars(calendars, "", TODAY, (c) => c), []);
});

// --- dates --------------------------------------------------------------------

test("a day, a month, or either with a year", () => {
  assert.deepEqual(searchDate("12 Oct", TODAY), { month: 10, day: 12 });
  assert.deepEqual(searchDate("12th october 2026", TODAY), { month: 10, day: 12, year: 2026 });
  assert.deepEqual(searchDate("Oct 12", TODAY), { month: 10, day: 12 });
  assert.deepEqual(searchDate("October", TODAY), { month: 10 });
  assert.deepEqual(searchDate("oct 2027", TODAY), { month: 10, year: 2027 });
  assert.deepEqual(searchDate("2026-10-12", TODAY), { month: 10, day: 12, year: 2026 });
});

test("today and tomorrow, across a year end", () => {
  assert.deepEqual(searchDate("today", TODAY), { year: 2026, month: 12, day: 7 });
  assert.deepEqual(searchDate("Tomorrow", "2026-12-31"), { year: 2027, month: 1, day: 1 });
});

test("a name with a month in it is a name", () => {
  assert.equal(searchDate("October half term", TODAY), null);
  assert.equal(searchDate("Lisbon", TODAY), null);
  // Two letters are not a month: "ma" is the start of a name far more often.
  assert.equal(searchDate("ma", TODAY), null);
});

test("a date that is on no calendar is not a date", () => {
  assert.equal(searchDate("31 June", TODAY), null);
  assert.equal(searchDate("2026-13-01", TODAY), null);
  assert.deepEqual(searchDate("29 Feb", TODAY), { month: 2, day: 29 });
});

test("a date with no year is that date in any year the calendar touches", () => {
  // The case the event form's parser would get wrong: typed in December, the
  // trip was in October just gone.
  assert.equal(spanHasDate("2026-10-08", "2026-10-12", { month: 10 }), true);
  assert.equal(spanHasDate("2026-10-08", "2026-10-12", { month: 10, day: 12 }), true);
  assert.equal(spanHasDate("2026-10-08", "2026-10-12", { month: 10, day: 13 }), false);
  assert.equal(spanHasDate("2026-10-08", "2026-10-12", { month: 11 }), false);
  assert.equal(spanHasDate("2026-12-28", "2027-01-03", { month: 1, day: 2 }), true);
  assert.equal(spanHasDate("2026-10-08", "2026-10-12", { month: 10, year: 2027 }), false);
});

// --- calendars ----------------------------------------------------------------

const calendars = [
  { id: "lisbon", name: "Lisbon, October", startDate: "2026-10-08", endDate: "2026-10-12", people: ["Priya Shah", "Sam Okafor"] },
  { id: "london", name: "London things", startDate: null, endDate: null, people: ["Sam Okafor", "October Jones"] },
  { id: "ski", name: "Ski trip", startDate: "2027-01-16", endDate: "2027-01-23", people: ["Priya Shah"] },
  { id: "hike", name: "Autumn hike", startDate: "2026-10-24", endDate: "2026-10-25", people: [] },
];
const found = (query) =>
  searchCalendars(calendars, query, TODAY, (c) => c).map((m) => `${m.row.id}:${m.by}`);

test("a calendar is found by its name", () => {
  assert.deepEqual(found("ski"), ["ski:name"]);
});

test("then by who is in it, and says who", () => {
  const matches = searchCalendars(calendars, "priya", TODAY, (c) => c);
  assert.deepEqual(matches.map((m) => m.row.id), ["lisbon", "ski"]);
  assert.deepEqual(matches.map((m) => m.by === "person" && m.person), ["Priya Shah", "Priya Shah"]);
});

test("then by when it is, which a calendar with no dates never is", () => {
  assert.deepEqual(found("january"), ["ski:date"]);
  assert.deepEqual(found("24 oct"), ["hike:date"]);
});

test("name before person before date, each calendar once", () => {
  // "October" is in one calendar's name, is somebody's name in another, and is
  // when two of them happen. Lisbon is all of a name and a date match and is
  // listed once, under the stronger.
  assert.deepEqual(found("october"), ["lisbon:name", "london:person", "hike:date"]);
});

test("one person has to match all of it", () => {
  assert.deepEqual(found("sam okafor"), ["lisbon:person", "london:person"]);
  // London has a Sam and a Jones, and they are different people.
  assert.deepEqual(found("sam jones"), []);
});
