#!/usr/bin/env node
/*
 * Miyar server
 *  - Serves the Miyar web app.
 *  - Signs people in with any OpenID Connect provider (Microsoft Entra ID, Google, Okta, Keycloak, Auth0, ...).
 *  - Stores shared reports and datasets: metadata in PostgreSQL, dataset rows as gzip files on disk or in S3.
 *  - Enforces roles (admin, editor, viewer) and keeps an audit log.
 *  - Forwards data-source queries to Miyar Gateway, so users never see the gateway's access key.
 *
 * Built for one organisation per installation, with org_id on every row so it can host several later.
 */
'use strict';
const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const zlib = require('node:zlib');
const {promisify} = require('node:util');
const {Pool} = require('pg');

const gzip = promisify(zlib.gzip);
const list = k => String(process.env[k] || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const env = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]);

const PUBLIC_URL = env('PUBLIC_URL', 'http://localhost:8080').replace(/\/+$/, '');
const BASE = new URL(PUBLIC_URL + '/').pathname.replace(/\/$/, '');
const CFG = {
  port: Number(env('PORT', 8080)),
  authMode: env('AUTH_MODE', 'oidc'),
  sessionSecret: env('SESSION_SECRET', ''),
  sessionHours: Number(env('SESSION_HOURS', 12)),
  secureCookies: PUBLIC_URL.startsWith('https://'),
  oidc: {
    issuer: env('OIDC_ISSUER', ''), clientId: env('OIDC_CLIENT_ID', ''), clientSecret: env('OIDC_CLIENT_SECRET', ''),
    scopes: env('OIDC_SCOPES', 'openid email profile'), roleClaim: env('OIDC_ROLE_CLAIM', 'groups'),
    logout: env('OIDC_LOGOUT', 'true') !== 'false', providerName: env('OIDC_PROVIDER_NAME', 'your company account'),
  },
  adminEmails: list('ADMIN_EMAILS'), adminGroups: list('ADMIN_GROUPS'), editorGroups: list('EDITOR_GROUPS'),
  defaultRole: env('DEFAULT_ROLE', 'viewer'), allowedDomains: list('ALLOWED_EMAIL_DOMAINS'),
  firstUserAdmin: env('FIRST_USER_ADMIN', 'true') !== 'false',
  // Email sign-in with one-time codes (no passwords). On with AUTH_MODE=email, or alongside company sign-in with EMAIL_SIGNIN=on.
  emailSignIn: env('AUTH_MODE', 'oidc') === 'email' || env('EMAIL_SIGNIN', 'off') === 'on',
  personalEmails: env('PERSONAL_EMAILS', 'off'),           // off | approval: addresses outside ALLOWED_EMAIL_DOMAINS
  orgEmailApproval: env('ORG_EMAIL_APPROVAL', 'false') === 'true',
  smtp: {host: env('SMTP_HOST', ''), port: Number(env('SMTP_PORT', 587)), secure: env('SMTP_SECURE', 'false') === 'true',
    user: env('SMTP_USER', ''), pass: env('SMTP_PASSWORD', ''), from: env('SMTP_FROM', ''), requireTLS: env('SMTP_REQUIRE_TLS', 'true') !== 'false'},
  orgName: env('ORG_NAME', 'My organisation'), orgSlug: env('ORG_SLUG', 'default'),
  storage: env('STORAGE_DRIVER', 'local'), dataDir: path.resolve(env('DATA_DIR', '/data')),
  s3: {bucket: env('S3_BUCKET', ''), region: env('S3_REGION', 'us-east-1'), endpoint: env('S3_ENDPOINT', ''),
    accessKeyId: env('S3_ACCESS_KEY_ID', ''), secretAccessKey: env('S3_SECRET_ACCESS_KEY', ''),
    forcePathStyle: env('S3_FORCE_PATH_STYLE', 'false') === 'true', sse: env('S3_SSE', ''), prefix: env('S3_PREFIX', '')},
  gatewayUrl: env('GATEWAY_URL', '').replace(/\/+$/, ''), gatewayKey: env('GATEWAY_KEY', ''),
  appFile: env('APP_FILE', path.join(__dirname, 'public', 'index.html')),
  maxUpload: env('MAX_UPLOAD', '200mb'),
};

function fail(msg){ console.error(`\n[config] ${msg}\n`); process.exit(1); }
if (!process.env.DATABASE_URL) fail('Set DATABASE_URL, e.g. postgres://miyar:secret@db:5432/miyar');
if (CFG.sessionSecret.length < 32) fail('Set SESSION_SECRET to at least 32 random characters (for example: openssl rand -hex 32).');
if (!['oidc', 'email', 'dev'].includes(CFG.authMode)) fail('AUTH_MODE must be "oidc", "email" or "dev".');
if (!['off', 'approval'].includes(CFG.personalEmails)) fail('PERSONAL_EMAILS must be "off" or "approval".');
if (CFG.emailSignIn){
  if (!CFG.allowedDomains.length && CFG.personalEmails === 'off') fail('Email sign-in needs ALLOWED_EMAIL_DOMAINS (your organisation\'s email domains), or PERSONAL_EMAILS=approval.');
  if (CFG.authMode !== 'dev' && (!CFG.smtp.host || !CFG.smtp.from)) fail('Email sign-in needs SMTP_HOST and SMTP_FROM to send the codes.');
  if (CFG.authMode === 'email' && !CFG.adminEmails.length) console.warn('\n*** AUTH_MODE=email without ADMIN_EMAILS: the first organisation address to sign in becomes an administrator. Set ADMIN_EMAILS to choose who. ***\n');
}
if (CFG.authMode === 'oidc' && (!CFG.oidc.issuer || !CFG.oidc.clientId)) fail('Set OIDC_ISSUER and OIDC_CLIENT_ID (and OIDC_CLIENT_SECRET for confidential clients).');
if (!['admin', 'editor', 'viewer'].includes(CFG.defaultRole)) fail('DEFAULT_ROLE must be admin, editor or viewer.');
if (CFG.authMode === 'dev') console.warn('\n*** AUTH_MODE=dev: anyone who can reach this server is signed in as an administrator. Use only for local trials. ***\n');

class HttpError extends Error { constructor(status, message, extra){ super(message); this.status = status; this.extra = extra; } }
const ROLE_RANK = {viewer: 1, editor: 2, admin: 3};

/* ============================== database ============================== */
const pool = new Pool({connectionString: process.env.DATABASE_URL, max: Number(env('DB_POOL_SIZE', 10)),
  ssl: env('DATABASE_SSL', '') === 'true' ? {rejectUnauthorized: env('DATABASE_SSL_REJECT_UNAUTHORIZED', 'true') !== 'false'} : undefined});
const db = (text, params) => pool.query(text, params);
let ORG;

