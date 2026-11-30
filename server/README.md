# Miyar server

The server turns Miyar from a single-person browser app into a shared tool for an organisation:

- **Sign-in with any OpenID Connect provider**: Microsoft Entra ID (Office 365), Google Workspace, Okta, Keycloak, Auth0, Ping, OneLogin and others.
- **Shared reports and datasets.** Report definitions and dataset details live in PostgreSQL; dataset rows are stored as compressed files on a disk volume or in S3-compatible storage.
- **Roles.** Viewers open, filter and export reports. Editors also build reports and import or connect data. Admins also manage users and see the activity log.
- **Playgrounds.** *My playground* holds saved work only its owner can see; *Shared playground* holds work everyone in the organisation can open. Only the person who saved an item changes it (administrators may also delete shared items).
- **Activity log** of sign-ins, report and dataset changes, role changes and data-source queries.
- **Live data through Miyar Gateway**, called by the server so nobody's browser holds the gateway key.

It is built for **one organisation per installation**. Every table already carries an `org_id`, so the same database can later host several organisations without migrating data.

```
browser ──HTTPS──▶ Miyar server ──▶ PostgreSQL           (users, reports, dataset details, activity)
                        │      └──▶ /data volume or S3     (dataset rows, gzip)
                        └──────────▶ Miyar Gateway ──▶ SAP / Oracle / Databricks / …
```

## Quick start with Docker

```bash
cp .env.example .env                      # fill in secrets and the sign-in settings below
cp gateway/connections.example.json gateway/connections.json   # optional: live data sources
docker compose up -d --build
```

