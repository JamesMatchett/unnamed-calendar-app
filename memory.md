# Cal&der — working memory

Last updated: 2026-11-30

Carry-over state for future sessions: where the project actually is, the conventions in use,
and the traps that cost real thought to find. Read [context.md](context.md) first for what the
project *is*.

---

## Before real users

Audited 30 November 2026 against the code rather than against this file. `[ ]` is open,
`[x]` is done; tick them here. Each item names the file or command that shows its state, so
the list can be re-checked instead of trusted.

"Real users" is read as a handful of invited people on iPhones, through TestFlight, signing
in with Apple. Going wider than that (Android, strangers, the store) adds group 5.

**Re-checked from the Mac on 30 November 2026** (the first audit could not reach GitHub, DNS
or AWS). What changed: group 0 is mostly done or was never true, and a new blocker went to
the top of group 1: the domain does not resolve.

### 0. Make the tree, GitHub and dev agree

- [x] **`main` is on GitHub up to `035e1f0`.** The "eight unpushed commits" in the first
  audit was a stale `origin/main` ref: this clone's sandboxed shell cannot fetch over SSH,
  so the ref stayed at 5 September while `gh api` shows GitHub's `main` at `035e1f0` and a
  green `terraform apply` run on that push (25 October). Trust `gh`, not `origin/main`,
  from a shell that cannot fetch.
- [ ] **Push `b66a509`** (the first audit) and whatever carries this file. It is the only
  commit on local `main` that GitHub does not have.
- [ ] **Merge `claude/nice-kare-4af86f`** (`f3ef813` plus a merge of `main`; merging it into
  `main` is a fast-forward). It is `GET`/`PUT /v1/me/profile`: the name and `&handle` held
  on the account, with a `HANDLE#` claim so two people cannot take one handle. Without it a
  reinstall or a second phone asks who you are again. It adds two routes, so it needs the
  apply that a push to `main` triggers. `npm run verify` passed on the Mac at `f3ef813`.
- [x] **What dev is running: `035e1f0`**, by CI's record (apply run 40220194889, 25 October,
  success). So dev has calendars, events, RSVPs, members and the change feed, and NOT the
  profile routes. `curl .../v1/health` could not confirm it because of the DNS item below.
- [ ] **One real round trip on a phone.** `ce0b624` says "not yet verified on a device:
  sign-in through the system sheet and the round trip to dev". Later commits show a dev
  client running, but nothing records that round trip passing. Cannot be done until DNS
  answers again.
- [ ] **Delete the stale worktree** under `.claude/worktrees/` once the branch is merged
  (`git worktree prune`).

### 1. Blockers: without these nobody can test what the app is for

- [ ] **calandder.com does not resolve, anywhere.** The registrar delegates it to four
  `awsdns` servers (`whois calandder.com`), and all four answer `REFUSED` for the zone
  (`dig NS calandder.com @ns-1230.awsdns-25.org`), so public resolvers return `SERVFAIL`.
  That is the signature of a Route 53 hosted zone that was deleted and recreated, or
  replaced by Terraform, with a different name-server set while the registrar kept the old
  one. Until it is fixed there is no `api.dev`, no `auth.dev` (the sign-in sheet cannot
  load Cognito), and no site. Fix: in the root account, `aws route53 list-hosted-zones`,
  take the zone's current four name servers, and set them on the registered domain
  (`aws route53domains update-domain-nameservers`, us-east-1). Then check the `dev`
  subzone's NS records in the apex zone match the dev account's zone. Not done here: the
  `calder-dev` SSO token has expired and the apex zone is in the root account anyway.
- [ ] **Invites and joining never leave the phone.** `inviteUser`, `rotateInviteLink`,
  `joinByToken`, `answerInvite` and `answerJoinRequest` in `repo.ts` write SQLite and queue
  nothing, and `modules/api/main.tf` has no invite or join route. Every tester is alone in
  calendars only they can see. Designed in §7.1; access patterns 12, 15 and 16 are already
  proved in `access-patterns.test.mjs`. The largest piece of work on this list.
