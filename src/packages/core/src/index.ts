/**
 * @calder/core — shared domain model.
 *
 * Imported by the Lambda handlers, the Expo app and the web app. Deliberately
 * free of AWS SDK, UI and I/O: the value is that the rules below exist exactly
 * once, and that the key shapes are never concatenated by hand.
 *
 * See Architecture.md §4.2 (keys), §4.3 (attributes), §5 (sync), §7–§8 (rules).
 */

export * from "./ids.js";
export * from "./time.js";
export * from "./keys.js";
export * from "./entities.js";
export * from "./pictures.js";
export * from "./membership.js";
export * from "./rsvp.js";
export * from "./tickets.js";
export * from "./notifications.js";
export * from "./layout.js";
export * from "./presence.js";
export * from "./zones.js";
export * from "./parse.js";
export * from "./sync.js";
export * from "./gestures.js";
export * from "./scheduling.js";
export * from "./freebusy.js";
export * from "./lifecycle.js";
export * from "./monthgrid.js";
export * from "./devicesync.js";
export * from "./reminders.js";
export * from "./handles.js";
export * from "./search.js";
export * from "./activity.js";
