import * as SQLite from "expo-sqlite";

import { SCHEMA, SCHEMA_VERSION } from "./schema";
import {
  CURRENT_USER_ID,
  FIXTURE_EPOCH,
  fixturesWanted,
  seedIfEmpty,
  setCurrentUserId,
} from "./seed";

let db: SQLite.SQLiteDatabase | null = null;

export function getDb(): SQLite.SQLiteDatabase {
  if (db) return db;
  // The file name is deliberately not the app name: an earlier uca.db and a
  // calder.db are simply orphaned rather than migrated, because they hold
  // nothing but fixtures, and a rename is not a reason to write migration code
  // for data nobody authored.
  db = SQLite.openDatabaseSync("calenddar.db");
  db.execSync(SCHEMA);
  addMissingColumns(db);
  resetIfSchemaChanged(db);
  resetIfFixturesStale(db);
  db.runSync(
    "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)",
    [String(SCHEMA_VERSION)],
  );
  // Who this phone belongs to, before anything is seeded in their name. Absent
  // until the first sign-in, when adoptServerIdentity writes it.
  const owner = db.getFirstSync<{ value: string }>(
    "SELECT value FROM meta WHERE key = 'user_id'",
  )?.value;
  if (owner !== undefined) setCurrentUserId(owner);
  seedIfEmpty(db);
  db.runSync(
    "INSERT OR REPLACE INTO meta (key, value) VALUES ('fixture_epoch', ?)",
    [FIXTURE_EPOCH],
  );
  return db;
}

/**
 * `CREATE TABLE IF NOT EXISTS` adds new tables but never new columns, so a
 * column added to an existing table needs this. It is a real (if tiny) migration
 * and runs before the reset check — which means adding a field costs nobody
 * their data, unlike bumping the schema version.
 */
