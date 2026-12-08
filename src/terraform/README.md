# Infrastructure

Terraform for Cal&der. Design rationale is in [Architecture.md](../../Architecture.md) §3.6;
this file is the operating manual.

```
src/terraform/
  bootstrap/          run once per account, local state — creates the state bucket
  modules/
    data/             the single DynamoDB table (§4.2) + its CMK
    github-oidc/      OIDC provider and the CI plan/apply roles
    auth/             the Cognito user pool and its app clients (§3.2)
    api/              the HTTP API, the Lambda, and the pool's JWT authoriser (§3.3)
    media/            the private bucket uploaded pictures are kept in (§3.4)
    dns/              this environment's delegated Route 53 zone
  envs/
    dev/ staging/ prod/   one root module per environment, one per AWS account
```

**A directory per environment, not Terraform workspaces.** The environments live in
different AWS accounts, and workspaces-as-environments breaks down once accounts rather than
just variable values differ.

## Your local AWS profile

Access is by IAM Identity Center SSO. No access keys, here or anywhere.

Put this in `~/.aws/config`. The `sso-session` block needs AWS CLI 2.9 or newer
(`aws --version`); older versions have no refreshable SSO tokens and want the settings
repeated on every profile.

```ini
[sso-session jmatch]
sso_start_url = https://jmatch.awsapps.com/start
sso_region = eu-north-1
sso_registration_scopes = sso:account:access

[profile calder-dev]
sso_session      = jmatch
sso_account_id   = 392852903961
sso_role_name    = AdministratorAccess   # must be assigned to you first, see below
region           = eu-west-2
output           = json
```

Two things people get wrong here.

**`sso_region` is not `region`.** The first is where the Identity Center *directory* lives,
the second is where this project's resources go. Here they genuinely differ — the directory
is in `eu-north-1` and every resource is in `eu-west-2` — which is why they are two
settings. `aws configure sso` prompts for both, and detects the directory region, if you
would rather answer questions than edit a file.

**The start URL has no `#/`.** What the browser shows is
`https://jmatch.awsapps.com/start/#/`, and everything after the `#` is a fragment the
browser never sends. The CLI wants the URL without it.

Then:

```sh
aws sso login --profile calder-dev
aws sts get-caller-identity --profile calder-dev   # must print 392852903961
export AWS_PROFILE=calder-dev                      # Terraform reads this
```

The account check is not ceremony. Every environment sets `allowed_account_ids`, so
Terraform refuses to run against the wrong account — but it refuses *after* you have
authenticated, and the error is easier to read when you already know which account you are
in.

### The permission set has to be able to do this

`SystemAdministrator` is not enough for the first apply, and the way it fails is piecemeal:
bootstrap succeeds, then the environment apply stops partway through having created some
things and not others.

| Needed by | `SystemAdministrator` |
|---|---|
| `s3:*` — the state bucket | yes |
| `kms:CreateKey` — the table's CMK | yes |
| `kms:TagResource` — because the provider sets `default_tags` | **no** |
| `dynamodb:CreateTable` — the table | **no**, it grants no DynamoDB at all |
| `iam:CreateRole`, `iam:CreateOpenIDConnectProvider` — the CI roles | **no**, read-only on IAM |

Use `AdministratorAccess` for the first apply in an account. After that CI owns applies
through its own roles, so the human permission set only has to be enough to *look* at things
— and note that `SystemAdministrator` cannot read the table either, so it is a poor fit for
this project even then.

Assigning it is a console job, in Identity Center rather than in this repo: **IAM Identity
Center → Permission sets → Create** (`AdministratorAccess` is a predefined one), then **AWS
accounts →** the account **→ Assign users or groups**. Naming it in `~/.aws/config` does not
create it.

### When it says "No access"

```
ForbiddenException ... GetRoleCredentials operation: No access
```