async function migrate(){
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(727274)');
    await c.query('CREATE TABLE IF NOT EXISTS schema_version (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const {rows} = await c.query('SELECT max(version) AS v FROM schema_version');
    if (!rows[0].v){
      await c.query('BEGIN');
      await c.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
      await c.query('INSERT INTO schema_version (version) VALUES (1)');
      await c.query('COMMIT');
      console.log('[db] schema created (version 1)');
    }
    if ((rows[0].v || 1) < 2){
      await c.query('BEGIN');
      await c.query(fs.readFileSync(path.join(__dirname, 'schema-2.sql'), 'utf8'));
      await c.query('INSERT INTO schema_version (version) VALUES (2)');
      await c.query('COMMIT');
      console.log('[db] schema upgraded to version 2 (playgrounds)');
    }
    if ((rows[0].v || 1) < 3){
      await c.query('BEGIN');
      await c.query(fs.readFileSync(path.join(__dirname, 'schema-3.sql'), 'utf8'));
      await c.query('INSERT INTO schema_version (version) VALUES (3)');
      await c.query('COMMIT');
      console.log('[db] schema upgraded to version 3 (email sign-in, account approval)');
    }
    const org = await c.query('SELECT * FROM orgs WHERE slug = $1', [CFG.orgSlug]);
    if (org.rows.length){
      ORG = org.rows[0];
      if (ORG.name !== CFG.orgName){ await c.query('UPDATE orgs SET name = $1 WHERE id = $2', [CFG.orgName, ORG.id]); ORG.name = CFG.orgName; }
    } else {
      ORG = (await c.query('INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3) RETURNING *', [crypto.randomUUID(), CFG.orgSlug, CFG.orgName])).rows[0];
      console.log(`[db] created organisation "${ORG.name}"`);
    }
  } catch (e){ await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { await c.query('SELECT pg_advisory_unlock(727274)').catch(() => {}); c.release(); }
}

async function audit(req, action, target = {}, detail = null){
  const u = req.user || {};
  try {
    // Repeated saves of the same thing by the same person within 10 minutes are folded into one entry.
    if (/\.update$/.test(action)){
      const r = await db(`UPDATE audit_log SET at = now(), count = count + 1 WHERE id = (
          SELECT id FROM audit_log WHERE org_id = $1 AND user_id = $2 AND action = $3 AND target_id = $4 AND at > now() - interval '10 minutes'
          ORDER BY id DESC LIMIT 1) RETURNING id`, [req.org?.id || ORG.id, u.id || null, action, target.id || null]);
      if (r.rowCount) return;
    }
    await db(`INSERT INTO audit_log (org_id, user_id, user_email, action, target_type, target_id, target_name, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [req.org?.id || ORG.id, u.id || null, u.email || null, action, target.type || null, target.id || null, target.name || null, detail]);
  } catch (e){ console.error('[audit]', e.message); }
}

/* ============================== storage ============================== */
function makeStorage(){
  if (CFG.storage === 's3'){
    if (!CFG.s3.bucket) fail('Set S3_BUCKET when STORAGE_DRIVER=s3.');
    let s3mod;
    try { s3mod = require('@aws-sdk/client-s3'); } catch { fail('STORAGE_DRIVER=s3 needs the @aws-sdk/client-s3 package (npm install @aws-sdk/client-s3).'); }
    const {S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand} = s3mod;
    const client = new S3Client({region: CFG.s3.region, endpoint: CFG.s3.endpoint || undefined, forcePathStyle: CFG.s3.forcePathStyle,
      credentials: CFG.s3.accessKeyId ? {accessKeyId: CFG.s3.accessKeyId, secretAccessKey: CFG.s3.secretAccessKey} : undefined});
    const K = key => CFG.s3.prefix + key;
    return {
      name: `S3 bucket ${CFG.s3.bucket}`,
      put: (key, buf) => client.send(new PutObjectCommand({Bucket: CFG.s3.bucket, Key: K(key), Body: buf, ContentType: 'application/json', ContentEncoding: 'gzip', ServerSideEncryption: CFG.s3.sse || undefined})),
      get: async key => (await client.send(new GetObjectCommand({Bucket: CFG.s3.bucket, Key: K(key)}))).Body,
      del: key => client.send(new DeleteObjectCommand({Bucket: CFG.s3.bucket, Key: K(key)})).catch(() => {}),
    };
  }
  const file = key => {
    const p = path.resolve(CFG.dataDir, key);
    if (!p.startsWith(CFG.dataDir + path.sep)) throw new Error('Bad storage key.');
    return p;
  };
  return {
    name: `folder ${CFG.dataDir}`,
    async put(key, buf){ const p = file(key); await fsp.mkdir(path.dirname(p), {recursive: true}); await fsp.writeFile(p + '.tmp', buf); await fsp.rename(p + '.tmp', p); },
    async get(key){ return fs.createReadStream(file(key)); },
    del: key => fsp.unlink(file(key)).catch(() => {}),
  };
}
const storage = makeStorage();

/* ============================== sessions & sign-in ============================== */
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const sign = s => crypto.createHmac('sha256', CFG.sessionSecret).update(s).digest('base64url');
function cookies(req){ return Object.fromEntries(String(req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))])); }
function setCookie(res, name, value, maxAgeSec){
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${BASE || '/'}`, 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (CFG.secureCookies) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}
function sealed(obj){ const v = Buffer.from(JSON.stringify(obj)).toString('base64url'); return v + '.' + sign(v); }
function unseal(s){
  const [v, mac] = String(s || '').split('.');
  if (!v || !mac) return null;
  const a = Buffer.from(sign(v)), b = Buffer.from(mac);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { return JSON.parse(Buffer.from(v, 'base64url').toString()); } catch { return null; }
}

let oidcClient = null;
async function oidc(){
  if (oidcClient) return oidcClient;
  const {Issuer} = require('openid-client');
  const issuer = await Issuer.discover(CFG.oidc.issuer);
  oidcClient = new issuer.Client({client_id: CFG.oidc.clientId, client_secret: CFG.oidc.clientSecret || undefined,
    redirect_uris: [PUBLIC_URL + '/auth/callback'], response_types: ['code'],
    token_endpoint_auth_method: CFG.oidc.clientSecret ? 'client_secret_basic' : 'none'});
  return oidcClient;
}

function claimList(claims, name){
  const v = name.split('.').reduce((o, k) => (o == null ? o : o[k]), claims);
  return (Array.isArray(v) ? v : v == null ? [] : String(v).split(/[ ,]+/)).map(x => String(x).toLowerCase());
}
async function resolveRole(existing, email, claims){
  if (CFG.authMode === 'dev') return 'admin';
  const e = String(email || '').toLowerCase();
  if (e && CFG.adminEmails.includes(e)) return 'admin';
  if (claims.__personal) return existing ? existing.role : 'viewer';   // personal email accounts: never promoted automatically
  if (CFG.adminGroups.length || CFG.editorGroups.length){   // groups from the identity provider decide
    const g = claimList(claims, CFG.oidc.roleClaim);
    if (g.some(x => CFG.adminGroups.includes(x))) return 'admin';
    if (g.some(x => CFG.editorGroups.includes(x))) return 'editor';
    return existing?.role === 'admin' && !CFG.adminGroups.length ? 'admin' : CFG.defaultRole;
  }
  if (existing) return existing.role;                       // roles managed in Miyar
  if (CFG.firstUserAdmin && !CFG.adminEmails.length){
    const {rows} = await db("SELECT 1 FROM users WHERE org_id = $1 AND role = 'admin' LIMIT 1", [ORG.id]);
    if (!rows.length) return 'admin';
  }
  return CFG.defaultRole;
}
async function signIn(req, res, {issuer, subject, email, name, claims, idToken, accountType = 'organisation'}){
  if (CFG.allowedDomains.length && issuer !== 'email'){   // email accounts are checked when the code is asked for
    const domain = String(email || '').toLowerCase().split('@')[1];
    if (!domain || !CFG.allowedDomains.includes(domain)) throw new HttpError(403, 'Your account is not allowed to use this Miyar installation.');
  }
  const existing = (await db('SELECT * FROM users WHERE org_id = $1 AND issuer = $2 AND subject = $3', [ORG.id, issuer, subject])).rows[0];
  if (existing && existing.status !== 'active')
    throw new HttpError(403, existing.status === 'pending' ? 'Your account is waiting for an administrator to approve it.' : 'This account has been turned off. Ask an administrator.');
  const role = await resolveRole(existing, email, {...(claims || {}), __personal: accountType === 'personal'});
  const user = existing
    ? (await db('UPDATE users SET email = $1, name = $2, role = $3, last_login_at = now() WHERE id = $4 RETURNING *', [email, name, role, existing.id])).rows[0]
    : (await db('INSERT INTO users (id, org_id, issuer, subject, email, name, role, account_type, last_login_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now()) RETURNING *',
        [crypto.randomUUID(), ORG.id, issuer, subject, email, name, role, accountType])).rows[0];
  const sid = crypto.randomBytes(32).toString('base64url');
  await db(`INSERT INTO sessions (id_hash, user_id, org_id, id_token, expires_at) VALUES ($1,$2,$3,$4, now() + ($5 || ' hours')::interval)`,
    [sha(sid), user.id, ORG.id, idToken || null, String(CFG.sessionHours)]);
  setCookie(res, 'miyar_sid', sid, CFG.sessionHours * 3600);
  req.user = user; req.org = ORG;
  await audit(req, 'user.sign_in', {type: 'user', id: user.id, name: user.email}, existing ? null : {first_sign_in: true, role});
  return user;
}

async function authenticate(req, _res, next){
  try {
    const sid = cookies(req).miyar_sid;
    if (sid){
      const {rows} = await db(`SELECT u.*, s.expires_at, s.id_token FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id_hash = $1 AND s.expires_at > now() AND u.status = 'active'`, [sha(sid)]);
      if (rows[0]){ req.user = rows[0]; req.org = ORG; req.sidHash = sha(sid); }
    }
    next();
  } catch (e){ next(e); }
}
const need = role => (req, _res, next) => {
  if (!req.user) return next(new HttpError(401, 'Sign in to continue.'));
  if (ROLE_RANK[req.user.role] < ROLE_RANK[role]) return next(new HttpError(403, `This needs the ${role} role. Ask an administrator for access.`));
  next();
};
// Requests that change data must come from the app itself: a custom header that other sites cannot send without CORS.
function csrf(req, _res, next){
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  if (req.headers['x-miyar'] !== '1') return next(new HttpError(403, 'Missing request header.'));
  const origin = req.headers.origin;
  if (origin && origin !== new URL(PUBLIC_URL).origin) return next(new HttpError(403, 'Request from another site.'));
  next();
}

/* ============================== app ============================== */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', env('TRUST_PROXY', 'loopback, linklocal, uniquelocal'));
const router = express.Router();
app.use(BASE || '/', router);

router.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  if (CFG.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  next();
});
router.use(authenticate);

/* --- the web app ---
   The secured build (secure/ in the repository) brings its own libraries and fonts in vendor/ and fonts/ next to
   index.html; they are served from here, so the browser never needs another site. */
const appDir = path.dirname(CFG.appFile);
for (const dir of ['vendor', 'fonts']) router.use('/' + dir, express.static(path.join(appDir, dir), {fallthrough: false, index: false, maxAge: '7d', immutable: true}));
let appHtml = null, appCsp = null;
function loadApp(){
  const html = fs.readFileSync(CFG.appFile, 'utf8');
  // the marker is a real <meta> tag outside any script (the app's own code mentions it in a comment)
  const secure = /<meta name="miyar-build" content="secure">/.test(html.replace(/<script\b[\s\S]*?<\/script>/g, ''));
  // inline code is allowed only by its exact hash; 'unsafe-eval' is for calculated-field formulas, validated by the app first
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => `'sha256-${crypto.createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
  appCsp = (secure ? ["default-src 'none'", `script-src 'self' ${hashes.join(' ')} 'unsafe-eval'`, "style-src 'self' 'unsafe-inline'", "font-src 'self'",
      "img-src 'self' data: blob:", "connect-src 'self'", "worker-src 'self' blob:", "manifest-src 'self'", "object-src 'none'"]
    : ["default-src 'self'", "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com", "img-src 'self' data: blob:", "connect-src 'self' https:", "worker-src 'self' blob:"])
    .concat(["frame-ancestors 'self'", "base-uri 'none'", "form-action 'self'"]).join('; ');
  appHtml = html;
}
function serveApp(_req, res){
  try { if (!appHtml) loadApp(); } catch { return res.status(500).send('The Miyar app file is missing. Set APP_FILE.'); }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Security-Policy', appCsp);
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.send(appHtml);
}
router.get(['/', '/index.html'], serveApp);
router.get('/healthz', async (_req, res) => { try { await db('SELECT 1'); res.json({ok: true}); } catch { res.status(503).json({ok: false}); } });

/* --- sign-in --- */
router.get('/auth/login', async (req, res, next) => {
  try {
    const nextUrl = String(req.query.next || '').startsWith('/') && !String(req.query.next).startsWith('//') ? String(req.query.next) : (BASE || '/');
    if (CFG.authMode === 'dev'){
      await signIn(req, res, {issuer: 'dev', subject: 'local-admin', email: 'admin@localhost', name: 'Local administrator'});
      return res.redirect(nextUrl);
    }
    if (CFG.authMode === 'email') return res.redirect(nextUrl);   // no company sign-in: the app shows the email sign-in page
    const {generators} = require('openid-client');
    const client = await oidc();
    const verifier = generators.codeVerifier(), state = generators.state(), nonce = generators.nonce();
    setCookie(res, 'miyar_auth', sealed({verifier, state, nonce, next: nextUrl, exp: Date.now() + 10 * 60e3}), 600);
    res.redirect(client.authorizationUrl({scope: CFG.oidc.scopes, code_challenge: generators.codeChallenge(verifier), code_challenge_method: 'S256', state, nonce}));
  } catch (e){ next(e); }
});
router.get('/auth/callback', async (req, res, next) => {
  try {
    const flow = unseal(cookies(req).miyar_auth);
    setCookie(res, 'miyar_auth', '', 0);
    if (!flow || flow.exp < Date.now()) throw new HttpError(400, 'The sign-in took too long or was started in another browser. Please try again.');
    const client = await oidc();
    const params = client.callbackParams(req);
    if (params.error) throw new HttpError(401, `Sign-in was not completed: ${params.error_description || params.error}`);
    const tokens = await client.callback(PUBLIC_URL + '/auth/callback', params, {code_verifier: flow.verifier, state: flow.state, nonce: flow.nonce});
    let claims = tokens.claims();
    if ((!claims.email || !claims.name) && tokens.access_token){
      try { claims = {...(await client.userinfo(tokens.access_token)), ...claims}; } catch {}
    }
    const email = claims.email || claims.preferred_username || claims.upn || null;
    const name = claims.name || [claims.given_name, claims.family_name].filter(Boolean).join(' ') || email || 'User';
    await signIn(req, res, {issuer: claims.iss, subject: claims.sub, email, name, claims, idToken: tokens.id_token});
    res.redirect(flow.next || BASE || '/');
  } catch (e){
    if (e.status) return next(e);
    console.error('[auth] callback failed:', e.message);
    next(new HttpError(401, 'Sign-in failed. Please try again, or ask your administrator to check the OpenID Connect settings.'));
  }
});

/* --- email sign-in: one-time codes, no passwords ---
   - A 6-digit code from crypto.randomInt, stored only as an HMAC (keyed with SESSION_SECRET), valid 10 minutes, single use,
     cancelled after 5 wrong tries and replaced when a new one is asked for.
   - The code works only in the browser that asked for it (a sealed, HttpOnly cookie carries the request id).
   - At most one code a minute and 5 per 15 minutes for an address, and 20 per 15 minutes from one IP address.
   - Organisation addresses are the ALLOWED_EMAIL_DOMAINS. With company sign-in (AUTH_MODE=oidc) they must use it, so leavers are
     shut out by the identity provider. Personal addresses are refused, or (PERSONAL_EMAILS=approval) wait for an administrator
     and start as viewers. Replies do not say whether an account exists. */
const tiny = express.json({limit: '4kb'});
const EMAIL_RE = /^[^\s@<>()",;:\\[\]]{1,64}@(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;
const emailKind = email => CFG.allowedDomains.includes(email.split('@')[1]) ? 'organisation' : 'personal';
const codeHash = (id, code) => crypto.createHmac('sha256', CFG.sessionSecret).update(`email-code:${id}:${code}`).digest('hex');
const safeNext = n => (String(n || '').startsWith('/') && !String(n).startsWith('//') ? String(n) : (BASE || '/'));
let mailer = null;
async function sendMail(to, subject, text){
  if (!CFG.smtp.host){ console.log(`[email] trial mode, no SMTP_HOST. To ${to}: ${subject}\n${text}`); return; }
  if (!mailer){
    let nm; try { nm = require('nodemailer'); } catch { throw new HttpError(500, 'Email sign-in needs the nodemailer package (npm install nodemailer).'); }
    mailer = nm.createTransport({host: CFG.smtp.host, port: CFG.smtp.port, secure: CFG.smtp.secure, requireTLS: !CFG.smtp.secure && CFG.smtp.requireTLS,
      auth: CFG.smtp.user ? {user: CFG.smtp.user, pass: CFG.smtp.pass} : undefined});
  }
  await mailer.sendMail({from: CFG.smtp.from, to, subject, text});
}
router.post('/auth/email/start', csrf, tiny, async (req, res, next) => {
  try {
    if (!CFG.emailSignIn) throw new HttpError(404, 'Email sign-in is not turned on for this server.');
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (email.length > 254 || !EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email address.');
    const name = String(req.body?.name || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 120);
    const kind = emailKind(email), wanted = req.body?.kind;
    if (wanted === 'org' && kind === 'personal') throw new HttpError(400, `That is not a ${ORG.name} address. Choose Personal email to request access.`);
    if (wanted === 'personal' && kind === 'organisation') throw new HttpError(400, `That is a ${ORG.name} work address. Choose Work email.`);
    if (kind === 'organisation' && CFG.authMode === 'oidc') throw new HttpError(400, `${ORG.name} addresses sign in with ${CFG.oidc.providerName}. Use that button instead.`);
    if (kind === 'personal' && CFG.personalEmails === 'off')
      throw new HttpError(403, CFG.allowedDomains.length ? `This Miyar only accepts ${CFG.allowedDomains.map(d => '@' + d).join(', ')} addresses.` : 'This Miyar does not accept personal email addresses.');
    const ip = req.ip || '';
    const {rows: [r]} = await db(`SELECT count(*) FILTER (WHERE email = $2)::int AS e, count(*) FILTER (WHERE ip = $3)::int AS i, max(created_at) FILTER (WHERE email = $2) AS last
      FROM email_codes WHERE org_id = $1 AND created_at > now() - interval '15 minutes' AND (email = $2 OR ip = $3)`, [ORG.id, email, ip]);
    if (r.last && Date.now() - new Date(r.last).getTime() < 55e3) throw new HttpError(429, 'A code was sent less than a minute ago. Check your inbox and spam folder, or wait a moment.');
    if (r.e >= 5 || r.i >= 20) throw new HttpError(429, 'Too many codes were asked for. Try again in 15 minutes.');
    const known = (await db("SELECT status FROM users WHERE org_id = $1 AND issuer = 'email' AND subject = $2", [ORG.id, email])).rows[0];
    const id = crypto.randomUUID(), code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
    await db('UPDATE email_codes SET used_at = now() WHERE org_id = $1 AND email = $2 AND used_at IS NULL', [ORG.id, email]);
    await db(`INSERT INTO email_codes (id, org_id, email, code_hash, ip, expires_at) VALUES ($1,$2,$3,$4,$5, now() + interval '10 minutes')`, [id, ORG.id, email, codeHash(id, code), ip]);
    setCookie(res, 'miyar_email', sealed({id, email, name, next: safeNext(req.body?.next), exp: Date.now() + 10 * 60e3}), 600);
    if (known?.status !== 'disabled'){   // a turned-off account gets the same reply, but no email
      try {
        await sendMail(email, `Your Miyar sign-in code for ${ORG.name}`, `Your Miyar sign-in code is: ${code}\n\nIt works once, for 10 minutes, in the browser where you asked for it.\n\nIf you did not ask for it, you can ignore this email. Nobody can sign in without the code.\n\n${PUBLIC_URL}/\n`);
      } catch (e){
        await db('DELETE FROM email_codes WHERE id = $1', [id]);
        console.error('[email] could not send:', e.message);
        throw new HttpError(502, 'The email could not be sent. Try again later, or ask your administrator to check the SMTP settings.');
      }
    }
    res.json({ok: true});
  } catch (e){ next(e); }
});
router.post('/auth/email/verify', csrf, tiny, async (req, res, next) => {
  try {
    if (!CFG.emailSignIn) throw new HttpError(404, 'Email sign-in is not turned on for this server.');
    const flow = unseal(cookies(req).miyar_email);
    if (!flow || flow.exp < Date.now()) throw new HttpError(400, 'This code has expired, or was asked for in another browser. Ask for a new one.', {restart: true});
    const code = String(req.body?.code || '');
    if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'Enter the 6 digits from the email.');
    const row = (await db(`UPDATE email_codes SET attempts = attempts + 1 WHERE id = $1 AND org_id = $2 AND used_at IS NULL AND expires_at > now() AND attempts < 5 RETURNING *`,
      [flow.id, ORG.id])).rows[0];
    if (!row){ setCookie(res, 'miyar_email', '', 0); throw new HttpError(400, 'This code no longer works: it expired, a newer one was sent, or it was entered wrongly too many times. Ask for a new one.', {restart: true}); }
    const good = crypto.timingSafeEqual(Buffer.from(row.code_hash, 'hex'), Buffer.from(codeHash(row.id, code), 'hex'));
    if (!good){
      const left = 5 - row.attempts;
      if (left <= 0){ setCookie(res, 'miyar_email', '', 0); throw new HttpError(400, 'That code was entered wrongly too many times. Ask for a new one.', {restart: true}); }
      throw new HttpError(400, `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.`);
    }
    const used = await db('UPDATE email_codes SET used_at = now() WHERE id = $1 AND used_at IS NULL', [row.id]);
    if (!used.rowCount) throw new HttpError(400, 'This code has already been used. Ask for a new one.', {restart: true});
    setCookie(res, 'miyar_email', '', 0);
    const email = row.email, kind = emailKind(email);
    let user = (await db("SELECT * FROM users WHERE org_id = $1 AND issuer = 'email' AND subject = $2", [ORG.id, email])).rows[0];
    if (!user && (kind === 'personal' || CFG.orgEmailApproval)){
      user = (await db(`INSERT INTO users (id, org_id, issuer, subject, email, name, role, status, account_type) VALUES ($1,$2,'email',$3,$3,$4,'viewer','pending',$5) RETURNING *`,
        [crypto.randomUUID(), ORG.id, email, flow.name || email, kind])).rows[0];
      await audit({user, org: ORG}, 'user.request', {type: 'user', id: user.id, name: email}, {account_type: kind});
      if (CFG.adminEmails.length) sendMail(CFG.adminEmails.join(', '), `Miyar: ${email} asked for access`,
        `${user.name} (${email}, ${kind} email) asked for access to ${ORG.name}'s Miyar.\n\nApprove or reject it in Miyar: your name at the top right, then Users and roles.\n\n${PUBLIC_URL}/\n`).catch(e => console.error('[email]', e.message));
      return res.json({pending: true, message: `Thanks${flow.name ? ', ' + flow.name.split(' ')[0] : ''}. An administrator of ${ORG.name} has been asked to approve ${email}. Once they do, sign in with a new code.`});
    }
    if (user?.status === 'pending') return res.json({pending: true, message: `Your request for ${email} is still waiting for an administrator of ${ORG.name}. Once they approve it, sign in with a new code.`});
    await signIn(req, res, {issuer: 'email', subject: email, email, name: user?.name || flow.name || email, claims: {}, accountType: kind});
    res.json({redirect: flow.next || BASE || '/'});
  } catch (e){ next(e); }
});
router.post('/auth/logout', csrf, async (req, res, next) => {
  try {
    let redirect = BASE || '/';
    if (req.sidHash){
      await audit(req, 'user.sign_out', {type: 'user', id: req.user.id, name: req.user.email});
      await db('DELETE FROM sessions WHERE id_hash = $1', [req.sidHash]);
      if (CFG.authMode === 'oidc' && CFG.oidc.logout){
        try {
          const client = await oidc();
          if (client.issuer.metadata.end_session_endpoint)
            redirect = client.endSessionUrl({id_token_hint: req.user.id_token || undefined, post_logout_redirect_uri: PUBLIC_URL + '/'});
        } catch {}
      }
    }
    setCookie(res, 'miyar_sid', '', 0);
    res.json({redirect});
  } catch (e){ next(e); }
});

