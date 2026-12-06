# Miyar security summary

For IT security and compliance review. Version **1.13.1** (git tag `v1.13.1`; 1.0.0 is commit 317134e).

## What to deploy

Use the **secured build** in [`secure/`](secure/). It is the same app as `index.html`, with every library and font included in the folder and a strict security policy added. The public copy on GitHub Pages is for evaluation only. For confidential data, host `secure/` (or the Docker image, which contains it) on your own servers.

| | Standard `index.html` | Secured `secure/` |
|---|---|---|
| Libraries and fonts | from cdnjs.cloudflare.com, cdn.jsdelivr.net (3D library) and Google Fonts | included, served from its own folder |
| Other sites the page may contact | any HTTPS site (for a gateway) | **none**: only the site it is served from |
| Library tampering check | none | SHA-384 integrity on every library |
| File list and hashes | none | `SHA256SUMS`, `build.json` |

## Where the data goes

- **Imported files** (Excel, CSV, JSON, PDF) are read **inside the browser**. Nothing is uploaded, and nothing is sent to Anthropic, Microsoft or any analytics service. *Ask Sahil* answers questions with code that runs in the page; it is not an online AI service.
- **Without a server**, reports and data are kept in the browser's local storage (`miyar-v2`) on that computer. That storage is **not encrypted**, and it stays until **Start over** is used or browser data is cleared. Do not use the browser-only mode on shared computers for sensitive data.
- **What changed snapshots** are kept in the browser's local storage (`miyar-snaps-v1`), with or without a server. They hold only aggregate figures: report totals, monthly values, and figures per breakdown value, which can include names such as employee names with their own figures. They never hold the rows. Up to 30 are kept per report; **Start over** or **Delete all snapshots** removes them.
- **The semantic model** (column roles, links, measures, hierarchies) is worked out in the browser from the data already loaded, and saved with the dataset's formats: in the browser's storage, or on Miyar server with the dataset. Linked lookup columns are looked up when a report loads; the stored rows are not changed.
- **With Miyar server**, reports are stored in your PostgreSQL database and kept by your own backup and retention rules.

## Network: what the secured build is allowed to do

The browser enforces this policy (`secure/csp.txt`):

```
default-src 'none'; script-src 'self' 'sha256-…' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self';
img-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; manifest-src 'self'; base-uri 'none';
form-action 'self'; object-src 'none'
```

- `connect-src 'self'`: the page cannot send data to any other site, even if its code were changed to try.
- Inline code runs only if it matches the exact hash in the policy. There are two inline scripts, each with its own hash: the Arqo engine and the app.
- `'unsafe-eval'` is needed for calculated fields (for example `[Revenue] - [Cost]`). Before a formula is compiled, the app checks it against an allow-list of field names, numbers, operators and a fixed set of functions. Anything else is rejected.
- `'unsafe-inline'` applies to styles only. The chart and PDF-export libraries need it to position elements.
- The policy is set in the page itself. Miyar server also sends it as an HTTP header, adding `frame-ancestors 'self'` (blocks embedding in other sites) and `Referrer-Policy: no-referrer`. If you host `secure/` on another web server, add the same header there, because `frame-ancestors` only works as a header.

Tested by loading the secured build with every request to another site blocked. Excel and PDF import, charts, calculated fields, PDF and Excel export and Ask Sahil all worked. There were no outside requests and no policy violations, and a deliberate request to another site was refused. The Arqo panel was tested the same way, on the open dataset and on an Excel file: no outside requests. In the secured build the panel has no WhatsApp buttons (messages can only be copied); **Open Arqo** is an ordinary link that the person chooses to follow, and the page sends nothing with it. **Open this report in Arqo** copies the report to the clipboard in the secured build (or saves a CSV file, like Excel export) and opens nothing.

**Open this report in Arqo (standard build).** When a person clicks it, Miyar copies the report to the clipboard as a table, so the person can paste it into Arqo, and opens Arqo's web page in a new tab. If that page announces itself (`postMessage`; possible only where the browser keeps the tabs connected), Miyar sends it the report's rows, as a CSV file, only to the window it opened itself, and only once; Arqo accepts a file only from the window that opened it. The data stays on the person's device on both paths: no server receives it. Arqo reads a pasted table only when the person pastes. On a phone, the operating system's share sheet is used and the person chooses the app.

## Presentation narration

**Present** reads the briefing aloud using the browser's speech voices. The secured build only uses voices installed on the device, so no narration text leaves it. In the standard build, Miyar prefers on-device voices. If a device has none for the chosen language, the browser may use an online voice, such as Chrome's Google voices, which sends the narration text (figures and names from the report) to that provider. Turn the voice off in the presentation, or use the secured build, if that is not acceptable. Captions are always shown.