after a login that reported success. The login and the profile fail separately: `aws sso
login` establishes a session with the *portal*, which works as long as you can sign in at
all, and `sso_account_id` + `sso_role_name` are only checked when something asks for
credentials. So this means the portal knows you and that account-and-permission-set pair is
not assigned to you — most often because the config names a permission set that does not
exist yet.

The error does not say which of the two is wrong, so ask the portal what you do have:

```sh
aws configure sso --profile calder-dev
```

It reuses the session you already have and lists the accounts and permission sets actually
available to you, then writes the answers to the file. The browser portal shows the same
list under the account.

## First-time setup, per account

The first apply in an account cannot run in CI, because CI's role is created *by* that
apply. A human does it once with admin credentials.

1. **Create the state bucket.**

   ```sh
   cd src/terraform/bootstrap
   terraform init
   terraform apply -var environment=dev      # then staging, prod, in their accounts
   ```

   Note the three outputs: `state_bucket_name`, `state_bucket_arn`, `account_id`.

2. **Fill in the account id.** In `envs/dev/`, replace `REPLACE_WITH_ACCOUNT_ID` in both
   `backend.tf` and `terraform.tfvars`. It appears twice because an S3 backend block cannot
   take variables, so that bucket name has to be a literal; everything else derives from it.

   `npm run check:infra` verifies the two agree, that the bucket matches what bootstrap
   builds, and that an environment is not left half configured. Run it before `terraform
   init` — the alternative is an error about a bucket rather than about the thing you
   forgot.

3. **First apply, locally.**

   ```sh
   cd src/terraform/envs/dev
   terraform init
   terraform apply
   ```

   This creates the table and the two CI roles.

4. **Wire up GitHub.** From the outputs, set three **repository variables**:
   `AWS_ACCOUNT_ID_DEV`, `AWS_ACCOUNT_ID_STAGING`, `AWS_ACCOUNT_ID_PROD`. The workflows
   build role ARNs by convention (`calder-<env>-ci-plan` / `-ci-apply`), so no role ARNs need
   storing.

   Until an account id is set as a repository variable, that environment's plan and apply
   jobs skip rather than fail, so starting with dev alone does not leave two permanently red
   checks on every pull request.

5. **Create GitHub Environments** named `dev`, `staging` and `prod`. The apply role's trust
   policy requires `environment:<name>` in the OIDC subject, so an apply cannot run without
   them. **Add required reviewers to `prod`** — otherwise production applies unattended,
   which is the one thing this arrangement exists to prevent.

6. **Pin the repository's numeric ids.** `github_owner_id` and `github_repository_id` in
   each `envs/*/variables.tf` are part of the OIDC subject claim and have to match the
   repository CI runs from. They are already set for this one; they only change if the
   repository is recreated, or if this configuration is reused for a different repository.

   GitHub mints the subject in its immutable form:

   ```
   repo:OWNER@OWNER_ID/REPO@REPO_ID:pull_request
   ```

   not the `repo:OWNER/REPO:...` that every guide and every example trust policy still
   shows. Repositories created after 15 July 2026 use it by default, and a rename or
   transfer moves an older one onto it. The ids are the point: a repository name can be
   given up and taken by a stranger, and pinning the name alone would let that stranger
   mint tokens this account already trusts.

   Read them from the `repository_owner_id` and `repository_id` claims on a token, or from
   GitHub's subject-claim preview. If they are wrong, `assume plan role` fails with
   `Not authorized to perform sts:AssumeRoleWithWebIdentity`, which is also what AWS says
   for a missing role, a wrong account id and an audience the provider will not accept.
   It will not tell you which of the four it meant — that is what the `what this job sent`
   step in `terraform-plan.yml` is for. It runs only when the assume fails, and prints the
   claim GitHub actually sent next to the ARN the job actually built.

After that, CI owns it: pull requests plan all three environments, and merges to `main`
apply dev → staging → prod in order.

## The API