/* --- API --- */
const api = express.Router();
router.use('/api', csrf, api);
const small = express.json({limit: '20mb'});
const large = express.json({limit: CFG.maxUpload, inflate: true});

api.get('/config', (_req, res) => res.json({app: 'miyar-server', version: '1.1.0', authMode: CFG.authMode, org: ORG.name,
  provider: CFG.oidc.providerName, gateway: !!CFG.gatewayUrl,
  ...(CFG.emailSignIn ? {emailSignIn: true, personalEmails: CFG.personalEmails, orgDomains: CFG.allowedDomains, orgApproval: CFG.orgEmailApproval} : {})}));
api.get('/me', (req, res) => {
  if (!req.user) return res.status(401).json({error: 'Sign in to continue.', login: (BASE || '') + '/auth/login'});
  res.json({user: {id: req.user.id, email: req.user.email, name: req.user.name, role: req.user.role}, org: {id: ORG.id, name: ORG.name}});
});

/* datasets */
const dsOut = d => ({id: d.id, name: d.name, columns: d.columns, row_count: d.row_count, source: d.source, calcs: d.calcs, fmt: d.fmt,
  version: d.version, updated_at: d.updated_at});
const okName = n => { const s = String(n || '').trim(); if (!s || s.length > 120) throw new HttpError(400, 'Give the dataset a name of 1 to 120 characters.'); return s; };
function checkRows(body){
  if (!Array.isArray(body.columns) || !body.columns.length) throw new HttpError(400, 'The dataset needs columns.');
  if (!Array.isArray(body.rows)) throw new HttpError(400, 'The dataset needs rows.');
}
async function writeRows(orgId, id, version, rows){
  const key = `${orgId}/datasets/${id}-v${version}.json.gz`;
  await storage.put(key, await gzip(JSON.stringify(rows)));
  return key;
}
api.get('/datasets', need('viewer'), async (req, res, next) => {
  try { res.json({datasets: (await db('SELECT * FROM datasets WHERE org_id = $1 ORDER BY name', [ORG.id])).rows.map(dsOut)}); } catch (e){ next(e); }
});
api.get('/datasets/:id/rows', need('viewer'), async (req, res, next) => {
  try {
    const d = (await db('SELECT storage_key FROM datasets WHERE org_id = $1 AND id = $2', [ORG.id, req.params.id])).rows[0];
    if (!d) throw new HttpError(404, 'Dataset not found.');
    const body = await storage.get(d.storage_key);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Cache-Control', 'private, no-store');
    body.on('error', e => { console.error('[storage]', e.message); res.destroy(e); });
    body.pipe(res);
  } catch (e){ next(e); }
});
api.post('/datasets', need('editor'), large, async (req, res, next) => {
  try {
    checkRows(req.body);
    const id = crypto.randomUUID(), name = okName(req.body.name);
    const key = await writeRows(ORG.id, id, 1, req.body.rows);
    let row;
    try {
      row = (await db(`INSERT INTO datasets (id, org_id, name, columns, row_count, storage_key, source, calcs, fmt, created_by, updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING *`,
        [id, ORG.id, name, JSON.stringify(req.body.columns), req.body.rows.length, key, req.body.source ? JSON.stringify(req.body.source) : null,
          JSON.stringify(req.body.calcs || []), JSON.stringify(req.body.fmt || {}), req.user.id])).rows[0];
    } catch (e){ await storage.del(key); if (e.code === '23505') throw new HttpError(409, `A dataset called “${name}” already exists.`); throw e; }
    await audit(req, 'dataset.create', {type: 'dataset', id, name}, {rows: req.body.rows.length, source: req.body.source?.connection || req.body.source?.kind || 'file'});
    res.status(201).json(dsOut(row));
  } catch (e){ next(e); }
});
api.put('/datasets/:id/rows', need('editor'), large, async (req, res, next) => {
  try {
    checkRows(req.body);
    const cur = (await db('SELECT * FROM datasets WHERE org_id = $1 AND id = $2', [ORG.id, req.params.id])).rows[0];
    if (!cur) throw new HttpError(404, 'Dataset not found.');
    const key = await writeRows(ORG.id, cur.id, cur.version + 1, req.body.rows);
    const row = (await db(`UPDATE datasets SET columns = $1, row_count = $2, storage_key = $3, source = COALESCE($4, source), version = version + 1,
        updated_by = $5, updated_at = now() WHERE org_id = $6 AND id = $7 RETURNING *`,
      [JSON.stringify(req.body.columns), req.body.rows.length, key, req.body.source ? JSON.stringify(req.body.source) : null, req.user.id, ORG.id, cur.id])).rows[0];
    if (cur.storage_key && cur.storage_key !== key) await storage.del(cur.storage_key);
    await audit(req, req.body.refreshed ? 'dataset.refresh' : 'dataset.replace', {type: 'dataset', id: cur.id, name: cur.name}, {rows: req.body.rows.length});
    res.json(dsOut(row));
  } catch (e){ next(e); }
});
api.patch('/datasets/:id', need('editor'), small, async (req, res, next) => {
  try {
    const b = req.body || {};
    const row = (await db(`UPDATE datasets SET calcs = COALESCE($1, calcs), fmt = COALESCE($2, fmt), columns = COALESCE($3, columns),
        updated_by = $4, updated_at = now() WHERE org_id = $5 AND id = $6 RETURNING *`,
      [b.calcs ? JSON.stringify(b.calcs) : null, b.fmt ? JSON.stringify(b.fmt) : null, b.columns ? JSON.stringify(b.columns) : null, req.user.id, ORG.id, req.params.id])).rows[0];
    if (!row) throw new HttpError(404, 'Dataset not found.');
    await audit(req, 'dataset.update', {type: 'dataset', id: row.id, name: row.name});
    res.json(dsOut(row));
  } catch (e){ next(e); }
});
api.delete('/datasets/:id', need('editor'), async (req, res, next) => {
  try {
    const row = (await db('DELETE FROM datasets WHERE org_id = $1 AND id = $2 RETURNING *', [ORG.id, req.params.id])).rows[0];
    if (!row) throw new HttpError(404, 'Dataset not found.');
    if (row.storage_key) await storage.del(row.storage_key);
    await audit(req, 'dataset.delete', {type: 'dataset', id: row.id, name: row.name});
    res.json({ok: true});
  } catch (e){ next(e); }
});