- [ ] **An invite link has nowhere to land.** `site/` has `get/` and `add/` but no `join/`,
  while the association file and the Android intent filters both claim `/join/*`. Build
  the preview page (`noindex`, trap 8) and **host the site**: nothing in Terraform serves
  it, and the apex zone is in the root account, not dev. The association file must be
  served as JSON, over HTTPS, with no redirect.
- [ ] **The TestFlight link is `REPLACE_ME`** in `site/get/index.html:48` and
  `site/add/index.html:67`.
- [ ] **A build people can install.** Nothing is set up: no EAS project id in `app.json`,
  no App Store Connect record noted anywhere. Either EAS (`eas init`, `eas build -p ios
  --profile preview`, `eas submit`) or an Xcode archive of the generated `ios/`. Internal
  testers need no review but must be App Store Connect users; external testers go through
  Beta App Review first. `preview` points at dev; `production` points at prod, which does
  not exist.
- [ ] **Decide where real people's data lives.** The only environment is dev, and dev is
  built to be cheap to be wrong in: `deletion_protection = false`, `test_client_enabled =
  true`, `exp://` callback URLs, and state the CI plan role can read with the Apple key in
  it (§3.2 says not to carry that into prod). Either run the alpha on dev and tell testers
  it may be wiped, or stand up the prod account first (bootstrap, account id, GitHub
  Environment, the Apple Services ID's return URL, the SSM parameters, one apply with the
  `.p8`). A user pool cannot move between accounts, so people who sign in on dev start
  again on prod. Fine for friends who have been told; not for anyone who cannot be phoned.
- [ ] **Deleting a profile does not reach the server.** `deleteMyProfile` wipes the phone.
  There is no `DELETE /v1/me`, so the Cognito user, the `USER#` items, the memberships and
  the events all stay. Wrong answer to "delete my data" once the data is somebody else's,
  and the App Store requires in-app account deletion wherever accounts are created. §8.5
  has the design.
- [ ] **A privacy notice.** The app will hold real names, Apple relay addresses and where
  people say they will be. `site/` has no such page, and App Store Connect asks for the
  URL. Not legal advice: check what UK GDPR asks of whoever runs this.

### 2. Features drawn in the app that never leave the phone

A tester uses one, it works on their screen, and nobody else ever sees it, which reads as
the app being broken rather than unfinished. For each: put it on the API, or hide it in the
alpha build. `apply.ts` understands calendar, membership, event and rsvp and nothing else.
The onboarding tour advertises two of these by name ("Pick a date together", "Find a time
you are both free"), so hiding them means changing the tour as well.

- [ ] Suggestions: `resolveSuggestion`, and no route creates one either
- [ ] Picking a date together: `startPoll`, `proposeSlot`, `removeSlot`, `setSlotVote`, `chooseSlot`
- [ ] Availability: `setMyAvailability`
- [ ] Inviting someone to one event: `sendEventInvite`, `answerEventInvite`
- [ ] Promoting and demoting: `setMemberRole`
- [ ] Friends, search and the QR scan: `sendFriendRequest` and its siblings, with the local
  `directory` table standing in for discovery
- [ ] Activity and People: the `notifications` table is seeded locally and no server writes it

### 3. So that a tester's problem reaches you

- [ ] **Crash reports go nowhere.** `reportError` in `src/lib/feedback.ts` is
  `console.error`, "which in a TestFlight build is nowhere". One line once there is a
  Sentry DSN.
- [ ] **A dropped write is silent.** A 4xx removes the queued row and logs only under
  `__DEV__` (`sync.ts`), so in a release build a tester's edit reverts on the next pull
  with no word said. At least show the last drop in Settings > Account.
- [ ] **A handle refused after the fact is silent.** When onboarding ran offline the
  profile `PUT` goes through the queue; a 409 on that queued write is dropped like any
  other 4xx, so the phone keeps a handle the server gave somebody else. Read the refusal
  back on the Profile screen, or pull the server's profile after a profile 409 (`sync.ts`,
  README "Sync").
- [ ] **A dead session.** Sync records "session rejected; sign in again" in its status.
  Check that reaches the person somewhere other than a Settings row.
- [ ] **No alarms at all.** Nothing watches the change-log failures queue (which should be
  empty, and means a client will not converge if it is not), API 5xx, Lambda errors, or the
  bill. Decision 42's $220 threshold has nothing to trip it.