Two routes, and they answer different questions on purpose.

```sh
API=$(terraform -chdir=envs/dev output -raw api_endpoint)

curl -s "$API/v1/health"          # 200, and names the environment and commit
curl -si "$API/v1/me" | head -1   # 401 from API Gateway, before Lambda is invoked
```

A 200 on the first and a 401 on the second is the whole slice working: the API, the
integration and the function on one hand, the authoriser on the other. One route could not
tell you that. A single public route passes while the authorised path is broken, and a
single authorised route failing cannot say which of the three failed.

The 401 only proves the authoriser **rejects**. Proving it **accepts** needs a token, and
there is no source of one until Apple and Google federation is configured. `dev` therefore
sets `test_client_enabled = true`, which adds a second app client permitting
`ADMIN_USER_PASSWORD_AUTH`. That flow is server-side only and needs IAM permission on top of
the password, so it is not a password path in front of users; the app's own client never gets
it. Create a user, then:

```sh
POOL=$(terraform -chdir=envs/dev output -raw user_pool_id)
CLIENT=$(terraform -chdir=envs/dev output -raw test_client_id)

aws cognito-idp admin-create-user --user-pool-id "$POOL" \
  --username you@example.com --message-action SUPPRESS --profile calder-dev
aws cognito-idp admin-set-user-password --user-pool-id "$POOL" \
  --username you@example.com --password '<a long one>' --permanent --profile calder-dev

# IdToken, not AccessToken. The ULID rides in the ID token because putting a
# custom claim in an access token needs Pre Token Generation v2, which needs the
# Essentials plan (decision 40). The JWT authoriser matches its `aud` against
# the app client id, which is what it already does.
TOKEN=$(aws cognito-idp admin-initiate-auth --user-pool-id "$POOL" \
  --client-id "$CLIENT" --auth-flow ADMIN_USER_PASSWORD_AUTH \
  --auth-parameters USERNAME=you@example.com,PASSWORD='<a long one>' \
  --profile calder-dev --query 'AuthenticationResult.IdToken' --output text)

curl -s "$API/v1/me" -H "Authorization: Bearer $TOKEN"
```

That answers 200 with the `sub` and a real `userId`: a ULID minted on the first
sign-in by the Pre Token Generation trigger, which also writes the
`IDENTITY#{sub}` mapping and the `USER#` profile. Sign in twice and the id is
the same; that is the whole point of the mapping, since a second ULID would
orphan every key built on the first and look to the user like an emptied
account.

That client mints a token for curl. To be a second person in the app itself, on a simulator
with no Apple ID, `dev` also sets `password_sign_in_enabled = true`: the app's own client
then accepts a pool user's email and password on the pool's sign-in page, and the pool takes
new users from an administrator only, so nobody can make one for themselves. From the
repository root:

```sh
tools/create-test-user.sh someone+test@example.com   # asks for the password
```

Then choose "Sign in as a test user" in the app, which appears wherever `/v1/config` lists
`COGNITO`. Dev only, never anywhere with a real user in it (decision 64).

If a sign-in fails outright rather than returning a token, read the trigger's
log group — the function throws rather than issuing a token without the claim.
A session whose token cannot identify its own user is an app that appears to
have lost everything, and it gets reported as data loss rather than as a login
problem:

```sh
aws logs tail "/aws/lambda/$(terraform -chdir=envs/dev output -raw trigger_function_name)" \
  --follow --profile calder-dev
```

**Delete the test client and the user once federation is in.**
If `/v1/me` ever answers 200 with `"detail": "no verified claims reached the handler"`, the
authoriser has come off the route. That body exists to say so: API Gateway answers 401 itself
while the authoriser is attached, so the handler can only see an unauthenticated request when
the route has been left open.

## Sign in with Apple and Google

Two applies, because each console needs a value the other side has to exist to
produce.