/* reports */
const repOut = (r, full) => ({id: r.id, name: r.name, version: r.version, updated_at: r.updated_at, updated_by: r.updated_by_name || null, ...(full ? {content: r.content} : {})});
api.get('/reports', need('viewer'), async (req, res, next) => {
  try {
    const {rows} = await db(`SELECT r.*, u.name AS updated_by_name FROM reports r LEFT JOIN users u ON u.id = r.updated_by
      WHERE r.org_id = $1 ORDER BY r.created_at, r.id`, [ORG.id]);
    res.json({reports: rows.map(r => repOut(r, req.query.full === '1'))});
  } catch (e){ next(e); }
});
api.get('/reports/:id', need('viewer'), async (req, res, next) => {
  try {
    const r = (await db(`SELECT r.*, u.name AS updated_by_name FROM reports r LEFT JOIN users u ON u.id = r.updated_by WHERE r.org_id = $1 AND r.id = $2`, [ORG.id, req.params.id])).rows[0];
    if (!r) throw new HttpError(404, 'Report not found.');
    res.json(repOut(r, true));
  } catch (e){ next(e); }
});
// Create or update. "version" is the version the editor started from; a mismatch means someone else saved first.
api.put('/reports/:id', need('editor'), small, async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[\w-]{1,64}$/.test(id)) throw new HttpError(400, 'Bad report id.');
    const name = String(req.body?.name || '').trim().slice(0, 120) || 'Untitled report';
    const content = req.body?.content;
    if (!content || typeof content !== 'object' || !Array.isArray(content.pages)) throw new HttpError(400, 'The report content is missing its pages.');
    const cur = (await db('SELECT version FROM reports WHERE org_id = $1 AND id = $2', [ORG.id, id])).rows[0];
    let row;
    if (!cur){
      row = (await db(`INSERT INTO reports (org_id, id, name, content, created_by, updated_by) VALUES ($1,$2,$3,$4,$5,$5)
        ON CONFLICT (org_id, id) DO NOTHING RETURNING *`, [ORG.id, id, name, JSON.stringify(content), req.user.id])).rows[0];
      if (!row) throw new HttpError(409, 'Someone else created this report at the same moment. Reload to see it.');
      await audit(req, 'report.create', {type: 'report', id, name});
      return res.status(201).json(repOut(row));
    }
    row = (await db(`UPDATE reports SET name = $1, content = $2, version = version + 1, updated_by = $3, updated_at = now()
      WHERE org_id = $4 AND id = $5 AND version = $6 RETURNING *`, [name, JSON.stringify(content), req.user.id, ORG.id, id, Number(req.body.version)])).rows[0];
    if (!row){
      const latest = (await db(`SELECT r.*, u.name AS updated_by_name FROM reports r LEFT JOIN users u ON u.id = r.updated_by WHERE r.org_id = $1 AND r.id = $2`, [ORG.id, id])).rows[0];
      throw new HttpError(409, `${latest.updated_by_name || 'Someone'} saved a newer version of this report.`, {report: repOut(latest, true)});
    }
    await audit(req, 'report.update', {type: 'report', id, name});
    res.json(repOut(row));
  } catch (e){ next(e); }
});
api.delete('/reports/:id', need('editor'), async (req, res, next) => {
  try {
    const row = (await db('DELETE FROM reports WHERE org_id = $1 AND id = $2 RETURNING id, name', [ORG.id, req.params.id])).rows[0];
    if (!row) throw new HttpError(404, 'Report not found.');
    await audit(req, 'report.delete', {type: 'report', id: row.id, name: row.name});
    res.json({ok: true});
  } catch (e){ next(e); }
});

