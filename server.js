'use strict';

// Telegram Personal Account Exporter configuration.
// API ID/hash are from my.telegram.org. This dashboard is local-only by default.
const TG_API_ID = 32333001;
const TG_API_HASH = 'b1e4847d28252b017189886f344f282e';

const http = require('node:http');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { TelegramClient } = require('teleproto');
const { StringSession } = require('teleproto/sessions');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3000);
const CSRF_TOKEN = crypto.randomBytes(32).toString('hex');
const PROJECT_DIR = path.resolve(__dirname);
const PRIVATE_DIR = path.resolve(
  process.env.TELEGRAM_EXPORTER_PRIVATE_DIR || path.join(__dirname, '..', 'telegram-exporter-private')
);
const SESSION_FILE = path.join(PRIVATE_DIR, 'telegram-session.txt');
const MAX_BODY_BYTES = 16 * 1024;

let telegramClient = null;
let authTask = null;
let promptResolver = null;
let exportedUsers = [];
let telegramState = { status: 'not_started', prompt: null, error: '' };

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function preparePrivateDirectory() {
  await fs.mkdir(PRIVATE_DIR, { recursive: true, mode: 0o700 });
  await fs.chmod(PRIVATE_DIR, 0o700).catch(() => {});
  const resolvedPrivate = await fs.realpath(PRIVATE_DIR);
  const resolvedProject = await fs.realpath(PROJECT_DIR);
  const configuredWebRoot = process.env.WEB_ROOT ? path.resolve(process.env.WEB_ROOT) : null;
  const resolvedWebRoot = configuredWebRoot ? await fs.realpath(configuredWebRoot).catch(() => configuredWebRoot) : null;
  if (isWithin(resolvedProject, resolvedPrivate) || (resolvedWebRoot && isWithin(resolvedWebRoot, resolvedPrivate))) {
    throw new Error('Private data path must be outside the project and public web root. Set TELEGRAM_EXPORTER_PRIVATE_DIR.');
  }
  await fs.access(resolvedPrivate, fsSync.constants.W_OK);
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function sendJson(res, status, value, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(value));
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error('Request body is too large.');
  }
  if (!body) return {};
  return JSON.parse(body);
}

function requireCsrf(req, body) {
  const token = req.headers['x-csrf-token'] || body.csrf || '';
  return typeof token === 'string' && safeEqual(token, CSRF_TOKEN);
}

function promptForUser(type, hint = '') {
  telegramState = { status: 'waiting_for_input', prompt: { type, hint: String(hint || '') }, error: '' };
  return new Promise((resolve) => {
    promptResolver = (value) => {
      promptResolver = null;
      telegramState = { status: 'working', prompt: null, error: '' };
      resolve(value);
    };
  });
}

function getErrorText(error) {
  const text = String(error?.message || error || 'Unknown error');
  const flood = text.match(/FLOOD_WAIT_(\d+)/i) || text.match(/FLOOD_PREMIUM_WAIT_(\d+)/i);
  if (flood) return `Telegram rate limit: wait ${flood[1]} seconds and retry.`;
  if (/timeout|timed out|ECONN|network|socket|connection/i.test(text)) {
    return 'Could not connect to Telegram. Check the server network connection, then retry.';
  }
  if (/PHONE_CODE_INVALID|PHONE_CODE_EXPIRED/i.test(text)) return 'That Telegram code is invalid or expired. Start login again to request a new code.';
  if (/PASSWORD_HASH_INVALID/i.test(text)) return 'The 2FA password was not accepted. Try the Telegram password again.';
  return 'Telegram sign-in or API error. Review the server console for details.';
}