**First**, apply with no credentials. Federation is off by default and every
variable is empty, so this creates only the hosted domain:

```sh
terraform -chdir=envs/dev apply
terraform -chdir=envs/dev output auth_redirect_uri
```

That URL is what both consoles need, character for character. Neither will tell
you when it does not match; the sign-in fails at the provider with a generic
message and no hint.

**Then, in Apple's developer portal** — Identifiers:

1. On the `com.calandder.app` App ID, enable **Sign in with Apple**.
2. Create a **Services ID**, e.g. `com.calandder.signin`. This is a separate
   identifier from the bundle id, and it is the one Cognito calls `client_id`.
   Native sign-in issues tokens whose audience is the *bundle id*, which is why
   the redirect flow and the Services ID are the pair that works.

   **Its description is user-facing copy, not a label.** Apple prints it on the
   consent screen — *"Use your Apple Account to sign in to 'X'"* — at the moment
   somebody decides whether to trust the app. Dev was registered as "Calandder
   Sign In", which reads as the name of a service rather than of the app. Use
   **`Calandder`** in staging and prod.

   The ampersand is not available: Apple rejects `@ & * "` in that field, the
   same restriction that produced `calandder.com`. So `Cal&der` cannot go there
   and the domain spelling is as close to the real name as the field allows.
3. Configure it: primary App ID `com.calandder.app`, the domain from
   `auth_hosted_domain` without a scheme, and the return URL from
   `auth_redirect_uri`. **You do not need to verify the domain** — Apple's own
   console implies otherwise and AWS's guide is explicit that you skip it.
4. Keys: create a key with Sign in with Apple enabled. Note the **Key ID**, and
   keep the `.p8` — **it downloads exactly once**.
5. Membership details: the **Team ID**.

**And in the Google Cloud console** — APIs and Services, Credentials, an OAuth
client ID of type Web application:

- Authorized JavaScript origins: `https://<auth_hosted_domain>`
- Authorized redirect URIs: the `auth_redirect_uri` value
- Keep the client id and client secret.

**Put the identifiers in Parameter Store.** These are not secrets — the Services
ID is in every redirect the browser sees — but they are also not things a build
should be told, so they live in one place both a laptop and CI can read:

```sh
aws ssm put-parameter --name /calder/dev/public/auth/apple/services_id \
  --type String --value com.calandder.signin
aws ssm put-parameter --name /calder/dev/public/auth/apple/team_id \
  --type String --value XXXXXXXXXX
aws ssm put-parameter --name /calder/dev/public/auth/apple/key_id \
  --type String --value XXXXXXXXXX

# Only if you are turning Google on as well.
aws ssm put-parameter --name /calder/dev/public/auth/google/client_id \
  --type String --value ....apps.googleusercontent.com
```

Terraform reads these; it does not create them. It would need the values in
order to write them, which is the circle this breaks. Add `--overwrite` to
change one later.

**`public` in that path is a promise, and the promise has teeth.** The CI plan
role is denied every SSM read except this prefix, because a plan has to resolve
data sources and plans run on pull requests from anyone who can open one.
Anything you put under `public` is readable by anyone who can open one.
Identifiers go there. Keys, secrets and tokens never do.

**Turn the provider on** in the environment's committed `terraform.tfvars`:

```hcl
apple_enabled  = true
google_enabled = false
```

**Then apply, with the secret in the environment.** It is needed only on the
apply that CREATES the provider:

```sh
export TF_VAR_apple_private_key="$(cat ~/Downloads/AuthKey_XXXXXXXXXX.p8)"
export TF_VAR_google_client_secret=...   # only when enabling Google

terraform -chdir=envs/dev apply
terraform -chdir=envs/dev output identity_providers
```

Afterwards `ignore_changes` on `provider_details["private_key"]` holds it, so
later applies leave the provider alone without ever holding the key. That is
what lets CI apply at all. Check it once, in a shell with nothing exported:

```sh
terraform -chdir=envs/dev plan   # must report no changes
```

If that plan proposes anything against
`aws_cognito_identity_provider.apple[0]`, stop — `ignore_changes` is not
covering the empty value and CI would write a blank key on the next merge.

**Why existence is a bool and not "did you export the credentials".** It used to
be the latter, and the failure was quiet and total: the four Apple variables all
defaulted to `""`, `count` was gated on them being non-empty, and
`terraform-apply.yml` passes `TF_VAR_commit` and nothing else. So every merge to
`main` did not skip the provider, it **destroyed** it — removed Sign in with
Apple from the pool, dropped it from the app client, emptied `CALDER_PROVIDERS`,
and the app dutifully rendered a sign-in screen with no buttons on it. Absence
of a secret must never mean "delete this". `tools/check-terraform-vars.mjs` now
fails any `count` or `for_each` that depends on a sensitive variable, including
through a local and including when wrapped in `nonsensitive()`, which is how the
first version was written.

The key IS in Terraform state, which is a decision rather than an oversight
(§3.2): state is in a private, versioned, TLS-only bucket, and the plan role can
read it because planning requires it. That means anyone who can open a pull
request here can read the key that mints Apple client secrets for this service.
Acceptable in dev with no users; not something to carry into prod without
splitting auth into a state CI cannot read.

Both providers are optional and independent. Enable neither and the pool has no
way in and the apply still succeeds; enable one and only that one appears.
`identity_providers` says which are live, and `/v1/config` serves the same list
to the app so the sign-in screen offers exactly the buttons that work.

## DNS

Each environment holds its own zone, in its own account, delegated from the root account
where the domain is registered:

| Environment | Zone |
|---|---|
| dev | `dev.calandder.com` |
| staging | `staging.calandder.com` |
| prod | `api.calandder.com` |

Production's is a subdomain rather than the apex because the apex belongs to the site:
`/join`, `/add`, `/get` and `.well-known/apple-app-site-association` are all served from it,
and a universal link only works from the domain that serves the association file.

**The delegation is manual, once per environment, and deliberately so.** Terraform in a
child account has no credentials for the root account, and giving it some would defeat the
separation the arrangement exists for. After applying:

```sh
terraform -chdir=envs/dev output dns_name_servers
```

and add those four as an `NS` record for the zone in the root account's `calandder.com`
zone. Until then the zone resolves for nobody, which is harmless while it holds no records.
It is created early because delegation propagates on its own schedule, and the certificate
that the custom domain needs cannot be validated until it has.

## Checking before you push

`npm run verify` includes three infrastructure checks, and each says plainly when
it could not do its job rather than passing quietly:

- **`check:infra`** — names agree across Terraform and the workflows, no environment
  is half configured, one region, one Terraform version. Also runs `fmt -check` when
  `terraform` or `tofu` is on PATH.
- **`check:tfvars`** — every `var.x` is declared where it is used, every module argument
  is a variable that module has, every module variable without a default is passed by
  every caller, every `module.name.output` reads something that module actually outputs,
  and every key in a `.tfvars` is a real variable. `terraform validate`
  covers most of this but needs a provider download; this needs nothing, and it catches
  the case validate never reaches, which is a module gaining a required variable that
  only one of the three environments is updated for. dev is planned on every pull
  request. staging and prod are not planned at all until an account exists for them, so
  a gap there stays invisible for months.