/* playgrounds: "mine" is visible only to its owner; "shared" is visible to everyone signed in.
   Only the owner changes or deletes an item (administrators may also remove shared items). */
const pgOut = (r, me) => ({id: r.id, folder: r.folder, name: r.name, pages: r.pages, rows: r.rows, updated_at: r.updated_at,
  owner_id: r.owner_id, owner_name: r.owner_name || null, mine: r.owner_id === me.id, can_edit: r.owner_id === me.id || (r.folder === 'shared' && me.role === 'admin')});
async function pgItem(id){
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) throw new HttpError(400, 'Bad item id.');
  return (await db('SELECT * FROM playground_items WHERE org_id = $1 AND id = $2', [ORG.id, id])).rows[0];
}
api.get('/playground', need('viewer'), async (req, res, next) => {
  try {
    const folder = req.query.folder === 'shared' ? 'shared' : 'mine';
    const {rows} = await db(`SELECT p.*, u.name AS owner_name FROM playground_items p LEFT JOIN users u ON u.id = p.owner_id
      WHERE p.org_id = $1 AND p.folder = $2 AND (p.folder = 'shared' OR p.owner_id = $3) ORDER BY p.updated_at DESC`, [ORG.id, folder, req.user.id]);
    res.json({items: rows.map(r => pgOut(r, req.user))});
  } catch (e){ next(e); }
});
api.get('/playground/:id', need('viewer'), async (req, res, next) => {
  try {
    const it = await pgItem(req.params.id);
    if (!it || (it.folder === 'mine' && it.owner_id !== req.user.id)) throw new HttpError(404, 'Saved item not found.');
    const body = await storage.get(it.storage_key);
    res.setHeader('Content-Type', 'application/json'); res.setHeader('Content-Encoding', 'gzip'); res.setHeader('Cache-Control', 'private, no-store');
    body.on('error', e => { console.error('[storage]', e.message); res.destroy(e); });
    body.pipe(res);
  } catch (e){ next(e); }
});
api.put('/playground/:id', need('viewer'), large, async (req, res, next) => {
  try {
    const b = req.body || {};
    const folder = b.folder === 'shared' ? 'shared' : 'mine';
    const name = String(b.name || '').trim().slice(0, 120) || 'Untitled report';
    if (!b.payload || !Array.isArray(b.payload?.report?.pages)) throw new HttpError(400, 'The saved report is missing its pages.');
    const cur = await pgItem(req.params.id);
    if (cur && cur.owner_id !== req.user.id) throw new HttpError(cur.folder === 'mine' ? 404 : 403, cur.folder === 'mine' ? 'Saved item not found.' : 'Only the person who saved this can change it. Save a copy instead.');
    const key = `${ORG.id}/playground/${req.params.id}-${Date.now()}.json.gz`;
    await storage.put(key, await gzip(JSON.stringify(b.payload)));
    const vals = [folder, name, Number(b.pages) || 0, Number(b.rows) || 0, key];
    const row = cur
      ? (await db('UPDATE playground_items SET folder = $1, name = $2, pages = $3, rows = $4, storage_key = $5, updated_at = now() WHERE id = $6 RETURNING *', [...vals, cur.id])).rows[0]
      : (await db('INSERT INTO playground_items (id, org_id, owner_id, folder, name, pages, rows, storage_key) VALUES ($6,$7,$8,$1,$2,$3,$4,$5) RETURNING *', [...vals, req.params.id, ORG.id, req.user.id])).rows[0];
    if (cur?.storage_key) await storage.del(cur.storage_key);
    await audit(req, cur ? 'playground.update' : 'playground.save', {type: 'playground', id: row.id, name}, {folder});
    res.json(pgOut(row, req.user));
  } catch (e){ next(e); }
});
api.delete('/playground/:id', need('viewer'), async (req, res, next) => {
  try {
    const it = await pgItem(req.params.id);
    if (!it || (it.folder === 'mine' && it.owner_id !== req.user.id)) throw new HttpError(404, 'Saved item not found.');
    if (it.owner_id !== req.user.id && req.user.role !== 'admin') throw new HttpError(403, 'Only the person who saved this, or an administrator, can delete it.');
    await db('DELETE FROM playground_items WHERE id = $1', [it.id]);
    await storage.del(it.storage_key);
    await audit(req, 'playground.delete', {type: 'playground', id: it.id, name: it.name}, {folder: it.folder});
    res.json({ok: true});
  } catch (e){ next(e); }
});