async function readSavedSession() {
  try { return (await fs.readFile(SESSION_FILE, 'utf8')).trim(); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}

async function saveSession(client) {
  const serialized = client.session.save();
  await fs.writeFile(SESSION_FILE, serialized, { encoding: 'utf8', mode: 0o600 });
  await fs.chmod(SESSION_FILE, 0o600).catch(() => {});
}

async function logoutTelegram() {
  if (telegramClient) await telegramClient.disconnect().catch(() => {});
  telegramClient = null;
  try {
    await fs.unlink(SESSION_FILE);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  exportedUsers = [];
  telegramState = { status: 'not_started', prompt: null, error: '' };
}

async function startTelegramLogin() {
  if (authTask || telegramState.status === 'ready') return;
  telegramState = { status: 'connecting', prompt: null, error: '' };
  authTask = (async () => {
    const saved = await readSavedSession();
    telegramClient = new TelegramClient(new StringSession(saved), TG_API_ID, TG_API_HASH, {
      connectionRetries: 5,
      floodSleepThreshold: 60,
    });
    await telegramClient.start({
      phoneNumber: () => promptForUser('phone', 'India country code +91 is prefilled; enter the rest of your number.'),
      phoneCode: () => promptForUser('code', 'Check Telegram for your login code.'),
      password: (hint) => promptForUser('password', hint || 'Telegram two-step verification'),
      emailAddress: () => promptForUser('email', 'Telegram may request an email for login verification.'),
      emailVerification: async () => ({ code: await promptForUser('email_code', 'Enter the code Telegram sent to your email.') }),
      onError: (error) => {
        console.error('Telegram auth:', error);
        telegramState.error = getErrorText(error);
      },
    });
    await saveSession(telegramClient);
    telegramState = { status: 'ready', prompt: null, error: '' };
  })().catch(async (error) => {
    console.error('Telegram login failed:', error);
    telegramState = { status: 'error', prompt: null, error: getErrorText(error) };
    promptResolver = null;
    if (telegramClient) await telegramClient.disconnect().catch(() => {});
    telegramClient = null;
  }).finally(() => {
    authTask = null;
  });
}

async function getAuthorizedClient() {
  if (telegramClient && telegramState.status === 'ready') return { client: telegramClient, temporary: false };
  const saved = await readSavedSession();
  if (!saved) throw new Error('Sign in to Telegram first.');
  const client = new TelegramClient(new StringSession(saved), TG_API_ID, TG_API_HASH, {
    connectionRetries: 5,
    floodSleepThreshold: 60,
  });
  await client.connect();
  if (!(await client.checkAuthorization())) {
    await client.disconnect();
    throw new Error('Telegram session has expired. Start Telegram login again.');
  }
  return { client, temporary: true };
}

function userField(user, camel, snake) {
  return user?.[camel] ?? user?.[snake] ?? '';
}

function collectUser(dialog) {
  const entity = dialog?.entity || dialog?.user || dialog?.peer;
  if (!entity) return null;
  const className = entity.className || entity.constructor?.name || '';
  if (className !== 'User' && className !== 'UserEmpty' && entity.bot === undefined && entity.firstName === undefined && entity.first_name === undefined) return null;
  if (entity.deleted || className === 'UserEmpty' || entity.id == null) return null;
  const id = String(entity.id);
  return {
    id,
    firstName: String(userField(entity, 'firstName', 'first_name') || ''),
    lastName: String(userField(entity, 'lastName', 'last_name') || ''),
    username: String(userField(entity, 'username', 'username') || ''),
    phone: String(userField(entity, 'phone', 'phone') || ''),
  };
}

async function fetchUsers() {
  const { client, temporary } = await getAuthorizedClient();
  const unique = new Map();
  try {
    // iterDialogs is GramJS/teleproto's paginated dialog iterator; it yields
    // every available page rather than stopping at the first API page.
    for await (const dialog of client.iterDialogs({})) {
      const user = collectUser(dialog);
      if (user) unique.set(user.id, user);
    }
    exportedUsers = [...unique.values()].sort((a, b) =>
      `${a.firstName} ${a.lastName} ${a.username}`.localeCompare(`${b.firstName} ${b.lastName} ${b.username}`)
    );
    if (!temporary) await saveSession(client);
    return exportedUsers;
  } finally {
    if (temporary) await client.disconnect().catch(() => {});
  }
}

function csvEscape(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function makeCsv(users) {
  const header = ['Name', 'Username', 'Phone Number'];
  const lines = [header, ...users.map((user) => [
    [user.firstName, user.lastName].filter(Boolean).join(' '), user.username, user.phone,
  ])];
  return '\uFEFF' + lines.map((row) => row.map(csvEscape).join(',')).join('\r\n');
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function pageHtml(csrf) {
  const boot = JSON.stringify({ csrf }).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Telegram Personal Account Exporter</title>
<style>
:root{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#172536;background:#f4f7fb}*{box-sizing:border-box}body{margin:0}.wrap{max-width:1180px;margin:32px auto;padding:0 16px}.card{background:white;border:1px solid #e1e8f0;border-radius:14px;padding:22px;box-shadow:0 8px 28px #20344a0c}h1{margin:0;font-size:clamp(1.4rem,3vw,2rem)}p{color:#607083}.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.spread{justify-content:space-between}.button,button{border:0;border-radius:9px;background:#2184ce;color:white;padding:11px 15px;font:600 14px system-ui;cursor:pointer}.secondary{background:#edf4fa;color:#244c6a;border:1px solid #d5e4ef}.input{font:inherit;width:100%;padding:11px 12px;border:1px solid #cbd5e1;border-radius:9px}.field{display:grid;gap:6px;margin:14px 0}.hidden{display:none!important}.notice{background:#eef6ff;color:#244761;padding:12px 14px;border-radius:9px;margin:12px 0}.error{background:#fff0ee;color:#9b2626}.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin:18px 0}.stat{padding:14px;border:1px solid #e2e8ef;border-radius:10px}.stat strong{display:block;font-size:1.55rem}.stat span,.muted{color:#667589}.search{max-width:330px}.tablebox{overflow:auto;border:1px solid #e3e8ee;border-radius:10px;margin-top:14px}table{border-collapse:collapse;width:100%;min-width:850px;background:white}th,td{padding:10px 12px;border-bottom:1px solid #e8edf2;text-align:left;white-space:nowrap}th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:#566577;background:#f8fafc}tr:last-child td{border-bottom:0}.right{margin-left:auto}@media(max-width:650px){.wrap{margin:18px auto}.card{padding:16px}.stats{grid-template-columns:1fr}.row>*{max-width:100%}.right{margin-left:0}}
</style></head><body><main class="wrap">
<section id="appCard"><header style="margin-bottom:18px"><div><h1>Telegram Personal Account Exporter</h1><p>One-time user list from all available personal dialogs</p></div></header><div class="card">
<div id="telegramStatus" class="notice">Not connected yet. Start Telegram login below.</div><div id="authPanel"><button id="startAuthButton">Start Telegram login</button><form id="authForm" class="hidden"><label class="field"><span id="promptLabel">Telegram input</span><input class="input" id="authInput" autocomplete="off" required></label><p id="promptHint" class="muted"></p><button type="submit">Continue</button></form></div>
<div id="exportPanel" class="hidden"><div class="row"><button id="fetchButton">Fetch users</button><input class="input search" id="searchBox" type="search" placeholder="Search name, username or phone"><button id="copyButton" class="secondary">Copy visible list</button><button id="csvButton">Export CSV</button><button id="logoutButton" class="secondary">Log out / switch account</button></div><div class="stats"><div class="stat"><strong id="totalCount">0</strong><span>Total users</span></div><div class="stat"><strong id="namedCount">0</strong><span>With usernames</span></div><div class="stat"><strong id="unnamedCount">0</strong><span>Without usernames</span></div></div><div class="tablebox"><table><thead><tr><th>Name</th><th>Username</th><th>Phone number</th></tr></thead><tbody id="userRows"></tbody></table></div><p class="muted"><span id="visibleCount">0</span> visible. Select rows with the search box; copy produces tab-separated text.</p></div>
<div id="appError" class="notice error hidden"></div></div></section>
</main><script>
const boot=${boot};let csrf=boot.csrf;let users=[];let currentPromptKey="";const $=id=>document.getElementById(id);
function show(el,on=true){$(el).classList.toggle('hidden',!on)}
async function api(url,body){const response=await fetch(url,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json','X-CSRF-Token':csrf}:{},body:body?JSON.stringify({...body,csrf}):undefined,credentials:'same-origin'});const data=await response.json().catch(()=>({error:'Unexpected server response.'}));if(!response.ok)throw new Error(data.error||'Request failed.');return data}
function statusText(state){if(state.status==='ready')return 'Telegram account connected. Fetch users when ready.';if(state.status==='waiting_for_input')return 'Telegram is waiting for your input.';if(state.status==='working'||state.status==='connecting')return 'Connecting to Telegram…';if(state.status==='error')return state.error||'Telegram error.';return 'Not connected yet. Start Telegram login below.'}
function renderUsers(){const tbody=$('userRows');tbody.replaceChildren();for(const user of users){const tr=document.createElement('tr');const values=[user.name,user.username?'@'+user.username:'—',user.phone||'—'];for(const value of values){const td=document.createElement('td');td.textContent=value;tr.append(td)}tbody.append(tr)}filterRows()}
function filterRows(){const q=$('searchBox').value.trim().toLocaleLowerCase();let shown=0;for(const row of $('userRows').rows){row.hidden=!row.textContent.toLocaleLowerCase().includes(q);if(!row.hidden)shown++}$('visibleCount').textContent=String(shown)}
async function refreshState(){try{const state=await api('/api/state');$('telegramStatus').textContent=statusText(state.telegram);show('authPanel',state.telegram.status!=='ready');show('exportPanel',state.telegram.status==='ready');if(state.telegram.prompt){const type=state.telegram.prompt.type;const labels={phone:'Phone number',code:'Telegram OTP/code',password:'Telegram 2FA password',email:'Email address',email_code:'Email verification code'};$('promptLabel').textContent=labels[type]||'Telegram input';const promptKey=type+'|'+(state.telegram.prompt.hint||'');if(currentPromptKey!==promptKey){currentPromptKey=promptKey;$('authInput').type=type==='password'?'password':'text';$('authInput').inputMode=type==='phone'||type==='code'||type==='email_code'?'tel':'text';$('authInput').value=type==='phone'?'+91 ':'';$('authInput').placeholder=type==='phone'?'+91 98765 43210':'';$('authInput').autocomplete=type==='password'?'current-password':'off';}$('promptHint').textContent=state.telegram.prompt.hint||'';show('authForm')}else show('authForm',false);if(state.telegram.error){$('telegramStatus').classList.add('error');$('telegramStatus').textContent=state.telegram.error}else $('telegramStatus').classList.remove('error');if(state.usersCount>0&&users.length===0){$('totalCount').textContent=String(state.usersCount)}}catch(error){$('telegramStatus').textContent=error.message;$('telegramStatus').classList.add('error')}}
refreshState();setInterval(refreshState,1200);
$('startAuthButton').addEventListener('click',async()=>{try{await api('/api/telegram/start',{});refreshState()}catch(error){$('telegramStatus').textContent=error.message;$('telegramStatus').classList.add('error')}});
$('authForm').addEventListener('submit',async event=>{event.preventDefault();try{const value=$('authInput').value;currentPromptKey='';await api('/api/telegram/input',{value});refreshState()}catch(error){$('telegramStatus').textContent=error.message;$('telegramStatus').classList.add('error')}});
$('fetchButton').addEventListener('click',async()=>{const button=$('fetchButton');button.disabled=true;button.textContent='Fetching…';try{const data=await api('/api/fetch',{});users=data.users;$('totalCount').textContent=String(users.length);const named=users.filter(user=>user.username);$('namedCount').textContent=String(named.length);$('unnamedCount').textContent=String(users.length-named.length);renderUsers()}catch(error){$('telegramStatus').textContent=error.message;$('telegramStatus').classList.add('error')}finally{button.disabled=false;button.textContent='Fetch users'}});
$('logoutButton').addEventListener('click',async()=>{const button=$('logoutButton');button.disabled=true;button.textContent='Logging out…';try{await api('/api/telegram/logout',{});users=[];$('totalCount').textContent='0';$('namedCount').textContent='0';$('unnamedCount').textContent='0';renderUsers();await refreshState()}catch(error){$('telegramStatus').textContent=error.message;$('telegramStatus').classList.add('error')}finally{button.disabled=false;button.textContent='Log out / switch account'}});
$('searchBox').addEventListener('input',filterRows);
$('copyButton').addEventListener('click',async()=>{const lines=Array.from($('userRows').rows).filter(row=>!row.hidden).map(row=>Array.from(row.cells).map(cell=>cell.textContent).join('\\t'));try{await navigator.clipboard.writeText(lines.join('\\n'));$('copyButton').textContent='Copied '+lines.length;setTimeout(()=>$('copyButton').textContent='Copy visible list',1800)}catch{$('copyButton').textContent='Clipboard blocked'}});
$('csvButton').addEventListener('click',async()=>{try{const response=await fetch('/api/csv',{method:'POST',headers:{'X-CSRF-Token':csrf,'Content-Type':'application/json'},body:JSON.stringify({csrf}),credentials:'same-origin'});if(!response.ok){const data=await response.json();throw new Error(data.error||'CSV export failed.')}const blob=await response.blob();const link=document.createElement('a');link.href=URL.createObjectURL(blob);link.download='telegram-users.csv';link.click();URL.revokeObjectURL(link.href)}catch(error){$('telegramStatus').textContent=error.message;$('telegramStatus').classList.add('error')}});
</script></body></html>`;
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'GET' && url.pathname === '/') {
    const html = pageHtml(CSRF_TOKEN);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    });
    return res.end(html);
  }

  if (req.method === 'GET' && url.pathname === '/api/state') {
    return sendJson(res, 200, {
      telegram: telegramState,
      usersCount: exportedUsers.length,
    });
  }

  if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
    let body;
    try { body = await readJson(req); } catch { return sendJson(res, 400, { error: 'Invalid request.' }); }
    if (!requireCsrf(req, body)) return sendJson(res, 403, { error: 'Invalid request token. Reload the page.' });

    if (url.pathname === '/api/telegram/start') {
      void startTelegramLogin();
      return sendJson(res, 202, { ok: true });
    }
    if (url.pathname === '/api/telegram/logout') {
      try {
        await logoutTelegram();
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        console.error('Telegram logout failed:', error);
        return sendJson(res, 500, { error: 'Could not remove the saved Telegram session.' });
      }
    }
    if (url.pathname === '/api/telegram/input') {
      if (!promptResolver || telegramState.status !== 'waiting_for_input') return sendJson(res, 409, { error: 'Telegram is not waiting for input. Refresh and retry.' });
      const value = String(body.value || '').trim();
      if (!value) return sendJson(res, 400, { error: 'Enter a value to continue.' });
      const resolvePrompt = promptResolver;
      promptResolver = null;
      resolvePrompt(value);
      return sendJson(res, 200, { ok: true });
    }
    if (url.pathname === '/api/fetch') {
      try {
        const users = await fetchUsers();
        const visibleUsers = users.map(({ firstName, lastName, username, phone }) => ({
          name: [firstName, lastName].filter(Boolean).join(' '), username, phone,
        }));
        return sendJson(res, 200, { users: visibleUsers });
      } catch (error) {
        console.error('Telegram export failed:', error);
        const message = String(error?.message || '');
        return sendJson(res, 502, { error: getErrorText(error), retryAfter: Number(message.match(/FLOOD_WAIT_(\d+)/i)?.[1] || 0) });
      }
    }
    if (url.pathname === '/api/csv') {
      if (exportedUsers.length === 0) return sendJson(res, 409, { error: 'Fetch users before exporting CSV.' });
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="telegram-users.csv"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(makeCsv(exportedUsers));
    }
  }
  return sendJson(res, 404, { error: 'Not found.' });
}

async function main() {
  if (!Number.isInteger(TG_API_ID) || TG_API_ID < 1 || !/^[a-f0-9]{32}$/i.test(TG_API_HASH)) {
    throw new Error('Configure a valid Telegram API ID and API hash in server.js.');
  }
  await preparePrivateDirectory();
  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      console.error('Request failed:', error);
      if (!res.headersSent) sendJson(res, 500, { error: 'Server error. Check the Node console.' });
      else res.destroy();
    });
  });
  server.listen(PORT, HOST, () => console.log(`Telegram exporter listening at http://${HOST}:${PORT}`));
  const shutdown = async () => {
    server.close();
    if (telegramClient) await telegramClient.disconnect().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error('Startup failed:', error.message);
  process.exitCode = 1;
});
