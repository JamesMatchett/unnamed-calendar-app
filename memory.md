# Cal&der — working memory

Last updated: 2026-12-07

Carry-over state for future sessions: where the project actually is, the conventions in use,
and the traps that cost real thought to find. Read [context.md](context.md) first for what the
project *is*.

---

## Before real users

`[ ]` is open, `[x]` is done; tick them here. "Real users" is read as a handful of people
you know, on iPhones, installing from TestFlight, each added by hand, signing in with Apple.
The point of the test is two people sharing a calendar and seeing each other's events and
answers.

**Audited 30 November 2026.** Thirteen areas were read against the code; 160 findings from
eight of them were then re-checked by a second reader and none was refuted. Every item below
is from that verified set unless it says "unverified". The evidence, with file and line for
each, is in `testflight-audit.md` beside this file. Still to do, in "Audit not finished" at
the end: three areas never read and two read but not re-checked.

**Where this stands on 5 December 2026 (00:40 UTC): dev is back and whole.** The AWS
account had been closed for non-payment (suspended 4 November). It was paid and reopened on
the evening of 4 December, and AWS brought the services back one at a time over about an
hour. An early look found the hosted zones missing and the domain on hold; both righted
themselves without anything being rebuilt.

| Thing | State |
|---|---|
| `https://api.dev.calandder.com/v1/health` | 200, at commit `2dc86c5` (PR #16 merged). The profile routes exist |
| Domain registration | `ok` again. It was on `clientHold` from 4 December 20:10 UTC to 5 December 00:02 UTC, an account-level hold lifted by AWS |
| Hosted zones `calandder.com` and `dev.calandder.com` | Restored by AWS with the same ids and name servers |
| Cognito pool, Lambdas, API, certificate, CI roles, SSM parameters, Terraform state | Survived |
| DynamoDB table `calder-dev-main` | Had been archived on 11 November (its key was unreachable from the 4th), which cannot be undone in place. Deleted and restored from the backup DynamoDB took when archiving: 23 items, checked identical. Stream, point-in-time recovery, TTL and tags are back on. The backup `calder-dev-main$ArchivedTableBackup` is still there |
| Change-log event source mapping | New one, enabled, on the restored table's stream. It starts at `LATEST` and has processed nothing yet |

A restore does not bring back the table's stream, point-in-time recovery, TTL or tags, and
the stream it gets when one is switched on has a new ARN. That last part is what made the
merge of PR #16 half-apply: the change-log role's policy names the stream, CI cannot write
IAM (`src/terraform/README.md`, "The apply role cannot manage IAM"), so CI put back the
table settings and then failed on the policy and the mapping. Those two were applied from a
laptop with `-target`. A full plan afterwards shows only the Apple identity provider diff,
which is always there. **Anyone restoring this table again should expect the same
two-step.**

The change-log function ran without error at 00:37 UTC, the moment the Release build
opened signed in on the simulator, so the stream reaches it. What that write was has not
been traced, and an event made on one phone arriving on another is still unproven. The
phone check below is the proof.

In order:

1. On a phone: sign in, make an event, see it arrive. Then the reinstall check for the
   profile work.
2. Build for TestFlight: the `testflight` profile, `usesAppleSignIn`, EAS login and init,
   the App Store Connect record, a local Release build first (rest of T0).
3. Then the join route (T1), or testers can sign in and do nothing together.
4. So this cannot happen unnoticed again: a billing alarm and an uptime check (T3).

A Mac that looked the domain up while it was on hold may answer "could not resolve host"
for a while. `sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder` clears it.

Tiers, in the order to work them:

- **T0** nobody can install or sign in
- **T1** two testers cannot share a calendar
- **T2** it looks broken to a friendly tester in the first week
- **T3** you cannot learn from the test
- **T4** before anyone you do not know
- **T5** only if it goes wider than iPhones with Apple sign-in

"You" marks a step only the owner can take (Apple, App Store Connect, AWS login, the
registrar, a decision).

### T0. Nobody can install or sign in

Do these in order. The first one may be urgent for a different reason: data.

- [x] **Dev is down, and it is more than DNS.** (You) Fixed 5 December: see the table at
      the top of this section. What follows is the history. Originally: On 30 November all of these failed
      together: both Route 53 zones answer REFUSED (the apex, and `dev.calandder.com` on
      `ns-1227.awsdns-25.org`); the API's own URL
      `https://uu2ewp3iii.execute-api.eu-west-2.amazonaws.com/v1/health` answers 404; the
      user pool's JWKS (`eu-west-2_hW9vzNDbG`) answers 404 `{"message":null}`. Dev last
      demonstrably worked on 1 November (a CI plan refreshed everything). Three services in
      the dev account plus the zone in the root account failing at once points at the AWS
      account or organisation (suspended, closed, unpaid), not at a name-server mismatch.
      That cause is an inference: the SSO token has expired so nothing inside AWS was seen.
      The earlier advice here (copy the zone's name servers to the registrar) does not
      explain it. If the account is suspended or closed there may be a clock on the table,
      the pool and the state bucket. The domain registration itself is fine (expires
      3 September 2027).
      Confirmed on 4 December: the account was closed for non-payment and has been
      reopened.
      Re-checked 3 December: unchanged. The registration was looked up and was healthy
      then (status `ok`, registrar is Amazon), so it does not need re-registering. It went
      to `clientHold` the next day, which is an account-level hold, not email verification:
      both of the account's `.com` domains were held in the same minute. CI is refused as
      well: the `plan (dev)` job cannot assume its role (`Not authorized to perform
      sts:AssumeRoleWithWebIdentity`), a fourth service in the same account. Most likely
      cause, the owner's own guess: the payment card expired. One card on the management
      account pays for every member account, so one failed payment would stop the apex
      zone and the dev account together. Still unconfirmed, and from outside "suspended"
      and "deleted" look the same.
      Do: sign in as the root user of the management account (the email that receives the
      AWS invoices; SSO is not the route to billing). Add the new card under Payment
      preferences, make it the default, then pay each past-due invoice by hand under
      Payments. The suspension email gives the dates that matter. If paying does not
      clear it, open an Account and billing case with AWS Support, which is free. Then
      `aws sso login --profile calder-dev` and `aws sts get-caller-identity --profile
      calder-dev`. If resources were deleted, Terraform rebuilds dev, but the Apple key
      has to be re-entered, the Apple Services ID pointed at the new Cognito domain, and
      the registrar pointed at the new zone's name servers.
      Done when: `curl https://api.dev.calandder.com/v1/health` returns 200 and
      `curl https://api.dev.calandder.com/v1/config` returns JSON with `SignInWithApple`
      in `providers`. Until then no CI plan or apply can pass either.
- [ ] **Sign-in depends on `api.dev.calandder.com`, nothing else.** `signIn` fetches
      `/v1/config` before any Apple sheet opens (`src/apps/mobile/src/lib/auth.ts:109`), and
      so does the hourly token refresh. There is no `auth.dev` host: the sheet is on
      `calder-dev.auth.eu-west-2.amazoncognito.com`, which is not tied to the domain.
- [x] **Merge PR #16.** Merged 5 December (`2dc86c5`); dev serves `GET`/`PUT
      /v1/me/profile`. CI's apply stopped halfway and two resources were applied by hand:
      see the top of this section. Still owed: the reinstall check on a phone. The profile
      fixes have never run on a device.
- [x] **Add a build profile that TestFlight will take and that talks to dev.** Done:
      `testflight` in `src/apps/mobile/eas.json` (`distribution: store`, `autoIncrement`,
      `CALDER_ENV=dev`) with a `submit.testflight` beside it. Neither older profile works:
      `preview` is ad hoc signing, which App Store Connect refuses, and `production`
      compiles in `api.calandder.com`, which does not exist. Build with
      `eas build --platform ios --profile testflight`, upload with
      `eas submit --platform ios --profile testflight`.
- [x] **Initialise EAS.** Done 5 December. Expo account `coolesthands`, project id in
      `extra.eas.projectId` in `app.json`. Two traps met on the way. `eas.json` cannot hold
      `"//"` note keys: the CLI rejects unknown keys, so its notes are JSON5 comments. And
      `eas init` writes more than the id into `app.json`: it copies in the evaluated
      `calderEnvironment` and `calderApiUrl`, which `app.config.ts` sets per profile. Add
      the id by hand instead.
- [x] **Keep Sign in with Apple switched on at the App ID.** EAS syncs capabilities to the
      app's entitlements and turns off ones the app does not declare. The app declared none
      (sign-in is Cognito's web flow), but the App ID has it on by hand because the Services
      ID hangs off it. Done: `app.json` now declares the entitlement
      `com.apple.developer.applesignin` under `ios.entitlements`. This file used to say to
      set `ios.usesAppleSignIn`; that only raises a warning unless
      `expo-apple-authentication` is installed, and leaves the entitlements untouched.
      After the first EAS build, look at the App ID once and confirm the capability is
      still on. EAS will also switch Push Notifications on there, because
      `expo-notifications` declares `aps-environment`. That is harmless.
- [x] **App Store Connect app record for `com.calandder.app`.** Created 5 December:
      name `Cal&der`, SKU `calder-ios`, primary language English (U.K.), Apple ID
      `6843196259`, which is `ios.ascAppId` in `submit.testflight` in `eas.json`. The
      updated Apple Developer Program licence agreement had to be accepted first; until
      then App Store Connect will not create an app. The App ID shows in Apple's lists as
      "Calandder Sign In", which is only its description. A second App ID,
      `com.calandder.signin`, is registered on the account and unused by this repo.
- [x] **Signing.** Done 5 December by the first `eas build`: a distribution certificate
      and an App Store provisioning profile for team `K9S677LMQS`, both expiring 5 December
      2027, made on the Mac and stored with Expo. A push notifications key was created and
      stored too, though nothing sends remote push; it can be revoked under Keys on the
      Apple Developer site. The capability sync left Sign in with Apple on. See the T4 item
      on moving the build off EAS.
- [ ] **Run a Release build once before uploading.** Half done. 5 December: a Release
      build of `18770dc` ran on the iPhone 17 Pro simulator with no Metro. It opened on the
      agenda, the profile and settings screens drew, Settings showed Server `dev`, and
      Account answered with an id, so it reached dev with the sign-in already saved on that
      simulator. Still owed: the same on a real iPhone, which needs signing.
      `npx expo run:ios --configuration Release` does not work on this Mac, even for the
      simulator: Expo's CLI demands a signing certificate whenever the app declares
      associated domains or Sign in with Apple, and there is none. Build the generated
      workspace with Xcode instead (`npx expo prebuild -p ios`, then `xcodebuild -workspace
      ios/Calder.xcworkspace -scheme Calder -configuration Release -sdk iphonesimulator`).
      `pod install` also needs `LANG=en_US.UTF-8` in a shell that has no locale set.
- [ ] **Decide how testers get in.** (You) Internal testers skip review but each one must
      first accept an invitation as a user on your App Store Connect team (up to 100).
      External testers are added by email alone, but the first build goes through Beta App
      Review and needs the T4 privacy items. For friends, internal is the quick path.
- [x] **One real round trip on a phone.** Done 5 December, build 0.1.0 (1), installed from
      TestFlight on the owner's iPhone (uploaded with Apple's Transporter, not
      `eas submit`). Sign in with Apple worked, so the Apple key, Services ID and SSM values
      still match. Calendars made on the phone reached dev at 01:28 UTC, the `&james`
      handle was claimed through the profile route, and after an uninstall and reinstall
      the calendars came back. Not looked at: Settings > Account and the queue count, and
      two phones sharing anything. Three faults came out of the run; they are at the top of
      T2. Transporter also warned that from April 2027 Apple takes only builds made with
      the iOS 27 SDK (Xcode 27); this build used 26.5.

### T1. Two testers cannot share a calendar

This is the one large piece of code between here and a useful test.

- [x] **No server route can put a second person into a calendar.** Built as the invite
      link, 5 December (decision 49; Architecture §7.1, "As built", has the routes and
      the reasoning). The server makes and keeps the link, a person holding it asks to
      join, and an owner lets them in or turns them away; with "Approve everyone who
      joins" off they are in at once. Somebody who was removed before always waits, and
      the owner is told. Nobody is ever let into a person's own plans. On the phone the
      invite screen, the join screen and "Waiting to join" all use the server now.
      Checked by 37 tests against a real table (`src/packages/api/test/invites.test.mjs`).
      Tried on the simulator on 5 December against a stand-in for the server (the real
      API bundle on a throwaway table on the laptop, with a scripted second person), in
      both directions: the phone asked to join the other person's calendar, was let in
      and opened it with both names in it; the other person asked to join a calendar
      made on the phone, showed under "Waiting to join" after a sync, and "Let them in"
      put them in the member list. Also seen: "Join" with approval off, and a replaced
      link reading as expired. **Not seen**, because it needs dev and a second phone:
      two real accounts, a code scanned by a camera, an `https://` link opening the app,
      "No" on a request, and "Replace this link" pressed on the phone.
      A security review of the route found three things, all fixed and tested in the
      same change: a request could outlive the person's joining another way and later
      let a removed person back in on one tap; a 404 said why, which told a stranger
      whether a calendar id was real (this was true of the older routes too, and is
      fixed for all of them); and leaving at the moment of being removed could wipe the
      "removed before" mark.
      **Not on dev until this merges**: six new routes need the API's Terraform
      applying, which CI does on a merge to main. A phone on the new build before then
      is told the calendar cannot be shared with a link, and an opened invite reads as
      expired.
  - [ ] **Add by `&handle`**, and "Invite someone" by name: not built for calendars.
        The search, the Invite button and `InvitePeopleDialog` still write to the phone
        alone (see T2). The server can now find a person by handle, for a one-off event
        only (next item), which is the lookup this would use.
- [x] **A one-off event for chosen friends, with no calendar and no link.** Asked for by
      the owner on 5 December as a second side to the "Add to which calendar?" sheet. A
      link was proposed first and the owner said no: "A one off event shouldn't have a
      link, it should be in the app inviting existing friends". Built 5 and 6 December
      (decision 50; Architecture §7.1 has the routes, the reasoning and what was left
      out). The sheet now has "Add to a calendar" and "Invite friends". The second lists
      the people the phone knows, then opens the usual event form; the event goes in a
      calendar of its own that is never shown as one (its id starts `ONE`), and each
      person picked is asked by their `&handle`. They find it under People, "Waiting for
      you", and "I'm in" puts it in their agenda as "One-off event". Nobody else can
      read it, and a link cannot be made for it.
      Checked by 23 tests against a real table (`src/packages/api/test/oneoff.test.mjs`)
      and 3 in core.
      Tried on the simulator on 5 December against a stand-in for the server (the real
      API bundle on a throwaway table on the laptop, with a scripted second person).
      **Seen:** the sheet's two sides; a real person and an example person picked
      together, which sent the calendar, the event and one invite in that order and
      nothing for the example person; the event screen headed "One-off event" with the
      two under "Invited" ("Not answered yet", "Example, not sent"); the scripted person
      accepting and saying yes, and the phone showing them as going after its next
      sync; an invite from the scripted person arriving under People with the People
      badge going up by one, "I'm in" putting it in the agenda and "Can't" removing it;
      neither one-off calendar in the Calendars list; removing an event nobody had
      joined, which deleted its calendar on the stand-in; a stranger getting 404 on the
      calendar and on accepting; and a request for a link getting 409.
      **Not seen:** two real accounts, or anything against dev; cancelling or removing
      a one-off event somebody has already joined, from the phone; the alert for a
      handle nobody holds; the removal prompt's new wording for a one-off event, which
      was changed after the last simulator run.
      **Not on dev until this merges**: four new routes need the API's Terraform
      applying, which CI does on a merge to main. A phone on the new build before then
      would have the calendar and the event accepted by the old server as an ordinary
      calendar, and the invite refused with a 404 that the phone reads as "nobody has
      that handle". So let the merge deploy before making a build with this in it.
  - [ ] **Anybody with a handle can be asked, by anybody.** A stranger can put an
        invite in your People list showing a title, a time, a place and their name.
        They get no membership and can read nothing. You chose the rule on 6 December:
        friends can invite each other, and anybody else only if the person asked has
        switched on "Let anyone invite me" (off unless they turn it on). A refused
        invite will say why with no name: "&sam only takes invites from friends."
        Four changes, each its own PR:
    - [x] 1. Friendship on the server (decision 54, §7.3): four routes and
          `friends.ts`. Nothing on the phone uses it yet and nothing reads it.
          **Not on dev until it merges**: the routes need the API's Terraform applying.
    - [x] 2. People on the phone uses the server (decision 55, 7 December). Adding
          by code or `&handle` sends a real request; the `friends` and `directory`
          tables are a copy replaced from `GET /v1/me/friends` at each sync; accept,
          ignore and remove are queued writes. Requests that exist only on one phone
          are sent once, as you chose, and example people never are. **Not seen on a
          device**: the simulator was in use by other sessions, so the screens are
          typechecked and the data half was run off the phone, against the real API
          code, in a throwaway harness. An independent review found two real faults
          (a handle that had changed hands merged two people; a cancel after a
          timed-out attempt left the request standing), both fixed. **Needs change 1
          on dev first.** A build made
          before it is keeps friend requests queued and says so with the sync banner.
    - [x] 3. The setting (decision 56, 7 December): `openInvites` on the profile
          through `putProfile`, and "Let anyone invite me" in the phone's Settings.
          Off unless turned on. **Nothing reads it yet**, so the switch says "Soon
          only your friends will be able to invite you". **Not seen on a device.**
    - [x] 4. The rule (decision 57, 7 December), as you changed it that day. A
          friend, or somebody with the setting on, is asked and shown the invite.
          Somebody you have asked to be friends is asked too, and the invite is kept:
          they see only "Invited you to 2 events and 1 calendar" beside your request,
          and the invites themselves once they accept. Anybody else is refused, and the
          phone says "&sam only takes invites from friends." Two limits: five things
          asked of one person while you are not friends, and twenty asks of people who
          are not friends in an hour (you confirmed twenty). Seven independent
          reviews; the second and third are why each asker now has an invite of their
          own and why the five is a tally of what the asker did, not a count of what
          is waiting, the fourth is why the number on a request counts that tally
          and why a no removes only what you were shown, and the fifth is why a
          membership counts the times its person has been let in (a slow yes or a
          slow approval could still put back somebody removed) and why ids are now
          checked where calendars and events are made, and the sixth is why an
          approval says which request it answers and an ask says whether it knew of
          a removal (an owner's own late request could still bring back somebody
          removed) and the seventh is why an owner's invite to somebody removed
          says which removal it knew of and is checked when it is used, not tidied
          away after (it could be said yes to in the moment before)
          (Architecture §7.3 says what each found). **The seventh review's
          fixes have been reviewed by nobody.**
          **Yours to overrule:** the five does not come back when an
          event is called off or left, only when the two become friends; invites you
          were shown as a friend come back, uncounted, if you become friends again;
          saying no to an event does not stop somebody whose request you accept
          later from showing it to you again; and switching on "Let anyone invite
          me" shows you every kept invite in full while the requests behind them
          are still unanswered; and removing somebody who had already left a
          moment before now marks them removed, so only you can ask them back
          (it used to be recorded as done and mark nothing). **Not seen on a device.** **Merged on your word on 7 December,
          with a build to follow. Until a build with 2 and this in it is on a
          phone**, that phone cannot send a friend
          request, so every invite it sends is refused, with the wrong reason ("They
          were removed from this event"). And invites already waiting stop being shown
          until the two people are friends on the server; they are kept, not deleted.
    - [x] 5. Asking a named person to a calendar (decision 58, 7 December, in the same
          pull request as 4). "Invite" beside a name used to write a row on one phone
          and reach nobody. Now it is the calendar's link addressed to one person:
          only whoever may share the link may ask, and saying yes goes through the
          calendar's approval, so where an owner approves the button is "Ask to join".
          **Yours to overrule:** approval still applies to somebody asked by name
          (§7.1's "no exceptions"). **Not seen on a device.** Found on the way, not
          fixed: a setting changed before a new calendar has synced is never sent, so
          the server keeps approval on whatever the phone shows; nothing limits the
          length of an event's text, which is what lets a calendar be made slow to
          count; and when the phone no longer has the row for somebody whose invite
          is refused, the name goes from "Invited" with nothing said. (The server
          used to take any text as the id of a calendar or an event. It no longer
          does: that was the fifth review's.)
  - [ ] **The person who asked never hears a no**, cannot withdraw one person's invite
        without removing the event, and a guest has no way to leave on the phone.
  - [ ] **Builds 1 to 5 draw a one-off calendar in the Calendars list**, as an ordinary
        calendar named after the event. Only matters while testers are on mixed builds.
  - [ ] **"Pick a time and invite" on a person's page is still the old phone-only
        copy.** It reaches nobody. Moving it to the new invite needs the person to have
        a handle the server knows, which example people and people found by search on
        the phone do not.
- [x] **Decide approval.** Both were built, so the toggle is real: on, a link gets a
      request that an owner answers in the calendar's settings; off, it gets you in.
      There is still no notification either way. The owner sees a request after their
      next sync, and the joiner sees the calendar after theirs.
- [ ] **If links are used, they need somewhere to land.** (You) This is now what stands
      between the join route and a tester using it. On 5 December `calandder.com` had
      no address at all, so the link the invite screen shares and draws as a code
      (`https://calandder.com/join/<token>`) opens nothing. Nothing serves `site/`, and
      the apex zone is outside Terraform. iOS only hands the link to the app when
      `/.well-known/apple-app-site-association` is served with 200 and JSON. The join
      screen itself works from `calandder://join/<token>`, which is how it was tried.
      **Stopgap, built 5 December:** Calendars has a "Join" button beside "New" that
      takes a pasted link (or the whole message it came in) and opens the invite, and
      the shared message now ends "If the link doesn't open the app, copy it, then open
      Calendars and tap Join." That gets a tester in today. Still dead until the site
      exists: the code on the invite screen, since a camera opens the `https://` link
      in a browser. When the site serves the file, take the second sentence out of the
      shared message (`app/calendar/[calendarId]/invite.tsx`); the Join button can stay.
- [ ] **Removing somebody does not replace the link.** (You) They still know it. With
      approval on they wait at the door, marked as removed before. With approval off a
      second account of theirs walks in. Until the app says so, replace the link after
      removing somebody for cause. Worth a prompt on the remove button.
- [ ] **A calendar more than 90 days old cannot be joined whole.** A new member's first
      sync asks for changes since 0, the change log keeps 90 days, and there is no
      snapshot to start from (§5.2), so they would get the recent changes and miss the
      older events. No calendar on dev is that old yet. It needs the snapshot, or a
      first sync that reads the calendar's partition directly.
- [ ] **Token refresh after an hour has never been seen on a device.** The code reads
      correctly. Sign in, wait 65 minutes, add an event, check it reached the server.
- [ ] **Never seen across two accounts:** RSVPs showing on both phones, leaving, deleting
      a shared calendar. All are wired; none can be run until a second person can join.

### T2. Looks broken to a friendly tester

Mostly small. For each feature that never leaves the phone the quick fix is to hide it in
the tester build; wiring it is the slow fix.

Found on the first phone run, 5 December:

- [ ] **A calendar's cover picture is gone after a reinstall, and nobody else ever sees
      it.** Built, on dev, and seen on the owner's phone in build 0.1.0 (3) on 5 December:
      a cover set from the simulator showed on the phone, and covers stayed after closing
      the app and after a reinstall. Not seen: a second account. Covers
      are now uploaded (Architecture.md §3.4): the picker shrinks a picture to 1600 px as a
      JPEG, the sync sends it to a private bucket through a form the API signs, and the
      calendar stores a reference `pic:{calendarId}/{id}.jpg`. Only members of the calendar
      are handed a link to read it. The bucket and the API function's permission to use it
      (IAM, which CI cannot write) were applied to dev from a laptop on 5 December; staging
      and prod will need the same. Seen on the simulator against dev: a picked picture
      arrives under `cal/`, a second pick removes the first from the bucket, a relaunch
      with the phone's copy deleted fetches it again, and the object answers 403 to a plain
      request. To finish: check with a second account that another member sees the cover
      and a non-member is refused (that is only tested against a fake bucket). Build
      0.1.0 (2) does not count for any of this: it was built from a folder that had not
      been pulled, so it was build 1's code again. Left out: the profile picture still stays on the phone
      that picked it (event photos are uploaded now, see below); pictures of a deleted calendar are not removed from the bucket; a
      replaced cover's copy stays in the phone's cache folder until iOS clears it.
- [x] **A deleted calendar's id can be used again once its META item has expired.** Fixed
      with decision 57's last fixes (7 December): a create is refused where anybody's
      membership is under the id and no META is. What follows is how it was found. Found
      while reviewing the upload, not caused by it. `createCalendar` is a conditional put
      on META alone, and the 30-day TTL removes META while events, memberships and the
      change log stay in the partition. Whoever re-creates that id becomes owner of what
      is left. Old cover pictures are not reachable this way (an old reference cannot be
      set again), but old events may be. Not verified end to end.
- [x] **Every reinstall adds another "My own plans".** Fixed in code, not yet seen on a
      phone. The calendar's id is derived from the account (`ownPlansCalendarId` in core)
      and the phone re-keys to it at sign-in while its create is unsent (`adoptOwnPlansId`
      in `src/apps/mobile/src/db/seed.ts`), so a reinstall or a second phone repeats a
      create the server already holds. The same adoption runs at the top of every sync,
      because iOS keeps the sign-in when an app is deleted and a sync can come before
      anybody signs in. The server now keeps the private flag, takes a change to it,
      and refuses to delete an own-plans calendar. An install
      whose create went out under a minted id kept that id at first; it now moves over
      to the derived one (see "My own plans is its own kind of calendar" below). By the
      evening of 5 December no new one had been made since the fix, despite several
      fresh installs. The owner still saw two, on the simulator: the derived one and one
      empty leftover that build 1 made at 10:55 that morning (`01M92XFQ…`), which every
      fresh install pulls down beside it. That is from the simulator's copy of dev, not
      from dev itself. Delete the leftover from a phone, where it shows a delete button
      and the real one does not, or by hand with the owner's yes.
- [x] **Anybody could become an owner of a calendar by repeating its create.** Found
      while fixing the one above. `PUT /v1/calendars/{id}` wrote an owner's membership for
      whoever asked. Only the person who made the calendar may repeat it now, and an
      own-plans id is refused unless it is the caller's own.
- [x] **"Show my code, or invite someone" reads as two things and is one.** Now two
      links on People: "Show my code" opens the code, "Invite someone" opens the share
      sheet. Seen on the owner's phone in build 3.
- [x] **The Calendars list in date order.** Asked for by the owner on 5 December. One
      list: earlier above, later below, opening centred on the trip under way; a calendar
      with no dates sits at today (`calendarTimeline` in core). Private calendars have a
      badge in place of their own section. Date order seen on the owner's phone in build
      3; where the list opens was not mentioned.
- [x] **The photo picker was slow to open.** Reported from build 3. The crop step
      (`allowsEditing`) made the picker library use the system's old picker; without it
      the current one is used, which also needs no Photos permission, so the app no longer
      asks for one. There is no crop step now: a cover is drawn cut to its middle. The
      picker hands over the original file and the app saves a fresh JPEG from it, so if
      that fails the pick is refused, not sent as it was (the original can carry where it
      was taken). Seen on the simulator: the current picker opens, one tap picks, a HEIC
      whose file held a location arrived on dev as a 1600 px JPEG with none. Not yet on a
      phone, which is where the slowness was.
- [x] **An owner could not change a dated calendar's dates.** Reported from build 3.
      Neither the settings screen nor the server's edit took them. Settings now has a
      Dates section for a calendar that has dates (the create screen's two rows and
      grid, saved with a "Save dates" link), and the edit route takes `startDate` and
      `endDate`: both together, both real days, the end not before the start, and only
      for a dated calendar. An ongoing calendar cannot be given dates, and a dated one
      cannot be made ongoing. Nothing else moves with the dates: an event or an arrival
      outside the new range stays where it was. Seen on the simulator: the section, the
      grid, and the save being sent. Once it was merged, dev took the new dates. In
      build 5 at the earliest: build 4 was made before it.
- [x] **A second edit to a calendar was undone on screen by an older copy.** Found
      testing the dates. The feed hands a phone its own edits back a moment late, so
      the pull after a second edit carried the first one's copy, and the phone took
      it: the server had the new dates and the phone showed the old ones until its
      next sync. An event's row already refused an older copy; a calendar's did not.
      Now it does: a copy with a lower version than the phone holds is ignored.
      Checked by running the statement against a copy of the simulator's database,
      and the fault was seen again on a build without the fix. Not seen end to end on
      a build with it: the simulator was in use by another piece of work.
- [x] **An event's photo vanished after an update, with no way to choose another.**
      Reported from build 4. An event's photo and the profile picture are never
      uploaded: the phone stores the path the picture was saved at, and iOS moves
      the app's storage on an update, so the path named a folder that was gone. The
      file itself was still there. A stored path is now looked up again by the
      file's name before it is drawn, and where the file really is gone the event's
      edit screen shows a "Picture not found. Choose another" box to tap, where it
      drew nothing and left only "Remove picture". Seen on the simulator, with a
      path under a folder that no longer exists. Not on a phone yet.
- [ ] **An event's photo is uploaded, for every member of the calendar to see. Written
      and tested, not yet on dev or on a phone.** It goes the way a cover does (§3.4,
      decision 47): whoever may edit the event (the person who added it, or an owner)
      may set its photo, the reference is kept on the event as `imageKey`, and any
      member of the calendar is handed a five-minute link to it. A picked photo shows
      at once, goes up on the next sync after the event exists on the server, and
      survives a reinstall from then on. Replacing or removing a photo, or deleting the
      event, removes the old picture from the bucket. Photos picked under builds 1 to 4
      go up by themselves the first time the new build syncs, if the file is still on
      the phone. Checked by tests against a real table and a bucket made of a Map. To
      finish: two new routes need the API's Terraform applying (CI does it on a merge to
      main), then pick a photo on the simulator against dev and look for it under
      `cal/`, and see it with a second account, which no calendar on dev has yet.
- [ ] **The profile picture stays on the phone that chose it.** It does not survive a
      reinstall or a new phone, and nobody else sees it. It was left out of the event
      photo work on purpose: it belongs to an account, not a calendar, so "members of
      the calendar" does not say who may see it. The likely answer is anybody who
      shares a calendar with the person, which needs its own route and its own folder.
- [ ] **Holding more than one ticket.** Asked for by the owner on 5 December. Press and
      hold "Got one" on an event that needs tickets: how many you have, whether one is
      yours, and which members the others are for; whatever is left is a spare. Kept on
      the answer as `ticketsFor` and `spareTickets` (decision 46), and a ticket somebody
      holds for you counts as yours wherever the app asks who is sorted. Seen on the
      simulator, in an example calendar that lives only on the phone: the sheet opens,
      three tickets with one for Luke reads "You have a ticket, a ticket for Luke, and a
      spare.", a plain tap on "Got one" changes only your own ticket, "Change" opens the
      sheet again on what was saved, and taking the count to nought clears it. Not seen:
      any of it reaching dev or a second phone. The server half goes live only when this
      merges, and no calendar on dev has a second member to hold a ticket for (T1). Once
      merged, set a spare on a real calendar, close and reopen the app, and check it is
      still there. The phone needs a new build.
- [ ] **"My own plans" is its own kind of calendar.** Asked for by the owner on
      5 December: nobody can be invited to it and it never asks when people arrive or
      leave. Which calendar it is comes from its id (`isOwnPlansCalendarId` in core), so
      nothing new is stored (decision 48). The server keeps arrivals and member invites
      off for it, on a create and on an edit, and drops them from an edit without
      refusing it, because builds 1 to 4 show both switches. On the phone its settings
      stop at the cover, the name and "Keep this private"; its screen has no people
      card and no "Invite people"; the invite screen says it is just yours; and arrivals
      are never drawn on it. An install whose own plans went out under a minted id now
      moves over to the derived one at its next signed-in sync, so the phone and the
      server agree which calendar this is, and the old one stays as an ordinary calendar
      to keep or delete. That also repairs a phone whose own plans had been deleted,
      which is the state the simulator was in. Checked: the server by tests, and the
      move by running the phone's own code against copies of the simulator's database
      in three states. Not seen on a phone. The server has no route that lets a second
      person into any calendar yet; when it gets one, it must refuse this kind.

Wrong or lost data:

- [ ] **Names on memberships are Apple's, or blank, never the chosen one.** The server
      stamps the token's `name` claim (`src/packages/api/src/index.ts:117`). Read the
      profile's `displayName` instead, and update memberships when the profile changes.
- [ ] **A removed member is never told** and keeps a ghost calendar: the pull loops only
      over ids the server lists (`src/apps/mobile/src/db/sync.ts:297`). Reconcile local
      calendars missing from the list.
- [ ] **"Members can invite people" turns itself off after the first sync.** The phone
      creates with it on; the server stores it off (`calendars.ts:107-108`).
- [ ] **A write the server refuses is dropped with no word.** Any 4xx but 401 deletes the
      queued row; the only log line is behind `__DEV__` (`sync.ts:223-233`). The tester's
      edit silently reverts. Show a message and keep the last few drops.
- [ ] **With the app open, other people's changes never arrive.** Sync runs on open, on
      return and after a local write only. Add a poll of about 30 seconds while active
      (`src/apps/mobile/src/lib/useServerSync.ts`).
- [x] **Event photos are never sent at all.** They are uploaded the way covers are
      (§3.4); see "An event's photo is uploaded" above for what is left to check.

False statements on screen:

- [ ] **"Delete your profile"** says everything is removed. It wipes the phone, leaves the
      session signed in, and the account comes back on the next sync
      (`app/profile.tsx:401-405`). Hide it, or relabel it and sign out first.
- [ ] **"Clear everything"** says it cannot be undone; synced calendars come back and
      unsent changes are lost. It and "Load example calendars" are in the release build
      ungated (`app/settings.tsx:160`). Hide the group or fix the copy.
- [x] **The sync banner told a signed-in tester to sign in**, through a Settings row that
      does not exist ("Replay the first run"; the row is "Show the welcome again"). It
      appeared whenever the hourly token renewal missed, because `getIdToken` could not
      tell "no network" from "refused". Fixed 6 December: `idToken()` in `auth.ts` says
      which, the banner is the count alone until sync has been failing for a minute (and,
      unless signed out, three attempts running; `syncTrouble` in core), and the row is
      named correctly. The same change replaced an accidental retry every second and a
      half with a spaced one (`useServerSync.ts`). Run through `npm run verify` only: not
      yet seen on a phone, signed in or out.
- [ ] **The import screen says other members can see imported events.** They never leave
      the phone (`app/sync/import.tsx:295-300`).

Features drawn in the app with nothing behind them (hide for the alpha):

- [ ] **People, friends, search, "Your code", Add by code.** Adding somebody sends a real
      friend request since 7 December (decision 55), and the lists are the server's.
      Search still reads the phone, so a tester's handle is found only by typing it whole,
      which offers "Add &handle". Still nothing behind them: suggestions beyond the
      example people, and what each friend can see (§7.4).
- [ ] **The Invite button** flips to "invited" for an invite that went nowhere.
- [ ] **Date polls** ("ask people"): slots and votes stay on the organiser's phone. The
      time a poll settles on does reach everybody since 6 December (it was never sent
      before, which is how an event ended up "Time TBC" with no poll and no way out), and
      a closed poll can be reopened or re-timed from the event. Architecture §8.1, "Date
      polls, as built". Tried on a signed-out simulator only: the edit reaching the server
      and a second phone has not been seen.
- [ ] **"Pick a time and invite"** one person to an event: `sendEventInvite` is local.
- [ ] **Make owner / Make member**: `setMemberRole` changes one phone. No role route.
- [ ] **"Your trip" arrival and departure**: `setMyAvailability` is local.
- [ ] **Activity** never fills, and People never shows a pending invite.

Unverified, from the two areas not yet re-checked (treat as leads, check before acting):

- [ ] Every install mints another "My own plans", so a reinstall or second phone shows two.
- [ ] Loading examples writes four fake events into the real "My own plans"; example
      people carry no marker; answers on example calendars are dropped but shown as saved.
- [ ] "Keep this private" on a calendar is not stored by the server.
- [ ] Two calendar settings changed before a sync: only the last is sent.
- [ ] "How are people getting there?" is never sent and reverts.
- [ ] The tour and sign-in copy advertise polls, mutual free time and being findable.
- [ ] Notification settings promise six kinds of news nothing can deliver.
- [ ] No pull-to-refresh on the Calendars tab, a calendar or an event; first-run Agenda has
      no add button.
- [ ] The sign-in screen shows Google and email buttons when `/v1/config` has not answered.
- [ ] Profile picture and the profile privacy switches are stored only on the phone
      (event photos no longer are).

### T3. So that a tester's problem reaches you

Anything marked "first binary" is a native change and cannot be added by an update later.

- [ ] **A later build can silently wipe testers' phones.** Bumping `SCHEMA_VERSION` or
      changing `FIXTURE_EPOCH` clears sixteen local tables including the unsent queue
      (`src/apps/mobile/src/db/client.ts`). Fix before the first build goes out.
- [ ] **Crash and error reports go nowhere.** `reportError` is `console.error` with one
      caller; unhandled rejections are untracked. Add an error tracker with source maps
      (first binary).
- [ ] **Every build says "0.1.0 (1)".** `buildLabel` reads the static build number. Read
      `expo-application`'s native build number and embed the commit (first binary).
- [ ] **`expo-updates` is absent**, so every fix is a rebuild and upload (first binary).
      Reasonable to accept for internal testers; decide in writing.
- [ ] **"Send feedback" probably never opens Mail**, and its fallback is unreachable on
      iOS: add `mailto` to `LSApplicationQueriesSchemes` or call `openURL` directly.
- [ ] **`hello@calandder.com` has no mailbox anyone can show.** (You) Add MX records or
      change `FEEDBACK_EMAIL` to an address you read, before the first build.
- [ ] **A failed sync is invisible unless writes are pending.** `lastError` and
      `last_sync_at` have no reader. Show "Updated N minutes ago" and the reason.
- [ ] **A throw inside sync is an uncaught rejection** (`run()` has no try/catch), and a
      write that keeps getting 5xx blocks every later write with no cap and no display.
- [ ] **A dead session never prompts.** A refused refresh or a 401 on a pull leaves the
      tester silently unsynced.
- [ ] **The root layout's hooks run outside the error boundary**, so a database failure at
      launch closes the app.
- [x] **A handle changed on the Profile screen can be refused with no word.** Fixed
      3 December: the phone goes back to the handle the account holds, resends the name on
      its own, and shows "&handle is taken". Not yet seen on a device.
- [ ] **Server logs cannot be tied to a tester.** Add `uid` to the access log, log one line
      per non-2xx from the handler, raise retention from 14 to 90 days.
- [ ] **No alarms, no budget, no uptime check.** Dev went down in November and an audit
      found it. Alarms on Lambda errors, API 5xx and the change-log failures queue, a
      budget, and a scheduled `curl` of `/v1/health` from GitHub Actions.
- [ ] **A push to main applies to dev without waiting for verify**, and nothing checks
      health afterwards. Matters once testers are on dev.
- [ ] **A deleted calendar stays in every member's server list**, so a fresh phone gets a
      404 for it on every sync.
- [ ] **AWS access from the laptop.** (You) SSO token expired; no profile for the root
      account that holds the apex zone.

### T4. Before anyone you do not know

Needed for external TestFlight testers, Beta App Review or the store.

- [ ] **Decide where real people's data lives.** (You) Dev is the only environment.
- [ ] **Move the build off EAS and into GitHub Actions.** Asked for by the owner on
      5 December: EAS is not trusted. The first TestFlight build went through it, so today
      Expo receives the whole project on every build and holds the distribution
      certificate, the provisioning profile and a push key. Does not block the first
      testers. A sketch, none of it tried: a `workflow_dispatch` workflow on a macOS runner
      that runs `npm ci`, `npx expo prebuild -p ios`, `pod install` (needs
      `LANG=en_US.UTF-8`), then `xcodebuild archive` and an export that uploads to App
      Store Connect, with `CALDER_ENV=dev` set in the workflow. Signing by an App Store
      Connect API key held in a GitHub Environment with a required reviewer, the way prod
      Terraform is gated, because the repo is public and its logs are too. The build
      number then needs its own source (`appVersionSource: remote` is EAS's). Afterwards,
      so nothing is left behind: revoke the EAS-made certificate and the push key at
      Apple, remove what Expo stores for the project and the project itself on expo.dev,
      delete `eas.json` and `owner` and `extra.eas` from `app.json`, and
      `npx eas-cli logout`. Until then, an `.easignore` would stop uploads carrying the
      untracked `.claude` folder (the first upload was 500 MB; that cause is a guess).
- [ ] **Privacy notice**, on the site and linked in the app; App Store Connect needs the
      URL. The App Privacy questionnaire has no recorded answers. (You)
- [ ] **Server-side account deletion** does not exist for any of the seven places a person
      is stored (guideline 5.1.1(v)). Also no data export.
- [ ] **Controller, ICO fee, minimum age and age rating.** (You)
- [ ] **`PUT /v1/calendars/{id}` on an existing id makes any signed-in caller an owner.**
      Fix before strangers have accounts.
- [ ] **Malformed or oversized bodies** are an uncaught 500 and wedge the phone's queue;
      calendar bodies are not type- or length-checked.
- [ ] **404 bodies reveal whether a calendar exists**; the only throttle is 50 per second.
- [x] **A second account on the same phone inherits the first one's local data.** Fixed
      8 December (decision 64): a different account signing in starts clean, the same one
      signing back in keeps everything. Sign-out still keeps the database. Not covered: a
      reinstall that still holds the first account's session in the Keychain and syncs
      before a different account signs in.
- [ ] **The change log expires after 90 days** and the phone skips a 410 silently, so a
      fresh phone can get a partial calendar.
- [ ] **No minimum-version check or kill switch**; TestFlight builds expire after 90 days.
- [ ] **Ops**: deletion protection is off on the table and pool; the only backup is
      point-in-time recovery in the same account; the Apple signing key sits in state that
      any in-repo workflow run can read; the repo is public so Actions logs publish dev's
      identifiers; CI cannot apply IAM changes; the domain is run by hand with no record;
      nothing watches npm dependencies.
- [ ] **The dev test client is still on.** Owner-only token source, needs AWS credentials.
- [ ] **TestFlight link is `REPLACE_ME`** in `site/get/index.html:48` and
      `site/add/index.html:67`. Only matters for a public link.
- [ ] Left-over data: a deleted calendar's events and a leaver's RSVPs never expire.

### T5. Only if the test goes wider

- Google sign-in is off. Android has no recorded run. `auth.calandder.com` is not used.
- Staging and prod have no AWS account.
- `LOCAL_ONLY` is a hardcoded `false`. The `development` EAS profile wants a dev client.
- Dependabot's Terraform job has failed on all three runs.

### The two-person run, before inviting anybody

Two Apple IDs, two phones, one a fresh install, on the TestFlight build. Cannot be run
until T1 is done. Write the date and build number beside each tick.

- [ ] A makes a calendar, B joins, both see the same events
- [ ] With both apps open, A's new event reaches B without B touching the phone
- [ ] A edits an event while B edits it offline; B comes back, sees A's version and is
      **told** their change was not kept (today it is dropped in silence)
- [ ] RSVPs from both show on both, under the chosen names
- [ ] B leaves; the calendar goes from B's list and B's name stays on B's events
- [ ] A removes B; B's phone loses the calendar
- [ ] A deletes the calendar; it goes from both
- [ ] B reinstalls and signs in: same name, same handle, same calendars, one "My own plans"
- [ ] Leave the app 65 minutes, add an event: it syncs without a sign-in prompt
- [ ] Sign out on a shared phone, sign in as the other person: nothing of the first is left
      (will fail today, see T4)

### Checked and not needed

- An Apple Developer team is already in use (`K9S677LMQS`), and the team id is already in
  the association file.
- Suggestions only appear through example data.
- Dependabot PRs #14 and #15 are open and green. Not blocking; merging either starts a dev
  apply.
- `range_key is deprecated` on the table is a warning only; leave it (trap 1).
- Five merged local branches can go: `Demo-app-build`, `Init-commit`, `access-patterns`,
  `compute-slice`, `expo-alignment`. This worktree needs removing by hand after the merge.

### Audit not finished

The session ran out of usage twice. Not yet covered:

- Never audited: the sync engine end to end, device features in a release build
  (permissions strings, notifications, iPad, camera), and stale documents and TODOs.
- Audited but not re-checked: first run and example data, and local-only writes. Their
  findings are the "unverified" list under T2.
- The whole-journey gap check never ran.

The script that finishes all of it is saved in the shared notes folder as
`testflight-audit-finish.js`, with the raw findings beside it.

### State on 3 December, from the Mac

(For AWS and the domain, the table at the top of this section is newer.)

- GitHub: `main` is `035e1f0`. PR #16 is open from `claude/nice-kare-4af86f`, not merged.
- Dev: last applied by CI at `035e1f0` on 25 October; last seen healthy 1 November; down on
  30 November and still down on 3 December (first item of T0).
- AWS: the `calder-dev` SSO token has expired, and a login attempt on 3 December timed out
  before the browser step was finished.
- PR #16 was reviewed on three axes (bugs, standards, spec) on 3 December. Six of seven
  bugs are fixed in `8e4fe75`. Left alone: restoring an identity from the server deletes
  any other local directory row holding that handle, which today can only be an example
  person or a local placeholder. Also left: the code-smell findings (four copies of
  `lostTheRace`, the unused `HandleClaimItem`, `Profile` and `ProfileView` being one
  shape), which are tidying, not faults.

---

## Where things stand

**Core loop on AWS (Oct 2026).** The dev environment was applied and the iOS app talked to it; dev has been down since
November 2026 (first item of T0).

| Area | State |
|---|---|
| Backend architecture | Settled — Architecture.md v0.2, 44 logged decisions |
| Data model | Settled to the key-schema level; item attributes specified in §4.3 |
| Sync and offline | **Built.** Change log, delta endpoint, mutation queue, client push/pull (§5) |
| Invites, membership, roles | The invite link, joining and approval are on the API (§7.1 "As built", decision 49), with leaving and removal. A named person can be asked to a one-off event by handle (decision 50) if they are a friend of whoever asks, have been asked to be one, or let anyone invite them (decision 57), and so can a named person to a calendar, through the calendar's approval (decision 58); both on dev once their pull request merges. Changing roles is still local |
| Event lifecycle and approvals | Designed (§8); create, edit, cancel, delete and RSVP are on the API, suggestions are still local |
| App IA and key flows | Settled (§3.5) |
| Festivals, promoters, SEO | Designed but **deferred past v1** (§6.4–6.6) |
| Visual design | Not started |
| Infrastructure | **Applied in dev** (account 392852903961, eu-west-2): table, Cognito pool with Apple, HTTP API on `api.dev.calandder.com`, change-log consumer. Staging and prod have no account yet |

### Infrastructure and CI

Dev is down as of 30 November 2026 (first item of T0). When it is up, the `calder-dev` SSO
profile applies it from a laptop and CI applies it on a
push to `main`. The API reports the commit it was built from at `/v1/health`, which is how
to tell whether dev has caught up with `main`. The Apple provider shows a permanent plan
diff on five `provider_details` keys AWS adds itself; harmless, and an apply re-adds them.

The Cognito **test client** (`calder-dev-test`, ADMIN_USER_PASSWORD_AUTH) is the way to
exercise the API without an Apple ID: `admin-create-user`, `admin-set-user-password`,
`admin-initiate-auth`, then curl with the ID token. The Pre Token Generation trigger mints
a `uid` for the test user like any other; delete the user afterwards.

To be a second person **in the app**, use the other thing: `tools/create-test-user.sh
<email>` makes an account in dev's pool (it asks for the password), and the app's "Sign in
as a test user" button signs it in on a simulator. Dev only (`password_sign_in_enabled`,
decision 64).

Staging and prod still need: an account each, `bootstrap/`, the account id in `backend.tf`
and `terraform.tfvars`, the repository variables and GitHub Environments.

### Done since

- **A second test user** (8 December, the owner's notes on build 9; decision 64). Dev's
  pool takes an email and password for accounts an administrator made, and only for
  those: nobody can sign themselves up. The app shows "Sign in as a test user" on the
  sign-in screen when the server lists that way in, which is dev only, and not at all
  when the server cannot be reached. `tools/create-test-user.sh <email>` makes the
  account. A different account signing in on a phone now starts clean; before, it was
  handed the last account's calendars, friends and unsent changes. What the last person
  had not sent is lost. Checked on the phone data harness: four cases, two of which
  fail without the change. **Not seen:** the sign-in itself, on anything. It needs the
  pool change deployed, which happens on merge, and then an account made with the
  script. The script has not been run. Not in build 9.
- **Choose a map app on iOS** (8 December, the owner's notes on build 9; decision 63).
  Settings has a "Maps" choice on an iPhone: Apple Maps, Google Maps or Waze. A place
  on an event, and "Look up in Maps" when choosing a place, open in the one chosen.
  Google Maps and Waze are opened by their web links, which iOS hands to the app when
  it is on the phone and to the browser when it is not, so nothing is declared in the
  build. Kept on the phone, like the appearance; Apple Maps until somebody chooses.
  Seen on a simulator with neither app installed: each choice sticks, Google's opened
  Google in Safari, Waze's opened waze.com, Apple's still opened Maps. **Not seen:** a
  phone with Google Maps or Waze installed, which is the case that matters. Not in
  build 9.
- **Add from a day** (7 December, the owner's note after build 8 was started). A day
  opened on a calendar has the same "+ Add" button, bottom right, as the agenda and the
  calendar's own screen, for whoever may add to that calendar. It opens the form with
  that day already set. The form now treats a day and a time handed to it separately:
  the day is kept whatever the title says ("Dinner tomorrow" does not move it), and a
  time typed in the title is still read ("Dinner at 7pm"). The catch-up finder hands
  over both, so nothing changes for it. The empty day's "Add an event" button, which
  was drawn with nothing to do and so never showed, now does the same. The three Add
  pills are one component, `FloatingAddButton`. Not on the sideways hour view. Seen on
  a signed-out simulator with the example data. Not in build 8. **Fixed with it:**
  typing "at 7pm" into the title left "7p" in Where on every route into the form. Two
  causes, both mended: the parser read a half-typed time ("at 7", "at 7p", "at 7:3") as
  a place, and the form set Where from the sentence but never took it back. An untouched
  Where now follows the sentence as the name does; one picked by hand is left alone.
  Three more, found while trying that, fixed on the owner's word. "Dinner at 7pm at The
  Crown" found no place (the other order worked): an "at" that belonged to a time ended
  the search for a place instead of moving it on. "Gig at 100 Club" read as 01:00:
  digits run together are now a time only when am or pm says so ("730pm" yes, "100" and
  "2049" no). And the day, the time and At a time / All day / Poll, once read from the
  sentence, stayed after the words were deleted: any of them nobody has set by hand now
  follows the sentence both ways, as the name and Where do. **A behaviour change that
  comes with it:** "Set time" in the When dialog now marks the time as set by hand, as it
  already did the day, so a sentence that names a time no longer replaces one chosen
  there. Before, the next letter typed did replace it.
- **Activity is made from sync** (7 December, decision 62; Architecture §7.5). The bell
  had nothing to count on a real phone because the server writes no Activity items. The
  owner chose the phone-only first step and this list: somebody else adds an event to a
  calendar you are in; an event is cancelled; an event's time or place changes, unless you
  said you can't go. Never: what you did yourself, a calendar's history when it first
  arrives, anything in My own plans (one-off events you were asked to are drawn there, so
  they are left out too; that is one condition in `sync.ts` if the owner wants them in).
  The rule is `activityForEvent` in `src/packages/core/src/activity.ts`, with tests. The
  phone asks it for every event a page of the feed delivers (`noteEvent` in `apply.ts`),
  having read the row as it stood first. Row ids are `chg:{calendarId}:{seq}`. A new kind,
  `event_changed`, says "Priya changed the time or place of Dinner"; it does not say the
  new time. Activity rows about an event now open the event, where they opened the
  calendar. No server change, no schema change. **Checked** on Node with the phone's own
  `repo.ts` and `sync.ts` against the built API (nine scenarios, files in the shared notes
  folder under `activity-phone-harness`; the harness has no stream consumer, so a stand-in
  hands each table difference to the API's `logOne`), and the screen on a signed-out
  simulator with rows written as sync writes them. **Not checked:** two real accounts on
  two phones, and the lock-screen notification itself. Still to come with the server inbox
  (build order step 7): read state shared between phones, anything while the app is
  closed, answers, joins, suggestions, polls and nudges.
- **The bell counts what is unread** (7 December, decision 61, which changes the bell's
  half of decision 33). From the owner's notes on build 7: the bell should show how many
  notifications are waiting to be read. It counted only the items that needed an answer;
  it now counts everything in Activity not yet read, and opening Activity reads it all as
  before. One line in `badgeCounts()` and the spoken label. The People badge is as it was.
  **On its own this put no number on a real phone:** the server writes no Activity items
  (§7.5, build order step 7, is not built), so there was nothing to count. The entry
  above, decision 62, is what gives it something. Seen on a signed-out iPhone
  17 simulator with the example data and all six Activity items unread: the bell shows 6
  where it showed 3, and no number once Activity has been opened. Not seen: a real phone.
- **Event invites and calendar invites are apart on People** (7 December, decision 60).
  From the owner's notes on build 7. The one "Waiting for you" list is now two sections,
  "Event invites" and then "Calendar invites", each drawn only when it has something in
  it; with no invites there is a single "Invites" heading and the line saying there are
  none. A thin line now divides the invites from the search for people below them, which
  the owner asked for on seeing the two sections. Drawing only, in `app/people.tsx`:
  nothing stored, answered or counted changes.
  This is one reading of "should be separate". The owner was asked whether separate
  meant two sections or two places and had not answered when it was built, so two
  sections on the screen they are already on was taken as the smallest version; moving
  one kind elsewhere would be a further change.
  Seen on a signed-out iPhone 17 simulator with the example data: one event invite under
  the first heading, two calendar invites under the second, and the line above the
  search. Not seen: a phone with no
  invites, with only one kind, or a real phone.
- **Search, in place on both tabs** (7 December, decision 59; Architecture §3.5 "Search").
  From the owner's notes on build 7, and shaped by the owner while it was being built: a
  search icon in the bar of each tab, next to Activity, that opens a field on the same
  screen and never a new page. On Agenda it finds events by name or place. On Calendars it
  finds calendars by name, then by who is in them, then by date, and lists matching events
  last under "Events in your calendars". Phone only, over the local copy: no route, no
  server change. The rules are `search.ts` in `@calder/core`, with tests; the screen half
  is `Searchable`, which wraps each tab, and `searchOpen.ts`, which is how the icon in the
  bar tells the tab. Seen on a signed-out iPhone 17 simulator with the example calendars:
  "market" on Agenda, opening a result and coming back to the results, Cancel and the
  icon closing it, and on Calendars "priya" (name, then "with Priya", then an event) and
  "20 dec" (the calendar whose dates hold it). Not seen: a real phone, Android, a past
  event under "Earlier", or more than fifty results. Noticed while testing and not looked
  into: on the simulator the first tap on an icon at the right of the bar straight after
  switching tab was sometimes ignored, the bell included, so it is not from this change.
- **The keyboard gets out of the way** (7 December, from the owner's notes on build 7,
  phone only). Two faults. A form with the keyboard up could not be scrolled clear of it
  and nothing put it away, so the ticket link at the foot of the event form was typed
  blind; and the place sheet, being shorter than the keyboard, vanished behind it whole
  the moment its search box was tapped. Now dragging any page that has a text field puts
  the keyboard away, the page scrolls clear of it, and the two sheets with a search box
  (place, invite people) ride above it. One set of scroll view props, `keyboardScroll`,
  and one wrapper, `AboveKeyboard`, both in `src/apps/mobile/src/components/form.tsx`; a
  new screen with a text field should take them. Seen on a signed-out iPhone 17
  simulator: the event form (drag, and the ticket link) and the place sheet. NOT seen:
  the invite sheet, the other forms (same props), a real phone, Android.

- **One-off events are drawn in My own plans** (6 December, decision 52; Architecture §7.1
  "Where it is drawn"). The owner redesigned one-off events on top of decision 50: the
  event shows in each guest's own plans, anybody invited can invite others, and it can be
  moved to a shared calendar. This is the first of four slices and is phone only: the
  storage is unchanged, the own-plans screens list the one-off events the person is in,
  and the "One-off event" label is gone. Seen on a signed-out simulator with a one-off
  event put straight into the database: the agenda row, the event's header and link, and
  the own-plans list. Not seen: a guest's phone, or an event made through the sheet on
  this build. The device-calendar sync screens still group these under "One-off events".
- **An invite to a one-off event is drawn on its day, and answering it accepts** (6
  December, slice 2 of 4, phone only, same decision). The row says who invited you and
  carries Going, Maybe and Can't: the first two accept and then RSVP, the third declines.
  Seen on a signed-out simulator with an invite put straight into the database: the row in
  the agenda, and "Sign in first" on tapping Going. NOT seen: an invite really accepted or
  declined, which needs two signed-in accounts, and the row on the My own plans screen.
  The week and month dots do not count an unanswered invite.
- **Any guest of a one-off event can invite, and a guest can leave** (6 December, slice 3
  of 4, decision 53, SERVER AND PHONE: merging it deploys the server half to dev). The
  ask route takes anybody in the event. An invite counts only while its asker is still in
  it; only the maker can ask back somebody who was removed (a 403 for a guest); a dead
  invite is replaced by a new asking. The event's screen has "Invite someone" and, for a
  guest, "Leave this event". Server rules are tested against a real engine
  (`oneoff.test.mjs`). Seen on a signed-out simulator with two one-off events put
  straight into the database, one made by me and one I was a guest of: "Invite someone"
  on both, the sheet with "Already in" and "Invited", the invite and the leave queued as
  the right writes, the event gone from the agenda after leaving, and no Leave for the
  maker. NOT seen: any of it reaching the server, a real guest's phone, or the 403
  message, which need two signed-in accounts. The maker cannot
  remove a guest on the phone (no screen for it). Not built: slice 4 (the move to a
  shared calendar). Open question put to the owner: who may be invited at all. Today the
  server takes any handle; I proposed friends only, plus an account setting to let
  anybody invite you, which needs friendship on the server first.

- **"Are you going?" on a calendar of one** (6 December, decision 51, a trial the owner may
  reverse). It was hidden whenever a calendar had one member, so every calendar a tester
  made looked broken beside the example ones. Now only a person's own plans, and a one-off
  event nobody has accepted, leave it out; the summary of who else is going still waits
  for a second member. `asksAttendance` in core, used by the event screen and the agenda
  rows. Run through `npm run verify` only, not seen on a phone.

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
  (`surfaceFor`, `isActionable`) so the surfaces cannot disagree. **The People badge counts only what
  is waiting on you.** The bell counted the same way until decision 61 (7 December), and
  now counts everything unread in Activity.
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
  Reviewed and corrected on 3 December 2026: a stale claim is only taken over once it is a
  minute old (a younger one may be a `PUT` in flight, and taking it gave two people one
  handle); the `PUT` changes only the fields it is sent, and the phone sends only what
  changed; a queued write refused as taken puts the account's handle back on the phone and
  says so; an edit made while a write is in flight is no longer deleted with it; clearing
  data keeps the unsent profile write; a different account signing in drops one the last
  account left queued. Not yet run on a device.

- **Friends prototype** — search (handle / name / email), "Add friend" on suggestions, and a
  Manage friends screen with incoming, outgoing and accepted. **On the server since
  6 December** (decision 54, `src/packages/api/src/friends.ts`): ask by `&handle`, list,
  accept by user id, and one delete that unfriends, cancels or ignores. **The phone uses
  it since 7 December** (decision 55): its `friends` and `directory` tables are a copy
  of the server's lists, and its changes are queued writes. Search and suggestions still
  read the phone. Per-friend visibility (§7.4) is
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
   and fill in the TestFlight link.** The Apple Team ID is already in
   `site/.well-known/apple-app-site-association`.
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