/* users & audit (administrators) */
api.get('/users', need('admin'), async (_req, res, next) => {
  try {
    const {rows} = await db(`SELECT id, email, name, role, status, account_type, (issuer = 'email') AS email_sign_in, created_at, last_login_at FROM users WHERE org_id = $1
      ORDER BY (status = 'pending') DESC, lower(coalesce(name, email))`, [ORG.id]);
    res.json({users: rows, managedByGroups: !!(CFG.adminGroups.length || CFG.editorGroups.length)});
  } catch (e){ next(e); }
});
api.patch('/users/:id', need('admin'), small, async (req, res, next) => {
  try {
    const target = (await db('SELECT * FROM users WHERE org_id = $1 AND id = $2', [ORG.id, req.params.id])).rows[0];
    if (!target) throw new HttpError(404, 'User not found.');
    if (req.body?.status !== undefined){   // approve, turn off or turn back on
      const status = String(req.body.status);
      if (!['active', 'disabled'].includes(status)) throw new HttpError(400, 'Status must be active or disabled.');
      if (target.id === req.user.id) throw new HttpError(400, 'You cannot turn off your own account.');
      if (status === 'disabled' && target.role === 'admin'){
        const {rows} = await db("SELECT count(*)::int AS n FROM users WHERE org_id = $1 AND role = 'admin' AND status = 'active'", [ORG.id]);
        if (rows[0].n <= 1) throw new HttpError(400, 'There must be at least one administrator.');
      }
      await db('UPDATE users SET status = $1 WHERE id = $2', [status, target.id]);
      if (status === 'disabled') await db('DELETE FROM sessions WHERE user_id = $1', [target.id]);
      await audit(req, target.status === 'pending' ? 'user.approve' : 'user.status', {type: 'user', id: target.id, name: target.email}, {from: target.status, to: status});
      if (target.status === 'pending' && status === 'active') sendMail(target.email, `Your Miyar access for ${ORG.name} is approved`,
        `An administrator approved your access to ${ORG.name}'s Miyar. Sign in with your email address at:\n\n${PUBLIC_URL}/\n`).catch(e => console.error('[email]', e.message));
      return res.json({ok: true});
    }
    const role = String(req.body?.role || '');
    if (!ROLE_RANK[role]) throw new HttpError(400, 'Role must be admin, editor or viewer.');
    if (target.role === 'admin' && role !== 'admin'){
      const {rows} = await db("SELECT count(*)::int AS n FROM users WHERE org_id = $1 AND role = 'admin'", [ORG.id]);
      if (rows[0].n <= 1) throw new HttpError(400, 'There must be at least one administrator.');
    }
    await db('UPDATE users SET role = $1 WHERE id = $2', [role, target.id]);
    if (role !== target.role) await db('DELETE FROM sessions WHERE user_id = $1 AND id_hash <> $2', [target.id, req.sidHash || '']);
    await audit(req, 'user.role', {type: 'user', id: target.id, name: target.email}, {from: target.role, to: role});
    res.json({ok: true});
  } catch (e){ next(e); }
});
api.delete('/users/:id', need('admin'), async (req, res, next) => {   // reject a request for access
  try {
    const target = (await db('SELECT * FROM users WHERE org_id = $1 AND id = $2', [ORG.id, req.params.id])).rows[0];
    if (!target) throw new HttpError(404, 'User not found.');
    if (target.status !== 'pending') throw new HttpError(400, 'Only requests waiting for approval can be rejected. Turn the account off instead.');
    await db('DELETE FROM users WHERE id = $1', [target.id]);
    await audit(req, 'user.reject', {type: 'user', id: target.id, name: target.email}, {account_type: target.account_type});
    res.json({ok: true});
  } catch (e){ next(e); }
});
api.get('/audit', need('admin'), async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 200, 1000);
    const {rows} = await db(`SELECT a.id, a.at, a.action, a.target_type, a.target_name, a.detail, a.count, coalesce(u.name, a.user_email) AS user_name
      FROM audit_log a LEFT JOIN users u ON u.id = a.user_id WHERE a.org_id = $1 ORDER BY a.at DESC LIMIT $2`, [ORG.id, limit]);
    res.json({entries: rows});
  } catch (e){ next(e); }
});

