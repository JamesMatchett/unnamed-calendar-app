# Cal&der — Proposed AWS Architecture

Status: proposal / v0.2 · Last updated: 2026-09-02

v0.2 folds in the app-design session: IA and key flows (§3.5), the invite and
membership model (§7, §8), event lifecycle and approvals (§8), and the client sync
experience (§5.6). Decisions taken in that session are listed in §14.

Scope: a serverless AWS backend for the app described in [Brief.md](Brief.md), using the
vocabulary in [Taxonomy.md](Taxonomy.md). Optimised for **low idle cost**, **low latency on
mobile**, and **scaling to many users without re-platforming**.

---

## 1. Headline recommendations

| Question | Recommendation | Why |
|---|---|---|
| API layer | **API Gateway HTTP API + Lambda (arm64)** | ~1/3 the price of REST API, built-in JWT authoriser, zero idle cost. Your instinct was right. |
| Storage | **Single DynamoDB table, on-demand capacity** | Every access path in the Brief is "fetch this calendar's stuff" or "fetch this user's stuff" — key-value, not relational. Small items, huge counts, no idle cost. |
| Auth | **Cognito user pool**, Apple + Google federation only for v1 | Meets the SSO requirement; issues JWTs the HTTP API validates natively (no authoriser Lambda in the hot path). No passwords in v1 — see §3.2. |
| Festival browsing | **Static, versioned JSON bundles on S3 behind CloudFront** | A festival lineup is read-by-thousands, written-by-one. Serving it as a cached file costs ~nothing, is fast anywhere, and doubles as the offline copy. |
| Realtime / push | **DynamoDB Streams → Lambda → SNS/Pinpoint push**, AWS IoT Core MQTT for live in-app updates | Cheaper per connected client than API Gateway WebSockets, and push is what actually matters on mobile. |
| Native calendar sync | **Do it on the device** (EventKit / Android CalendarProvider), plus **read-only ICS feeds** from CloudFront | Avoids storing Google/Microsoft OAuth refresh tokens server-side — a large security and compliance saving. |
| Clients | **Expo / React Native** for mobile, **separate Next.js** for web, shared `packages/core` | The sync engine is the expensive code and is 100% shareable; the UI is not (§3.1). |
| IaC | **Terraform** (decision, Sept 2026) | Mature state management and a portable skill set. The type-sharing argument for CDK is weak here — see §3.6. |

The single most important architectural decision below is **§4: the data model**, because
DynamoDB rewards you for designing access patterns up front and punishes you for not.

---

## 2. System diagram

```
                    ┌──────────────────────────────┐
   iOS / Android    │  React Native (Expo)          │   Web
   ───────────────► │  + SQLite local mirror        │ ◄────── Next.js on
                    │  + native calendar bridge     │         S3 + CloudFront
                    └───────────┬──────────────────┘
                                │ HTTPS (JWT)
                    ┌───────────▼──────────────────┐
                    │  CloudFront                   │
                    │   /api/*   → API Gateway      │
                    │   /fest/*  → S3 (cached)      │
                    │   (pictures are private, §3.4)│
                    │   /ics/*   → Lambda@Edge/FURL │
                    └───────────┬──────────────────┘
                                │
              ┌─────────────────▼─────────────────┐
              │  API Gateway HTTP API             │
              │  JWT authoriser (Cognito)         │
              └─────────────────┬─────────────────┘
                                │
        ┌───────────────────────▼────────────────────────┐
        │  Lambda (arm64, Node 22, ESM, esbuild bundles) │
        │  calendars · events · rsvp · suggestions ·      │
        │  members · invites · sync · availability       │
        └───────────────────────┬────────────────────────┘
                                │
                    ┌───────────▼───────────┐
                    │  DynamoDB (single      │
                    │  table, on-demand)     │──── Streams ──┐
                    │  + PITR + TTL          │                │
                    └────────────────────────┘                │
                                                              ▼
                                              ┌───────────────────────────┐
                                              │ Lambda: fan-out           │
                                              │  → SNS/Pinpoint (push)    │
                                              │  → IoT Core (live update) │
                                              │  → change-log write       │
                                              └───────────────────────────┘

   Festival ingestion (fully asynchronous, off the user path)
   ─────────────────────────────────────────────────────────
   EventBridge Scheduler ──► Step Functions ──► Lambda fetchers
        (daily / hourly)          │              (Ticketmaster, Skiddle,
                                  │               Songkick, promoter feeds)
                                  ▼
                          S3 "raw" bucket  ──► Lambda normalise + dedupe
                                                     │
                                       ┌─────────────┴──────────────┐
                                       ▼                            ▼
                              DynamoDB (FEST# items)      S3 "bundles" bucket
                                                          fest/{id}/v{n}.json
                                                                │
                                                          CloudFront (public)
```

---

## 3. Component detail

### 3.1 Clients

- **Mobile: React Native + Expo.** One codebase for iOS and Android, and Expo's
  managed native modules cover the two hard bits — calendar access (`expo-calendar`),
  and camera for QR scanning (`expo-camera`).
- **Web: Next.js**, statically exported to S3 + CloudFront. Not server-rendered — there is
  no SEO-critical logged-in content, and static hosting costs pennies. Public festival
  pages are the exception; if you want those indexed, render them at build time from the
  same festival bundles.
- **Local mirror: SQLite on device** (`expo-sqlite`, or WatermelonDB if you want the sync
  engine written for you). This is what satisfies the "view offline when connection is
  spotty" requirement. The app reads from SQLite **always** — never directly from the
  network — and a background sync task reconciles. This makes the app feel instant even
  on good connections, which matters more than most people expect.

**Share the logic, not the UI.** A monorepo with three packages:

```
packages/core     pure TypeScript, no UI: API client, sync engine, mutation queue,
                  conflict rules, RRULE expansion, timezone handling, validation
apps/mobile       Expo / React Native  →  iOS + Android
apps/web          Next.js + React DOM  →  website
```

`packages/core` is where the expensive, correctness-critical code lives — everything in §5.
That is the code you cannot afford to write twice, and it is 100% shareable because it
touches no view layer. The UI layer is the part you *should* write twice, because a phone
and a desktop browser want genuinely different calendar interfaces (a month grid with hover
states and keyboard navigation is not a swipeable agenda list).

React Native Web can technically render the mobile UI in a browser, and Expo Router will
build it for you. It is a reasonable shortcut where the website is only a thin companion —
open a link, glance at a calendar.

**It is still not the right call here.** The strongest argument is the festival catalogue:
if automatic availability of large promoted events is the growth lever, those events must be
*findable*, which means server-rendered, indexable pages carrying structured data. RNW output
is semantically thin and awkward to make accessible — the opposite of what a page competing
for "Glastonbury 2027 lineup" needs.

That catalogue is now deferred past v1 (§6.4), which weakens the argument *for v1
specifically* — but not the decision. Choosing RNW now means rewriting the web app when the
catalogue arrives, and the shared-`core` split above already removes most of the duplication
the shortcut was meant to avoid. Decide once, not twice.

The native capabilities this app actually needs are all first-party Expo modules —
`expo-calendar` (EventKit / CalendarProvider), `expo-camera` (QR), `expo-sqlite`,
`expo-notifications`, `expo-background-task` — which is the specific reason to choose Expo
over bare React Native here. Caveat: `expo-calendar` is likely to be thinner than raw
EventKit around recurrence exceptions, so the two-way sync in build step 10 may need a custom
native module. Budget for that rather than discovering it.

Use **EAS Build and EAS Update**. Over-the-air updates matter disproportionately for an app
whose sync protocol you will iterate on after launch.

### 3.2 Auth

One Cognito **user pool** and **no identity pool** — identity pools exist to vend AWS
credentials to clients, and nothing here needs them: clients talk to API Gateway with a JWT,
and S3 uploads use presigned URLs minted by Lambda. No hosted-UI sign-up screens either,
though federation still needs a user pool **domain** for the OAuth redirect, so configure a
custom one (`auth.dev.calandder.com`, `auth.calandder.com`) — users see that hostname in the browser sheet, and the default
`*.amazoncognito.com` visibly costs conversion. **Apple and Google only for v1** — no email/password (§8.6), which means no
reset flow and no password support burden. Email/password and Microsoft are v2 candidates.
The trade being accepted: losing access to your Google account means losing your calendars,
with no recovery path.

Two things to get right at the very start, both effectively unfixable later:

- **Capture the display name on first authorisation.** Apple returns the user's name *only*
  on the very first authorisation and never again — with Hide My Email it is the only chance
  you get. Miss it and that person is `user_a8f3` permanently, recoverable only by having
  them delete and re-register. It is among the most commonly hit bugs in this space.
- **Apple's Hide My Email** issues a per-app relay address, which is why email-addressed
  invites cannot reliably match Apple users and why §7.2 exists.

- API Gateway HTTP API validates the Cognito **ID** token **natively** — no Lambda
  authoriser, so no cold start and no extra invocation on every request. **Amended
  5 September 2026 (decision 40): the ID token, not the access token.** Custom claims in an
  access token need Pre Token Generation version 2, which needs the Essentials feature plan;
  version 1 runs on Lite and can only write to the ID token. That is roughly $850/month at
  100k MAU for one claim, and it answers §13's first open question in the cheap direction.
  The objection to authorising with an ID token is that it describes a user rather than
  granting a permission, which matters when handing one to a third party; the pool and the
  API are the same trust domain and there is no third party. Revisit if Essentials becomes
  necessary for something else.
- Authorisation (is this user a member of this calendar?) happens **inside** each handler
  as a single `GetItem` on `PK=CAL#{id}, SK=MEMBER#{uid}` — ~0.5 RRU, sub-millisecond,
  about £0.10 per million checks. Do **not** try to encode memberships in the token;
  memberships change and stale tokens become a security bug.
- **The user id is a ULID you mint, not Cognito's `sub`** (decision, Sept 2026). Storing
  `sub` as the primary key is the conventional advice and it quietly contradicts keeping auth
  swappable: every `USER#{uid}`, membership and RSVP would be built on Cognito's identifier,
  so rebuilding the pool or moving IdP breaks all of it. Instead mint a ULID at first
  sign-in, keep an `IDENTITY#{sub}` → `userId` mapping item, and inject the ULID as a custom
  claim in the Pre Token Generation trigger. Handlers read it exactly as they would `sub`, so
  there is **no per-request cost** — the mapping is read once per token issuance, not per
  call. It also makes account linking free: two `sub`s pointing at one ULID is just two
  mapping items.
