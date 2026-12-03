# Administrator account setup

The manager app supports multiple administrators with the same access to the reporting workspace. The dashboard has a one-time setup form for the first administrator. Operators create additional administrators through the command line.

## API environment

Set these values in `apps/api/.env` (keep the file out of Git):

```dotenv
MONGODB_URI=mongodb://127.0.0.1:27017
MONGODB_DATABASE=itc_field_source
MANAGER_ORIGIN=http://localhost:5180
```

For production, use the managed MongoDB URI, replace `MANAGER_ORIGIN` with the HTTPS manager origin, and route manager/API traffic through that same origin. Do not put MongoDB credentials or session values in a `VITE_` variable.

## Create the first administrator

1. Start MongoDB and the API with `MONGODB_URI` and `MONGODB_DATABASE` configured.
2. Open the manager app. It will show setup while the primary admin record does not exist.
3. Enter the administrator’s email, display name, and a password of at least 12 characters.
4. The API creates the fixed `primary` account and signs it in. MongoDB's unique primary-admin record makes subsequent bootstrap attempts return a conflict.

The password is hashed with Bun’s password API. Session cookies are HttpOnly, SameSite=Lax, and Secure when `NODE_ENV=production`. MongoDB stores only a SHA-256 hash of each random session token and expires sessions after 12 hours.

After setup, the manager automatically shows sign-in instead of first-admin setup. If the admin account must be reset, use an operator-controlled database maintenance procedure rather than exposing an account-reset flow.

## Add another administrator

Deploy the updated API first. From the repository root on a machine with Bun, the workspace dependencies installed, and access to the deployed MongoDB database, run the following in Bash. Use the same `MONGODB_URI` and `MONGODB_DATABASE` as the deployed API.

```bash
IFS= read -rsp 'New administrator password (12–128 characters): ' itc_admin_password
printf '\n'
printf '%s' "$itc_admin_password" | bun --env-file=.env.production apps/api/src/auth/create-admin.ts fsmrecorder@itc.com 'FSM Recorder'
unset itc_admin_password
```

Sign in through the existing manager dashboard with the new email and password. The command refuses duplicate emails. Current administrator sessions continue to work.

The API protects manager recording/report, transcript, and audio playback endpoints. Field capture metadata registration and recording sync endpoints stay available to the PWA without an administrator session. The manager must be served from `MANAGER_ORIGIN`; development uses the Vite `/api` proxy on port 5180.