## Live data sources (optional)

- In the secured build, the page cannot reach a gateway directly. Live sources (SAP, Oracle, Databricks, SQL Server, …) work only through **Miyar server**, which calls the **Miyar gateway** inside your network.
- The gateway accepts only **read-only** queries (one `SELECT`, `WITH`, `SHOW` or `DESCRIBE` statement, with a row limit), and only against connections an administrator lists in `connections.json`. Database passwords stay on the gateway and are never sent to the browser. Also give it a database account that can only read.
- The server and gateway share a key (`MIYAR_GATEWAY_KEY`). Keep the gateway on an internal network.

## Miyar server (optional)

- **Sign-in:** your company's OpenID Connect provider (Entra ID, Okta, Google Workspace, Keycloak, …). Miyar stores no passwords.
- **Email sign-in (optional, off by default):** a 6-digit, single-use code by email, valid for 10 minutes and only in the browser that asked for it. Codes are stored as an HMAC, 5 wrong tries cancel a code, and requests are rate-limited per address and per IP. When company sign-in is set up, organisation addresses must use it. Personal addresses are refused unless `PERSONAL_EMAILS=approval`; then each needs an admin's approval, has no access until approved, and starts as a viewer. Email codes are only as strong as the mailbox, so use company sign-in with multi-factor authentication for admins and sensitive data. Details are in `server/README.md`.
- **Accounts** can be turned off by an admin, which ends their sessions at once.
- **Roles:** viewer, editor and admin, taken from your provider's groups.
- **Audit log** of sign-ins and sign-outs, access requests, approvals and account changes, and of every dataset, report and playground create, update and delete.
- Every record carries the organisation id.
- **My playground** items are visible only to their owner. The server checks this on every request, not just in the page.
- **Session cookies** are HttpOnly, SameSite=Lax, and Secure over HTTPS. Requests that change data must carry the `X-Miyar` header, which protects against cross-site request forgery.
- **Configuration** is held in environment variables (`.env.example`). Put `SESSION_SECRET`, `OIDC_CLIENT_SECRET` and the database password in your secret store.

## Third-party components

All are pinned in `tools/package.json`. Licence texts are in `secure/vendor/licenses/`.

| Component | Version | Licence | Used for |
|---|---|---|---|
| Apache ECharts | 5.4.3 | Apache-2.0 | charts |
| SheetJS (xlsx) | 0.18.5 | Apache-2.0 | reading and writing Excel |
| pdf.js | 3.11.174 | Apache-2.0 | reading tables from PDF |
| jsPDF | 2.5.1 | MIT | PDF export |
| html2canvas | 1.4.1 | MIT | PDF export |
| IBM Plex Sans, Sans Arabic, Mono; Space Grotesk | Fontsource 5.x | OFL-1.1 | fonts |
| ECharts GL | 2.0.9 | BSD-3-Clause | 3D globe and 3D map (loaded only when used) |
| Arqo engine (`ArqoEngine`) | 1.0.0 | same owner as Miyar; the Arqo repository has no licence file yet | the Arqo panel: Arqo's report engine, embedded in the page (no outside requests) |
| World map outlines (Natural Earth 1:110m; 1:50m for the Gulf region; simplified) | world-atlas 2.0.2 | data public domain; package ISC | Map visual (embedded in the page) |

Miyar itself is MIT-licensed.

## Checking the files you were given

```bash
cd secure && sha256sum -c SHA256SUMS
```

Every line should end in `OK`. `build.json` records the version, the source commit, the security policy, each library's integrity hash, and the size and SHA-256 of every file. To reproduce the build from source:

```bash
git checkout v1.13.1 && cd tools && npm ci && npm run build:secure
```

## Versions

- Releases are git tags (`v1.0.0`, `v1.1.0`, `v1.2.0`, `v1.3.0`, `v1.3.1`, `v1.3.2`, `v1.4.0`, `v1.4.1`, `v1.5.0`, `v1.5.1`, `v1.6.0`, `v1.6.1`, `v1.6.2`, `v1.7.0`, `v1.8.0`, `v1.9.0`, `v1.9.1`, `v1.10.0`, `v1.11.0`, `v1.12.0`, `v1.13.0`, `v1.13.1`, …).
- The version shows in the **Report** dialog and on the logo tooltip ("Miyar 1.13.1 · secured build").
- Approve a specific tag and its `SHA256SUMS`. A new version needs a new review.
- Report security issues privately to the repository owner, not as public issues.