- [ ] **`expo-updates` is not installed**, so every fix is a new TestFlight build and a
  wait.

### 4. Before anyone you do not know

- [ ] **Calendar bodies are not validated.** `PUT` and `PATCH /v1/calendars/{id}` cast the
  parsed JSON straight to the type (`index.ts`, the two `as unknown as` lines). Events
  check title and time only. Types, lengths and enum values on every write route.
- [ ] **The 410 cannot be acted on.** `changes.ts` returns an empty `snapshotUrl` and the
  client can only report it. Takes ninety days offline to reach. Accept it for the alpha
  in writing, or build the snapshot (§5.2).
- [ ] **Nothing pushes.** Other people's changes arrive on open, on return to the app,
  after a local write and on pull to refresh. Reminders are local. Decide whether that is
  the alpha.
- [ ] **The dev test client.** `terraform.tfvars` says to delete it once federation is
  wired up, and it is. Keep it on purpose (it is how to test without an Apple ID) or
  remove it.
- [ ] **`LOCAL_ONLY` is a hardcoded `false`.** The decision was to derive it from
  `CALDER_ENV` in `app.config.ts`, beside the API URL. Matters the day there is a prod
  build that should not sync yet.

### 5. Only if the test goes wider than friends on iPhones

- [ ] **Google sign-in.** Off. Android offers Google and email and neither is configured,
  so an Android tester cannot get in at all. Three steps: the client id at
  `/calder/dev/public/auth/google/client_id`, `google_enabled = true`, one apply with
  `TF_VAR_google_client_secret`. No app change.
- [ ] **Android has never been run**, and the onboarding overlay does not swallow the
  hardware back button the way the Modal it replaced did (`Onboarding.tsx`).
- [ ] **`auth.calandder.com`** as the Cognito domain in prod, so the sign-in sheet does not
  say amazoncognito.com. Needs a us-east-1 certificate and an A record on the parent.
- [ ] **Staging and prod accounts**, as under Infrastructure and CI below.

### 6. The two-person run, before inviting anybody

Two Apple IDs, two phones, one of them a fresh install. None of this has been done with
two real accounts, because until invites are on the API it cannot be.

- [ ] A makes a calendar, B joins by link, both see the same events
- [ ] A edits an event while B edits it offline; B comes back and loses cleanly (409, §5.4)
- [ ] RSVPs from both show on both
- [ ] B leaves; the calendar goes from B's list and B's name stays on B's events
- [ ] A deletes the calendar; it goes from both
- [ ] B reinstalls and signs in: same name, same handle, same calendars
- [ ] Sign out on a shared phone, sign in as the other person: nothing of the first is left

### Housekeeping, not blocking