/* data sources: forwarded to Miyar Gateway with the server's key */
async function gateway(pathname, init){
  if (!CFG.gatewayUrl) throw new HttpError(501, 'No gateway is configured on this server (GATEWAY_URL).');
  let r;
  try { r = await fetch(CFG.gatewayUrl + pathname, {...init, headers: {Authorization: 'Bearer ' + CFG.gatewayKey, 'Content-Type': 'application/json'}, signal: AbortSignal.timeout(180000)}); }
  catch { throw new HttpError(502, 'The data gateway could not be reached.'); }
  const j = await r.json().catch(() => ({error: `The gateway replied ${r.status}.`}));
  if (!r.ok) throw new HttpError(r.status, j.error || `The gateway replied ${r.status}.`);
  return j;
}
api.get('/gateway/health', need('editor'), async (_req, res, next) => { try { res.json(await gateway('/health')); } catch (e){ next(e); } });
api.get('/gateway/connections', need('editor'), async (_req, res, next) => { try { res.json(await gateway('/connections')); } catch (e){ next(e); } });
api.get('/gateway/tables', need('editor'), async (req, res, next) => {
  try { res.json(await gateway('/tables?connection=' + encodeURIComponent(String(req.query.connection || '')))); } catch (e){ next(e); }
});
api.post('/gateway/query', need('editor'), small, async (req, res, next) => {
  try {
    const {connection, query, table, limit} = req.body || {};
    const out = await gateway('/query', {method: 'POST', body: JSON.stringify({connection, query, table, limit})});
    await audit(req, 'source.query', {type: 'connection', id: String(connection), name: String(connection)}, {rows: out.rows?.length, query: String(out.query || '').slice(0, 2000)});
    res.json(out);
  } catch (e){ next(e); }
});