function addMissingColumns(database: SQLite.SQLiteDatabase): void {
  const added: [table: string, column: string, decl: string][] = [
    ["calendars", "allow_member_events", "INTEGER NOT NULL DEFAULT 1"],
    ["calendars", "travel_mode", "TEXT NOT NULL DEFAULT 'plane'"],
    ["availability", "travel_mode", "TEXT"],
    ["availability", "travel_mode_out", "TEXT"],
    ["friends", "shares", "TEXT NOT NULL DEFAULT 'none'"],
    ["rsvps", "ticket_status", "TEXT"],
    ["calendars", "cover_image", "TEXT"],
    ["events", "image_key", "TEXT"],
    ["calendars", "is_private", "INTEGER NOT NULL DEFAULT 0"],
    ["events", "updated_by", "TEXT"],
    ["events", "updated_at", "TEXT"],
    ["events", "scheduling_mode", "TEXT NOT NULL DEFAULT 'fixed'"],
    ["events", "poll_mode", "TEXT"],
    ["device_links", "hash", "TEXT"],
    ["notifications", "notified_at", "TEXT"],
    // The version the SERVER last confirmed, as opposed to `version`, which
    // the phone bumps on every local edit. A queued PATCH carries this one, so
    // the server can tell a stale edit from a fresh one (§5.4) even when
    // several local edits have collapsed into a single queued write.
    ["events", "base_version", "INTEGER NOT NULL DEFAULT 0"],
    // Calendars only ever had the server's version, because settings edits
    // were local until now. Confirmed by sync; sent back on a settings PATCH.
    ["calendars", "version", "INTEGER NOT NULL DEFAULT 1"],
    // Tickets somebody holds beyond their own: who each is for, and how many
    // are spare. A JSON array, because it is read whole and never queried.
    ["rsvps", "tickets_for", "TEXT"],
    ["rsvps", "spare_tickets", "INTEGER NOT NULL DEFAULT 0"],
    // How many events somebody who asked to be friends has invited me to.
    ["friends", "invited_events", "INTEGER NOT NULL DEFAULT 0"],
    // And to how many calendars (decision 58).
    ["friends", "invited_calendars", "INTEGER NOT NULL DEFAULT 0"],
    // Whether saying yes to a calendar invite leaves me waiting for an owner.
    ["pending_invites", "requires_approval", "INTEGER NOT NULL DEFAULT 0"],
  ];

  for (const [table, column, decl] of added) {
    const columns = database.getAllSync<{ name: string }>(
      `PRAGMA table_info(${table})`,
    );
    if (columns.some((c) => c.name === column)) continue;
    database.execSync(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl};`);

    // Adding the column to a database that already has an inbox in it would
    // otherwise leave every historical notification looking brand new, and the
    // first launch after the update would fire the lot at once. They have all
    // been seen; mark them so.
    if (table === "notifications" && column === "notified_at") {
      database.runSync("UPDATE notifications SET notified_at = created_at");
    }
    // Rows that were already settled are at the version they show; rows still
    // waiting have never been confirmed and stay at zero, which the queue
    // treats as "send the create, not a patch".
    if (table === "events" && column === "base_version") {
      database.runSync("UPDATE events SET base_version = version WHERE sync_state = 'synced'");
    }
  }
}

/**
 * Prototype convenience, NOT a migration strategy.
 *
 * While the app runs on fixtures, a schema change means the seeded data is stale
 * — and a half-seeded database looks like a broken feature rather than an old
 * one. So the fixtures are dropped and rebuilt when the version moves.
 *
 * The moment real user data exists this must become proper migrations. It is
 * safe only because nothing here is authored by anyone.
 */
function resetIfSchemaChanged(database: SQLite.SQLiteDatabase): void {
  const stored = database.getFirstSync<{ value: string }>(
    "SELECT value FROM meta WHERE key = 'schema_version'",
  )?.value;

  if (stored === undefined || Number(stored) === SCHEMA_VERSION) return;
  clearFixtures(database);
}

/**
 * Fixture dates are relative to the moment they were seeded, so a database left
 * from last month shows a trip that has already happened and an agenda with
 * nothing coming up. `npm run reseed` moves FIXTURE_EPOCH, which brings the
 * whole set forward to today on the next reload.
 */
function resetIfFixturesStale(database: SQLite.SQLiteDatabase): void {
  const stored = database.getFirstSync<{ value: string }>(
    "SELECT value FROM meta WHERE key = 'fixture_epoch'",
  )?.value;

  if (stored === undefined || stored === FIXTURE_EPOCH) return;
  // Only installs that HAVE the examples get them refreshed. Deciding that
  // before clearing matters: the check looks for the Lisbon calendar, which
  // is about to be deleted, so it has to be recorded first or the reload
  // never happens and a tester wakes up to an empty app.
  if (!fixturesWanted(database)) return;
  database.runSync("INSERT OR REPLACE INTO meta (key, value) VALUES ('fixtures', '1')");
  clearFixtures(database);
}

function clearFixtures(database: SQLite.SQLiteDatabase): void {
  for (const table of [
    "availability",
    "rsvps",
    "slot_votes",
    "event_slots",
    "suggestions",
    "events",
    "members",
    "calendars",
    "notifications",
    "pending_invites",
    "friends",
    "sent_invites",
    "invite_links",
    "join_requests",
    "event_invites",
  ]) {
    database.execSync(`DELETE FROM ${table};`);
  }
  // Their directory row survives below, so the write that tells the account
  // their name and handle has to survive with it.
  database.execSync("DELETE FROM mutation_queue WHERE mutation_id != 'profile';");
  // Everyone except the person holding the phone: their directory row is who
  // they are, not an example.
  database.runSync("DELETE FROM directory WHERE user_id != ?", [CURRENT_USER_ID]);
  // Links to the phone's own calendar, but only the ones pointing INWARDS. An
  // 'in' link says "this device event is already in the app", which stops being
  // true the moment the events are dropped, and leaving it would hide a real
  // meeting from the import list forever. An 'out' link is kept on purpose: the
  // copy is still sitting on the phone, it is still ours, and the next export
  // run is the thing that tidies it up.
  database.runSync("DELETE FROM device_links WHERE direction = 'in'");
}

// --- a very small reactive layer ------------------------------------------
//
// Screens read synchronously from SQLite, so there is no async loading state to
// model. All that is needed is a nudge when something is written, so open
// screens re-query. This keeps optimistic writes (§5.6) instant without pulling
// in a state library the app does not otherwise need.

type Listener = () => void;
const listeners = new Set<Listener>();

export function subscribe(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function notifyChanged(): void {
  for (const fn of listeners) fn();
}