- Two Dependabot PRs (#14 `configure-aws-credentials` 6.3.0, #15 `setup-node` 7.1.0) are
  open and green. Merge or close; the workflows pin SHAs, so each is a one-line bump.
- `range_key is deprecated` on the table. Deferred on purpose; the key schema is a one-way
  door (trap 1).
- Local branches that have all been merged: `Demo-app-build`, `Init-commit`,
  `access-patterns`, `compute-slice`, `expo-alignment`.

### Checked on 30 November, from the Mac

- GitHub: `main` is `035e1f0`; two Dependabot PRs (#14, #15) are open and green; no PR is
  open for the profile branch, which is not on GitHub at all.
- Dev: last applied by CI at `035e1f0` on 25 October. The API could not be curled because
  the domain does not resolve (group 1).
- AWS: the `calder-dev` SSO token has expired (`aws sso login --profile calder-dev`), so
  Route 53 and the table were not inspected.

---

## Where things stand

**Core loop on AWS (Oct 2026).** The dev environment is applied and the iOS app talks to it.

| Area | State |
|---|---|
| Backend architecture | Settled — Architecture.md v0.2, 43 logged decisions |
| Data model | Settled to the key-schema level; item attributes specified in §4.3 |
| Sync and offline | **Built.** Change log, delta endpoint, mutation queue, client push/pull (§5) |
| Invites, membership, roles | Designed (§7, §8); leaving and removal are on the API, invites are still local |
| Event lifecycle and approvals | Designed (§8); create, edit, cancel, delete and RSVP are on the API, suggestions are still local |
| App IA and key flows | Settled (§3.5) |
| Festivals, promoters, SEO | Designed but **deferred past v1** (§6.4–6.6) |
| Visual design | Not started |
| Infrastructure | **Applied in dev** (account 392852903961, eu-west-2): table, Cognito pool with Apple, HTTP API on `api.dev.calandder.com`, change-log consumer. Staging and prod have no account yet |

### Infrastructure and CI

Dev is live; the `calder-dev` SSO profile applies it from a laptop and CI applies it on a
push to `main`. The API reports the commit it was built from at `/v1/health`, which is how
to tell whether dev has caught up with `main`. The Apple provider shows a permanent plan
diff on five `provider_details` keys AWS adds itself; harmless, and an apply re-adds them.

The Cognito **test client** (`calder-dev-test`, ADMIN_USER_PASSWORD_AUTH) is the way to
exercise the API without an Apple ID: `admin-create-user`, `admin-set-user-password`,
`admin-initiate-auth`, then curl with the ID token. The Pre Token Generation trigger mints
a `uid` for the test user like any other; delete the user afterwards.

Staging and prod still need: an account each, `bootstrap/`, the account id in `backend.tf`
and `terraform.tfvars`, the repository variables and GitHub Environments.

### Done since

- **`src/packages/core`** — branded ULID ids, the time triple, every key builder, all item
  shapes, and the authorisation and RSVP-resolution rules. Typechecks clean under `strict` +
  `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes`, and `npm test` runs 22 node:test
  assertions covering the rules subtle enough to be reimplemented wrongly. No runtime
  dependency beyond `ulid`.

- **`src/apps/mobile`** — Expo SDK 57 app, npm workspaces at the repo root. The §3.5
  vertical slice (Calendars → Calendar → Day → Event, plus Agenda) on a real SQLite mirror
  with seeded fixtures, one-tap RSVP writing through a mutation queue, light and dark
  themes. Typechecks clean; `expo export` bundles for iOS, Android and web.

- **Inbox and People** — two header affordances on tab roots: left is **People**, a
  destination (derived connections + pending calendar invites); right is **Activity**, a feed
  (events, suggestions, cancellations). The split lives in `@calder/core`
  (`surfaceFor`, `isActionable`) so the surfaces cannot disagree. **Badges count only what is
  waiting on you**, never unread news.
- **Landscape day view** — rotating the phone on a day screen swaps the list for an hour
  grid with side-by-side overlaps, a now-line, and an untimed strip for `date`/`tbc` events.
  Rotation is unlocked *only* on that screen; the app is portrait-locked everywhere else, so
  no other screen has to be designed for landscape. The column-packing algorithm lives in
  `@calder/core` (`layoutDay`) because the web day/week view will need the same one, and that
  is where the tests are.

- **Profile on the account (25 Oct 2026)** — `GET`/`PUT /v1/me/profile` hold the chosen
  display name and `&handle` on the `USER#{uid}` `PROFILE` item, with a `HANDLE#{handle}`
  claim item written under a condition so two people cannot hold one handle (409 when
  taken; re-claiming your own is fine; changing handle releases the old one; a claim with
  no profile behind it, or one whose holder has moved on, is repaired on the next claim).
  The app claims from the Identity step directly so a 409 lands on the field, falls back
  to the mutation queue when the server cannot be reached, and `signIn` restores the pair
  from the server so a reinstall skips the name step. The trigger still writes the
  provider's name as `name`; the handler reads `displayName` first and falls back to it.

- **Friends prototype** — search (handle / name / email), "Add friend" on suggestions, and a
  Manage friends screen with incoming, outgoing and accepted. Local only: a `directory` table
  stands in for the discovery API, and only the current user's `friends` rows exist. Shapes
  follow §7.3 so swapping queries for API calls is contained. Per-friend visibility (§7.4) is
  deliberately **absent** — inert until free/busy exists, and a dead toggle would pollute any
  judgement of whether the screen works.

### What is next

All four of the artefacts once listed here are built. What is outstanding is the list under
"Before real users" at the top of this file.

### Known limitation: expo-sqlite on web

`openDatabaseSync` needs `SharedArrayBuffer` and a sync-access worker, and fails on web with
"Sync operation timeout" even under cross-origin isolation. iOS and Android are unaffected.
Two ways out are written up in `src/apps/mobile/README.md`; the better one — hydrate a
calendar into memory on entry, keep reads synchronous, write through to SQLite — is also the
shape the app will want at scale. Not urgent: v1's website is a thin acquisition surface, not
this app in a browser.

## Still open

1. ~~Confirm how Cognito bills Apple/Google federation.~~ **Resolved (Sept 2026):** they
   are social providers and bill like direct sign-ins with the full free tier; the 50-MAU
   rate is for generic OIDC and SAML only. Lite, revisit at $220/month (§13.1, decision 42).
2. **Festival source licensing** — blocks the catalogue work, deferred with it (§13.3).
3. **Change-log retention** — 90 days assumed, never validated (§13.4).
4. **Group size ceiling** — above roughly 500 members, "one query returns the whole calendar"
   needs pagination (§13.5).
5. ~~The name.~~ **Settled: Cal&der.** The ampersand is the brand mark and matches
   `&handle`, but it is illegal in bundle ids, npm package names, URL schemes and domain
   names, and is the query separator in URLs. So the display name is the ONLY place it
   appears. **The domain is calandder.com** (cal-and-der; bought Sept 2026, Route 53 hosted
   zone), and every machine-readable name derives from it: bundle id and Android package
   `com.calandder.app`, URL scheme `calandder://`, links `https://calandder.com/join/<token>`
   and `/get`. `@calder/core` keeps its short name. Never "fix" a machine-readable name to
   match the logo.
6. ~~The app-invite link is a placeholder.~~ Points at `https://calandder.com/get`, served
   from `site/get/index.html` (detects the phone, sends to TestFlight now and the store
   later; `?from=<handle>` carries the inviter). **Still to do: deploy `site/` to the domain
   and fill in the TestFlight link**, plus the Apple Team ID in
   `site/.well-known/apple-app-site-association` for universal links.
7. **WhatsApp group chats as an event source (idea, Oct 2026).** Not possible directly: the
   only API is the Business Platform, which does not expose personal groups or in-chat Events.
   Routes if it is ever wanted: the iOS/Android share sheet into the app (reuses natural-language
   entry; the user picks what crosses), a bot number added to a trip chat via the Business API,
   or an Android-only notification listener. Parked.
8. **Foldable iPhone with two displays (far future, noted Oct 2026).** The "iPhone duo"
   shipped recently. A layout question, not a sync one: the week view across both panes, or
   agenda beside a day. Nothing to do until the app has a tablet-width layout worth adapting;
   `supportsTablet` is already on, so the first step is whatever iPad already shows.
9. **Create an event from a URL or a screenshot (idea, Oct 2026).** Paste-a-link is already
   in §3.5 (fetch server-side, mind the SSRF trap); the screenshot half is new: the person
   shares or picks a screenshot of a listing page and the app extracts title, time, place and
   performing artist. Needs a vision-capable model behind a Lambda, an image upload path (§3.4,
   presigned PUT), and a review step before anything is written, since extraction will be
   wrong sometimes and a wrong time on a shared calendar is worse than no event.
10. **Alpha build readiness.** The seven September blockers are done (deletion and leaving,
   first-run identity, example data as a Settings choice, the error boundary and
   `reportError` seam, a Send feedback row, icon and splash, the domain), and sync landed in
   October. What is left is under "Before real users" at the top, which replaces the short
   list that used to sit here.

## Conventions

- **No em dashes in user-facing copy** (decision, Sept 2026). Labels, hints, empty states,
  alert bodies and button text use a comma, a colon or a full stop instead. Code comments and
  the design documents are unaffected. A quick check:
  `grep -rn "—" src/apps/mobile/app src/apps/mobile/src --include=*.tsx --include=*.ts | grep -v "^\s*//"`


- **Decisions are folded into Architecture.md immediately** and logged in §14 with a section
  pointer. Cross-references use `§n.n` and are expected to resolve — there is a check for it:
  `python3 -c "import re;s=open('Architecture.md').read();h=set(re.findall(r'^#{2,3} (\d+(?:\.\d+)?)\.? ',s,re.M));r=set(re.findall(r'§(\d+(?:\.\d+)?)',s));print(sorted(r-h))"`
- **Identifiers are ULIDs**, client-generatable and time-sortable. Never auto-increment
  counters (no sequences in DynamoDB, and they are a hot key).
- **British English** throughout the documents.
- Superseded prose is **corrected, not left standing**. Two documents disagreeing is worse
  than either being wrong.

## Traps — things that were not obvious

Ordered roughly by how expensive they are to discover late.

1. **The DynamoDB base table key schema is immutable.** `PK`/`SK` cannot be changed on a live
   table. Changing your mind means a new table and a full migration. Indexes can be added
   later; the foundation cannot.
2. **RSVPs must carry an occurrence component** (`RSVP#{eid}#{occ}#{uid}`). Adding that
   dimension after RSVPs exist in the field means rewriting every one of them (§5.5).
3. **Apple returns the user's display name only on the very first authorisation**, never
   again. Miss it in the Post Confirmation trigger and that person is `user_a8f3` for ever,
   recoverable only by deleting and re-registering (§3.2).
4. **DynamoDB allows exactly one TTL attribute per table**, and this design has five uses for
   expiry — invite tokens, notifications, the change log, delete tombstones, soft-deleted
   calendars. They must all share one attribute name with different values.
5. **The membership check tests `status == 'active'`, not existence.** Membership items are
   soft-deleted so departed members still resolve to a name on events they created. Treating
   presence as permission leaves every former member with full access (§4.5).
6. **Date-windowed sync silently misses recurring events.** A series is one item with one
   start time, so a weekly event that began in March is invisible to a query for next week.
   Hence the `SERIES#{eid}` GSI sort key (§5.5).
7. **Cognito creates two separate users** when someone signs in with Google and later Apple
   on the same address. Users experience it as losing all their calendars. Link in a Pre
   Sign-Up trigger on verified emails only (§3.2).
8. **The invite preview page must be `noindex`.** An indexed invite page is a private calendar
   leaking into search results — and it is a different surface from the public festival pages,
   which *do* want indexing (§3.5, §6.4).
9. **Paste-a-link event creation is an SSRF surface.** Fetching user-supplied URLs from Lambda
   needs egress restrictions and private-IP blocking (§3.5).
10. **Invite tokens do not survive the App Store.** A fresh installer loses the link and must
    return and tap it again. Accepted for v1; pending invites (§7.1) are the real mitigation.
11. **GSI writes are billed as extra writes.** A fat projection is the classic way a DynamoDB
    bill doubles quietly. Project only what is needed (§4.2).
12. **Terraform should not own Lambda code**, eventually. Coupling code deploys to state
    applies is slow and makes rollback awkward. Decision 37 has Terraform own the bundle
    for now, until deploys outpace infrastructure changes; then `ignore_changes` on the
    code hash and ship via CI (§3.6).
13. **Cognito is likely the largest single line item** at scale — three to ten times the whole
    compute and storage bill. Keep auth behind an interface (§3.2, §10).

## The friends reversal (Sept 2026)

Decision 8 — derived connections, no friends graph — was **reversed** partway through the
build. A friends graph is now v2, because free/busy sharing concerns two people who may share
no calendar at all, so the relationship has to exist independently. §7.3 and §7.4 carry the
design; decisions 29–32 log it.

Three things worth carrying forward:

- **The derived-connections work survives.** It becomes the suggestion and ranking layer
  under the friends search box, which is what stops a friends feature opening on an empty
  screen.
- **Free/busy depends on native calendar import**, and import is far cheaper than two-way
  sync — read-only device access, no duplicate detection, no recurrence reconciliation. The
  order is import → friends → free/busy, and it is not negotiable: free/busy from Cal&der events
  alone reports you free during a day of meetings.
- **`full` visibility is deferred past v2 on purpose.** Even `busy` leaks patterns of life.
  If it ships it needs a permanently visible indicator, revocation that is silent and
  immediate, and no way for the other person to prevent withdrawal.

## Frontend and tooling traps

Found while building the app, and all of them cost time to diagnose.

1. **Expo Go from the App Store lags the SDK.** As of May 2026 Expo Go on the store still
   targeted SDK 54, with SDK 55 pending Apple review; this app is on **SDK 57**, so a
   physical iPhone running store Expo Go will refuse the project. The *simulator* build of
   Expo Go is fetched by the Expo CLI and is not App Store gated, so `press i` works fine.
   For a physical device you need a development build (`npx expo run:ios`, or EAS Build),
   which needs Xcode locally or an Apple Developer account for device installs.
2. **Metro reads `@calder/core` from SOURCE, not `dist/`** — deliberately, via a
   `resolveRequest` alias in `metro.config.js`. Before that, editing core and reloading gave
   you the *old* core against *new* app code, and the symptom was an undefined export at
   runtime nowhere near the cause. Core keeps `.js` extensions on relative imports (Node's
   ESM loader needs them for Lambda later), so the resolver rewrites them to `.ts`.
   `npm run build:core` is still needed for typechecking and for the eventual Lambda bundles,
   but no longer for running the app.
3. **Metro needs explicit monorepo wiring.** `watchFolders`, `nodeModulesPaths` and
   `disableHierarchicalLookup` in `metro.config.js`. Without them, importing `@calder/core`
   fails with an unhelpful "module not found" that reads like a typo.
4. **`wasm` must be added to Metro's `assetExts`** or the web bundle fails to resolve
   `expo-sqlite`'s WASM build — while iOS and Android build fine. A confusing
   platform-specific break.
5. **Never run `npm install` for this repo from a Linux shell.** Native dependencies resolve
   per-platform; installing from anywhere other than the Mac leaves binaries that fail at
   runtime. (Relevant when a tool has shell access to the repo from a Linux VM.)
6. **`node --test` needs a glob, not a directory** — `node --test "test/*.test.mjs"`.
   Passing `test/` makes it try to execute the directory as a file.
7. **`expo-sqlite`'s synchronous API does not work on web** — see the section above.
8. **Backticks inside a SQL template literal silently end the string.** The schema lives in a
   TypeScript template literal, so a backtick in a SQL *comment* terminates it and the error
   surfaces dozens of lines later as a nonsense syntax error. Never use backticks in
   `schema.ts` comments.
9. **`expo start` must run in `src/apps/mobile`, never the repo root.** The root has no
   `main`, so Expo falls back to its default `AppEntry.js` and fails with
   `Unable to resolve "../../App"` - which reads like a missing file rather than a wrong
   directory. `npm start` at the root now delegates to the workspace, so either place works.
10. **`expo run:ios` from a shell without a UTF-8 locale fails inside CocoaPods** with
   "Unicode Normalization not appropriate for ASCII-8BIT" from `config.rb`, and Expo then
   falls through to "No code signing certificates", which reads as a signing problem. It is
   the locale: `export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8` first. Also pass no `--device`
   for a simulator; a bare `expo run:ios` picks the booted one, while `--device <udid>` was
   taken for a physical phone.
11. **A forgotten `expo start` keeps port 8081 for weeks.** A fresh `expo run:ios` then either
   prompts for another port or launches the app against the old server. `lsof -nP -iTCP:8081`
   before building, and kill the stale one.
12. **Never start Metro with `CI=1`.** Expo then runs "in CI mode, reloads are disabled":
   Fast Refresh and the file watcher are off, so edits never reach the app and it looks like a
   fix that did not work. Start it plainly (`npx expo start --dev-client`) and feed it
   `< /dev/null` if the shell is not interactive. The `expo run:ios` wrapper has the same
   problem; the headless build is `xcodebuild` on `ios/Calder.xcworkspace`, scheme `Calder`.
13. **Plain `git status` from a sandboxed shell can strand `.git/index.lock`.** It takes the
   index lock to refresh, and if that shell cannot delete files the lock survives, after
   which every git command fails with "Another git process seems to be running". Use
   `git --no-optional-locks status`, which does not take the lock. To recover, `mv` the lock
   aside — deleting it is not always possible from that shell.

## Things deliberately not built

Recorded so they are not re-proposed as oversights: comments and discussion threads,
plus-ones on RSVPs, email/password authentication, public or discoverable calendars, a friends
graph, a month grid on mobile, and a permanent ban on removed members. Each has a rationale in
Architecture.md; see §8.6 and the decisions log.