api.use((_req, _res, next) => next(new HttpError(404, 'Not found.')));
app.use((err, req, res, _next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(`[error] ${req.method} ${req.originalUrl}:`, err.stack || err.message);
  const msg = status >= 500 && !err.status ? 'Something went wrong on the server.' : err.type === 'entity.too.large' ? `That is larger than this server accepts (MAX_UPLOAD=${CFG.maxUpload}).` : err.message;
  if (req.accepts(['json', 'html']) === 'html' && req.path.includes('/auth/'))
    return res.status(status).send(`<!doctype html><meta charset="utf-8"><title>Miyar</title><body style="font:15px system-ui;max-width:520px;margin:12vh auto;padding:0 16px"><h2>Sign-in problem</h2><p>${String(msg).replace(/[<>&]/g, '')}</p><p><a href="${BASE || '/'}">Back to Miyar</a></p>`);
  res.status(status).json({error: msg, ...(err.extra || {})});
});

/* ============================== start ============================== */
async function start(){
  for (let i = 1; ; i++){
    try { await migrate(); break; }
    catch (e){ if (i >= 30) throw e; console.log(`[db] waiting for PostgreSQL (${e.message})`); await new Promise(r => setTimeout(r, 2000)); }
  }
  setInterval(() => { db('DELETE FROM sessions WHERE expires_at < now()').catch(() => {}); db("DELETE FROM email_codes WHERE created_at < now() - interval '1 day'").catch(() => {}); }, 3600e3).unref();
  app.listen(CFG.port, () => console.log(`Miyar server listening on port ${CFG.port} for ${PUBLIC_URL} · org "${ORG.name}" · sign-in: ${CFG.authMode}${CFG.emailSignIn && CFG.authMode !== 'email' ? ' + email codes' : ''} · storage: ${storage.name}${CFG.gatewayUrl ? ' · gateway: ' + CFG.gatewayUrl : ''}`));
}
start().catch(e => { console.error('[fatal]', e); process.exit(1); });