- **`check:workflows`** — every action pinned to a 40-character commit, and each pin resolved
  against the upstream repository to confirm it matches its version comment. Then
  [actionlint](https://github.com/rhysd/actionlint), if installed (`brew install actionlint`).

  The resolution step exists because a pin can be the right length and the wrong object: an
  **annotated** tag's ref is the tag object, not the commit, and Actions cannot resolve it.
  Nothing about the string says which you have. To get a pin by hand:

  ```sh
  git ls-remote https://github.com/OWNER/REPO 'vX.Y.Z^{}'   # empty means lightweight
  git ls-remote https://github.com/OWNER/REPO 'vX.Y.Z'      # then this is the commit
  ```

The second matters more than it looks, and is deliberately *not* run in CI. An
invalid workflow is the one mistake CI cannot catch: GitHub rejects the file rather
than running it, so there is no job and no log, only an annotation with a line
number. Everything else fails somewhere you can read; this fails before there is
anywhere to read, which is why it has to run before the push.

Everything else does run in CI, in `.github/workflows/verify.yml`, on every pull
request. If `npm run verify` reports anything as NOT CHECKED locally, install what
it names — a check that quietly does nothing is worse than no check.

## Conventions

- **No long-lived AWS keys.** Everything authenticates by OIDC.
- **Plan and apply roles are separate.** Plan is assumable from any pull request and carries
  `ReadOnlyAccess`; apply is assumable only from a protected Environment.
- **"Read-only" means the configuration, not the contents.** `ReadOnlyAccess` on its own also
  reads DynamoDB items, S3 objects, Secrets Manager values and SSM parameters. An inline Deny
  on the plan role takes those back, along with log contents, Cognito user reads and
  `sts:AssumeRole`. Deny beats Allow unconditionally, so it survives whatever the managed
  policy grows to include. It is deliberately not least privilege: a data store added later
  is readable until somebody adds it to that list.
- **Every action is pinned to a commit, not a tag.** A tag is a mutable pointer in somebody
  else's repository, and these jobs assume an AWS role. `check:workflows` refuses a tag, and
  resolves each pin against upstream to confirm it is the commit the version comment claims.
- **The apply role cannot manage IAM** (`PowerUserAccess`). Role and policy changes stay a
  deliberate, human act rather than something CI can do to itself. It *can* read IAM, via a
  small inline policy, because the roles live in the same state as everything else and
  `terraform apply` refreshes before it plans — without that, every apply fails reading
  resources it was never going to change. The read grants nothing new: the plan role
  carries `ReadOnlyAccess`, and both roles are assumable from this one repository.

  The consequence to know about: **any change that creates or alters IAM cannot be applied by
  CI.** It will plan clean and fail at apply. Apply it yourself first, then merge, and CI
  finds nothing to do. That is the floor working, not a bug.

  This is not only `modules/github-oidc`. `modules/api` creates a Lambda execution role and
  its policies, so the first apply of that module is a local one too, and so is any later
  change to what the handlers are allowed to touch. Widening a handler's DynamoDB permissions
  being a deliberate, human act is the intended shape of this, not an accident of it.
- **Lock files are committed** (`.terraform.lock.hcl`); state and plans are not.
- **`allowed_account_ids`** is set in every environment, so a wrong-credentials apply fails
  rather than succeeding somewhere unintended.

## Things that will catch you out

- **The table's key schema is a one-way door.** `PK`/`SK` cannot change on a live table;
  changing them means a new table and a full migration. Get §4.2 right before the first
  production write.
- **`prevent_destroy` cannot be conditional.** Terraform forbids variables in `lifecycle`
  blocks, so the rule in `modules/data/main.tf` applies to dev too. Genuinely destroying a
  dev table means commenting it out in a commit. That friction is intentional.
- **One TTL attribute per table.** Every expiry in the system — invite tokens,
  notifications, change-log entries, tombstones, soft-deleted calendars — writes to
  `expiresAt` with different values.
- **GSI projections are effectively immutable.** Changing `non_key_attributes` replaces the
  index, which on a large table is slow and costs a full backfill. Add attributes to the
  projection deliberately: every GSI write is billed as an extra write.
- **Terraform must not own Lambda code.** When functions arrive, create them here with
  `ignore_changes` on the code hash and ship bundles from CI. Infrastructure changes weekly,
  application code hourly, and they should not share a state lock.