Open `PUBLIC_URL` (default http://localhost:8080) and sign in.

To try it without an identity provider, set `AUTH_MODE=dev` in `.env`. Everyone who opens it is then signed in as an administrator, so use this only on your own machine.

## Sign-in setup

Register Miyar as a web application in your identity provider with:

- **Redirect URI:** `<PUBLIC_URL>/auth/callback`, e.g. `https://bi.example.com/auth/callback`
- **Sign-out redirect URI (optional):** `<PUBLIC_URL>/`
- **Scopes:** `openid email profile`

Then set `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` in `.env`.

| Provider | `OIDC_ISSUER` | Notes |
|---|---|---|
| Microsoft Entra ID | `https://login.microsoftonline.com/<tenant-id>/v2.0` | App registrations → New registration → Web redirect URI. Create a client secret. For groups, add the *groups* claim under Token configuration (the claim contains group object IDs). |
| Google Workspace | `https://accounts.google.com` | Google Cloud console → Credentials → OAuth client ID (Web application). Restrict with `ALLOWED_EMAIL_DOMAINS=yourcompany.com`. |
| Okta | `https://<org>.okta.com` or `https://<org>.okta.com/oauth2/default` | Create an OIDC Web App integration. For groups, add a `groups` claim to the authorization server. |
| Keycloak | `https://<host>/realms/<realm>` | Create a confidential OpenID Connect client. Add a *Group Membership* mapper named `groups` for group-based roles. |
| Auth0 | `https://<tenant>.auth0.com/` | Regular Web Application. |

## Roles

Pick one way to manage roles:

1. **In Miyar (default).** The first person to sign in becomes an admin, unless you list admins in `ADMIN_EMAILS`. Everyone else starts as `DEFAULT_ROLE` (viewer) and an admin changes roles under **Account → Users and roles**.
2. **From your identity provider's groups.** Set `ADMIN_GROUPS` and/or `EDITOR_GROUPS` (group names or IDs as they appear in the `OIDC_ROLE_CLAIM` claim, default `groups`). Roles are then refreshed at every sign-in. Emails in `ADMIN_EMAILS` are always admins.

`ALLOWED_EMAIL_DOMAINS` limits who may sign in at all.

## Email sign-in (work and personal addresses)

People can also sign in, and create their account, with their email address. Miyar emails a 6-digit code instead of using a password, so there are no passwords to store, leak or reset.

| Setting | Who can sign in |
|---|---|
| `AUTH_MODE=oidc` (default) | Everyone uses company sign-in. |
| `AUTH_MODE=oidc` + `EMAIL_SIGNIN=on` + `PERSONAL_EMAILS=approval` | Staff use company sign-in. Guests and contractors create an account with a personal address, and an admin approves it. |
| `AUTH_MODE=email` + `ALLOWED_EMAIL_DOMAINS=yourcompany.com` | No identity provider. Staff sign up with their work address and join straight away (or after approval with `ORG_EMAIL_APPROVAL=true`). Add `PERSONAL_EMAILS=approval` to accept personal addresses too. |

How it is protected:

- **Organisation addresses** are the `ALLOWED_EMAIL_DOMAINS`. When company sign-in is set up, those addresses must use it, so your identity provider's password and multi-factor rules apply, and people who leave lose access when their company account is closed.
- **Personal addresses** (gmail.com, outlook.com, …) are refused unless `PERSONAL_EMAILS=approval`. Then they wait for an admin. Until they are approved they have no session and cannot see anything. Once approved they start as **viewers**, and are never promoted automatically by `DEFAULT_ROLE` or groups. A request emails the `ADMIN_EMAILS`, and admins also see it on sign-in and under **Users and roles**.
- **Codes** are random (`crypto.randomInt`), 6 digits, single use, valid for 10 minutes, and only in the browser that asked for them (a sealed, HttpOnly cookie). They are stored only as an HMAC keyed with `SESSION_SECRET`. Asking for a new code cancels the old one, and 5 wrong tries cancel it.
- **Rate limits:** one code a minute and 5 per 15 minutes for an address, and 20 per 15 minutes from one IP address.
- Replies never say whether an account exists. A turned-off account gets the same reply as everyone else, but no email.
- **Admins** can approve, reject, turn off and turn back on accounts. Turning an account off signs it out everywhere at once. Requests, approvals, rejections and changes are in the activity log.
- Email accounts are separate from company sign-in accounts, even with the same address, so an email code can never take over an account that belongs to company sign-in.

Email sign-in needs an SMTP server (`SMTP_HOST`, `SMTP_FROM`; use port 587 with STARTTLS, or 465 with `SMTP_SECURE=true`). With `AUTH_MODE=dev` and no `SMTP_HOST`, codes are printed in the server log for trials. Email codes are only as safe as the mailbox they are sent to. For admins and for sensitive data, prefer company sign-in with multi-factor authentication. With `AUTH_MODE=email`, list your admins in `ADMIN_EMAILS`; otherwise the first organisation address to sign in becomes an admin.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_URL` | `http://localhost:8080` | The address people use. With `https://` cookies are marked Secure. A path such as `https://intranet.example.com/miyar` works too. |
| `DATABASE_URL` | (required) | PostgreSQL connection string. `DATABASE_SSL=true` turns on TLS. |
| `SESSION_SECRET` | (required) | At least 32 random characters. |
| `SESSION_HOURS` | `12` | How long a sign-in lasts. |
| `ORG_NAME` | `My organisation` | Shown on the sign-in page. |
| `AUTH_MODE` | `oidc` | `email` for email codes only (no identity provider); `dev` for a local trial without sign-in. |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | | Your identity provider. Leave the secret empty for public clients (PKCE is always used). |
| `OIDC_SCOPES` | `openid email profile` | Add `groups` if your provider needs it for the groups claim. |
| `OIDC_PROVIDER_NAME` | `your company account` | Button text: "Sign in with …". |
| `OIDC_LOGOUT` | `true` | Also sign out at the identity provider. |
| `ADMIN_EMAILS`, `ADMIN_GROUPS`, `EDITOR_GROUPS`, `DEFAULT_ROLE`, `FIRST_USER_ADMIN` | | See Roles. |
| `ALLOWED_EMAIL_DOMAINS` | | Comma-separated. Also your organisation's addresses for email sign-in. |
| `EMAIL_SIGNIN` | `off` | `on` adds email codes next to company sign-in. |
| `PERSONAL_EMAILS` | `off` | `approval`: personal addresses may ask for access; an admin approves each one. |
| `ORG_EMAIL_APPROVAL` | `false` | `true`: organisation addresses also need approval (with `AUTH_MODE=email`). |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`, `SMTP_REQUIRE_TLS` | `587`, `false`, `true` | Mail server for the codes. STARTTLS is required unless `SMTP_REQUIRE_TLS=false`. |
| `STORAGE_DRIVER` | `local` | `local` (files under `DATA_DIR`, default `/data`) or `s3`. |
| `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE`, `S3_SSE`, `S3_PREFIX` | | For AWS S3, MinIO, Cloudflare R2, Wasabi, Google Cloud Storage (interoperability keys) and similar. Leave the keys empty to use the cloud's own identity (e.g. an AWS IAM role). |
| `GATEWAY_URL`, `GATEWAY_KEY` | | Miyar Gateway for live data sources. |
| `MAX_UPLOAD` | `200mb` | Largest dataset upload. |

## Running in production

- Put the server behind HTTPS: your cloud's load balancer, a reverse proxy such as nginx, Caddy or Traefik, or your company's application gateway.
- Back up PostgreSQL (for example `pg_dump`, or your cloud's managed backups) **and** the `/data` volume or S3 bucket. Dataset rows live in storage, everything else in the database.
- Use a managed PostgreSQL in the cloud if you prefer: Amazon RDS, Azure Database for PostgreSQL, Google Cloud SQL.
- The server is stateless apart from the database and storage, so you can run several copies behind a load balancer.

## Security notes

- Sessions are random tokens stored hashed in the database, in `HttpOnly`, `SameSite=Lax` cookies (`Secure` over HTTPS).
- Sign-in uses the authorization code flow with PKCE, `state` and `nonce`.
- Requests that change data must carry a header that other websites cannot send, and must come from `PUBLIC_URL`.
- Every query is scoped to the organisation and checked against the user's role on the server; hiding buttons in the app is only for convenience.
- Calculated-field formulas are checked before they are compiled, so a formula in a shared report cannot run other code in a colleague's browser.
- When two people edit the same report, the second save is refused and that person chooses which version to keep.

## API

All endpoints are under `<PUBLIC_URL>/api` and use the session cookie. Requests that change data need the header `X-Miyar: 1`.

| Method | Path | Role |
|---|---|---|
| GET | `/config`, `/me` | anyone |
| GET | `/datasets`, `/datasets/:id/rows`, `/reports`, `/reports/:id` | viewer |
| POST | `/datasets` | editor |
| PUT | `/datasets/:id/rows`, `/reports/:id` (create or update; send the `version` you started from) | editor |
| PATCH | `/datasets/:id` | editor |
| DELETE | `/datasets/:id`, `/reports/:id` | editor |
| GET/POST | `/gateway/connections`, `/gateway/tables`, `/gateway/query` | editor |
| GET | `/playground?folder=mine\|shared`, `/playground/:id` | viewer (own items, or shared) |
| PUT, DELETE | `/playground/:id` | the item's owner (admins may delete shared items) |
| GET | `/users`, `/audit` | admin |
| PATCH | `/users/:id` | admin |

## Growing to several organisations later

The data model is ready: `orgs` is a table and every row has `org_id`. To serve several organisations from one installation you would add a way to tell organisations apart at sign-in (by email domain, by sub-domain such as `acme.miyar.app`, or by identity-provider tenant), store one OIDC configuration per organisation, and add an admin view for creating organisations. No existing data needs to move.
