#!/bin/bash
#
# Make a test account in dev's user pool, or give an existing one a new password.
#
#   tools/create-test-user.sh someone+test@example.com
#
# For being two people at once: yourself, signed in with Apple on a phone, and
# this account on a simulator, which has no Apple ID to sign in with. The app
# shows "Sign in as a test user" wherever the server lists the pool's own
# sign-in page, which is dev only (password_sign_in_enabled in
# src/terraform/envs/dev/terraform.tfvars, decision 64).
#
# Nobody can make one of these for themselves: the pool takes new users from an
# administrator only, which is what running this with the dev profile is.
#
# The address is an argument and the password is asked for, so neither is ever
# in the repository. The address does not have to receive mail, since no
# message is sent, but use one that is not your Apple ID's, so the two accounts
# stay two. The password goes to AWS in a file only you can read, not on the
# command line, where any other process on the machine could see it.
#
# Dev only on purpose. There is no flag for another environment.

set -euo pipefail

PROFILE="${AWS_PROFILE:-calder-dev}"
POOL_NAME="calder-dev"
EMAIL="${1:-}"

if [ -z "$EMAIL" ]; then
  echo "usage: tools/create-test-user.sh <email>" >&2
  exit 64
fi

POOL=$(aws cognito-idp list-user-pools --max-results 60 --profile "$PROFILE" \
  --query "UserPools[?Name=='$POOL_NAME'].Id | [0]" --output text)
if [ -z "$POOL" ] || [ "$POOL" = "None" ]; then
  echo "No user pool called $POOL_NAME in the $PROFILE profile. Is the SSO session signed in?" >&2
  exit 1
fi

# The pool's own rule (modules/auth): sixteen or more, with upper, lower, a
# number and a symbol. Said here because Cognito's refusal does not list them.
echo "Password: at least 16 characters, with upper and lower case, a number and a symbol."
read -r -s -p "Password for $EMAIL: " PASSWORD
echo
read -r -s -p "Again: " AGAIN
echo
if [ "$PASSWORD" != "$AGAIN" ]; then
  echo "Those did not match. Nothing was changed." >&2
  exit 1
fi

if aws cognito-idp admin-get-user --user-pool-id "$POOL" --username "$EMAIL" \
  --profile "$PROFILE" >/dev/null 2>&1; then
  echo "$EMAIL already exists; setting its password."
else
  # SUPPRESS: no invitation email. The address is marked verified because an
  # administrator typed it, and an unverified one cannot use the sign-in page.
  aws cognito-idp admin-create-user --user-pool-id "$POOL" --username "$EMAIL" \
    --user-attributes Name=email,Value="$EMAIL" Name=email_verified,Value=true \
    --message-action SUPPRESS --profile "$PROFILE" >/dev/null
  echo "Created $EMAIL."
fi

umask 077
REQUEST=$(mktemp)
trap 'rm -f "$REQUEST"' EXIT
POOL="$POOL" EMAIL="$EMAIL" PASSWORD="$PASSWORD" python3 -c '
import json, os
print(json.dumps({
    "UserPoolId": os.environ["POOL"],
    "Username": os.environ["EMAIL"],
    "Password": os.environ["PASSWORD"],
    "Permanent": True,
}))' >"$REQUEST"

# Permanent, so the account is CONFIRMED and signs in straight away. A
# temporary one would make the first sign-in ask for a new password.
aws cognito-idp admin-set-user-password --cli-input-json "file://$REQUEST" --profile "$PROFILE"

echo "Done. In the app: Sign in as a test user, with that address and password."
echo "To remove it: aws cognito-idp admin-delete-user --user-pool-id $POOL --username <email> --profile $PROFILE"