- Never key anything on the email address — people change them, and Apple relays them.
- **The chosen display name and `&handle` live on the `PROFILE` item, not the phone**
  (decision 44, 25 October 2026), read and written through `GET`/`PUT /v1/me/profile`, so a
  reinstall or a second phone finds them. Handle uniqueness is a `HANDLE#{handle}` claim item
  written with a conditional put (free, or already this user's), never an index on the
  profile: an index is eventually consistent, so two people claiming one handle in the same
  second would both read it as free. Two conditional writes rather than a transaction, for
  the reason identity minting gives: the engine the tests run on cannot execute
  `TransactWriteItems`, and both partial states are recoverable. The profile is the truth and
  the claim is the lock: a claim whose holder's profile no longer names that handle is stale
  and is taken over by the next claimant, but only once it is more than a minute old. A
  younger one may belong to a `PUT` that has claimed and not yet written its profile, and
  taking that over would leave two people holding one handle. A taken handle is a 409. The
  `PUT` changes only the fields it is sent: a phone that edits the name does not send the
  handle it last saw, or it would undo a rename made on another phone. A changed handle is
  released at once; there is no holding period yet (§7.3).

**Configuration that matters**

- **Cognito holds identity only; the profile lives in DynamoDB.** Avoid custom attributes
  entirely — they are capped, cannot be removed once created, and schema changes often force
  pool replacement. A thin pool is what makes the swap-the-IdP escape hatch real.
- **Account linking is the day-one footgun.** Signing in with Google and later with Apple on
  the same address creates *two separate users* by default, which the user experiences as
  "where did my calendars go?". Link in a **Pre Sign-Up** trigger via
  `AdminLinkProviderForUser`, on **verified** emails only. It cannot help when Apple issues a
  relay address — nothing can — but it covers the common case.
- **Three Lambda triggers, no more**: Pre Sign-Up (linking); Post Confirmation (capture the
  Apple display name — idempotent); Pre Token Generation (resolve the `sub` to a ULID,
  minting it on first sight, and inject it as the `uid` claim — memberships never go in the
  token). **Amended 5 September 2026 (decision 41): the ULID is minted in Pre Token
  Generation, not Post Confirmation.** Post Confirmation does not fire for an
  administratively created user, which is the only kind that exists before federation, so a
  mint-on-confirmation design could not be exercised at all until then and would ship
  unexercised. Minting where the claim is issued also survives a user arriving by a route
  nobody anticipated, which over a pool's lifetime is most of them.
- **Token lifetimes**: access and ID tokens at the default hour. The 30-day refresh token
  default is too short for an offline-first app — someone on a long trip should not routinely
  fall back to §5.6's read-only mode — so extend it substantially and **test refresh-token
  rotation against the offline path specifically**, since rotation plus a disconnected device
  is where this gets subtle.
- **App clients**: one per surface, both public with PKCE, no client secret in a mobile app
  ever, `ALLOW_USER_PASSWORD_AUTH` disabled outright since there are no passwords (dev's
  admin-made test accounts are the one exception, decision 64). Token
  revocation on sign-out enabled. MFA and threat protection are irrelevant or Plus-tier.
- **Deletion protection on**. Losing a user pool is unrecoverable: every `sub` disappears and
  every membership row in DynamoDB is orphaned with no way to reconnect people to their
  calendars. One pool per environment, never shared between dev and prod.

- **The authentication session is ephemeral**, so signing out means signing out. Cognito
  sets a session cookie on its hosted domain and nothing the app runs can reach it: `fetch`
  has its own cookie store, so revoking the refresh token and clearing the Keychain leaves
  that cookie alive, and the next sign-in is waved through without the provider being asked.
  A private session has no shared jar to leave it in. It also removes iOS's "wants to use
  amazoncognito.com to sign in" prompt, which was asking permission for exactly that
  sharing. The cost is single sign-on from Safari, which is near-zero while every provider
  is federated — Sign in with Apple authenticates against the system account through the
  native sheet — and would start to matter if an email-and-password provider were added.

- **Whether a provider exists is declared, not inferred** (decision 43). Federation is
  gated on `apple_enabled` / `google_enabled` in each environment's committed tfvars. The
  Services ID, Team ID and Key ID are read from SSM under `/calder/<env>/public/auth/`,
  which the CI plan role is allowed to read and which by that same fact may never hold a
  secret. Only the `.p8` is passed in, and only on the apply that creates the provider;
  `ignore_changes` on `provider_details["private_key"]` carries it afterwards, which is
  what lets CI apply without ever holding it.

  This replaced gating `count` on the credentials being present, which was quietly
  destructive: the variables defaulted to `""` and `terraform-apply.yml` passes
  `TF_VAR_commit` alone, so every merge to `main` deleted Sign in with Apple, dropped it
  from the app client, emptied `CALDER_PROVIDERS`, and left the app rendering a sign-in
  screen with no buttons. The general rule is worth stating on its own: **absence of a
  secret must never mean "delete this"**, because the set of places that legitimately lack
  a secret includes every automated one. `tools/check-terraform-vars.mjs` enforces it.

**Cost warning:** at scale Cognito is likely to be your *largest single line item*, not
compute. The Essentials tier is $0.015/MAU after 10,000 free; the Lite tier is
$0.0055/MAU but drops passwordless/passkey features. At 100k MAU that is roughly
$1,350/month on Essentials versus ~$500 on Lite. **Since v1 is SSO-only with no passkeys,
Lite looks sufficient** — but confirm how Apple and Google federation is billed before
relying on that number, since Cognito prices SAML/OIDC federation separately with only 50
free MAUs, and Sign in with Apple is an OIDC provider. Decide which tier you need early, and
keep the auth layer behind an interface so swapping to a self-hosted or third-party IdP
later is a contained change.

### 3.3 API

- **HTTP API (API Gateway v2)**, not REST API: $1.00 per million requests vs $3.50, and
  lower latency.
- **Lambda, arm64 (Graviton)**: ~20% cheaper per GB-second than x86 for identical code.
- **One function per route group**, not per route and not one monolith. Roughly:
  `calendars`, `events`, `rsvp`, `suggestions`, `members-invites`, `sync`, `festivals`.
  Seven functions keeps each bundle small (fast cold starts) without seven hundred
  deployment artifacts.
- Node 22, TypeScript, bundled with esbuild, `@aws-sdk/client-dynamodb` v3 with tree
  shaking. Target < 2 MB bundles → cold start ~200–300 ms. Use
  **Lambda SnapStart** or provisioned concurrency only if measurement says you need it;
  for a social app, you probably will not.
- Use **AWS Lambda Powertools** for structured logging, tracing and idempotency — the
  idempotency utility in particular is worth adopting on day one for the sync endpoints.

### 3.4 Media

**Calendar covers and event photos are built; profile pictures are not, and festival
images are a separate, public case.** Never proxy image bytes through Lambda.

A cover is private to the calendar's members, which the first draft of this section missed:
it drew every image as a public file behind CloudFront. A cover is a photograph of the
people on the trip. So:

- **One private bucket, no CloudFront, no public address.** Everything is blocked at the
  bucket, and nothing in it can be fetched without a link the API has signed.
- **Sending.** `POST /v1/calendars/{id}/cover` (owners only) answers with a presigned POST
  form for one key under `incoming/{calendarId}/`. The form's policy pins the content type
  and a size range, so S3 itself refuses a body that is too large or re-labelled. A form,
  not a presigned `PUT`, because a `PUT` cannot carry a size range.
- **Setting.** The cover is set by the ordinary calendar edit, to a reference
  `pic:{calendarId}/{pictureId}.{ext}`. The API copies the upload from `incoming/` to
  `cal/{calendarId}/`, reads the copy's first bytes and requires them to be the type the
  reference claims (`sniffPictureType` in core); a copy that fails is deleted. Two folders
  because a signed form can be used again until it lapses: it can only write to
  `incoming/`, so a picture cannot be swapped after it was checked. It also means an old
  reference cannot be set again, since its upload is gone. S3 empties `incoming/` after a
  day. The check reads the header and does not decode the whole file. The reference's
  calendar must be the calendar being edited. A web address is refused as a cover: it
  would have every member's phone call a server one owner chose.
- **Reading.** `GET /v1/calendars/{id}/cover` signs a five-minute link for an active member,
  and only for the picture the calendar shows now. Nobody names a picture when asking, so a
  replaced picture, or one uploaded and never set, has no route to it. The phone keeps the
  file in its cache folder under the reference's name and fetches it once.
- **An event's photo** (decision 47) is a cover one level down, and uses everything above
  as it is: the same bucket and folders, the same reference, the same check when it is set.
  Three things differ. *Who may send one:* whoever may edit the event directly, the person
  who added it or an owner (`canEditEventDirectly`), so
  `POST /v1/calendars/{id}/events/{eventId}/photo` signs the form under the rule the edit
  itself applies, and the event must already exist. *Where it lives:* `imageKey` on the
  event item, set by the ordinary event edit, holding a reference or a bundled picture's
  key and nothing else. The reference names the calendar, not the event, so one picture
  cannot be told from another in the bucket and does not need to be: an upload can be
  taken in once, which keeps each picture to the one thing that shows it. *Reading:*
  `GET /v1/calendars/{id}/events/{eventId}/photo` signs the link for an active member of
  the calendar, for the picture that event shows now. A member who may not edit the event
  may still see its photo. The old picture is removed when a photo is replaced or removed
  and when the event is deleted. On the phone a picked photo shows at once from its file,
  goes up during the sync after the event's create has landed, and the path is then
  swapped for the reference by an edit like any other.
- **Limits** live in core (`pictures.ts`): JPEG, PNG or WebP, 5 MB. The phone shrinks a
  picked picture to 1600 px on its long side and saves it as a JPEG at 0.8 before sending,
  so what it sends is a few hundred kilobytes and never a HEIC. There is no resizing Lambda
  and no `sharp`: one size is enough until a screen needs a thumbnail.
- **What it does not do.** A picture a member has fetched cannot be taken back, and a link
  already signed works until it lapses. Pictures of a deleted calendar stay in the bucket
  (the calendar is restorable for 30 days, §8.5, and nothing removes them after).

Shared photo albums (a Google Photos or iCloud shared album attached to a calendar, with a
notification when photos are added) are an idea for later and are not designed. They would
be links to somebody else's storage, not uploads here, so nothing above stands in their way.

Festival images, when the catalogue exists, are public and belong with the bundles behind
CloudFront (§6.2), not in this bucket.

### 3.5 App design: information architecture and key flows

The backend exists to make these flows fast. Recorded here because several of the schema
decisions in §4.3 and §8 only make sense against them.

**Navigation — three tabs, profile behind the avatar**

| Tab | Contents |
|---|---|
| **Agenda** | Everything I am doing across every calendar, chronological (access pattern 13) |
| **Calendars** | My shared spaces (pattern 1), split into bounded and continuous |
| **Discover** | The festival catalogue — **hidden until §6 ships**, not shown empty |

Home is **user-selectable and defaults to Agenda** (`homeTab`, §4.3). Agenda is the
daily-utility screen that earns reopens, but it is empty for a new user, so it falls through
to Calendars when there are no upcoming events. Ship as a two-tab shell; the third appears in
an update, because a visible dead tab makes the app feel unfinished exactly when it can least
afford to.

**Search: one icon, in place (decision 59)**

Each tab has a search icon in its bar, between sync and Activity. Pressing it does not go
anywhere. A field opens at the top of the tab, the tab underneath is left exactly as it was
until something is typed, and what is found then takes the place of the list. Cancel, or the
icon again, puts the list back where it was.

What it looks through depends on the tab:

- **Agenda** finds events, by what they are called or where they are. Every word typed has
  to be somewhere in the name or the place. Past events are found too, listed after the
  ones still to come.
- **Calendars** finds calendars, trying the ways somebody remembers one in order: its
  name, then somebody in it, then when it is ("October", "12 Oct", "2027-06-01"; a date
  with no year means that date in any year). Each calendar is listed once, under the
  strongest reason. Events that match come last, under their own heading, for the search
  that was really about one of those. A calendar with no dates is never found by date.

All of it runs over the phone's own copy, which already holds every calendar the person is
in, so there is nothing the server could find that this cannot, and it works with no
signal. The matching is in `@calder/core` so that it is tested and so the website can use
the same rules.

**Inside a calendar: calendar → day → event**

The calendar screen shows name, description, date range, a day selector, the member list and
upcoming events by date. A day shows everything planned. An event shows name, time, location,
who is going, whether tickets are needed and where to get them.

- The day selector is a horizontal pill strip for **bounded** calendars (a trip's ten days
  all fit) and sticky day headers with jump-to-date for **continuous** ones. Same component,
  keyed off `mode`.
- Availability shows as a count on each day pill — it turns `collectAvailability` from a form
  people fill in into something visible, which is what makes them bother.
- **No month grid on mobile.** Low information density on a phone, disproportionate effort,
  and universally regretted. Agenda list on mobile, day columns for a bounded trip, month
  grid only on web where it earns its space.
- Pending suggestions surface as a badge on the affected event, not an approvals inbox — a
  separate queue makes a social app feel like an issue tracker.

**The group overlap grid is deferred with §6.** The day view already carries most of its
value: avatars on each event row *are* the overlap view at day granularity, which is the
granularity a holiday needs. A dedicated stage/time grid only earns its keep when things run
concurrently, which is a festival-shaped problem. What v1 keeps cheaply: a going-count and
overlapping avatars on each row, and a clash indicator when two events you are Going to
overlap in time.

**First run.** The app is worthless with one user in it, so every decision in the first five
minutes is measured against *does this get a second person in?*

1. A joiner arriving from a link sees the **preview before signing in** — `GET
   /invites/{token}/preview`, the one unauthenticated route in the system, returning counts
   and a date range only. Never member names or event titles: an invite link is a bearer
   token and gets forwarded. That page is `noindex`, always — an indexed invite page is a
   private calendar leaking into search results.
2. Creating a calendar is three fields — name, mode with dates, availability toggle.
3. **Then the first event, then the invite** (decision). Event-first means the joiner lands
   on something real, and the preview can honestly say "6 events" rather than "0".
4. Permissions are requested when earned, never at onboarding: notifications right after
   someone joins your calendar or you create your first event; calendar access the first time
   someone taps "add this to my phone".

**Creating an event is a speed problem, not a form problem.** Every field added reduces the
number of events created, and an empty shared calendar is a dead one. Minimum viable event is
**title plus when**. Three levers, in order of impact:

- **Natural-language entry** — "Drinks at The Crown Thursday 8pm" parsed into editable chips.
  Runs on-device with a date parser, so it works offline, which §5.6 requires.
- **Paste a link** — a ticket confirmation or a DICE/Skiddle URL, fetched and parsed into a
  prefilled event. Note this is an **SSRF surface**: fetching user-supplied URLs from a Lambda
  needs egress restrictions and private-IP-range blocking, not a naive fetch.
- **Duplicate detection** — two people will add the same gig, and it is the most common
  annoyance in shared calendars. Similar title plus overlapping time triggers "Sam already
  added something like this". Runs against local SQLite: free, and works offline.
- **Open an `.ics` file** — register the app as a handler for `text/calendar` so it appears
  in the share sheet when someone taps a calendar attachment in Mail or a browser. Choose a
  calendar, land on the same pre-filled form.

**One draft, several sources.** Manual entry, natural language, a pasted link, an opened
`.ics`, and eventually native calendar import all end in the *same* pre-populated event form.
Building that form as one screen with several entry points — rather than a bespoke flow per
source — is what keeps the fifth source cheap. `.ics` in particular is close to free once it
exists: the mapping is direct (`SUMMARY`→title, `DTSTART`/`DTEND`→the time triple,
`LOCATION`, `URL`→ticket link, `RRULE`→recurrence), and it is a manual, one-file version of
the import in §7.4.

Registering the handler is app-config work rather than native code: `CFBundleDocumentTypes`
plus `LSSupportsOpeningDocumentsInPlace` on iOS, an intent filter for `text/calendar` on
Android. Parse defensively — a real `.ics` may carry several `VEVENT`s and a `VTIMEZONE`, and
files in the wild are frequently malformed.

Events default to the **calendar's** timezone, not the phone's (`defaultTz`) — a holiday in
Spain should not silently schedule in UK time.

**Recurrence** is offered in the create dialog, prominently in continuous calendars and
tucked away in bounded ones. Editing a recurring event always prompts for scope — *this
event / this and all following / all events*.

RSVPs on a recurring event have their own scope, handled differently so the one-tap path
survives: **a tap answers that occurrence**, and *apply to all upcoming* appears afterwards
as a secondary chip rather than as a prompt in the way. §5.5 has the mechanics and the schema
consequences.

**RSVP is the highest-frequency action in the app** by an order of magnitude, so it must be
one tap from the Agenda row, never requiring the event to be opened.

- **No response is not "not going".** Absence of the item is the state — nothing to store —
  but display it: "3 going, 2 maybe, 4 haven't replied".
- That distinction enables the organiser's **nudge**, pushing only to non-responders.
  Rate-limit to one per event per day or it becomes a spam vector inside your own app.
- When `ticketsRequired` is set, a second-line prompt captures `hasTicket` — chasing tickets
  is a genuine trip-planning pain and the answer is already stored for free.

**Empty states are load-bearing**, because the app has three of them and all three occur
before the user has any reason to trust it: no calendars, a calendar with no events, and no
upcoming events. Each should be an action rather than a message. Showing the member list
prominently helps disproportionately — a calendar with two faces and no events reads as a
beginning, whereas "No events yet" reads as broken.

### 3.6 Infrastructure as code

**Terraform** (decision, Sept 2026), not CDK.

The main argument previously made for CDK — sharing TypeScript types between infrastructure
and application code — turns out to be weak for this stack specifically. **DynamoDB is
schemaless apart from its key attributes**, so the table declaration names only `PK`, `SK`,
`GSI1PK` and `GSI1SK`. Item shapes never appear in infrastructure at all; they live in
`packages/core` and are shared by the handlers and the client regardless of what provisions
the table. There is almost nothing to duplicate. (The argument would be much stronger against
a relational schema, where the tables really are declared twice.)

**Setup for this project**

- **Remote state in S3 with native S3 locking** (`use_lockfile = true`) — the separate
  DynamoDB lock table is no longer needed on current Terraform versions. One state bucket per
  environment, versioned, with public access blocked.
- **A directory per environment** wrapping a shared module, not Terraform *workspaces*. The
  three environments live in different AWS accounts, and workspaces-as-environments is a
  well-known trap once accounts, not just variable values, differ.
- `deletion_protection_enabled = true` **and** `lifecycle { prevent_destroy = true }` on the
  table. The second is the Terraform equivalent of CDK's retain policy, and the table is the
  one resource in this system whose loss is unrecoverable.
- **OpenTofu** is a drop-in alternative if the BUSL licence matters to you; nothing in this
  design depends on the choice.

**The one real friction point: Lambda code deployment.** Terraform is good at infrastructure
and poor at shipping application code — letting it own Lambda bundles couples every code
deploy to a state apply, which is slow and makes rollbacks awkward. The end state is to split
them: Terraform creates the functions and their configuration with
`lifecycle { ignore_changes = [source_code_hash, s3_key] }`, and CI ships new code with
`aws lambda update-function-code` against a versioned S3 artifact. Infrastructure changes
weekly; application code changes hourly, and they should not share a lock.

**Amended 5 September 2026 (decision 37): Terraform owns the bundle for now.** The reasoning
above rests on a deploy cadence that does not exist yet. Today there is one function, the
infrastructure is what is moving, and the split costs more than it saves: with
`ignore_changes` on the code, `terraform apply` ships an empty function, so nothing can be
proved end to end until a second pipeline also runs — which is exactly what the first slice
needs to do. So `modules/api` zips the esbuild output with `archive_file` and lets
`source_code_hash` drive redeploys. Both Terraform workflows build the bundle before plan and
apply, and both now trigger on `src/packages/api/**` and `src/packages/core/**` as well as on
`src/terraform/**`, because a handler change genuinely is an infrastructure change under this
arrangement.

Two things this costs, both accepted knowingly, and either of which is reason enough to
switch to the split above:

- A change to `packages/core` made for the mobile app triggers a plan and an apply, because
  core is bundled into the same file.
- A rollback is a state apply rather than a call to `update-function-code`.

---

## 4. Storage: why DynamoDB, and how to model it

### 4.1 The decision

Your items are small (an Event is a few hundred bytes; an RSVP is ~100), numerous, and
almost always fetched by a known key — "everything in calendar X", "everything for user
Y". That is the exact shape DynamoDB is built for, and the exact shape a relational
database charges you for by making you keep a server running.

On-demand DynamoDB costs **$0.625 per million writes** and **$0.125 per million reads**
(eventually-consistent reads are half an RRU, so effectively $0.0625/M), plus $0.25/GB-month
of storage — and **$0 when nobody is using the app**. Aurora Serverless v2 has a floor even
at minimum capacity, plus RDS Proxy if you want Lambda to talk to it without exhausting
connections. For a consumer app with spiky, timezone-clustered traffic, that floor is the
whole argument.

The cost of the decision is that **you must know your access patterns before you create the
table**. They are listed in §4.4. If a pattern is missing there, it is much cheaper to add
it now than after launch.

### 4.2 Single-table design

One table, `uca-main`, on-demand, PITR on, Streams on (`NEW_AND_OLD_IMAGES`), one GSI.

| Entity | PK | SK | GSI1PK | GSI1SK |
|---|---|---|---|---|
| User profile | `USER#{uid}` | `PROFILE` | — | — |
| Calendar | `CAL#{cid}` | `META` | — | — |
| Membership | `CAL#{cid}` | `MEMBER#{uid}` | `USER#{uid}` | `CAL#{cid}` |
| Event | `CAL#{cid}` | `EVENT#{eid}` | `CAL#{cid}` | `T#{startUtc}#{eid}` *or* `SERIES#{eid}` |
| RSVP | `CAL#{cid}` | `RSVP#{eid}#{occ}#{uid}` | `USER#{uid}` | `RSVP#{startUtc}#{cid}` |
| Change suggestion | `CAL#{cid}` | `SUGG#{eid}#{sid}` | — | — |
| Availability (arrive/depart) | `CAL#{cid}` | `AVAIL#{uid}` | — | — |
| Change-log entry | `CAL#{cid}` | `CHG#{seq:012d}` | — | — |
| Invite link | `INVITE#{sha256(token)}` | `META` | — | — |
| IdP identity mapping | `IDENTITY#{sub}` | `META` | — | — |
| Handle claim | `HANDLE#{handle}` | `META` | — | — |
| Notification | `USER#{uid}` | `NOTIF#{ts}#{nid}` | — | — |
| Pending invite (known user; `askedBack` on an owner's ask back, §7.3) | `USER#{uid}` | `PENDINV#{cid}#{askerUid}` (before decision 57: `PENDINV#{cid}`, still read) | — | — |
| Pending invite (not yet signed up) | `PENDING#{sha256(email)}` | `INV#{cid}` | — | — |
| Join request | `CAL#{cid}` | `JOINREQ#{uid}` | `USER#{uid}` | `JOINREQ#{cid}` |
| Friend, one side (§7.3) | `USER#{uid}` | `FRIEND#{otherUid}` | — | — |
| Friend request waiting | `USER#{uid}` | `FRIENDREQ#{fromUid}` | — | — |
| Invites to non-friends this hour (§7.3) | `USER#{uid}` | `LIMIT#INVITES` | — | — |
| What I have asked a non-friend to (§7.3) | `USER#{uid}` | `ASKED#{otherUid}` | — | — |
| Festival | `FEST#{fid}` | `META` | — | — |
| Festival session | `FEST#{fid}` | `SESS#{sid}` | — | — |

Notes on the shape:

- The **Calendar `META` item** carries the mode (`bounded` with start/end dates for a
  holiday or festival, or `continuous` for an open city calendar), the optional
  `collectAvailability` toggle from the Brief, `sourceFestId` where applicable, and the
  ICS feed token. One item, cheap to read, read on every calendar open anyway.
- **No LSIs.** Using an LSI caps an item collection at 10 GB; without them a single
  calendar's partition can grow indefinitely. Not worth the constraint.
- **Leaving drops the GSI1 attributes, keeps the item.** The membership vanishes from the
  "my calendars" query automatically — a sparse GSI, no filtering, no extra cost — while
  remaining in the calendar's partition for name resolution. Rejoining restores them.
- **`GSI1` is doing two jobs**: "which calendars am I in?" (`GSI1PK=USER#{uid}`) and
  "events in calendar X between two dates" (`GSI1PK=CAL#{cid}`, range on `T#...`).
  Project only the attributes you need onto it — `KEYS_ONLY` or a tight `INCLUDE` — because
  **every GSI write is billed as an extra write**, and a fat GSI is the classic way a
  DynamoDB bill doubles quietly.
- **ULIDs, not UUIDs**, for `eid`/`cid`: lexicographically sortable by creation time, and
  the client can generate them offline, which the sync design depends on.
- **Item collection size**: a friend group's calendar is a few thousand small items. Fine.
  A per-partition throughput ceiling exists (~3,000 RCU / 1,000 WCU) but a single shared
  calendar will never approach it — which is precisely why festivals do **not** live behind
  DynamoDB reads (see §6).

### 4.3 Attributes fixed by the v1 UI design

The keys above are the contract; these are the non-key attributes the app design has
settled on. Recorded here because several of them are cheaper to add now than later.

**Event** — `PK=CAL#{cid}, SK=EVENT#{eid}`

```
title, description
startUtc, endUtc, tz (IANA), localWall      # all three — see §5.5
precision: 'datetime' | 'date' | 'tbc'       # "Saturday, beach day, time TBC" is a real event
rrule?                                       # RFC 5545, series master only — §5.5
seriesId?, recurrenceId?                     # set on occurrence overrides only
status: 'active' | 'cancelled'               # §8.2
cancelledAt?, cancelledBy?
location: { name, address, lat, lng, placeId? }   # structured, never a bare string
ticketsRequired: bool
ticketUrl: string?
imageKey: string?                            # the photo: pic:{cid}/… or a bundled key — §3.4
allowSuggestions: bool                       # default true, set by the event author
createdBy, createdAt                         # the current author — reassignable, §8.4
originalCreatedBy?                           # set only when an event has been claimed
lastUpdatedBy, lastUpdatedAt
version: number                              # drives the ConditionExpression in §5.4
```

**Calendar** — `PK=CAL#{cid}, SK=META`

```
name, description, coverImageUrl?
mode: 'bounded' | 'continuous'
startDate?, endDate?                         # bounded only
defaultTz                                    # events default to the calendar's tz, not the phone's
collectAvailability: bool                    # the Brief's arrival/departure toggle
requireApproval: bool                        # default true — see §7.1
allowMemberInvites: bool                     # may non-owners invite / mint links?
allowMemberEvents: bool                      # default true — off makes it curated
sourceFestId?                                # §6.1
icsToken                                     # §5.6, rotatable
inviteId?                                    # sha256 of the live invite link's token, §7.1
status: 'active' | 'deleted'                  # 30-day restorable soft delete, §8.5
deletedAt?
createdBy, createdAt
```

There is deliberately **no public/discoverable calendar** (decision, Sept 2026). A public
calendar would make attendance effectively public, contradicting the Brief's visibility rule.
If it is ever wanted it needs its own visibility field and its own privacy design — not
another flag bolted onto joining.

**RSVP** — `PK=CAL#{cid}, SK=RSVP#{eid}#{occ}#{uid}`

```
status: going | maybe | not_going
respondedAt
ticketStatus: have | looking | none          # only meaningful when ticketsRequired
ticketsFor: [uid]?                           # tickets held for other members
spareTickets: number?                        # tickets held for nobody yet
```

`{occ}` is the occurrence's original start instant — RFC 5545's `RECURRENCE-ID` — so that
RSVPs are **per occurrence**, not per series (§5.5).

`{occ}` = `-` is the **series default**: an answer that applies to every occurrence from
`effectiveFrom` onward unless a per-occurrence item overrides it. A non-recurring event is
simply the degenerate case — one series, no occurrences to override — so every RSVP in the
system keeps one key shape:

```
status, respondedAt, ticketStatus?, ticketsFor?, spareTickets?
effectiveFrom?                               # series default only
```

Resolution is: per-occurrence item if present, else the series default when the occurrence is
at or after its `effectiveFrom`, else no response. Both item types are still keyed by `uid`,
so pattern 5 keeps its property of **never being able to conflict**.

`ticketStatus` rides on the RSVP item at zero extra cost — it is already one item per user per
event — and answers "has everyone actually bought their ticket yet?", which is a real
trip-planning pain with no other natural home. It began as a yes/no `hasTicket` and became
three states, because "looking" is the one other people can act on.

**Holding more than your own ticket** (decision 46). One person usually buys for several, so
the same item also says what they hold beyond their own: `ticketsFor`, the members each
ticket is for, and `spareTickets`, the ones for nobody yet. Whether one of the tickets is
their own is not stored again: it is `ticketStatus = have`. That keeps the item unable to
contradict itself, and it means a phone that has never heard of spare tickets still sends a
complete answer about the only thing it knows, which the server applies without touching the
rest. `PUT …/rsvp/ticket` keeps the extras when the body does not mention them and replaces
both when it mentions either.

Being named on somebody else's ticket counts as having one, everywhere the app asks who is
sorted: the tally, "needs a ticket", and the button on the event. It beats what the person
last said themselves, since "looking" was true until a friend found them one. A ticket for
somebody who is not (or is no longer) in the calendar is read as a spare, on the server when
it is written and in `@calder/core` when it is shown, so nothing has to rewrite other
people's answers when a member leaves. Only members can be named, so this is not the
plus-ones of decision 22: nobody is added to the event by being given a ticket.

**User profile** — `PK=USER#{uid}, SK=PROFILE`

```
displayName, avatarUrl, tz, locale
handle                                       # the &handle, §3.2
openInvites                                  # "Let anyone invite me": true or absent, §7.3
homeTab: 'agenda' | 'calendars'              # user-selectable, defaults to 'agenda'
lastReadNotifAt                              # drives the inbox badge, §7.3
```

**Invites to non-friends this hour** — `PK=USER#{uid}, SK=LIMIT#INVITES` (decision 57)

```
hour                                         # the hour being counted, UTC: "2026-12-07T14"
asked                                        # how many non-friends this person asked to events in it
```

**What I have asked a non-friend to** — `PK=USER#{uid}, SK=ASKED#{otherUid}` (decision 57)

```
calendars                                    # string set: the calendar ids I asked them to while we were not friends
```

At most five (`KEPT_INVITES_MAX`). It only grows, and is deleted when the two become friends.

One item for each person who has ever asked a non-friend, written over when the hour
changes. Nothing about whom was asked.

**Membership** additionally carries `invitedBy` and `viaInviteToken`, so an owner rotating a
leaked link can see exactly who arrived through it, plus the `role` / `status` fields in §4.5.
It also carries a denormalised `displayName`, because departed members must still resolve to
a name on the events they created (§8.4).

`homeTab` lives server-side rather than in device storage so the choice follows the user
across their phone and the web app.

Two notes on `lastUpdatedBy` and `allowSuggestions`:

- `lastUpdatedBy` / `lastUpdatedAt` are **denormalised for display**. The authoritative
  history is the change log (§5.1), which already records `actorId` and `serverTs` per
  change and retains 90 days — enough to power a tap-through "Sam moved this to 21:00 ·
  2 days ago" history view at no additional storage cost.
- Setting `allowSuggestions` to false must do something explicit with any **pending**
  suggestions on that event. Silently orphaning them loses a member's input without telling
  them. Auto-reject and notify.

### 4.4 Access patterns (the contract)

| # | Pattern | Operation |
|---|---|---|
| 1 | Log in, load my calendars | `Query GSI1 PK=USER#{uid}, SK begins_with CAL#` |
| 2 | Am I a member of this calendar? | `GetItem PK=CAL#{cid}, SK=MEMBER#{uid}` |
| 3 | Open a calendar (everything) | `Query PK=CAL#{cid}` — one request returns meta, members, events, RSVPs, suggestions |
| 4 | Events in a date window | `Query GSI1 PK=CAL#{cid}, SK between T#{from} and T#{to}` |
| 5 | Set my RSVP | `PutItem PK=CAL#{cid}, SK=RSVP#{eid}#{occ}#{uid}` (idempotent, no conflict possible) |
| 6 | Who is going to this event? | filtered from pattern 3, or `Query SK begins_with RSVP#{eid}#{occ}#` |
| 7 | Propose a change | `PutItem SK=SUGG#{eid}#{sid}` |
| 8 | Author approves a change | `TransactWriteItems`: update `EVENT#`, mark `SUGG#` accepted |
| 9 | Set my arrival/departure | `PutItem SK=AVAIL#{uid}` |
| 10 | Group availability view | from pattern 3 |
| 11 | Delta sync since seq N | `Query PK=CAL#{cid}, SK BETWEEN CHG#{N+1:012d} AND CHG#\uffff` |
| 12 | Redeem an invite | `GetItem PK=INVITE#{hash}`, `GetItem` the calendar's `META` and require its `inviteId` to be that hash, then a conditional put of the membership or the join request, then `ADD useCount` (§7.1; no transaction, decision 49) |
| 13 | My upcoming events across all calendars | `Query GSI1 PK=USER#{uid}, SK begins_with RSVP#` |
| 14 | My inbox | `Query PK=USER#{uid}, SK begins_with NOTIF#` (descending, paginated) |
| 15 | Invites waiting for me at first sign-in | `Query PK=PENDING#{sha256(email)}` then claim into memberships |
| 16 | Join requests awaiting my approval | `Query PK=CAL#{cid}, SK begins_with JOINREQ#` |
| 17 | All recurring series in a calendar | `Query GSI1 PK=CAL#{cid}, SK begins_with SERIES#` |
| 18 | One-off events and calendars I have been asked to | `Query PK=USER#{uid}, SK begins_with PENDINV#` (several for one calendar when several people asked), then for each one the calendar's `META`, the asker's `MEMBER#` and, for a one-off, the calendar's first events, to drop any that no longer stands (§7.1, decisions 50 and 58). Before those, for each asker, my `FRIEND#` side for them and theirs for me, and my `PROFILE` if we are not friends, to leave out any that has not reached me (§7.3, decision 57) |
| 19 | My friends, and the requests I have sent | `Query PK=USER#{uid}, SK begins_with FRIEND#`, then pattern 21 for each, and a `GetItem` of the profile of those who are friends (§7.3, decision 54). The prefix ends in `#`, so it does not also read pattern 20 |
| 20 | Friend requests waiting for me | `Query PK=USER#{uid}, SK begins_with FRIENDREQ#`, leaving out the ignored |
| 21 | Are these two people friends? | `GetItem` of each one's `FRIEND#` item for the other. Both must be there |

Pattern 11 was wrong until it was executed, and is worth keeping as a warning. It read
`SK > CHG#{N:012d}`, which is a lexicographic bound with no upper limit — and `CHG#` sorts
before `EVENT#`, `JOINREQ#`, `MEMBER#`, `META`, `RSVP#` and `SUGG#`. Every delta sync would
have returned the entire calendar partition, billed and transferred on every poll, with the
client handed items it would try to read as changes. It would have looked correct in any
small test. DynamoDB will not let `begins_with` be combined with `>` on the same sort key,
which is presumably how the shape arose; a `BETWEEN` with an upper sentinel does both jobs,
and the fixed-width padding in `padSeq` is what makes the bound numeric rather than
alphabetical. `src/packages/api/test/access-patterns.test.mjs` executes all seventeen
against a real DynamoDB engine and keeps the original form as a regression case.

Pattern 3 is the one to appreciate: **opening a calendar is a single DynamoDB query**.
No joins, no N+1, one round trip, single-digit milliseconds. That is the whole reason to
accept the single-table modelling tax.

### 4.5 Membership and authorisation

Yes — membership lives in DynamoDB, but as **one item per (calendar, user) pair**, not as a
list of user ids inside the calendar record. The distinction matters more than it looks.

**Rejected: a `members` map on the `CAL#{cid}` `META` item**

| Problem | Consequence |
|---|---|
| Every join/leave rewrites the whole item | Write cost is billed on the *full item size*, in 1 KB units — a 6 KB member map costs 6 WRUs per RSVP-unrelated change |
| One item, many writers | Thirty people accepting an invite at once all contend on one key; you need optimistic locking and retry loops |
| 400 KB hard item limit | A firm ceiling on calendar size, hit long before the product would want one |
| No inverse lookup | "Which calendars am I in?" becomes a table scan |
| Nowhere to hang per-member state | Role, mute setting, last-seen position all bloat the same contended item |

**Recommended: discrete membership items**

```
PK = CAL#{cid}
SK = MEMBER#{uid}
GSI1PK = USER#{uid}
GSI1SK = CAL#{cid}

attributes: role: 'owner' | 'member'          # multiple owners allowed, §8.3 (no route makes a second yet)
            status: 'active' | 'left' | 'removed'
            joinedAt, leftAt?, removedAt?
            admissions?: number              # times let in; what `admit` checks, §7.3
            wasRemoved: bool                 # persists across rejoin, §8.4
            invitedBy, viaInviteToken
            lastSeenSeq, notifyMuted, displayName
```

Writes are small and independent, so concurrent joins never contend. Per-member state has a
natural home — `lastSeenSeq` in particular is where a server-side sync watermark lives if
you want unread badges to agree across a user's devices. And the GSI answers "my calendars"
(access pattern 1) for free, which the membership-map design cannot do at all.

**Where the check happens**

In the handler, first thing — not in a Lambda authoriser.

> **The check tests `status == 'active'`, not mere existence.** Membership items are
> soft-deleted rather than removed (§8.4), because departed members must still resolve to a
> name on the events they created. Treating presence as permission would leave every former
> member with full access — a one-line change and a nasty bug if it is missed.
 A `REQUEST` authoriser could cache
the decision, but caching authorisation means removing someone takes up to the cache TTL to
take effect, and you pay an extra invocation and a cold-start risk to get there. A strongly
consistent `GetItem` on `PK=CAL#{cid}, SK=MEMBER#{uid}` is 1 RRU — **$0.125 per million
checks** — and sub-millisecond. Take the correctness.

Two refinements worth having:

- **On reads, the check is free.** Access pattern 3 already does `Query PK=CAL#{cid}`,
  which returns the membership items along with everything else. Assert your own `MEMBER#`
  item is in the result set *before* returning anything, and you have spent no extra
  capacity. Return **404, not 403**, when it is absent — a 403 confirms the calendar exists.
- **On writes, make the check atomic.** Wrap the mutation in `TransactWriteItems` with a
  `ConditionCheck` on the membership item. A user removed between your check and your write
  then fails the write rather than sneaking one through. Two write units, no race.

**Never put memberships in the JWT.** It is tempting — the claim is right there and costs
nothing to read — but tokens outlive their claims. Someone removed from a calendar would
retain access until their token expired, and you would have built a permission system you
cannot revoke.

### 4.6 What DynamoDB will not do for you

Ad-hoc analytics ("how many events per city per month?") are genuinely painful. Do not
try. Instead enable **DynamoDB → S3 incremental export** (or Kinesis Data Firehose off the
Stream) into a Glue/Iceberg table and query with **Athena**. Costs a few pounds a month and
keeps analytical load entirely off the operational table.

---

## 5. Sync, offline and conflicts

This is the hardest part of the Brief and deserves more design attention than the AWS
service selection.

### 5.1 The change log

Every mutation lands in DynamoDB. The Stream consumer (ordered per partition key, so
ordered per calendar) assigns a monotonic `seq` and writes a `CHG#{seq}` item containing
`{seq, entityType, entityId, op, serverTs, actorId, payload}`, with a **90-day TTL**.
Letting the Stream assign `seq` — rather than an atomic counter in the write path — gives
you gap-free ordering for free and keeps the user-facing write to one round trip.

### 5.2 The sync endpoint

```
GET /v1/calendars/{cid}/changes?since={seq}&limit=500
  200 → { changes: [...], nextSeq, hasMore }
  410 → { snapshotUrl }   # client's watermark is older than the retained log
```

A 410 means "you have been offline longer than the log retention — here is a presigned S3
snapshot of the whole calendar, start again from it". This bounds the log's growth and
removes a whole class of edge cases.

### 5.3 Writes from a client that may be offline

- The client generates the ULID, so the write is **idempotent by primary key** and can be
  retried forever. Pair with an `Idempotency-Key` header and Powertools' idempotency
  utility for the non-Put operations.
- Queue mutations in SQLite; drain with exponential backoff on reconnect.
- Optimistic local application: the UI updates immediately, and reconciles when the change
  comes back through sync. Store a `pending` flag so the UI can show it.

### 5.4 Conflict resolution

The Brief's own design mostly solves this, which is worth calling out explicitly:

- **RSVPs cannot conflict** — the key includes the user id. Two people RSVPing at once
  write different items.
- **Event edits are mostly funnelled** — non-authors submit *suggestions* the author
  approves rather than editing directly, which removes most of the conflict surface. This
  fell out of a product decision rather than a technical one, and it is worth keeping.
- **But two roles can still write directly**: the event author, and the calendar owner, who
  by design can edit anything (with attribution shown via `lastUpdatedBy`). Note that
  `allowSuggestions: false` does *not* grant other members a direct edit — it means they can
  neither suggest nor edit, per the table in §8.1. So the concurrent-edit path is real,
  not theoretical: every direct write carries a `version` attribute and a
  `ConditionExpression`, and a stale client gets a 409 and re-syncs rather than silently
  clobbering. Cheap to implement, but do not skip it.
- **Deletes**: tombstones, TTL 90 days, matching the change-log retention so a client
  offline for less than 90 days always converges.
- **Never trust client clocks** for ordering. Stamp everything server-side.

### 5.5 Time and recurrence

Store three things for every event time: the **UTC instant**, the **IANA timezone id**, and
the **original local wall time**. All three. "7pm at the venue" and "18:00 UTC" diverge the
moment a DST boundary or a trip abroad is involved, and this is where calendar apps
reliably break.

Store recurrence as an RFC 5545 `RRULE` string and **expand it on the client**, never in
DynamoDB. Expanded instances in the database are unbounded rows and a migration nightmare.
Cap open-ended rules at a two-year horizon so agenda queries terminate.

**Recurrence is in v1** (decision, Sept 2026), offered in the create-event dialog. It earns
its place mostly in continuous calendars — a five-a-side game every Tuesday — so surface the
control there and tuck it away for bounded ones, where a holiday rarely repeats. Three
consequences reach further than the field itself.

**1. RSVPs are per occurrence, not per series.** "I'm going to football this Tuesday but not
next" is the normal case, not the exception. That is why the RSVP sort key carries `{occ}`
(§4.3) — the occurrence's original start instant, RFC 5545's `RECURRENCE-ID`. Non-recurring
events use a literal `-` so every RSVP keeps one shape. This is the single most expensive
thing to retrofit here: adding an occurrence dimension to a key after RSVPs exist in the
field means rewriting them all.

**2. Date-windowed sync breaks unless series are special-cased.** Access pattern 4 finds
events by `T#{startUtc}` on GSI1 — but a series is *one item with one start time*, so a
weekly event that began in March is invisible to a query for next week. The fix is a
different GSI1 sort key for series masters: `SERIES#{eid}` instead of `T#{start}#{eid}`.
Windowed queries then return one-off events, and a single `begins_with SERIES#` query
(pattern 17) returns every series in the calendar, which the client expands locally. Two
cheap queries, no expansion server-side.

**3. Overrides, not exception lists.** When one occurrence moves — "this week we're at the
other pub at 9" — write a separate `EVENT#` item carrying `seriesId` and `recurrenceId`.
Cancelling a single occurrence is an override with `status: cancelled`, reusing §8.2 rather
than inventing an `EXDATE` list. One mechanism, and it already has a lifecycle.

The edit-scope prompt — *this event / this and all following / all events* — is mandatory,
not a nicety. "This and all following" is implemented by **splitting the series**: set
`UNTIL` on the original rule and create a new series from the split point. Attempting it with
per-occurrence overrides does not scale and is where most implementations come unstuck.

**RSVP scope: this occurrence, or all upcoming.** Answering "all upcoming" writes **one
series-default item**, not a fan-out of RSVPs across future occurrences. Fan-out would be
unbounded against a two-year horizon, would queue a hundred writes on an offline device, and
would still miss occurrences beyond the horizon that do not exist yet. One default item costs
one write, works offline, and covers occurrences not yet expanded — and it reuses the
override pattern already established for events rather than inventing a second mechanism.

`effectiveFrom` stops "I'm going to all of these" from retroactively answering for occurrences
that have already happened. One deliberate simplification: changing your series answer does
not preserve your previous answers for occurrences between the old and new `effectiveFrom`
unless they were set explicitly. Past attendance has little value once an event has happened,
and preserving it means a fan-out on every change.

**The scope prompt must not slow down the common case.** §3.5 insists RSVP is one tap from
the agenda row, and prompting for scope on every tap of a recurring event would destroy that.
So: **one tap answers this occurrence**, and "apply to all upcoming" appears afterwards as a
secondary chip. The fast path stays fast; the powerful path is one extra tap for people who
want it. An occurrence answered by a default shows as such — "Going · all upcoming" — so it
is obvious why it is set and how to change just one.

To keep v1 tractable, **change suggestions (§8.1) apply to a single occurrence only.** A
suggestion carrying its own scope prompt is a second edit-scope UX for a much rarer action.

Recurrence also pays off in export: an `RRULE` passes straight through to ICS and to the
native calendar bridges in §5.7, so a weekly event syncs as one event rather than fifty-two.

### 5.6 How sync surfaces in the UI

The architecture only pays off if the client never makes the user wait for it. **Every screen
reads from SQLite, always** — the network is a background detail, and there is no loading
state for data already held.

Four states, surfaced very unevenly on purpose:

| State | Treatment |
|---|---|
| **Synced** | **No indicator at all.** Badging everything with ticks trains people to look for problems |
| **Pending** — written locally, not yet acknowledged | Subtle: reduced opacity or a small clock glyph. Never blocks: a pending event can still be edited, RSVP'd to, cancelled |
| **Stale** — offline, or no sync in a while | One quiet line at the top of the calendar ("Last updated 2 hours ago"), never per-row markers |
| **Permanently failed** | The only state that earns an interruption, and it should be rare: removed from the calendar, event deleted, validation error. Everything else retries |

"You are offline" is never a modal and never blocks. Everything works; changes queue. The one
honest constraint is that you cannot *see* other people's changes, which the stale line
already says.

**The sync banner** carries both the staleness line and a queued-changes count when there is
one — "12 changes waiting to sync". Someone in a field for two days needs *some* way to tell
whether anything is stuck; a per-item UI would be noise, one line is honest.

**The banner, as built (December 2026).** The count stands alone for as long as waiting is
ordinary. A reason is added only once sync has been failing for a minute, and for anything
that might clear on its own, three attempts in a row as well: then it says the service cannot
be reached and that it will keep trying. Being signed out is the one cause no retry fixes, so
it is not retried and needs only the minute. "Signed out" means no session, a refresh token
Cognito answered and refused (`invalid_grant`), or a 401 from the API; a renewal that simply
did not get through is a failed request like any other, where it used to be reported as
"sign in" to people who were signed in. A failed attempt with changes still queued is tried
again after 5, 15 and 45 seconds, then every two minutes while the app is open. That replaced
an accident, in which a failed sync's own redraw was heard as a local write and set off the
next attempt a second and a half later, for as long as the phone had no signal. The rule and
the delays are `syncTrouble` and `syncRetryDelayMs` in `@calder/core`.

**The showcase interaction is an RSVP in a basement with no signal.** Tap Going, it works, no
spinner, no error, still there tomorrow. Access pattern 5 means it genuinely cannot fail for
data reasons, so no network state should ever appear on it. That single tap is the proof of
the whole design.

**Conflicts stay almost entirely invisible.** RSVPs cannot conflict, field diffs merge,
outdated suggestions land quietly in the inbox (§8.1). The one visible case is a direct edit
to the *same field* someone else changed while you were offline: one inline prompt on the
event — "Sam changed the time while you were offline" — never a modal. Different fields merge
silently.

**Auth expiry while offline** must not lock someone out of their own cached calendars. If a
refresh token lapses during a two-week trip: **local data stays readable, writes are blocked**
until re-auth, and anything already queued survives and flushes afterwards rather than being
discarded. The re-auth prompt appears when connectivity returns, not as an offline blocker.

The security consequence is that the local mirror is readable without a valid *server*
session, so encrypt it at rest — SQLCipher or the platform equivalent, with the key in the
iOS Keychain / Android Keystore behind device unlock. That keeps "readable without a session"
from becoming "readable by anything on the device".

**First launch** is the one honest loading state, because nothing is local yet. Make it
progressive: calendars list, then ±30 days of events, then backfill in the background. Show
the agenda the moment the first calendar lands.

**Push is an optimisation, never a correctness mechanism.** A notification should trigger a
background sync so the app is current before it opens, but iOS throttles silent data pushes
and Android has Doze. Correctness comes from sync-on-foreground and pull-to-refresh; nothing
in the design may require timely background execution.

**Joining a calendar is the one thing that genuinely cannot work offline.** Membership is a
server write and until it lands there is no data to show. The QR validates offline (§7), so
say so honestly — "Ibiza 2027 — you'll join when you're back online" — rather than pretending
to show contents.

### 5.7 Native calendar sync

Do it **on the device**:

- **Cal&der → native**: write via EventKit (iOS) / CalendarProvider (Android), keeping a local
  map of `{ucaEventId → nativeEventId, lastSyncedHash}`. No server involvement, no OAuth
  tokens to store, no compliance exposure.
- **Subscribe from anywhere**: also publish a read-only **ICS feed** per calendar at
  `/ics/{cid}/{unguessableToken}.ics` — a Lambda function URL behind CloudFront with a
  60-second cache. That covers Outlook web, Google Calendar and desktop clients with almost
  no code. Revoke access by rotating the token.
- **Native → Cal&der**: read the device's calendars, let the user select events, post them.
- **Two-way**: ship this last. Bidirectional calendar sync is a swamp — duplicate
  detection, recurrence exceptions, "deleted or just not synced yet?", and per-provider
  quirks. One-way Cal&der → native plus manual import covers the majority of the value in a
  fraction of the effort.

---

## 6. Festivals: catalogue, ingestion, and the taxonomy fix

### 6.1 Resolving the Brief's TODO

`Brief.md` flags the festival taxonomy as unresolved. Proposed resolution, consistent with
`Taxonomy.md`:

> A **Festival** is a *catalogue* object, not an App Calendar. It is a read-only,
> app-owned collection of sessions. When a group wants to plan around one, the app creates
> an ordinary **App Calendar** with `sourceFestId` set. Picking a set from the lineup
> **copies** that session into the calendar as an ordinary **Event** carrying
> `festSessionId` and `festSessionVersion`.

Copy, do not reference. Three reasons: the catalogue changes underneath you (stage times
move, artists drop out) and users need a stable copy; the copy is what makes offline work;
and it keeps Event atomic exactly as the Taxonomy demands. When a bundle refresh shows a
newer `festSessionVersion`, prompt: *"The promoter moved Artist X to 21:30 — update?"*

Crucially this needs **no new entity type** and no new privacy rule: attendance still lives
under the shared calendar, so it is still only visible to that calendar's members.

### 6.2 Serving the catalogue

Festival data is written by one process and read by potentially every user at once — the
inverse of the rest of the app. So it does not go through Lambda or DynamoDB on the read
path at all:

- The bundle builder writes **immutable, versioned JSON** to S3:
  `fest/{festId}/v{n}.json`, plus a small `fest/index.json`.
- CloudFront serves them with a long TTL. Immutable paths mean **no invalidations** —
  the index changes, the bundles never do.
- The client downloads a bundle once and keeps it in SQLite, so festival browsing works
  offline in a field with no signal. Which is, notably, where people browse festival
  lineups.
- Cost of serving a lineup to 100,000 people: a few pounds of CloudFront egress. Cost of
  doing the same through API Gateway and DynamoDB: a hot partition and a support ticket.

### 6.3 Ingestion pipeline

EventBridge Scheduler (daily, hourly near festival dates) → Step Functions with a `Map`
over sources → per-source fetcher Lambda → immutable raw JSON to S3 (dated, never
overwritten — this is your audit trail and your replay mechanism) → normaliser Lambda →
dedupe/entity-resolution (fuzzy match on name + date + venue, with a stable
`FEST#{fid}` mapping item so ids survive re-ingestion) → DynamoDB → bundle builder → S3.

Candidate sources: **Ticketmaster Discovery API**, **Skiddle** (strong UK festival
coverage), **Songkick**, **Bandsintown**, plus direct promoter submission via a small admin
surface gated on a Cognito `promoter` group.

**Do the licensing work before the engineering work.** Several of these APIs restrict bulk
caching, require attribution or a link back to the ticket seller, or forbid redistribution.
An architecture that caches lineups into S3 bundles is technically ideal and may be
contractually prohibited by a given source. This is a real project risk, not a footnote.

Keep a **human moderation queue** between ingestion and publication. Automatically merged
festival data is wrong often enough to embarrass you.

### 6.4 The public catalogue: discovery, SEO and the growth loop

> **Status: deferred past v1** (decision, Sept 2026). The promoter surface is a secondary
> feature to be designed once the core app works, and the public indexed pages are the same
> bet — see §6.5 for what to keep anyway.


If the uplift comes from promoted events being automatically available, then discovery is
not a marketing concern bolted on later — it is a **first-class architectural requirement**,
and it happens to fit the design in §6.2 almost for free.

**The loop:** someone searches "Boomtown 2027 lineup" → lands on a public, indexed festival
page → sees "plan this with friends" → installs the app or opens it via a deep link → the
lineup is already there, ready to copy into a shared calendar. The catalogue is both the
retention feature *and* the acquisition channel. That is a good position to be in and worth
building deliberately.

**The pipeline barely changes.** The immutable versioned bundles at `fest/{festId}/v{n}.json`
are already the content source; the public site is a second consumer of them.

```
bundle builder ──► S3 fest/{id}/v{n}.json ──┬──► CloudFront ──► app (offline cache)
                            │               └──► on-demand revalidation ──► Next.js ISR
                            └──► sitemap builder ──► S3 sitemap-{n}.xml
```

Use **Next.js with ISR and on-demand revalidation**, triggered by the bundle publisher —
not a full site rebuild, which does not scale past a few hundred festivals. Host via
**AWS Amplify Hosting** (managed, supports Next SSR/ISR, least ops) or **OpenNext on
Lambda + CloudFront** if you want it under your own Terraform. Start with Amplify; the migration path
to OpenNext is real if the bill or the constraints ever justify it.

**What actually earns the ranking**

- **`schema.org` structured data, JSON-LD.** A `MusicFestival` / `Event` with `subEvent`
  entries for each set, plus `performer`, `location`, `startDate` *with timezone offset*, and
  `offers` linking to the ticket seller. This is what makes you eligible for Google's event
  rich results rather than a plain blue link. Your normalised data model already contains
  every field it needs. Google requires the marked-up content to be **visible on the page** —
  do not emit JSON-LD for a lineup you hide behind a login.
- **The artist long tail is the real prize.** "When is *artist* playing at *festival*" is
  enormous query volume and low competition. Cross-linking artist pages against festival
  pages turns a few hundred indexable festivals into tens of thousands of indexable pages.
  This is the single highest-leverage thing on this list, and it needs artist to be a proper
  entity in the catalogue — `ARTIST#{aid}` items and `artist ↔ session` links — so **decide
  it before ingestion normalisation is written**, not after.
- **Stable, canonical URLs**: `/festivals/{country}/{city}/{slug}-{year}` and
  `/artists/{slug}`. Set `rel=canonical` explicitly; aggregators generate near-duplicate
  routes and Google punishes it.
- **Sitemaps** generated from `fest/index.json` on every publish. Use a sitemap index —
  50,000 URLs per file — and include `lastmod` honestly so recrawls follow real changes.
- **Core Web Vitals** come free: static HTML from CloudFront with the interactive
  "add to my calendar" control as a small hydration island.
- **Universal Links / App Links** so a search result opens the app when installed and the
  web page when not. Without this the loop leaks at its most valuable moment.

**Two risks, both real**

1. **Licensing escalates sharply.** Caching lineup data for in-app use is one ask;
   *republishing it as public indexed pages* is a much larger one. Ticketmaster, Skiddle and
   Songkick terms variously require attribution and link-back, restrict redistribution, or
   prohibit building a competing discovery surface outright. **This determines whether the
   growth strategy is legal**, so it moves from a §6.3 footnote to a gating question.

   The mitigation is strategic, not technical: **direct promoter relationships**. A promoter
   who submits their own lineup grants you the rights to publish it, and gains SEO reach in
   exchange. That reframes the promoter admin surface from a v2 nice-to-have into the thing
   that makes the growth loop defensible. It is probably worth building sooner than build
   step 6 implies.

2. **Thin aggregated content is a known Google target.** Pages that only restate scraped
   listings are squarely in scope for scaled-content-abuse policies. You need something
   additive per page — the planning utility itself, aggregate interest signals ("142 groups
   are planning this"), editorial context, practical guidance. Plan the additive layer as
   part of the page, not as a later SEO rescue.

### 6.5 Deferring the promoter surface: what to keep anyway

Deferring the promoter admin surface and the public indexed pages is a reasonable call, and
it **reduces risk rather than deferring it**: without public republication, the licensing
ask drops from "may we redistribute your catalogue as a competing discovery surface?" to
"may we cache this for in-app use?" — a far more likely yes. §6.3's legal review still
applies, but it is a much smaller conversation.

The two features are coupled, though, and should move together. Public SEO pages without
promoter relationships means publishing third-party catalogue data on the open web with no
rights story behind it, which is the version of §6.4 most likely to end in a takedown. So:
defer both, or neither.

What *should not* be deferred is the handful of decisions that are cheap today and
expensive to retrofit. All of these are data-model and pipeline choices with no UI, no
promoter, and no public page attached:

| Keep in v1 | Why it is expensive later |
|---|---|
| **`ARTIST#{aid}` as a first-class entity**, with artist ↔ session links (minimal form in §6.6) | Retrofitting entity resolution across an already-normalised catalogue means reprocessing everything and reconciling ids users have already copied into their calendars |
| **Provenance on every ingested record** — `sourceId`, `sourceUrl`, `ingestedAt` | Without it you cannot answer "where did this come from?" during a licensing review, or purge one source cleanly |
| **Rights flags** — `redistributable`, `attributionRequired`, `licenceRef` | When public pages do arrive, you can filter to what you are permitted to publish instead of re-ingesting the catalogue to find out |
| **Stable canonical slugs** for festivals and artists | URLs minted later should not change; slugs assigned retrospectively rarely survive contact with duplicates |
| **`ownerPromoterId` on `FEST#` items** (nullable, unused) | Makes a future "claim this festival" flow a field update rather than a migration |
| **The immutable raw S3 archive** (already in §6.3) | Lets you re-normalise the whole catalogue when the artist model lands, without re-fetching from sources that may have changed or revoked access |

Everything else genuinely defers at no cost: the admin UI, the Cognito `promoter` group, the
moderation queue, Next.js ISR, JSON-LD, sitemaps and deep links. None of them constrain the
core build.

The practical version: **ingest as though you will publish, publish only in-app.**

### 6.6 Minimal artist entity for v1

Full entity resolution is deferred. The minimum that does not need retrofitting is a
**ULID plus an alias item**, not an auto-incrementing number.

**Why not an autonumber.** DynamoDB has no sequences. Emulating one means an atomic counter
on a single item — a hot key, an extra write on every artist creation, contention under the
parallel ingestion in §6.3, and a value you cannot generate offline or replay
deterministically from the raw S3 archive. It contradicts the ULID choice made everywhere
else in §4.2 for the same reasons.

**Why not a bare name slug as the key either.** A deterministic
`ARTIST#{slugify(name)}` is tempting — no counter, and it deduplicates common variants for
free. But a slug used as the primary key cannot be merged later without rewriting every
reference, including ones users have already copied into their own calendars. That is the
exact retrofit this section exists to avoid.

**The shape that keeps both properties:**

```
PK = ARTIST#{artistId}          SK = META
    artistId (ULID), displayName, canonicalSlug, createdAt, mergedInto?

PK = ARTISTALIAS#{slug}         SK = META
    artistId

Session items carry:  artistIds: [ULID, ...]
```

`slug` is the normalised name: lowercased, diacritics transliterated, punctuation stripped,
whitespace collapsed, a leading "the" removed. About twenty lines of code, and it collapses
*The Chemical Brothers* / *Chemical Brothers* / *chemical brothers* on its own — which is
most of the practical duplication, without any fuzzy matching.

**Ingestion lookup:** normalise → `GetItem PK=ARTISTALIAS#{slug}`. On a hit, use its
`artistId`. On a miss, mint a ULID and `TransactWriteItems` both items, with a condition that
the alias does not exist so concurrent fetchers race safely. One extra read and occasionally
two extra writes per session — negligible, and entirely off the user-facing path.

**What this buys later.** When real entity resolution arrives, merging *Chemical Bros* into
*Chemical Brothers* is repointing an alias and setting `mergedInto` on the loser. References
already copied into user calendars keep resolving through the redirect. No migration, no
broken links, no reprocessing.

---

## 7. Invites, connections and people

> **Amended by decision 49.** The signed token described in the next two paragraphs was
> not built. The link carries an opaque random token and every check is the server's; why,
> and what was built, is at the end of §7.1 A. The paragraphs are kept because offline
> validation is still the answer if a phone ever holds something to show for an invite
> before it has asked the server.

The QR encodes a compact **signed** token — `{cid, role, exp, nonce}`, signed with an
asymmetric KMS key (or an HMAC from Parameter Store if you prefer simplicity). The public
key ships in the app, so a scanning device can **validate the token's structure and expiry
entirely offline** and immediately show "Join *Ibiza 2027*?" with no network.

Redemption still needs the server — adding a membership row is a write — so if the scanner
is offline it queues and completes on reconnect. Server-side the token is stored as
`INVITE#{sha256(token)}` with a TTL and a use counter, giving you revocation and
"max 10 uses" for free.

Genuinely offline **data** transfer between devices (sharing a calendar's contents with no
connectivity at all) needs a local transport — BLE, Multipeer Connectivity, Nearby Share.
Treat that as a separate later project; the signed-invite approach delivers most of the
perceived "it just works offline" benefit for a fraction of the cost.

### 7.1 Two ways in

The share link is one mechanism; it is not the only one, and the second matters more than it
first appears.

**A. The share link** — one rotating token per calendar, not one per person. Groups paste
links into group chats and six people tap them; per-person tokens fight that. Attribution
still works, because the token records its creator: that is what produces "Join James's
*Ibiza 2027*" on the preview. Rotating the token revokes every outstanding copy at once, and
`viaInviteToken` on each membership shows who arrived through which one.

**Whether a link exists at all is state, not policy** — an unrevoked `INVITE#` item, or
none. "Invite-only" is simply a calendar with no live link, reached by revoking it, so it
needs no setting of its own. That leaves exactly two switches:

| Setting | Default | Meaning |
|---|---|---|
| `requireApproval` | `true` | **Every** joiner lands in `JOINREQ#` for an owner or admin to approve, no exceptions |
| `allowMemberInvites` | `true` | Whether non-owners may invite people or mint links at all |

The rule, with no exceptions: **when `requireApproval` is on, every new member is approved
by an owner or admin regardless of who invited them** — including people the owner invited
directly. Sending an invite and admitting the person who turns up are separate acts, and an
invite goes to an address or a username while a *person* arrives claiming it. Confirming at
the door catches the mistyped address and the forwarded invite for free.

Because there are no exceptions, authorisation is a single check with no branches, and
`allowMemberInvites: true` is safe to default on — which matters, since friend groups are not
hierarchical and an owner bottleneck on *inviting* is exactly the friction that kills a group
calendar. The owner still gates who actually gets in.

One UI consequence: when an owner sends a direct invite, say so at that moment — "you'll
confirm when they accept" — so the second prompt reads as the design rather than a bug.

**As built, December 2026 (decision 49).** `src/packages/api/src/invites.ts` is the only
code that makes somebody a member of a calendar they did not create.

*The token is opaque, not signed.* Sixteen bytes from the system's random source, in
lower-case hex so that no chat app reads part of it as formatting or trims the end off a
pasted link. A signature exists so a phone can check a token with no network; a phone that
is not in the calendar holds nothing to show once it has, so the check would save no
request, and a signing key (KMS, or an HMAC key the function must be allowed to read) is
infrastructure with nothing to do. The server makes the token. It is not made on the phone,
because Hermes has no cryptographic random source (see `ids.ts`).

*Where it is kept.* `INVITE#{sha256(token)}` / `META`, in a partition of its own, holding
the calendar it is for, who made it, when, a use count **and the token**. The hash is the
key so that keys, which reach logs and metrics, are never tokens. The token is kept as well
because everybody who may invite has to be shown the same link on every phone they own,
and a server that kept only the hash could not show it twice: the second owner to open the
invite screen would have to replace the first owner's link to have one. A read of the
table therefore gives up live tokens, which with approval on are worth "may ask to join".

*Which link is live* is one attribute on the calendar's `META`: `inviteId`, the hash. A
token works only while the calendar names it. So replacing the link is one conditional
write, every older copy fails from that write on whether or not its item has been tidied
away, and "invite-only" is the attribute being absent. Making or replacing a link does not
raise the calendar's `version`, since it is not a settings edit and must not refuse one a
phone has queued.

*The token never reaches the change feed.* The feed is the calendar's partition, sent to
every member, including those who may not invite. `META` carries the hash, and memberships
and join requests record the link somebody came by as that same hash (`viaInviteToken`,
named for the token and never holding it).

| Route | Who | What |
|---|---|---|
| `PUT /v1/calendars/{id}/invite` | `canInvite` | The calendar's link, made if it has none. Asking twice gives the same link |
| `POST /v1/calendars/{id}/invite` | `canInvite` | A new link in place of the old. 409 if somebody else replaced it in the same moment |
| `POST /v1/invites/preview` | anybody signed in | What the link is for: name, dates, two counts, who made the link, and for this caller whether they are in, waiting, or will need approving |
| `POST /v1/invites/join` | anybody signed in | In at once, or a `JOINREQ#` for an owner, by `joinNeedsApproval` |
| `PUT /v1/calendars/{id}/members/{userId}` | owner | Lets in somebody who asked. Nobody who has not asked can be added |
| `DELETE /v1/calendars/{id}/join-requests/{userId}` | owner | Turns them away. Leaves no mark; they may ask again |

The token travels in the request body on the two `/v1/invites` routes and never in a path,
because paths are what access logs keep. The join takes a token and no calendar id: which
calendar is whatever the token's own item says, so a token cannot be aimed at another one.

*What somebody outside is told.* The preview above and nothing else, and no calendar id
until they are a member. Every refusal to them is one 404, whether the link was replaced,
never issued, malformed, or the calendar is deleted. The same holds on the routes that
name a calendar: a 404 from this API carries no reason, on any route, because "no such
calendar" beside "not a member" tells a stranger which ids are real. The reason is logged.

*One way in.* Both the join and the owner's approval end in one function, `admit`. It
refuses a person's own plans (decision 48), restores the sparse index keys so the calendar
is back in a returning person's list, keeps `wasRemoved`, and always makes a **member**: an
owner who left and comes back by a link does not come back owning the calendar. A direct
invite, or a hidden calendar holding one event for chosen friends, would be another route
ending in the same function.

*No transactions*, as for calendar creation: the test engine has none. Each operation is
ordered so that stopping halfway is harmless and a repeat finishes it. The link's item is
written before the calendar points at it (the failure is a token that opens nothing), and a
membership before its request is removed (the failure is a request beside a member, which
the next approval tidies).

*A request never outlives the person's way in, or their removal.* Somebody who asked while
approval was on and walks in once it is off has their request deleted as they are admitted,
and removing or leaving deletes any request under that person's id. Otherwise a stale
request would sit one tap from re-admitting somebody an owner had since removed, without
their asking and without the "removed before" mark. For the same reason the mark is only
ever raised: leaving does not write it, the write that ends a membership is conditional on
the membership being active (so a leave racing a removal cannot record the removal as a
departure), and a removed person asking again marks whatever request is already there.

*Left out of this slice, on purpose:*

- **The preview needs a signed-in caller.** §3.5 wants one unauthenticated route so the
  web page can say "Join *Ibiza 2027*" to somebody without the app. That is a route with
  no authoriser and its own rate limit, and there is no join page on the site yet.
- **No expiry and no use limit.** A link lives until it is replaced or the calendar is
  deleted. `useCount` is kept and shown; nothing caps it.
- **No way to switch the link off without making another.** Replacing it and not sharing
  the new one has the same effect.
- **Join requests go to every member's phone**, because they live in the calendar's
  partition and the feed is not filtered by role. Only owners are shown them and only an
  owner's answer is accepted. Filtering the feed would mean a member made an owner later
  never receives the requests that were already waiting.
- **Nobody is notified.** A request shows in the calendar's settings after the owner's next
  sync, and an approved calendar appears in the joiner's list after theirs (§7.5, §7.6).
- **A calendar older than the change log's 90 days** cannot yet be joined whole: a new
  member's first sync starts at sequence 0, which is the 410 case of §5.2, and there is no
  snapshot to start from.
- **Removing somebody does not replace the link.** Everybody who came by the link knows
  it, and so does every member who was shown it. With approval on, a removed person who
  comes back is held at the door and marked. With approval off, the link still lets in a
  second account of theirs. An owner who removes somebody for cause should replace the
  link, and the app does not yet say so. The same goes for switching member invites off.
- **A join already in flight can finish just after the link is replaced**, approval is
  switched on, or the calendar is deleted: the link is checked and the membership written
  in two steps, a few milliseconds apart, with no transaction to join them.
- **Replacing a link leaves the requests it brought.** An owner still decides each one, and
  a request records the link it came by, but nothing on screen says "this came by the old
  link".

**As built, December 2026 (decision 50): a one-off event, and the people asked to it by
name.** The owner asked for a second side to the "Add to which calendar?" sheet: an event
that belongs to no calendar, for chosen friends. A link was proposed and turned down by
the owner in these words: "A one off event shouldn't have a link, it should be in the app
inviting existing friends". What was built is the direct invite of B below, for this one
case, by handle.

*The event has a calendar of its own, and nobody is shown it as one.* Events, RSVPs,
tickets, the change feed and sync all hang off a calendar, so a one-off event is kept in
one: the alternative was a second copy of each of those for events with no calendar. Which
calendars these are is told by the id, `ONE` followed by a ULID (`newOneOffCalendarId`,
`isOneOffCalendarId` in core), the way a person's own plans is told by `OWN` (decision 48).
Nothing new is stored, and no phone or server has to be told. The server keeps
`collectAvailability` and `allowMemberEvents` false for one on a create, and drops them and
`allowMemberInvites` from an edit without refusing it.

*No link.* Making or replacing a link for a one-off calendar is a 409, and a token whose
item names one resolves to nothing, so a link item written by any other means is worth
nothing either. The only way in is to be asked.

*Asking is by handle.* The phone's friends are still a prototype kept on the phone
(§7.3), so the server cannot be told "my friend Sam". It can be told `&sam`: the handle's
claim (`HANDLE#{handle}`) names a user, and the claim is believed only if that user's
profile still says that handle. The invite is `USER#{inviteeId}` / `PENDINV#{calendarId}`,
the key §4.2 already set aside, written under a condition so the first asking stands.
(Since decision 57 each asker has an invite of their own, `PENDINV#{calendarId}#{askerId}`:
§7.3 says why.)

| Route | Who | What |
|---|---|---|
| `PUT /v1/calendars/{id}/invited/{handle}` | anybody in the one-off event: its maker, or a guest who has said yes (decision 53) | Asks whoever holds the handle. Answers with their user id and name, and whether they are now invited or already in. 404 for a handle nobody holds, 409 for your own, 409 for any calendar that is not a one-off (until decision 58, below, which takes an ordinary calendar), and 403 for a guest asking back somebody the maker removed. Since decision 57 (§7.3) also 403 for somebody who may not be asked, and 429 |
| `GET /v1/me/invites` | anybody signed in | The one-off events the caller has been asked to and may still accept: title, time, place and who asked. Soonest first |
| `PUT /v1/me/invites/{id}` | the person asked | Accepts. Ends in `admit`, so the same refusals and the same member-never-owner rule as a link |
| `DELETE /v1/me/invites/{id}` | the person asked | Declines, by deleting their own invite. Always answers the same, invite or no invite |

*An invite stands only while there is something to be asked to.* It counts when the
calendar is a one-off and active, the person who asked is still in it, and it holds an
event that has not been cancelled. (Until decision 53 the asker had to be its owner.) Listing and accepting both check this at the moment of
asking, so cancelling or deleting the event withdraws every invite to it with no further
write, and an invite item written by any other means (to a person's own plans, or in
the name of somebody who is not in the event) lets nobody in. (So did one to an
ordinary calendar, until decision 58 made that a real invite with rules of its own.)
A refusal to accept is the same bare 404 whatever the reason.

*Approval is not asked for twice.* `joinNeedsApproval` is not consulted on accept: being
named by somebody in the event is the approval, which the maker allowed by making a
one-off event. (An ordinary calendar does consult it: decision 58.) Removing a member deletes any invite still waiting under their id, for the
reason a join request is deleted (above), and only the maker can ask that person back
(below).

*Not in the change feed.* The invite is in the invitee's partition, and the feed is the
calendar's, so nothing about who has been asked reaches the calendar's members, and the
phone fetches its waiting invites with the list route at each sync.

*On the phone.* "Invite friends" lists the people the phone knows (friends, and requests
sent, since nobody can yet accept one). Making the event queues three kinds of write in
order: the calendar, the event, then one invite per person. The server's answer to an
invite carries the person's real user id, and the phone moves its local stand-in
(`local:{handle}`) over to it. The example people the app ships with are never sent: their
ids are not ULIDs, so they cannot be anybody's, and the sheet and the event say so. A
one-off calendar is left out of the Calendars list and every calendar picker, its events
read "One-off event" where a calendar's name would be, and removing the event removes the
calendar. An invite waiting on me is drawn under People beside the calendar invites.

*Where it is drawn (decision 52, December 2026).* Not as "One-off event" any more. The
owner: "a one off event should live in each person's 'my own plans' calendar". On the phone
`listEvents` and `listRsvpsForCalendar` answer for the own-plans calendar with the one-off
calendars the person is in as well, so the own-plans screen, its day view and its board
list them; an agenda row and the event's header carry the own-plans calendar's name, and
the event links back there. Each row keeps its real calendar id, so opening, answering and
editing still act on the calendar it is kept in. Nothing changed on the server.

*An invite is drawn on its day too, and answering it accepts.* The owner chose that an
invited person is in "only once you answer", not at once, so until then there is no
membership and no event on their phone. The invite itself carries a title, a time, a place
and who asked, which is enough to draw a row on its day in the agenda, the week, the month
and My own plans, marked "Sam invited you", with the event's three answers under it. Going
and Maybe accept the invite (`PUT /v1/me/invites/{id}`) and then record that answer as an
ordinary RSVP once the sync has brought the event; Can't declines it (`DELETE`). The row
does not open, because there is no event to show. It is a row made on the phone
(`invited_by` on the event row type), added only to the lists those screens draw, never to
`listEvents`, which is also what gets counted. The card under People is still there. If
the event has not arrived by the time the answer is to be written, the person is in with
no answer recorded and is asked again by the event itself.

**Any guest can invite, and a guest can leave (decision 53, slice 3 of 4).** The owner
asked that "while it exists as a one off event, anyone can invite any user to that event".
So the asking route takes any active member of the one-off calendar and not only its
owner. Nothing else about getting in changed: the person asked still has to say yes, and
comes in through `admit` as a member, never an owner. Three rules keep the wider door from
being a way round the maker:

- *An invite lasts as long as its asker does.* It counts only while whoever made it is
  still an active member. A guest who leaves, or is removed, takes the invites they made
  with them, with no write. That is also how the maker withdraws a guest's invites.
- *Only the maker asks back somebody who was removed.* Accepting skips approval, so a
  guest naming a removed person again would undo the removal without the maker. The ask
  is a 403 for a guest when the person's membership carries `wasRemoved`, and `standing`
  refuses such an invite too, so it holds whatever order things happened in. Since
  decision 57 the maker's own invite has to be an ask BACK as well, made knowing of the
  removal (§7.3, "An ask back is checked where it is used"). Somebody who left of their
  own accord can be asked back by anybody in the event, unless the maker's removal of
  them arrived after they had gone (§8.4).
- *A dead invite does not block a new one.* As first built there was one invite for
  each person and event, and one that no longer counted for who made it (they left,
  or a guest's to a removed person) was replaced by the next asking. Since decision
  57 each asker's invite is their own, so there is nothing to replace: a dead one is
  simply not counted.

On the phone the event's screen has "Invite someone" under Invited for everybody in the
event, which opens the same list of people the event was made from, and "Leave this
event" for a guest. Leaving is the calendar's leave route, queued like every other write.
Whoever made the event cannot leave it: it has one owner, and removing the event is how
they end it. A guest sees only the people they asked themself under Invited, because an
invite is not in the calendar's feed.

Still to come: moving the event into a shared calendar, where guests who are not
in that calendar keep it in their own plans and the server copies changes of title, time
and place across. Telling the shared calendar's members about a move was left out of the
first version on my advice, not yet confirmed by the owner.

*Left out of this slice, on purpose:*

- **Anybody with a handle could be asked, by anybody in the event.** What a stranger
  gained was an invite in somebody's People list carrying a title, a time, a place and
  the asker's name: no membership, nothing read. Narrowed in December 2026 to a friend,
  or somebody who lets anyone invite them (decision 57, §7.3).
- **The asker never hears a no.** Declining deletes the invite and writes nothing the
  asker's phone is sent. They see "Not answered yet" until the event passes.
- **One person's invite cannot be withdrawn** on its own. Removing the event withdraws
  them all, and a guest's invites go when that guest leaves or is removed.
- **The maker cannot remove a guest on the phone.** The remove route would do it, and a
  one-off event has no members screen to do it from.
- **Nobody is notified.** An invite shows after the invitee's next sync (§7.5, §7.6).
- **A build from before this change draws a one-off calendar in the Calendars list**, as
  an ordinary calendar named after the event, because the kind is told by the id and an
  older build does not look. That is builds 1 to 5.
- **Nothing stops the maker adding a second event** to a one-off calendar through the API.
  The phone never does. Everybody in the calendar would see it.
- **"Pick a time and invite" on a person's page is still the older phone-only copy**: it
  puts the event in my own plans and a copy in theirs, and reaches nobody. Moving it to
  this would need the person to have a handle the server knows.

**B. The direct invite** — addressed to a person by email or in-app username, and this is the
one that solves the install problem. A pending invite is a *record*, not a link, so it
survives the App Store: install cold, sign in with Google, and the invite is simply waiting.
No token smuggled through the store, no clipboard handoff, no attribution SDK.

For someone who has not signed up yet, key the pending invite by
`PENDING#{sha256(lowercased email)}`, claimed at first sign-in against the **verified** email
in the SSO token. Hashing means you are not accumulating a plaintext list of addresses
belonging to people who never joined.

Known limitation: Apple's Hide My Email issues a per-app relay address, so an
email-addressed invite will not match unless the inviter knows the address that user
actually signed up with. §7.2 is the answer to that.

**As built, December 2026 (decision 58): asking a named person to a calendar.** The
owner's line for a friend request was "they have invited you to x events and y
calendars", and asked on 7 December for the calendars to be real. Until then "Invite"
beside a person's name, on a calendar's settings, on a person's page and when making a
calendar with somebody, wrote a row on one phone and reached nobody.

An invite by name to an ordinary calendar is the calendar's link, addressed to one
person. That one sentence is the design, and each rule follows from it:

- *Only whoever may hand out the link may ask.* `canInvite`: an owner, or any member
  when `allowMemberInvites` is on. Anybody else is a 403 with the reason
  "owners_only". (A one-off event is different, and anybody in it may ask: decision
  53.)
- *Saying yes is using the link.* It goes through `joinNeedsApproval` like every other
  way in. Where the calendar asks for approval, the answer is a join request for an
  owner to answer (`askAtTheDoor`, the one function a link's request is written by),
  the invite is used up, and the route answers `{ "outcome": "requested" }`. Where it
  does not, the person is in through `admit`, as a member and never an owner. This is
  the confirmation at the door that §7.1 says has no exceptions, and it is why a
  member who may invite cannot use an invite to bring in somebody an owner would have
  turned away.
- *An invite goes with its maker.* It stands only while whoever made it is an active
  member who may still invite (`standing`), so turning `allowMemberInvites` off, or
  removing the member, withdraws theirs with no write.
- *Somebody who was removed is asked back by an owner only*, and still waits at the
  door if the calendar asks for approval.
- *Who may be asked at all* is decision 57 (§7.3) unchanged: a friend, somebody who
  takes invites from anybody, or somebody the asker has asked to be friends, whose
  invite is kept. The two limits count calendars with events.
- *A person's own plans takes no invite*: a 409 to ask, and an invite item naming one
  is worth nothing.

The routes are the one-off event's (the table under decision 50), with three
differences. `PUT /v1/calendars/{id}/invited/{handle}` takes an ordinary calendar.
`GET /v1/me/invites` answers `{ invites, calendars }`: `calendars` is what the link's
preview shows and no more (name, mode, dates, how many members and events, who asked,
when, and whether an owner approves), newest first. A calendar they have already
asked to join, whose owner has not answered, is left out while saying yes would only
bring them to the same door: another person's invite to it is not a second thing to
answer. It is listed where yes would let them straight in (approval switched off since
they asked), and again if the owner says no. And `PUT /v1/me/invites/{id}` may
answer "requested". Asked again while the request waits, it says "requested" again,
whatever else is or is not waiting for them unseen.
No new route, so nothing to add to the API's route list.

*On the phone.* The four places that said "Invite" now queue the ask, after everything
already queued for that calendar, so a calendar made with somebody is sent before the
invite to it. People draws the invites waiting for me from the server's list
(`pending_invites`, replaced whole at each sync, the example rows left alone), with
"Join" or, where an owner approves, "Ask to join", and says "Asked to join. An owner
of Lisbon will let you in." when that is the answer. The example calendars and the
example people are never sent.

*Left, on purpose:*

- **The asker is not told whether the person joined, asked to join, or said no.** The
  membership or the join request reaches the calendar's members through its feed, and
  a no reaches nobody.
- **One person's invite cannot be withdrawn** on its own, as with a one-off event.
- **Email invites and people who have not signed up** are still the design above and
  not built: asking is by handle.
- **A setting changed before a calendar's create has been sent is not sent.** The
  phone folds the change into the queued create, and the server's create takes
  neither `requireApproval` nor `allowMemberInvites`, so the calendar is made with
  approval on and member invites off whatever the phone shows, until the setting is
  changed again. This was so before this change; it shows here because approval
  decides what "Join" does.
- **No screen was seen running.** The data half was run off the phone against the
  built API, as for decisions 55 to 57.

### 7.2 Connections, derived — the v1 mechanism

> **Superseded for v2 by §7.3.** A real friends graph *is* being built, because free/busy
> sharing (§7.6) needs a relationship that exists independently of any shared calendar.
> Derived connections remain the v1 behaviour and, importantly, become the **suggestion and
> ranking layer** underneath the friends graph rather than being thrown away.

The graph already exists implicitly: **anyone you have shared a calendar with**. That yields
a "people you have planned with" list with no social graph, no requests, and no compliance
exposure — and it costs nothing, because the client already holds every calendar it belongs
to in SQLite, member lists included. It is a local SQL query with no backend at all.

That property is why it survives the reversal. A friends feature whose search box opens
empty is a cold-start problem; one that opens already listing the people you have actually
been places with is not. §7.3 uses it exactly that way.

### 7.3 The friends graph (v2)

**Decision reversed, Sept 2026.** §7.2 argued that derived connections were enough. They are
not, once the product wants to answer *"when are we both free for a coffee?"* — that question
concerns two people who may share no calendar at all, so the relationship has to exist on its
own.

**Shape**

```
PK = USER#{ownerId}   SK = FRIEND#{otherId}
    status: 'pending' | 'accepted'
    since
    grants: 'none' | 'busy' | 'full'      # what OWNER lets OTHER see (§7.4)

PK = USER#{targetId}  SK = FRIENDREQ#{fromId}   # inbox item, People surface (§7.5)
PK = HANDLE#{lowercased}  SK = META             # username uniqueness
```

One item per direction, each holding what its **owner grants**. Reading "what may I see of
them?" is a single `GetItem` in *their* partition — deliberately, because it keeps the
authority for a disclosure with the person disclosing rather than mirrored into the viewer's
data where it could drift.

**Discovery is a single search box** over three inputs, with suggestions ahead of results:

| Input | Notes |
|---|---|
| `@handle` | Usernames, unique and lowercased. Needs a reserved list, a change policy (rate-limited, old handle held for a period so a released handle cannot be used to impersonate), and an "@" that is genuinely the identifier rather than decoration. The handle and its claim item arrived early as `&handle` (decision 44, §3.2) with none of that policy: today a changed handle is released at once |
| Email or phone | Stored and matched as a hash, never plaintext. Requires a **"who can find me"** setting, since findable-by-phone-number is not something to default on without asking |
| Suggestions | People you already share a calendar with, ranked by shared calendars and by how many events you have both been Going to. Recency matters more than volume — someone you saw last week beats someone you saw twenty times in 2024 |

The ranking signal is the derived-connections query of §7.2, which is why that work is not
wasted.

**As built on the server, December 2026 (decision 54).** `src/packages/api/src/friends.ts`.
Asking, answering and removing are on the server. Search, suggestions and the `grants`
attribute are not. The phone uses these routes since decision 55, below. One rule reads
a friendship: who may be asked to a one-off event (decision 57, below).

*Why now.* A one-off event lets anybody with a handle be asked by anybody (decision 50),
because the server could not tell a friend from a stranger. The owner was asked on
6 December 2026 who should be able to invite whom and chose: accepted friends can invite
each other, and anybody else can invite a person only if that person has switched on "Let
anyone invite me" in their account, which is off unless they turn it on. That rule needs
friendship where the server can read it. This change is the friendship; the setting and
the rule follow, each on its own.

*What is kept.* The shape above, less `grants`, which has nothing to govern until §7.4,
and less `status`, for the reason in the next paragraph.

```
PK = USER#{me}    SK = FRIEND#{them}       my own yes to them: since, and the handle and
                                           name they had when I gave it
PK = USER#{them}  SK = FRIENDREQ#{me}      the asker's handle and name, requestedAt, ignoredAt?
```

*Two people are friends while each holds a `FRIEND#` item naming the other.* One alone
is a request not yet answered. `areFriends` reads both.

*A side is written by its owner and by nobody else.* Asking writes mine; accepting
writes mine. The other person can delete my side, which is how removing me works, and
can do nothing else to it. So nobody is made a friend by what the other person does:
there is no write of theirs that could. This is why the item has no `status`. The first
version had one, `pending` turned to `accepted` by the other person's accepting, which
is two writes to two items with no transaction to join them. A review before the change
was put up found that every way of stopping or crossing between those two writes left
one side saying something the other did not: a side that said accepted on its own and
went on reading the other person's profile, and a yes that survived the same person's
removal. With presence in place of status there is no second item to keep in step.

The `FRIENDREQ#` item proves nothing. It is what the person asked is shown, and where
an ignored request is remembered.

| Route | What |
|---|---|
| `PUT /v1/me/friend-requests/{handle}` | Asks whoever holds the handle. Answers with their user id, handle and name, and `requested` or `friends`. 404 for a handle nobody holds, 409 for your own, 409 if you have no handle yourself |
| `GET /v1/me/friends` | Three lists: `friends`, `sent` (people I have said yes to who have not) and `waiting` |
| `PUT /v1/me/friends/{userId}` | Accepts the request that person sent. One bare 404 if there is none, whoever is named |
| `DELETE /v1/me/friends/{userId}` | Ends whatever there is: a friendship, my request, or theirs. Always the same answer |

*Asking somebody who has already asked you is a yes.* Two people who each added the
other have both agreed, so they are friends at once. This is also what makes sense of
requests that until now existed on one phone each: when both are sent, the second to
arrive completes the first.

*Accepting is by user id, asking is by handle.* A handle can change hands between a list
being drawn and a button being pressed (§3.2: a changed handle is released at once), and
a yes must go to the person who asked.

*What a stranger learns, and does not.*

- Asking answers with an id and a name, which is what a handle already gave to anybody
  signed in (`holderOf`, and the invite of decision 50). Nothing else.
- It answers the same whether the request is new, was already waiting, or was ignored.
- **An ignored request is never shown as refused.** The owner chose this: it stays
  "sent" on the asker's side for good. Ignoring marks the `FRIENDREQ#` item and keeps
  it, so asking again writes nothing, and cancelling does not remove an ignored one, so
  cancelling and asking afresh does not get round it. The person who ignored can still
  add the asker themselves later, which accepts.
- **Only a friend's profile is read.** The list checks each side of mine against the
  other person's before reading anything of theirs. With theirs there, they are shown
  as they are today. Without it they are shown as the handle and name written on my
  side when I asked or accepted, so nobody follows a person to a new handle by leaving
  a request standing, or by still holding a side after being removed.
- Removing answers the same for a friend, a stranger and an id that is nobody's.
- Being removed is not hidden: the person leaves your list of friends. Hiding it would
  mean showing a friendship that no rule would honour.
- None of it is in a calendar's partition, so none of it reaches a change feed.

*No transactions*, as for invites. Each call is ordered so that stopping after any of
its writes leaves two people who are friends only if both said so:

- **Asking** writes my side, then looks for theirs. If it is there we are friends and
  any requests between us are cleared; if not, a request is left in their list. Two
  people asking in the same moment each write and then read, consistently, so at least
  one of them sees both sides.
- **Accepting** looks for their side, writes mine, and looks for theirs again. The
  second look is for a cancel that crossed the call: if theirs has gone, the side this
  call wrote is taken back, or it would stand for somebody who had withdrawn.
- **Removing** deletes my own side first, and whether there was one decides the rest.
  If I held one, this ends a friendship or my own request: their side goes too, and
  the requests between us are withdrawn. If I held none, the most it can be is their
  request to me: their side is left alone and their request in my list is marked
  ignored. My own side first, because the other order would leave mine standing with
  theirs gone, and their asking again would find it and make us friends without my
  saying so.

Three things follow from those orders and are meant:

- **A removal that stops after its first delete leaves the other person's side
  standing**, as a request the remover is not shown. Sent again, the removal finds no
  side of the remover's and is read as ignoring them. Either way they are not friends
  and the person removed cannot change that alone.
- **Whoever removed can come back by asking**, if the other person's side is still
  there: that person never withdrew. A removal that finished leaves no side, and coming
  back is then an ordinary request.
- **One person's own calls are not put in order.** If my accept and my removal of the
  same person are both in flight, whichever writes last stands. The phone sends its
  queue one write at a time, so this takes two devices or a call that outlived its
  timeout, and what stands is still something I sent.

*Left out of this slice, on purpose:*

- **Nothing limited who may be asked to a one-off event** in this change. Decision 57,
  below, does.
- **No blocking.** Ignoring stops one account asking twice. It does not stop a second
  account, and a person removed may ask again (once, if ignored).
- **No limit on how many requests one account may have waiting**, beyond the API's
  throttle. A request puts the asker's handle and chosen name in front of a stranger,
  which is the same thing an invite does today.
- **Nobody is notified.** A request shows when the phone next fetches the list.
- **No lookup that does not ask.** Finding out who a handle is means sending the
  request. A separate lookup would be one more route answering questions about
  strangers, and the phone can do without it.
- **An ignore that crosses the asker's own cancel is lost.** The request is gone by the
  time the mark would be written, so if they ask again it is shown again, and can be
  ignored again. Marking a request that is not there would let anybody pre-emptively
  hide a stranger's first request, which is a block list by another name and is not
  built.
- **Any rule that depends on friendship must ask `areFriends`**, not read one side.
- **A user id is a ULID, so it gives away roughly when an account was made.** This was
  already true of the invite route and of every member list.

**On the phone, December 2026 (decision 55).** The friends section of
`src/apps/mobile/src/db/repo.ts`, and `sync.ts`.

The phone's `friends` and `directory` tables are now its copy of the server's answer.
People draws from the copy, as every screen draws from SQLite (§5.6). A change is drawn
at once and queued like any other write:

| What the person does | What is queued |
|---|---|
| Adds somebody, from a code or a handle typed into People | `PUT /v1/me/friend-requests/{handle}` |
| Accepts | `PUT /v1/me/friends/{userId}` |
| Ignores, cancels a request, or unfriends | `DELETE /v1/me/friends/{userId}` |

After the push, every sync asks for `GET /v1/me/friends` and replaces the copy with it
(`replaceFriends`), the way waiting invites are replaced (decision 50). A request from
somebody, or their yes to mine, is in no calendar's feed, so this is the only way the
phone hears of either. Requests waiting for an answer count on the People badge, which
is all the notice anybody gets.

*Somebody just added is known only by a handle.* Until the server answers, they are
written down under an id made from the handle (`local:{handle}`). The answer to the
request says who holds it, and every row is moved to the real id and takes the server's
name (`adoptAsked`, which is decision 50's `adoptInvited` and one more step). If the
app was closed before the answer arrived, the list moves them instead.

*A request taken back before it left is taken off the queue, and nothing is sent.* Not
a removal as well, which looks harmless and is not: to the server, a removal from
somebody who holds no side is an answer to the OTHER person's request, and would ignore,
for good, a request this phone had not yet been shown.

*A request that may have arrived stays queued when it is taken back.* The sync counts a
request as attempted from the moment it starts sending, and uncounts it only when what
comes back shows the server did not act on it: a refusal, an answer from in front of the
API, or no connection at all. No answer in time and a 5xx leave it counted. Cancelling a
counted request removes the row on screen and leaves the request on the queue. Sending
it again asks nothing new, and its answer names the person, which is what a removal
needs: the answer finds nobody here wanting it and the removal is queued in the same
transaction that takes the request off (`withdrawIfTakenBack`). So a request cancelled
while it was on its way, or after an attempt whose answer was lost, is taken back
instead of being left standing behind a screen that says it was cancelled.

*A handle that has changed hands.* The phone asks by handle, and the handle it holds for
somebody it knows by their real id can be an old one that somebody else has since taken
(§3.2). Then the request goes to a stranger while the button named a friend, and the
phone cannot know until the answer names a different id. It does not merge the two, which
is what moving one id onto the other would do to every row about them. It takes the
request back, drops the row with the stale handle so the same thing cannot happen twice,
and says so: "&sam is somebody else's handle now, so the request was taken back."
`adoptInvited` (decision 50) now moves only an id made up on the phone, for the same
reason.

*The server's list waits for my own writes.* It is not applied while a friend write is
still queued: the answer was made without that write and would undo what the screen
already shows. The next sync sends the write first.

*Friend writes keep their order*, like every other write. An accept that failed for now
must not be overtaken by the removal queued behind it, or it would arrive second and
undo the removal.

*A 404 is believed only when it is the API's own.* The API's 404 carries `not_found`
and nothing else. One from in front of the API, or from an API too old to know the
route, means this build is ahead of the server: the write is kept, the drain carries on
past it, and the sync is counted as failed so that the retry is spaced out. Every friend
write still to come in that drain waits too, because routes arrive one at a time during
a deploy and a removal must not overtake the accept it was queued behind. Without this,
a build that reached a phone before its routes reached the server would drop every
friend request and tell the person that nobody has that handle.

*Friend writes wait for the profile write*, wherever in the queue it is. Asking needs a
handle on the account, and the queued profile write may be the one that claims it. Sent
first, a request would be refused and dropped, and the one-time send below would lose
every request it was meant to carry.

*Nobody has that handle.* The row goes and the person is told, in the words used for an
invite. Any other refusal is dropped without a word and the list puts the screen right.

*The requests that lived on one phone are sent once.* The owner chose this on 6 December.
Before the first push of a build that has this, every outgoing request on the phone is
queued, and a mark in `meta` (`friends_on_server`) stops it happening twice. Only
outgoing requests: nobody real was ever drawn as a friend or as having asked. When both
people had added each other, the second request to arrive completes the first.

*The example people are never sent and never replaced.* They exist on one phone, and a
handle of theirs might be a real person's.

*`directory` allows a handle once, and the server's answer wins it* from anybody but
the person holding the phone. A request I sent is listed with the handle its person had
when I asked, which can be one that has since become mine, and that person is left out
of the copy sooner than take my own row. Friends are written last, so of two people
listed with one handle the one whose handle was read today keeps it.

*Search still reads the phone.* It finds people the phone has met. Anybody else is
reached by typing their handle, which People offers to add when what was typed is a
handle. Adding sends the request, and that is the lookup: there is no route that says
who a handle belongs to without asking them.

*A search that finds few people offers the invite link.* Under a search of three
characters or more that found two people or fewer, People asks "Not on Cal&der yet?
Invite them to join", small and muted, and the tap shares the person's own link. It is
a question because the phone cannot know: finding nobody means this phone has not met
them, and saying outright that somebody has no account would be a guess.

*Left out of this slice, on purpose:*

- **`grants` stays on the phone** and survives a refresh while the person stays a
  friend. It goes back to nothing when they stop being one, so an old choice is not
  waiting if they come back. It governs nothing until §7.4.
- **An example person hides a real one with the same handle.** With the examples
  loaded, adding `&luke` finds the example Luke and sends nothing. Once the real one is
  in the server's list, theirs is the row that is kept.
- **Somebody with no handle is not drawn.** `directory` has no room for them.
- **The queue does not know whose it is.** A friend write queued under one account and
  sent after another signs in goes out as the second, as every queued write does.
- **A refusal other than "nobody has that handle" says nothing.** The row leaves at the
  next refresh. The server gives two: for asking yourself, which the phone does not
  offer, and for having no handle, which waiting for the profile write avoids unless the
  account's handle was refused, and then the person has already been told to pick another.
- **A stale Cancel on a second device can ignore a request it never showed.** One device
  cancels my request and the other person then asks me; a second device that has not
  refreshed still shows "Asked", and Cancel there reaches a server where I hold no side.
  The phone cannot tell, because one `DELETE` means three things. The fix is on the
  server: the phone saying what it believes it is ending.
- **A cancel that crosses the other person's own request ends both.** If they asked
  after my last refresh, my request makes us friends, and taking mine back removes
  theirs with it. They can ask again.
- **An invite to a one-off event can still go to whoever holds a stale handle.** The
  phone no longer merges the two people when the answer names somebody else, but the
  invite has gone and one person's invite cannot be withdrawn. Since decision 57 it
  is made only if whoever asked is that person's friend or has asked them to be, or
  they let anyone invite them.
- **"Request ready to send" is all a waiting request says.** Nothing tells a person who
  is signed out that it will not go until they sign in.
- **Who may be asked to a one-off event was unchanged** by this. Decision 57, below,
  is the rule, and under it the people whose answer to a friend request is awaited
  are asked like anybody else, with the invite kept until they answer.

**The setting, December 2026 (decision 56).** `openInvites` on the `PROFILE` item,
through `PUT /v1/me/profile`, and a switch in the phone's Settings called "Let anyone
invite me".

This is the second half of the rule the owner chose (decision 54): friends can invite
each other, and anybody else only if the person asked has turned this on. Nothing read
it when it was made. `inviteByHandle` reads it since decision 57, below, and the switch,
which said "Soon only your friends will be able to invite you" until then, now reads:
"Only your friends can invite you to an event. Turn this on to take invites from anybody
who knows your handle."

*Off unless turned on.* Absent is off, and only exactly `true` reads as on, on the
server and on the phone. The server takes it only as `true` or `false`: anything else
is a 400 and the whole write is refused, so a setting that widens who can reach somebody
is never turned on by a client's mistake.

*A field left out is left alone*, as for the name and the handle. A rename never moves
it.

*It is the person's own and nobody else's to read.* It is on `ProfileView`, which only
`GET` and `PUT /v1/me/profile` answer with, and those are always the caller's own. It is
not on `Person`, which is everything a handle gives away. The rule (decision 57) gives
it away in one place, on purpose: an invite refused to somebody who has not asked them
to be friends says "&sam only takes invites from friends", which the owner chose.

*On the phone it is a copy.* The switch is drawn from `meta`, and a change is queued in
the profile write, merged with whatever name or handle is already waiting. The account's
answer replaces the copy at sign-in, whenever Settings opens (it can be changed from
another phone), and after every profile write, from what the server says it now holds
and not from what was sent. Three cases needed thought:

- A change made here and not yet sent outranks the account's answer.
- A profile write refused for its handle (409) is sent again without the handle, and
  the setting goes with the name.
- A write refused whole for something else leaves the switch showing what was asked for.
  Turning it OFF is the case that matters, because the switch would say strangers cannot
  invite me while they can. So the account is asked what it holds.

A different account signing in on the same phone starts with it off, until its own
account answers.

*Left out:* nothing about the setting is in a feed or pushed. A phone that has Settings
closed learns of a change made elsewhere at its next sign-in or its next visit to
Settings, which is enough for a switch that is only drawn there.

**Who may be asked, and when they see it, December 2026 (decision 57).**
`inviteByHandle`, `reaching`, `reachedOf`, `keptInvites`, `keepPlace` and
`spendNonFriendInvite` in `src/packages/api/src/invites.ts`.

This is the rule for asking somebody by name, to a one-off event or to a calendar
(decision 58, §7.1), and the last of the four changes it took (decisions 54 to 56 are
the other three). Before it, one account could put an event's name and its own in front
of any other, as often as it liked.

The owner chose it in two steps. On 6 December 2026: friends can ask each other, and
anybody else only if the person asked has switched on "Let anyone invite me". On
7 December, before it was deployed: somebody you have asked to be friends is not
refused. The invite is kept for them, they are not shown it until they accept, and
until then the request says only how many events and calendars its sender has asked
them to. The same day the owner asked for two limits, which are below.

```text
on(PUT /v1/calendars/{calendarId}/invited/{handle})
  the calendar's id is not an id                   404
  I am not in it                                   404
  it is somebody's own plans                       409
  it is a calendar and I may not hand out its link 403, reason "owners_only" (decision 58)
  nobody holds the handle                          404
  the handle is my own                             409
  they are in it already                           200 "member", nothing written
                                                   (409 "handle_moved" if I meant somebody else)
  I meant a friend of mine, and it is not theirs   409, reason "handle_moved"
  I have not asked them to be friends, and
    they do not take invites from anybody          403, reason "friends_only"
  I meant somebody else                            409, reason "handle_moved"; one of the hour's
                                                   twenty unless they are my friend, and 429 past it
  I am not its owner and an owner removed them     403, reason "removed" (decision 53)
  they are removed, and I said I did not know      409, reason "removed_since"
  we are not friends, and
    they do not take invites from anybody, and
      this would be the sixth thing I have asked
      them to since we were last friends           403, reason "invite_cap"
    I have asked non-friends 20 times this hour    429, reason "invite_rate"
  otherwise                                        200 "invited"; my invite is written
                                                   unless I have one there already
  they were removed while this was on its way      409, reason "removed_since"; my invite is
                                                   taken back

an invite has reached somebody (they are shown it, and can say yes to it) when
  whoever made it is their friend, or they take invites from anybody
```

*Three answers to "may I ask them".* A friend (`between` says "friends": each of the
two holds a side naming the other) and somebody who takes invites from anybody are
asked and shown it. Somebody I have asked to be friends ("asked": I hold a side and
they do not) is asked, and the invite is kept. Anybody else is refused. Being asked BY
somebody is not having asked them: a request waiting in my own list lets me invite
nobody. The setting is the invited person's and is only exactly `true`; having it on
oneself says nothing about whom one may ask.

*Somebody asked is answered exactly as a friend is*, with nothing to say the invite is
being kept. "Asked" covers a request that was left unanswered and one that was ignored
for good, and the server does not tell those apart when it decides (`between` says
why): an asker who was told "kept" in one case and something else in the other would
learn they had been ignored.

*Nothing marks an invite as kept.* Whether an invite has reached the person it is for
is asked each time it is read (`reaching`), from the two friend sides and the setting,
all read consistently. `GET /v1/me/invites` leaves out one that has not, and saying yes
to one is the same 404 as for no invite at all. So accepting the friend request is
what delivers every invite kept behind it, with nothing to write and nothing that can
fall out of step with the friendship. It runs the other way too: an invite from
somebody who stops being a friend is no longer shown or usable, and is back if they are
friends again while the event still stands. Switching "Let anyone invite me" off hides
the invites of people who are not friends in the same way.

*Each asker's invite is their own.* The item is `USER#{invitee}` /
`PENDINV#{calendarId}#{askerId}`, written under a condition so that asking twice
writes once (an owner asking back somebody removed is the exception, and replaces
their own: see "An ask back is checked where it is used"). Until this there was one invite for each person and event, and whose it
was decided whether the person was shown it. A guest the person had not said yes to
could ask first and leave a friend's asking with nothing to write; the first fix had
the friend's replace it, and then a friend who left the event, or stopped being a
friend, took with them an invite somebody else's asking would have delivered. No rule
for whose invite the one item should be was right for everybody, so there is not one
item. Nothing replaces anything, and an invite that has stopped counting is in
nobody's way.

- The person is shown an event or a calendar once, under the earliest invite to it
  that has reached them and still stands (`reachedOf`).
- Saying yes, saying no and leaving use up every invite to it that has REACHED the
  person, whoever made each, and leave one that has not (`forgetReached`). One being
  kept for a request they have not answered was never shown to them, so it is not
  theirs to remove; if it went, the number beside that request would drop as they
  answered, and they could find out what a stranger had asked them to by answering
  one thing at a time and watching it. So a no is a no to everybody they have heard
  from, and the same event can be put in front of them again by a request they accept
  later.
- Something they are in already is not listed, though an invite to it may be left
  over for that reason.
- An owner removing somebody deletes every invite they have to that calendar, shown
  or not (`forgetInvites`, called from `removeMember`).
- The key from before, `PENDINV#{calendarId}` with no asker, is not written any longer
  and is still read, so nothing that was waiting on dev is lost.

*What a request says.* `GET /v1/me/friends` gives each request waiting for me
`invitedToEvents` and `invitedToCalendars`. Not which, when or where. The owner's
wording was "they have invited you to x events and y calendars".

What is counted is what the cap counts: the things in the sender's own tally (below)
for which I still hold their invite and it would still be worth something
(`standing`). Two things follow, and each was a fault before it was built this way.

- *It is never more than five.* It used to count every invite its sender held, and
  the cap is only taken for somebody who is not a friend and does not take invites
  from anybody. Ask twelve times while she takes invites from anybody, or thirty as a
  friend, and once she stops, or the friendship ends, her request said twelve or
  thirty. Those invites were shown to her when they were made. They are hidden now
  and come back with the friendship, as the owner agreed, and the request does not
  promise them.
- *No answer of mine to something I have not been shown moves it.* It used to leave
  out a thing I was already shown, and to drop when I said no to an id. Now it does
  not look at what I am shown, and my own answers do not remove what it counts
  (above). It goes down when its sender calls the event off or leaves it. It is
  nought for somebody who takes invites from anybody, whose invites are listed on
  their own. That setting is the one thing of mine that does move it: switch it on
  and the kept invites are shown to me in full, answer one, switch it off, and the
  number is one fewer (left on purpose, below).

*Two limits, both on asking somebody who is not a friend.*

- **Five things asked of one person while the two are not friends**
  (`KEPT_INVITES_MAX`, in core because the phone says the number too). They are not
  shown those invites, so nothing else would stop a request arriving with fifty.
  Refused with a 403, since only the person's answer changes it. It is the ASKER's own
  tally, an item in the asker's partition (`USER#{asker}` / `ASKED#{other}`: the set of
  calendar ids asked to, §4.3), taken with one conditional write (`keepPlace`): there
  is room, or this calendar already has its place. Events and calendars are counted
  together. The tally only grows. It is deleted when the two become friends
  (`clearRequests` in `friends.ts`), and not when a request is taken back and sent
  again. It is not taken at all for somebody who takes invites from anybody.

  It was first a count of the invites still waiting, and two independent reviews
  showed why that cannot be made safe. Anything that removed an invite moved the
  count, so an asker at the cap could ask again to each event in turn and read off
  which invite had been declined, or which a friend's had replaced. It could be got
  round by asking to events not made yet, and by leaving events and being asked back.
  And as many asks as arrived at once all passed it. A tally of what the asker did
  depends on nothing the other person does, so a refusal says nothing about what
  became of any invite; asking again to the same thing always has its place; and one
  conditional write cannot be passed by asks made at the same moment. The price is
  that calling an event off, or leaving it, makes no room: five is five things asked,
  not five waiting. An ask the hour refuses (below) has taken its place all the same.
  The phone keeps such an ask and sends it again, and the place is there for it.
- **Twenty asks of non-friends an hour, across everybody**
  (`NON_FRIEND_INVITES_PER_HOUR`). The owner confirmed twenty on 7 December. Friends
  are never counted. The count is one item in the asker's own partition
  (`LIMIT#INVITES`, §4.3). Starting an hour and counting on in it are each one
  conditional write, so two asks at once cannot share the last place, and only a later
  hour starts the count again, so an ask stamped in the hour before cannot. Hours are
  the clock's, so a burst across the turn of one can reach twice the limit: a brake,
  not a meter. Refused with a 429, because it is for now.

*Neither limit says anything about an invite already made.* Whether they apply is read
from the friendship and the other person's setting, which is the rule itself. What
they count is in the asker's own partition and nowhere else, and both are decided
before any invite is read or written. Every ask of a non-friend that gets as far as
the hour spends one of it, whether or not anything is then written. So asking again where an invite stands costs one of the
hour, is never refused by the cap, and is answered "invited" whatever became of the
invite.

An ask refused for the friends rule, or by the cap, is not counted towards the hour.

*The refusals say why, and name nobody.* The owner chose this over a silent no, because
a name that vanished from "Invited" with no reason would be read as a fault. Each is
`{ "error": ..., "reason": ..., "detail": ... }` with no id and no name. The reason word
is there because one status has several meanings on this route and the phone must tell
whoever asked which it was. "friends_only" gives away that the handle is somebody's,
which asking them to be friends already tells anyone, and that they have the setting
off; it follows that a stranger who is not refused has learned it is on. "invite_cap"
tells somebody who has asked that the setting is off, which the first of their invites
did not.

*Where the friends rule sits.* After "they are already in", which is about the event
or calendar and is something anybody in it is shown. Before the rule about somebody
who was removed, so that a person who may not ask is told that and nothing else.

*The ids of calendars and events are the phone's to make.* Other people's phones are
sent them and put them in the paths of their own requests: an id with a slash or a
question mark would send somebody's "yes" or RSVP to another route, and a long one
does not fit in a key built from it. So a calendar or an event is not made with an
id that is not capital letters and digits of an id's length (`isMintedId`, in core):
the create is a 400. That is every kind of calendar: a person's own plans is three
letters before their account's id, which the server mints in the same shape.

Rows from before that check may be in the table, so the shape is asked again at each
place an id is handed to somebody OUTSIDE the calendar, who has had no chance to see
what they are joining. There are three. An invite by name: refused before anything
is read or counted, an invite naming such a calendar is never read, and the phone
does not keep one and encodes the id in its answer. The calendar's link: joining by
it is a 404. And the event of a one-off, whose id goes out in the list of invites:
the invite does not stand, so it is not listed, counted or usable, and the phone
does not keep one either. (The fourth review's fix covered the first of these only.)

*An ask can say who it means.* The route's body may carry `userId`. A handle can
change hands between somebody being picked and the queue sending the ask, and an
invite cannot be taken back, so a phone that knows the person's real id sends it and
the ask is refused if the handle is somebody else's (a 409, "handle_moved"). Who is
told so is decided so that the answer cannot be used to try ids against a handle for
nothing, in this order:

- The holder is in the calendar already: told, for nothing. Whoever asks can see who
  is in it.
- The person meant is the asker's own friend: told, for nothing. A friend's handle is
  shown in the list of friends, and this is the usual case, a friend who changed
  their handle. (For one round of fixes this case fell to the next line, and the
  phone said "only takes invites from friends" about a friend.)
- The asker is a stranger to the holder, who does not take invites from anybody:
  "friends_only", whoever they say they mean.
- Anybody else: told, and unless the holder is their friend it is one of the hour's
  twenty (a 429 past it).

It is answered before the rule about somebody removed and before the cap of five, so
it can be said where an ask of the right person would have been refused for one of
those. Nothing is learned by that: both are about the asker's own calendar and the
asker's own tally. It takes no place among the five, since nobody is asked. Somebody
added a moment ago by handle has no real id yet, and for them the handle is all
there is to mean.

*An owner's request says what it knew.* The count below stops a request that is
inside the server when a removal happens. It cannot stop one that arrives after,
because a late request reads the record as it now is, and an owner's request is what
allows for a removal. The phone's queue is what makes a request late: made offline,
or held for the hour's limit while later writes go ahead. So the two requests that
bring somebody back say what their phone knew when they were made.

- *An approval says which request it answers*: `requestedAt` in the body of
  `PUT /v1/calendars/{id}/members/{uid}`, the time of the request as the phone was
  shown it. Approved on one phone, let in and removed from another, asked again by
  link, and the first phone's approval used to answer the new request. Now it is a
  404, the answer for no request. A time and not a count, because the phone is shown
  the time already; two requests by one person cannot be made in one millisecond,
  with a removal between them.
- *An ask says whether the person was removed, as far as the phone knew*: `removed` in
  the body of the ask. An owner's ask of somebody not in a one-off, held while a
  guest brought them in and the owner removed them, used to write an invite the
  person could say yes to. One that says false is now a 409, "removed_since", when
  the person is removed, and the phone tells whoever asked.
  Somebody added a moment ago by handle has no id yet, and their ask says false
  too: a phone with no id for a person has never known them as in the calendar, so
  never as removed from it. (For one round of fixes it said nothing, and was trusted
  as an older build is. It is the usual way to ask somebody new.)
- *For an ask already inside the server*, the invite is written and the person's
  record read again; if they have been removed since the first reading the invite is
  taken back and the answer is the same 409. This is so that whoever asked is told.
  It is not what keeps the person out: see the next paragraph.

A build from before this sends neither, and is taken at its word as it was.

*An ask back is checked where it is used.* The fixes above, and a removal taking a
person's invites away a second time once the mark is on them, all acted after the
invite was written. That is enough for a request at the door, which an owner has
still to approve. It is not enough for an owner's invite to a one-off, which is
itself the way in: a seventh review said yes to one in the two or three round trips
before it was taken back, and again between a removal's mark and its second
taking-away. So what an ask knew is on the invite. An ask back is an ask whose
reading found the person removed, and its invite carries the count of admissions
that reading found (`askedBack`). `standing`, which decides whether an invite is
listed and whether it can be used, lets somebody removed back only on an owner's
invite that says so with the count their record still holds. An invite made before
the removal says nothing. One made knowing of an earlier removal says another
number, since the person has been let in since. Neither is an ask back whatever
order the asking, the removing and the yes come in, and however close together.
An ask back replaces its asker's own older invite, which would otherwise stand in
its place and say nothing. For an ordinary calendar the same holds, and the person
still waits at the door.

An owner's invite written by a server from before this says nothing either, so
somebody removed who was asked back before the change has to be asked again.

*Removing somebody already removed* takes away what is left from before the mark: a
request at the door that does not say the person was removed, and any invite that is
not an ask back of this removal. So a removal that stopped before its last step is
finished by its repeat. What was done since, knowing of the removal, stays: the
person's own marked request, and an owner's ask back. For one round of fixes it took
everything, and a removal queued on one phone before an ask back made on another
undid the ask back when it arrived, with nothing said.

*Removing somebody who has left* removes them (§8.4). That marks a person with no
admission in between, which the count alone does not show, so the write that lets
somebody in allows for a removal only when its caller both allows for one and SAW
it: an approval that read the person as gone and never removed does not bring them
back once they have been.

*An id that has been a calendar is not made into one again.* A deleted calendar's
META goes after thirty days and everything else under the id stays (§8.5), so whoever
re-created the id was owner of what was left and its old members were members of
theirs. That is older than invites by name, but an invite by name is what tells
somebody outside a calendar its id. The create now looks for anybody's membership
under the id: a new calendar has none, since its maker's is written after, and one
with a membership and no META is one that was deleted (a 409). A person's own plans
is left out, since its id is theirs alone.

*Nothing here lets anybody into anything.* The change to asking only refuses or keeps,
the change to reading only hides, and saying yes to an invite that has reached
somebody is the same `admit` it was. Several invites to one thing are still one way
in: `reachedOf` picks one, and it has to pass `standing` like any other.

`admit` itself is narrower than it was. Every way in decides from a record of the
person read a moment before, and a yes or an approval that was slow to arrive, held
up while the person was let in by another one and then removed, used to carry on
from what it had read and put them back. Two conditions on the write stop that, for
the link as much as for an invite by name.

- *The record is the one that was read.* A membership counts the times its person
  has been let in (`admissions`, §4.3), every way in adds one, and the write is made
  only if the count is the one its caller saw. Nobody is removed without having been
  let in first, so a removal the caller has not seen comes with a count it has not
  seen. A count and not a time, so that two things in one millisecond are told
  apart. This is what covers an owner's approval and an owner's own invite, which
  are how somebody removed comes back: the removal they allow for is the one that
  was read, not one made since. (The fourth review's fix was the next condition
  alone, which says nothing once a person has been removed before.)
- *And unless it is an owner's doing, there has been no removal at all.* As before.
  An owner's doing allows for the removal that was read, so a caller that read none
  is held to this too (somebody who had left can now be removed with no admission in
  between, and the count would not show it).

The callers read the record BEFORE the invite or the request they then act on, one
after the other. A removal takes those away before it marks the person, so a record
read first is either from before the removal, and its count is stale, or from after
it, and then there is nothing left to act on.

A request left at the door has the same care. It carries a mark for somebody who was
removed, so that an owner is not shown them as new, and the mark used to come from
the record read before the request was written. It is now also set from a record
read after the writing, and a removal takes away what is at the door a second time
once the mark is on the person. So a yes on its way while its sender is removed
either has its request taken away, or marks it.

A yes that finds nothing it can use, from somebody who is in, is told they are in.
Two yeses sent together used to end with the second told the invite had gone.

*On the phone.*

- A request waiting for me shows "Invited you to 2 events and 1 calendar" beside it in
  People, and on the person's page with "You'll see them once you accept". The numbers
  are kept on the request's row (`friends.invited_events`, `friends.invited_calendars`),
  taken only as whole numbers and only for a request to me, and cleared when I accept.
  The invites arrive with the first sync after that.
- Where guests are picked, somebody who has not answered my request is still offered,
  with "Not a friend yet. They see the invite once they accept your request."
- A refused invite comes off "Invited" and whoever asked is told: "&sam only takes
  invites from friends." in the owner's words, with the handle they typed; that they
  have already invited the person to five things and can invite them to more once the
  request is accepted; that only an owner can invite people to this calendar; or the
  removal's own words.
- An invite refused with a 429 is not dropped, as every other 4xx is. It stays on the
  queue, the drain carries on past it, and the sync counts as failed so that the next
  try is spaced out.
- An invite waits for a friend write that was held back. Asking and accepting are
  queued writes, and the drain holds friend writes back while the profile write is
  queued or a friend route is missing (decision 55). An invite queued after one would
  otherwise be sent first and be refused as a stranger's, about somebody the phone
  already draws as asked or as a friend. So it is held too, and goes in the drain that
  sends the friend write.

*Seven independent reviews.* The first found nothing that let anybody in and four
smaller things, fixed before the rule changed on 7 December. The second, of the kept
invites and the limits, found four faults: the cap got round by asking to events not
made yet, a kept invite swallowing a friend's, both limits answering questions about
other people's invites, and the cap passed by asks at once. The third, of the fixes to
those, found that two of the fixes had moved their faults and not removed them, which
is what led to an invite for each asker and to the tally. The fourth, of that, again
found no way in, and found what is described above: the number on a request with no
bound and answering to what its reader did, a yes that gave away an unseen invite,
ids that were not ids, the slow yes, and the ask that followed a handle. It also
found the reading done one invite after another, so that a crowd of requests could
make one person's list too slow to answer, and that ten cancelled events hid the one
that stood. The fifth, of the fixes to those, found that three of them stopped
short: the slow yes was refused only for somebody never removed before, and an
owner's slow approval not at all; the id check stood at one door of three; and the
counts on calendars asked to were still read one calendar after another, each to
the end of somebody else's calendar. It also found a fault the fixes had made (the
second of two yeses told the invite had gone), a calendar listed again to somebody
already waiting at its door, the handle check answering strangers for nothing, and
four tests and four sentences here that said more than the code did. The sixth, of
the fixes to those, could not get past the count inside one request, and found the
same harm in an owner's own request arriving late (the approval that answered a
later request, and the ask that outlived a removal). It found two faults those fixes
had made: a usable invite hidden behind an old request at the door, and "only takes
invites from friends" said about a friend whose handle had moved. And it found three
older things: removing somebody already removed did nothing, a deleted calendar's id
could be made a calendar again by anybody who knew it, and the link's preview still
counted to the end. The seventh, of the fixes to those, found no way in for a guest,
a member or an outsider and no way round either limit, and got somebody removed back
in on the owner's own ask twice more: through the phone's ask of somebody added by
handle, which said nothing of what it knew, and through the invite of an ask already
inside the server, used in the moment before it was taken back. It found that a
removal arriving late undid an ask back made after it, that removing somebody who
had left first marked nothing, and four lines no test would have noticed losing.
All of that is as described above. No review found a way in for somebody the owner
had not at some time chosen to let in, and a guest cannot undo a removal.

*Left, on purpose:*

- **An older build is refused, and gives the wrong reason.** A build from before
  decision 55 cannot ask anybody to be a friend on the server, so every invite it
  sends is refused unless the person asked has the setting on, and a build from before
  this reads any 403 on this route as "They were removed from this event". This must
  not be deployed before a build with decision 55 is on the phones.
- **Invites waiting when this is deployed stop being shown** until the two people are
  friends, because nobody is anybody's friend on the server before then. They are not
  deleted, and are back when the friendship is made.
- **An ignored request keeps its invites for good.** They are never shown, since the
  request is never accepted, and they are not counted anywhere the person sees. If
  that person later lets anyone invite them, those invites appear with everybody
  else's.
- **Five is for good until the two are friends.** Somebody who has asked a person to
  five things, and whose request is never answered, cannot ask them to a sixth, even
  after all five events have passed or been called off. The owner asked for "a soft
  cap of 5 event invites ... while a friend request is waiting"; counting only the
  invites still waiting is the reading that leaked (above), so this is the stricter
  one, and it is the owner's to overrule.
- **Somebody never asked to be friends is still refused**, and unfriending hides
  invites again. Both confirmed by the owner on 7 December.
- **A refused invite is not sent again** when things change. The person asks again.
- **The phone says nothing of the hourly limit.** An invite refused for now stays under
  "Invited" and on the queue, and because a kept row counts as a failed sync, the
  banner can say Cal&der cannot be reached until the hour turns. Twenty asks of
  non-friends in an hour is far from what the app's screens lead anybody to.
- **The number on a request can go down before it is answered**, when its sender
  deletes an event or leaves one. So somebody watching a request learns that much
  about an event they were never shown.
- **What was shown before and is hidden now is not counted, and comes back.** Invites
  made while two people were friends, or while the person took invites from anybody,
  are hidden when that ends and return with a friendship, in any number, beside a
  request that says at most five. The owner agreed on 7 December that unfriending
  hides invites and does not delete them; deleting them is the other choice.
- **A no is not a no for good.** It removes the invites the person has been shown. One
  kept behind a request they have not answered stays, so accepting that request can
  show them the same event again. The other way round leaked (above).
- **Somebody the server takes invites for can be made to do reads.** A friend can ask
  to any number of things, and each is a few reads when the person's list is fetched.
  They are done twenty-five things at a time, and there is still no bound on how
  many things.
- **What is read of somebody else's calendar stops after three pages**, a megabyte
  each, because it is read in the request of whoever was asked. So the two counts
  on a calendar's card can be short for a very large calendar. And the event of a
  one-off is looked for through three pages of its calendar: its maker, and nobody
  else, can put some three megabytes of cancelled events before it, and then every
  invite to it stops standing until they are deleted. Nothing limits the length of
  an event's text, which is what makes either of those reachable.
- **The phone trusts the server for the shape of an id.** It encodes a calendar's id
  only in the answer to an invite, and puts ids in every other path as they are. That
  is safe while no calendar or event can be made with an id of another shape, which
  is now checked where they are made.
- **Taking invites from anybody shows what was being kept.** Somebody who switches the
  setting on is shown every kept invite in full, with the requests behind them still
  unanswered, and can answer each. That follows from the two halves of the rule, and
  it is the one way their own doing lowers the number on a request. Keeping those
  invites hidden until the request is answered, setting or no setting, is the other
  choice, and the owner's.
- **A hidden invite costs a few more reads than no invite**, so an answer about one
  may take slightly longer. The answers themselves are the same. Not measured.
- **A build from before decision 57's last fixes says nothing of what it knew.** Its
  approvals answer whatever request is there, and its asks are an owner's word
  whenever they arrive. Both need the owner's own late request and the removed
  person's doing.
- **An ask made knowing of one removal can outlive a second.** `removed: true` says
  the phone knew the person as removed, not which removal. Asked back, let in by
  that, removed again, and an earlier copy of the ask still on another phone would
  bring them back once more. The count of admissions would tell the two apart, and
  the phone is not sent it.
- **A request or an invite written in the instant between a removal's mark and its
  second taking-away is taken away too**, though its writer was told it stood. The
  person asks, or is asked, again.
- **A removal that changes anything takes everything.** A removal queued on one
  phone, arriving after the person was asked back, came back and is in again,
  removes them again; and one arriving after they left takes the invites they have
  been sent since. A removal does not say what its phone knew, as an approval and
  an ask now do. It errs towards keeping somebody out.
- **An ask that says nothing is still an ask back**, when it finds the person
  removed: that is every ask from a build before this. Such a build's ask made
  before a removal and arriving after it brings the person back, as it always has.
- **Somebody known only by handle is still asked by handle.** A phone that added them
  a moment ago has no id to mean, and the ask goes to whoever holds the handle when it
  arrives.
- **Several invites to one event are several items.** They are small, and go when the
  person answers or is removed. An event with many guests who each ask the same person
  leaves that many until then.
- **An ask sent twice can be refused the second time while its invite stands.** If the
  first arrived and its answer was lost, and the friendship or the request ended
  before the phone sent it again, the phone is told no and stops drawing the person as
  invited, though the invite is still theirs. Checking for the invite first would tell
  a stranger whether somebody had declined, so the order stays.
- **Only an invite's 429 is kept for later**: any other write the API's throttle
  refuses is still dropped. (A 403 that is not the API's own used to be read by the
  phone as a removal. It is now said to be one only with the server's word for it, or
  as an older server's own 403 with no word, and anything else gets a sentence that
  accuses nobody.)
- **No blocking.** A friend can ask to event after event, limited by nothing but the
  API's throttle. Each invite has to be declined, or the friendship ended.
- **Friend requests themselves are not limited** beyond the API's throttle (decision
  54), so the hourly limit on invites is the only brake on reaching strangers who take
  invites from anybody.

### 7.4 Personal availability and visibility (v2)

This is the feature the graph exists for, and it introduces something the app does not
currently have: **a personal, cross-calendar view of one person's commitments.**

**It depends on native calendar import, and that dependency is the sequencing constraint.**
Free/busy computed only from Cal&der events would report you free on a Tuesday afternoon you have
spent in meetings, and a "when are we free?" feature that is wrong a third of the time is
worse than none. So import comes first (decision, Sept 2026).

Usefully, **import for free/busy is far cheaper than two-way sync.** It needs read access to
the device's calendars and nothing more — no duplicate detection, no recurrence-exception
reconciliation, none of the swamp described in §5.7. It populates a busy index and stops:

```
PK = USER#{uid}   SK = BUSY#{startUtc}#{id}
    endUtc, source: 'uca' | 'device', opaque: bool
```

Blocks carry **no titles** at the `busy` visibility level — the index stores what it must and
the API returns only intervals. Mutual availability is then an intersection of complements
over a window, computed client-side from blocks the viewer is entitled to.

**Three visibility levels, granted per friend, per direction:**

| Grant | What they see |
|---|---|
| `none` | Nothing. The default for a new friend |
| `busy` | Intervals only — no titles, no locations, no attendees |
| `full` | The personal calendar, with titles and locations |

Asymmetry is the point: what you show someone is unrelated to what they show you, and the UI
must make *what they can see of you* the prominent fact rather than the reverse.

**`full` is the highest-risk permission in the product** and is deferred past the rest
(decision, Sept 2026). Even `busy` leaks patterns of life — when you are home, when you are
away, when you are reliably out. Titles and locations are another order of magnitude, and
partner-level calendar access is a well-documented vector in controlling relationships. If it
ships, three things are not optional: a **permanently visible indicator** of who can see what,
**revocation that takes effect silently and immediately** (no "X can no longer see your
calendar" notification that turns withdrawal into a confrontation), and **no lock-in** — a
grant is never something another person can prevent you retracting. Design for that case from
the start rather than discovering it in a support ticket.

### 7.5 The inbox

Pending invites, suggestions awaiting your approval, approve/reject outcomes and join
notifications currently have nowhere to live. "Everything awaiting my attention across all
calendars" is a genuinely new access pattern — it cannot be computed from per-calendar data,
because a pending invite is to a calendar you are not yet a member of.

It is nearly free. The Stream consumer already fanning out push notifications (§2) writes a
`USER#{uid} / NOTIF#{ts}#{nid}` item in the same invocation, with a TTL. One extra write on
events that were already generating a push, and you get a durable inbox that agrees across a
user's devices. `lastReadNotifAt` on the profile gives you the badge.

**Until that is built: Activity from the change feed (decision 62).** The argument above is
about invites, and invites already reach the phone from the server (`GET /v1/me/invites`,
decisions 50 and 58) and are drawn on People. Activity is different: it is only ever about
calendars somebody is already in, and everything that happens in those reaches the phone
through the change feed (§5.2), with who did it. So the phone makes its own Activity items
as it applies a page of the feed, by comparing each event with the row it held:

| The feed brings | Activity says |
|---|---|
| An event this phone had never held, added by somebody else | "Luke added Board games" |
| An event that was active and is now cancelled | "Pub quiz was cancelled" |
| An active event whose time or place is different, unless I said I can't go | "Priya changed the time or place of Dinner" |

Never an item: anything I did myself; what is in a calendar when it first arrives on this
phone, which is its history and not news; anything drawn among my own plans, a one-off
event I was asked to included (decision 52); and a change the server took more than thirty
days ago. Answers to an event, people joining, suggestions, polls and nudges make nothing
yet: the first two were left out as likely noise until asked for, and the rest are not on
the server.

The rule is `activityForEvent` in `@calder/core`, so the server can ask the same question
when it writes `NOTIF#` items. The phone's half is in `apply.ts` and `sync.ts`:

- The row's id is `chg:{calendarId}:{seq}`, the change's own place in the feed, and it is
  written with `INSERT OR IGNORE`. A page applied twice says nothing twice, and nothing
  read becomes unread.
- A calendar is marked as arriving (`activity:arriving:{calendarId}` in `meta`) from the
  first request until its feed has been read to the end, so a first download that stops
  halfway is still a first download when the next sync picks it up.
- A put older than the row held is not compared with it: it describes the past, and the
  phone may not even have taken it.
- One line for an event, not a history of it. A second move replaces an unread first one;
  a cancellation removes an unread move; an event added and moved within one sync is an
  addition only; an event added and cancelled within one sync is nothing.
- Rows made this way are deleted after thirty days.

What this cannot do, and the server inbox will: read state is each phone's own, so an item
read on one phone is still unread on another; and nothing arrives while the app is closed,
because that is push (§2). New rows do reach the lock screen while the app is open, through
the queue that already hands unshown Activity rows to the operating system (§7.3).

### 7.6 One UX wrinkle worth pre-empting

`requireApproval` defaulting to true adds friction at precisely the moment the QR is meant
to delight: someone scans the code while standing next to the owner, and then waits. The fix is
not to change the default — it is to show incoming join requests **live on the invite screen**
while the owner has it open, approvable with one tap. Same policy, no wait, and the owner
keeps control when they are not in the room.

---

## 8. Lifecycles: events, membership and roles

### 8.1 Change suggestions as field diffs

A suggestion stores **what changed**, not a proposed replacement event:

```
PK = CAL#{cid}   SK = SUGG#{eid}#{sid}
    suggestedBy, suggestedAt
    baseVersion                       # the event version this was written against
    changes: [ { field, oldValue, newValue }, ... ]
    status: 'pending' | 'accepted' | 'rejected' | 'outdated'
```

Three things follow, and they are the reason to prefer diffs over whole-event copies:

- The author sees exactly what moved, instead of diffing two versions by eye.
- Changes can be **partially accepted** — take the new time, decline the new venue.
- Two people suggesting *different* fields do not conflict at all. This takes the
  concurrent-edit surface back down after the owner-can-edit-anything decision widened it in
  §5.4.

Stale suggestions handle themselves: if `baseVersion` no longer matches the event, mark the
suggestion `outdated` and show it as such rather than applying it silently. Apply under a
`ConditionExpression` on `version`.

**Who does what**

| Actor | Editing the event | Approving a suggestion |
|---|---|---|
| Event author | Direct | **Yes — the approver** |
| Calendar owner / admin | Direct, no approval needed | No |
| Any other member | Suggestion (unless `allowSuggestions` is false) | No |

Approval authority sits with the **event author alone**. The calendar owner does not approve
other people's suggestions — they simply make the edit themselves, which is the escape hatch
when an author has gone quiet and suggestions are rotting. Attribution via `lastUpdatedBy`
keeps that visible rather than silent.

Suggestions are **visible to all members** but actionable only by the author, so three people
do not independently suggest the same fix.

**Date polls, as built (December 2026).** Nothing above describes them, and the code cites
this section, so what exists is written down here. A poll is an event whose time is still
`tbc` on the server, plus candidate slots and votes that live **only on the organiser's
phone** (`event_slots`, `slot_votes`, and `events.scheduling_mode`: `fixed`, `proposed` or
`open`). The server has no slot or vote items and no route for them, so nobody else can
answer yet; that is listed under "Before real users" in `memory.md`.

What does cross the wire is the event's own time, because that is all the server holds:

- **Settling** ("Go with this one") is an ordinary event edit. The chosen slot becomes the
  event's time and the edit is queued like any other. Until 6 December 2026 it was written
  to the phone and never sent: everyone else kept "Time TBC", and the server's copy could
  replace the organiser's, leaving an event with no time and no poll.
- **Reopening** is also an event edit, back to `tbc`, by whoever may edit the event. The
  slots and votes were kept when the poll closed and come back as they were. Who could add
  times is kept in a phone-only column, `events.poll_mode`, written whenever
  `scheduling_mode` stops being a poll; a poll closed before that column existed reopens as
  the organiser's own options, the narrower of the two.
- An event that is `tbc` with no poll running is what every poll looks like on a second
  phone. Whoever may edit it is offered "Start a poll" and "Set the time" there, so the
  state is never a dead end.

### 8.2 Cancel, then delete

Events are not deleted outright. The lifecycle is `active → cancelled → deleted`, and
**delete is only available once an event is cancelled** — which makes accidental destruction
of an event several people have organised around effectively impossible.

- **Cancelling** (event author or calendar owner) sets `status: cancelled`. The event stays
  visible, struck through, and disappears from view some time after its end date. RSVPs are
  retained, so un-cancelling restores the picture intact.
- **Deleting** is a second, deliberate act available only on a cancelled event. It writes the
  tombstone described in §5.4, TTL 90 days, so offline clients converge.

**Notifications this creates** (both ride the existing Stream fan-out and `NOTIF#` items of
§7.3, so neither costs anything new):

| Event | Who is told |
|---|---|
| Event cancelled | Everyone holding an RSVP on it, whatever their answer |
| Event deleted by the calendar owner | The event's author |

The second one matters: the calendar owner can remove someone else's event, and the person
who created it should never simply find it gone.

### 8.3 Roles

Two roles, not three: **`owner`** and **`member`**, with **multiple owners permitted**.

Owners may approve joins, remove members, edit, cancel and delete any event, delete the
calendar, and promote or demote other owners. Members do member things. There is no separate
admin tier — multiple owners covers the case it existed to solve, and it retires the
"inactive owner leaves the calendar unadministrable" problem entirely.

One consequence to surface in the UI rather than discover: **any owner can demote any other
owner, including whoever created the calendar.** Ownership is flat, so promoting someone is a
full transfer of control, not a delegation. Warn at the moment of promotion.

### 8.4 Leaving and removal

**What leaves with you, and what stays**

Events you created belong to the group; your attendance belongs to you. So leaving removes
your **RSVPs** and **availability** — you are not going, and you are not there — while the
**events you created remain**. A trip itinerary should not collapse because one person left
the group chat, and your Going/Maybe persisting in a calendar you have left would be a
privacy problem in its own right.

Events by a departed member carry a banner — *"The person who added this has since left the
calendar"* — and give owners two options: remove it, or **claim it**.

Removal follows the ordinary §8.2 path (cancel, then delete); it is not a special-case hard
delete. The banner itself needs no new schema, since membership status is already synced to
every client and the banner is a local join.

**Claiming matters more than it first appears.** Under §8.1 the *event author* is the only
person who can approve suggestions, so an orphaned event is not merely unattributed — it is
frozen: no member can propose a change that anyone is empowered to accept. Claiming
reassigns `createdBy` to the claiming owner and makes the event editable by the group again.

- **Only owners may claim**, and only while the current author's membership is not `active` —
  condition the write on both.
- **The original author is preserved** in `originalCreatedBy`, so the event reads "Added by
  Sarah · now managed by James". Rewriting history silently would sit badly beside the
  `lastUpdatedBy` transparency established in §4.3.
- The claim is an ordinary versioned write and lands in the change log, so it appears in the
  event's history. It generates **no notification** — this is housekeeping, not news.
- If the original author later rejoins, the event stays with whoever claimed it. Automatic
  reversion would surprise both of them.

**Membership is soft-deleted**, `status: 'left' | 'removed'`, for the name-resolution reason
in §4.5. The GSI1 attributes are dropped so the calendar disappears from that user's list.

**Removal does not permanently bar someone.** A removed user holding a valid link may rejoin
(decision, Sept 2026) — the deliberate trade being simplicity over enforcement, with owners
kept informed rather than the system keeping a ban list.

Two safeguards make that trade safe rather than merely simple:

- Owners are notified when anyone joins via an invite link, so a rejoin is visible
  immediately and the response — remove again, or rotate the link — is one tap.
- `wasRemoved` persists across a rejoin, and **forces the join through approval regardless of
  the calendar's `requireApproval` setting**. With approval on by default this changes
  nothing; with `requireApproval: false` it is the difference between an owner reacting after
  the fact and deciding at the door. Their previous removal is shown in the approval prompt.

`left` and `removed` therefore remain distinct states — not because removal blocks anything,
but because the two carry different meaning in that prompt and in the audit trail.

An owner's removal of somebody who has already left makes them `removed`, with the mark
(decision 57, a seventh review). The removal was asked for while they were in, and their
walking out a moment before it arrived is not an answer to it: recorded as done with nothing
marked, any guest of a one-off could ask them straight back. Leaving by itself still marks
nothing.

**Owner departure.** An owner may leave freely while other owners remain. Only when leaving
would take the calendar to **zero owners** are they required to nominate a successor first.
An owner leaving a calendar where they are the last member deletes it, with the confirmation
that implies.

### 8.5 Deletion

**Calendars** get a **30-day restorable soft delete** — `status: 'deleted'` plus a TTL. The
data stays queryable for restore and then expires on its own. "The owner deleted our holiday"
is otherwise unrecoverable, and the mechanism costs nothing.

**Account deletion** (the GDPR path in §9) resolves as pseudonymisation rather than
destruction:

| Data | Fate |
|---|---|
| Profile, notifications, pending invites | Deleted |
| RSVPs, availability | Deleted |
| Memberships | `status: 'removed'`, `displayName` → "Deleted user", avatar dropped |
| Events they created | **Retained**, attributed to an id that no longer resolves to a person |
| Change-log `actorId` | Actively anonymised — do not rely on the 90-day TTL to satisfy an erasure request |

Retaining events is the important product decision, and it belongs in the privacy policy in
plain words: the alternative reading — one person deleting their account destroys a group's
trip — is considerably worse for everyone else in that calendar.

**New notification types** from this section, all riding the existing fan-out: someone joined
via an invite link (to owners), you were removed from a calendar, you were made an owner,
your ownership was revoked, a calendar you were in was deleted.

### 8.6 Explicit non-goals

Recorded so they read as decisions rather than oversights:

- **No comments or discussion threads on events** (decision, Sept 2026). Groups will argue
  about the venue in WhatsApp, and competing with the group chat is not a fight worth
  picking. Revisitable later; deliberately absent now.
- **No plus-ones / `guestCount` on RSVPs** — real for gigs and parties, deferred to v2
  because it complicates every "who's going" surface.
- **No email/password authentication** — Apple and Google only for v1 (§3.2), with
  email/password considered for v2.

---

## 9. Security and privacy

- **Attendance visibility is enforced structurally**: RSVPs live under `CAL#{cid}`, and
  every read path begins with the membership check (pattern 2). There is no query that
  returns one user's RSVPs to anyone but that user (pattern 13 is scoped to `USER#{uid}`).
- Least-privilege IAM per function; use `dynamodb:LeadingKeys` conditions where the key
  prefix is known.
- Customer-managed KMS key for the table; PITR on; AWS Backup with a retention policy.
- WAF on CloudFront (rate-based rules, bot control on the invite endpoints); per-route
  throttling on API Gateway.
- **GDPR deletion**: a Stream-driven job, resolving as pseudonymisation rather than
  destruction — the exact disposition of each data class is in **§8.5**, which supersedes
  any earlier summary. Document the change-log tombstone retention (90 days) and the
  retention of events authored by deleted users in the privacy policy; both are
  lawful-basis questions, not just technical ones.
- Secrets in **Parameter Store** (materially cheaper than Secrets Manager at this volume).
- Note that not storing Google/Microsoft OAuth refresh tokens (§5.6) removes your single
  largest potential breach liability. That is the strongest argument for device-side sync.

---

## 10. Indicative cost

Prices are us-east-1, checked September 2026 — verify before quoting, and note eu-west-2
(London) runs a little higher.

**At ~1,000 monthly active users**

Effectively free. Cognito's 10,000 MAU free tier covers it, DynamoDB and Lambda round to
pennies, CloudFront's perpetual free tier covers the traffic. Realistically **$5–20/month**,
most of it Route 53, CloudWatch Logs and a NAT-free VPC you should not create.

**At ~100,000 monthly active users**

| Service | Assumption | Est. / month |
|---|---|---|
| DynamoDB | 6M writes (+GSI), 60M eventually-consistent reads, ~80 GB | ~$30 |
| API Gateway HTTP API | 30M requests | ~$30 |
| Lambda (arm64) | 30M invocations, 512 MB, ~80 ms | ~$22 |
| CloudFront + S3 | ~500 GB egress, festival bundles + media | ~$15 |
| SNS/Pinpoint push, IoT Core | notifications and live updates | ~$10 |
| CloudWatch, X-Ray, backups | 14-day log retention | ~$30 |
| **Subtotal (compute + storage)** | | **~$140** |
| Cognito — **Lite** tier | 90,000 billable MAU | ~$495 |
| Cognito — **Essentials** tier | 90,000 billable MAU | ~$1,350 |

The point of the table: **your backend costs about $140/month at 100k users, and your
identity provider costs three to ten times that.** Compute is not where the money goes.
Choose the Cognito tier deliberately, and keep auth behind an interface so you can move.

---

## 11. Alternatives considered

| Option | Verdict |
|---|---|
| **Aurora Serverless v2 (Postgres)** | Genuinely tempting — relational modelling is easier to evolve, and ad-hoc queries are free. But there is a capacity floor even at minimum ACU, scale-to-zero resume latency is user-visible, and Lambda needs RDS Proxy. Choose this if you expect complex relational reporting to be core. You do not. |
| **AppSync (GraphQL) + DynamoDB** | Strong fit: subscriptions solve realtime without IoT Core, and the mobile client gets a good caching story. Costs more per operation and adds a resolver layer to learn. **Worth revisiting** if live collaborative editing becomes central. |
| **API Gateway REST API** | 3.5× the price of HTTP API for features (API keys, request validation, WAF-per-stage) you do not need yet. |
| **ECS Fargate + containers** | Cheaper per request at very high *sustained* volume, but carries idle cost and ops burden. Revisit if you ever exceed ~200M requests/month. |
| **DocumentDB / MongoDB Atlas** | Minimum cluster cost with no offsetting benefit here. |
| **Firebase / Firestore** | The honest non-AWS answer. Its offline persistence and realtime listeners would save you *months* on §5, which is the hardest part of this build. Counterarguments: read-heavy cost at scale, weaker analytical story, and a platform you cannot decompose later. Worth a deliberate hour of evaluation rather than a reflexive dismissal. |
| **OpenSearch for festival search** | Serverless OpenSearch has a high monthly floor. Client-side search over downloaded bundles is faster, free, and works offline. Revisit only if the catalogue outgrows what a phone can hold. |

---

## 12. Build order

1. **Foundations** — Terraform repo and remote state (§3.6), three accounts, GitHub Actions
   with OIDC, Cognito pool, one table, one Lambda, one route end to end.
2. **Core loop** — calendars, membership, roles, events, RSVP, and the event lifecycle of
   §8 (suggestions as diffs, cancel-then-delete, claiming). Online only. Prove the
   single-table model against the access-pattern list in §4.4 before it is expensive to
   change.
3. **Offline + sync** — SQLite mirror, change log, delta endpoint, mutation queue. Budget
   more time than feels reasonable; this is the part that determines whether the app feels
   good.
4. **Invites and membership lifecycle** — signed QR tokens, direct invites and pending
   records (§7.1), approval queue, leaving, removal, ownership transfer (§8.4).
5. **Native calendar export** — one-way Cal&der → native, plus ICS feeds.
6. **Festivals** — one source end to end (Skiddle or Ticketmaster), bundles, the
   copy-into-calendar flow from §6.1. Legal review *before* this step, per §6.4.
7. **Push notifications and the inbox** — Stream fan-out to SNS/Pinpoint, writing
   `NOTIF#` items in the same pass (§7.5). Derived connections list (§7.2) comes free with it.
8. **Availability toggle** — arrival/departure per §4.2, trivially additive by then.
9. Later, together: **promoter self-service** and the **public catalogue + SEO** (§6.4).
   Deferred by decision; they ship as a pair, since the promoter relationships are what make
   public republication defensible. Build step 6 still carries the §6.5 obligations.
10. Later: two-way native sync, live in-app updates.

---

## 13. Open questions

1. ~~Cognito tier~~ **Resolved (5 September 2026): Lite, and build our own auth if it stops
   being enough.** The federation worry does not apply — Apple and Google are **social**
   identity providers in Cognito and bill exactly like direct sign-ins, with the full
   10,000-MAU free tier. The $0.015 rate with 50 free MAUs is for **generic OIDC and SAML**
   only. That distinction is a setting, not a consequence: configuring Apple as the built-in
   Sign in with Apple provider and configuring it as a generic OIDC provider give an
   identical login experience and a 100x difference in the bill. Use the built-in one.

   Lite costs nothing to 10,000 MAU, then $0.0055 for the next 90,000 and $0.0046 beyond:
   $220/month at 50,000 and $495/month at 100,000. Decision 40's choice of the ID token is
   what keeps us off Essentials, which would be $1,350/month at 100,000.

   **Trigger for revisiting: $220/month, which is 50,000 MAU** (decision 42). At that point
   compare against running auth ourselves. The case is better than it usually is, because v1
   has no passwords: no credential storage, no reset flow, no login to rate-limit. What is
   left is the code-with-PKCE exchange against two providers, verifying their `id_token`
   against cached JWKS, and issuing our own — signed by a KMS asymmetric key with a static
   JWKS on CloudFront, which keeps API Gateway's native authoriser and changes no handler.
   Roughly $15/month in compute against $220 and rising.

   What we would be taking on: Apple's client secret is a JWT we sign ourselves, valid six
   months at most, so it has to be regenerated on a schedule or sign-in stops for everyone
   on a date nobody has written down. Plus refresh-token rotation and reuse detection, our
   own signing-key rotation, nonce and state validation, and account linking.

   The swap stays cheap because of decision 27: nothing in the table is keyed on Cognito's
   `sub`, only on our own ULID, and the `IDENTITY#{sub}` mapping absorbs a change of issuer.

   Bring it forward if a feature-plan gate bites again. Passkeys or device-level session
   control push Cognito to Essentials or Plus, and at $1,350–1,800/month at 100k MAU the
   comparison stops being close.
2. ~~Region~~ **Resolved:** **eu-west-2 (London)** — UK latency and data residency. Note
   prices in §10 are us-east-1 and London runs a little higher; re-cost before quoting.
3. **Festival licensing** — which sources permit caching and redistribution? Blocks §6.
4. **Change-log retention** — 90 days assumed. How long can a user plausibly be offline
   before a full re-sync is acceptable?
5. **Group size ceiling** — is a shared calendar 10 people or 500? Above ~500 members the
   "one query returns everything" pattern (3) needs pagination.
6. ~~Do promoters get write access at launch?~~ **Resolved:** no — deferred past v1, with
   the public catalogue (§6.5).
7. ~~Is `artist` a first-class entity?~~ **Resolved:** yes — minimal form in §6.6 (ULID plus
   alias item), with entity resolution deferred.
8. ~~Recurring events — are they in v1?~~ **Resolved:** yes, in the create dialog, with
   per-occurrence RSVPs and series-aware sync (§5.5).
9. ~~Web app scope for v1~~ **Resolved:** the v1 site is a **thin acquisition surface** —
   the invite preview of §3.5, a landing page, and store links. It opens the app directly
   when installed (universal link, invite pre-populated); after a fresh install the user
   returns and taps the link again, per decision 3 in §14. It is deliberately not a planning
   surface — that arrives with the catalogue (§6.4).
10. **The app still needs a name.** "Unnamed Calendar App" / `Cal&der` stands for now, by
    decision — not an oversight.

---

## 14. Decisions log

Taken during the design session of 2 September 2026, and added to as building changes what
the design was assuming. Recorded so that later readers can tell a decision from an
assumption, and an amendment from a mistake.

| # | Decision | Section |
|---|---|---|
| 1 | Single DynamoDB table, on-demand; HTTP API + Lambda arm64 | §4.1, §3.3 |
| 2 | Membership as discrete items, never a map on the calendar record | §4.5 |
| 3 | Expo/RN for mobile, separate Next.js for web, shared `packages/core` | §3.1 |
| 4 | Festival is a catalogue object; picking a set **copies** it into a calendar | §6.1 |
| 5 | Promoter surface and public SEO catalogue deferred past v1, shipping as a pair | §6.4, §6.5 |
| 6 | Artist entity kept in v1 as ULID + alias item; entity resolution deferred | §6.6 |
| 7 | One rotating share link per calendar, plus addressed pending invites | §7.1 |
| 8 | ~~Connections derived; no friends graph~~ **Reversed** — see 29 | §7.2, §7.3 |
| 9 | `requireApproval` default true, **no exceptions** — even the owner's own invitees | §7.1 |
| 10 | No public or discoverable calendars | §4.3 |
| 11 | Suggestions stored as per-field diffs; the **event author alone** approves | §8.1 |
| 12 | Cancel before delete; owners included | §8.2 |
| 13 | Two roles only — owner and member — with multiple owners permitted | §8.3 |
| 14 | Leaving keeps your events, removes your RSVPs and availability | §8.4 |
| 15 | Removal is not a ban; `wasRemoved` forces approval on rejoin instead | §8.4 |
| 16 | Orphaned events are claimable by an owner, preserving `originalCreatedBy` | §8.4 |
| 17 | 30-day restorable soft delete on calendars; account deletion pseudonymises | §8.5 |
| 18 | Home tab user-selectable, defaults to Agenda; event-first then invite | §3.5 |
| 19 | Read-only local access when auth expires offline; encrypted local mirror | §5.6 |
| 20 | ±30 days on first sync; sync banner carries staleness and queued count | §5.6 |
| 21 | Apple + Google SSO only for v1; no email/password | §3.2 |
| 22 | No comments, no plus-ones | §8.6 |
| 23 | Recurrence in v1; RSVPs per occurrence; overrides not exception lists | §5.5 |
| 24 | "All upcoming" RSVP is one series-default item with `effectiveFrom`, never a fan-out | §5.5 |
| 25 | Region: eu-west-2 (London) | §13 |
| 26 | v1 website is a thin acquisition surface only, not a planning surface | §13 |
| 27 | User id is a self-minted ULID, not Cognito's `sub`; no identity pool | §3.2 |
| 28 | ~~Terraform for infrastructure, with Lambda code deployed separately by CI~~ **Amended** — see 37 | §3.6 |
| 29 | Real friends graph in v2, with @handles; derived connections become its ranking layer | §7.3 |
| 30 | Discovery is one search box: handle, hashed email/phone, and mutual-calendar suggestions | §7.3 |
| 31 | Free/busy sharing needs native calendar **import** first — import only, not two-way sync | §7.4 |
| 32 | Per-friend, per-direction visibility: `none` / `busy` / `full`; `full` deferred past v2 | §7.4 |
| 33 | Two header surfaces: People is a destination, Activity is a feed; badges count only what awaits you (the bell's count was changed by decision 61) | §3.5, §7.5 |
| 34 | Landscape day view on the day screen only; app portrait-locked elsewhere | §3.5 |
| 35 | One pre-filled event draft with several sources: manual, natural language, pasted link, opened `.ics`, native import | §3.5 |
| 36 | `allowMemberEvents` (default true) — contributing and editing someone else's contribution are separate permissions | §4.3, §8.1 |
| 37 | Terraform owns the Lambda bundle until deploys outpace infrastructure changes; amends 28 | §3.6 |
| 38 | A delegated DNS zone per environment in its own account; the apex stays with the site | §3.6 |
| 39 | A dev-only admin-password Cognito client, so the JWT authoriser can be proved to accept as well as reject | §3.2 |
| 40 | The API validates the ID token, not the access token, so the ULID claim works on the Lite plan; amends §3.2 | §3.2, §13 |
| 41 | The ULID is minted lazily in Pre Token Generation, not in Post Confirmation | §3.2 |
| 42 | Cognito on Lite; revisit against self-hosted auth at 50,000 MAU (~$220/month), or sooner if a feature plan forces an upgrade | §13 |
| 43 | A resource's existence is gated on declared intent, never on whether a credential is present; identifiers come from SSM under a `public` prefix the CI plan role may read | §3.2, §3.6 |
| 44 | Display name and handle are account-held on the profile item; handle uniqueness is a conditional put on a `HANDLE#{handle}` claim, 409 when taken | §3.2 |
| 45 | Uploaded pictures are private: one bucket with no public path, a presigned POST to send, and a five-minute link signed only for members of the calendar. Replaces the public `/media/*` path. Compression is on the phone, not in a Lambda | §3.4 |
| 46 | Tickets held for other people ride on the holder's RSVP item as `ticketsFor` and `spareTickets`; their own stays `ticketStatus`. A ticket held for a member counts as that member's; one for somebody outside the calendar is a spare | §4.3 |
| 47 | An event's photo is an uploaded picture like a cover: set as `imageKey` by whoever may edit the event, read by every member of its calendar. The profile picture is not, because it belongs to an account and not a calendar, so who may see it is a separate decision | §3.4 |
| 48 | A person's own plans is its own kind of calendar, told by its id (`OWN{userId}`) and by nothing stored: nobody is invited to it, it never collects arrivals, and it cannot be deleted. The server enforces what it can see (`collectAvailability` and `allowMemberInvites` stay false; a join route must refuse it); once signed in, every install of an account treats the derived calendar as its own plans | §4.3, §7 |
| 49 | The invite link is an opaque random token made by the server, not a signed one: kept in `INVITE#{sha256(token)}` with the token itself so every inviter is shown the same link, live only while the calendar's `inviteId` names it, and never in the change feed. Joining takes the token alone, in a request body. Every way into a calendar ends in one function that refuses a person's own plans and always makes a member. Amends §7 | §7, §7.1 |
| 50 | A one-off event is kept in a calendar of its own that is never shown as one, told by its id (`ONE` + ULID) and by nothing stored. It has no link and cannot be given one. People are asked to it by `&handle`, as a `PENDINV#` item under their own user, which counts only while the calendar is active, the asker still owns it and it holds an event that is not cancelled. Accepting ends in the same one function as every other way in. Friendship is not on the server yet, so anybody with a handle can be asked. Who may ask was widened by 53 | §4.4, §7.1 |
| 51 | "Are you going?" is asked on every event except in a person's own plans, and on a one-off event nobody has accepted yet. A calendar made to share asks even while its maker is the only member, where it used to hide the question from any calendar of one: new calendars looked broken beside the example ones, which arrive with members. Who else is going still waits for somebody else. **A trial** (owner, 6 December 2026), which may be reversed; the rule is `asksAttendance` in `@calder/core`, so reversing it is one line | §5.5 |
| 52 | A one-off event is DRAWN in each guest's own plans and still KEPT in its own hidden calendar (decision 50). An invite not yet answered is drawn there as well, and answering it Going or Maybe is what accepts it. The owner asked for it to "live in each person's 'my own plans' calendar"; a copy per person would have to be kept in step, and sharing an own-plans calendar would let guests read each other's diaries (decision 48), so each phone lists the one shared event among its owner's plans and nothing is copied. An invited person is in only once they answer. Later slices, agreed in outline and not built: any guest may invite, and the event may be moved to a shared calendar, where guests who are not members keep it in their own plans. | §7.1 |
| 53 | Anybody in a one-off event may ask others to it, not only whoever made it, and a guest may leave. The owner asked for it: "anyone can invite any user to that event". The person asked still says yes themself and comes in as a member through `admit`. An invite counts only while its asker is still in the event, so a guest's invites go when they leave or are removed. Asking back somebody who was removed stays with the maker, because accepting skips approval and a guest could otherwise undo a removal. An invite that no longer counts was replaced by a new asking, until decision 57 gave each asker their own | §7.1 |
| 54 | Friendship is kept on the server, one `FRIEND#` item per side in each person's own partition, written only by that person, and two people are friends only while each holds one naming the other. There is no status for the other person to turn over, because that needed two writes with no transaction between them. A request is asked by `&handle` and accepted by user id; asking somebody who has already asked you accepts. An ignored request is never shown as refused and cannot be asked again, and only a friend's profile is read: anybody else is shown as the handle and name they had when the side was written. The owner chose (6 December 2026) that friends may invite each other to a one-off event and anybody else only if the person asked has switched on "Let anyone invite me"; that rule and the setting are separate changes, and until they land decision 50's "anybody with a handle" still holds. | §7.3, §4.2, §4.4 |
| 55 | The phone's friends are a copy of the server's answer, replaced whole at each sync, and adding, accepting, ignoring and removing are queued writes. Somebody added is asked by handle and held under a made-up id until the server names them. A request taken back before it left is taken off the queue and no removal is sent, because the server reads a removal from somebody who holds no side as ignoring the other person's request; one that may have arrived stays queued and is taken back by id when its answer comes. An answer naming a different person from the one the phone meant (a handle that changed hands) is taken back and never merges the two. The list is not applied while a friend write is queued, a 404 that is not the API's own keeps the write, friend writes wait for the profile write, and the requests that lived on one phone are sent once (the owner's choice, 6 December 2026). The example people are never sent | §7.3 |
| 56 | "Let anyone invite me" is `openInvites` on the profile, off unless turned on, set through `PUT /v1/me/profile` and taken only as `true` or `false`. It is the person's own to read: it is on the view of one's own profile and on nothing shown to anybody else. The phone keeps a copy to draw its switch from and takes the account's answer at sign-in, when Settings opens and after each profile write. Nothing read it when it was made; the rule that does is decision 57 | §7.3, §4.3 |
| 57 | Who may be asked by name, and when they see it. A friend, or somebody who has switched on "Let anyone invite me", is asked and shown the invite. Somebody the asker has asked to be friends is asked and answered the same, and the invite is kept: whether an invite has reached a person is worked out each time it is read, from the friendship and the setting, so accepting the request delivers it with nothing written, and until then the request says only how many events and calendars its sender has asked them to. Anybody else is refused with a 403 that says why and names nobody. Each asker's invite is its own item (`PENDINV#{cid}#{asker}`), so nobody's asking replaces or blocks anybody else's, and the person is shown a thing once, under the earliest invite that has reached them. No more than five things may be asked of one person while the two are not friends: the asker's own tally (`ASKED#{other}`), one conditional write, which only grows and goes when they become friends, so a refusal says nothing about any invite. The number beside a request counts that tally, so it is never more than five, and no answer to something the person has not been shown moves it: their yes, no or leaving removes only invites they have been shown. No more than twenty non-friends may be asked in an hour (one counter item under the asker; a 429, which the phone keeps and sends again). The owner's choices of 6 and 7 December 2026; the shape of the cap came out of seven independent reviews, and so did `admissions`, the count on a membership that a write letting somebody in must find as its caller read it, the two things an owner's request now says of what its phone knew (which request an approval answers; whether an ask knew of a removal), and `askedBack`, the count an owner's invite to somebody removed must carry to be what brings them back, checked where the invite is used | §7.3, §7.1, §4.3 |
| 58 | A named person can be asked to an ordinary calendar, and the invite is the calendar's link addressed to one person: only whoever may hand out the link may ask, saying yes goes through the calendar's approval exactly as the link does (a join request where an owner approves, straight in where not), the invite stands only while its maker may still invite, and somebody removed is asked back by an owner only. Who may be asked, the kept invites and both limits are decision 57's, with calendars counted beside events. Same routes as a one-off event's invites; a person's own plans takes none. The owner asked for it on 7 December 2026 | §7.1, §7.3 |
| 59 | Search is one icon in the bar of each tab, and it opens on the screen it is on, not on a page of its own: a field appears over the tab, the tab stays as it was until something is typed, and what is found then takes the list's place. On Agenda it finds events by name or place, across all of time. On Calendars it finds calendars by name, then by who is in them, then by when they are, in that order and each calendar once, and under those the events that match, headed as events. It reads only what the phone already holds, so it works offline and needs no route; the rules are in `@calder/core` (`search.ts`) and tested there. The icon stays in the bar and nothing is pushed because the owner asked for exactly that after seeing a version that opened a search page. | §3.5 |
| 60 | On People, invites to an event and invites to a calendar are two sections, "Event invites" then "Calendar invites", not one list. Saying yes to an evening and joining a shared calendar are different sizes of yes, and in one list only a button's wording told them apart. Events stay first because they are dated. A section with nothing in it is not drawn, and with no invites at all there is one line saying so. Drawing only: the tables, the answers and the People badge are unchanged. From the owner's notes on build 7 | §7.1 |
| 61 | The bell counts everything in Activity that has not been read, news as well as what needs an answer. It counted only what needed an answer (decision 33), and in testing on build 7 that read as notifications waiting behind a bell with no number. Opening Activity still reads everything there, so the number means "new since you last looked". The People badge is unchanged: it counts what awaits an answer, and stays until it is answered. "Needs you" still leads the Activity screen. This is counting on the phone only; nothing puts items into Activity from the server yet (§7.5, build order step 7), so until that exists a phone shows a number only for what the phone itself made | §3.5, §7.5 |
| 62 | Until the server inbox exists, the phone makes its own Activity items from the change feed. Activity is only about calendars somebody is already in, and the feed already brings every change in those with who made it, so nothing has to be stored on the server for the bell to have something to count. Three things are news, from somebody else: an event added, an event cancelled, and an event whose time or place changed (kept from anybody who said they can't go). Never news: what I did myself, a calendar's contents when it first arrives, anything among my own plans, one-off events included. The rule is in `@calder/core` so the server can reuse it; read state is per phone and nothing arrives while the app is closed, which is what the server inbox and push are still for | §7.5 |
| 63 | On an iPhone, Settings asks which map app places open in: Apple Maps, Google Maps or Waze. Android is not asked, because its `geo:` links already hand the choice to the phone. The other two are opened by the https links their makers publish as app links (`www.google.com/maps/search/` and `waze.com/ul`), not by `comgooglemaps://` or `waze://`: iOS hands such a link to the app when it is installed and to the browser when it is not, so there is no list of other apps to declare in the build, no asking whether one is installed, and no fallback to write. The choice is kept on the phone like the appearance, since the app somebody has is a fact about that phone. No row means Apple Maps, which is what every phone did before. From the owner's notes on build 9 | §3.5 |
| 64 | Dev has a second way in, for testing as two people: "Sign in as a test user", an account an administrator made, signed in by email and password on the pool's own page. A simulator has no Apple ID, and seeing an invite leave one person and reach another needs two. One setting (`password_sign_in_enabled`, on in dev only) adds the pool's own page to the app's client and stops anybody but an administrator creating a pool user, so nobody can give themselves one; arriving through Apple is unaffected. The app shows the button only where `/v1/config` lists that way in, so no build carries it anywhere else, and it goes through the same sheet and code exchange as Apple. A button that signed in with nothing to type was refused: in a public repository it is a way into dev for anybody. This is the exception to "no passwords" (§3.2, §8.6), not the end of it. With it, a different account signing in on a phone starts clean: the last account's calendars, friends and unsent changes are removed, not handed over, and the phone's own settings stay. Asked for by the owner on 8 December 2026 | §3.2, §5.6 |

---

## References

- [Amazon Cognito pricing](https://aws.amazon.com/cognito/pricing/)
- [DynamoDB on-demand pricing](https://aws.amazon.com/dynamodb/pricing/on-demand/)
- [Ticketmaster Discovery API](https://developer.ticketmaster.com/products-and-docs/apis/discovery-api/v2/)
- [Google Search: Event structured data](https://developers.google.com/search/docs/appearance/structured-data/event)
- [OpenNext — Next.js on AWS](https://opennext.js.org/aws/comparison)
- [Terraform S3 backend — native state locking](https://developer.hashicorp.com/terraform/language/backend/s3)
- [AWS Amplify Hosting](https://aws.amazon.com/amplify/hosting/)
