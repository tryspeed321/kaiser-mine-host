// Meri Minecraft control website (FreeGameHost / Pterodactyl). Node 22+, koi package nahi chahiye.
const http = require('http');
const crypto = require('crypto');

const PANEL = (process.env.PANEL_URL || 'https://panel.freegamehost.xyz').replace(/\/$/, '');
const KEY = process.env.PANEL_API_KEY;
const PASS = process.env.WEB_PASSWORD;
let SID = process.env.SERVER_ID || '';
const PORT = process.env.PORT || 3000;

if (!KEY || !PASS || PASS.length < 8) {
  console.error('PANEL_API_KEY aur WEB_PASSWORD (kam az kam 8 characters) set karein.');
  process.exit(1);
}

const sessions = new Map();   // cookie -> expiry
const fails = new Map();      // ip -> {n, until}
const clients = new Set();    // live console dekhne wale browsers
let logs = [];
let ws = null, connecting = false;

async function api(path, body) {
  const r = await fetch(PANEL + '/api/client' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + KEY, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error('Panel error ' + r.status);
  return r.status === 204 ? {} : r.json();
}

async function serverId() {
  if (!SID) {
    const list = await api('');
    if (!list.data.length) throw new Error('Account mein koi server nahi');
    SID = list.data[0].attributes.identifier;
  }
  return SID;
}

function send(type, data) {
  const msg = 'data: ' + JSON.stringify({ type, data }) + '\n\n';
  for (const c of clients) c.write(msg);
}

function addLog(line) {
  line = String(line).replace(/\x1b\[[0-9;]*m/g, '');
  logs.push(line);
  if (logs.length > 300) logs.shift();
  send('log', line);
}

async function connectConsole() {
  if (ws || connecting) return;
  connecting = true;
  try {
    const id = await serverId();
    const auth = async () => (await api('/servers/' + id + '/websocket')).data;
    const first = await auth();
    const sock = new WebSocket(first.socket, { headers: { Origin: PANEL } });
    ws = sock;
    sock.onopen = () => sock.send(JSON.stringify({ event: 'auth', args: [first.token] }));
    sock.onmessage = async (e) => {
      const { event, args = [] } = JSON.parse(e.data);
      if (event === 'auth success') { logs = []; send('clear'); sock.send(JSON.stringify({ event: 'send logs', args: [null] })); }
      else if (event === 'console output' || event === 'install output' || event === 'daemon message') addLog(args[0]);
      else if (event === 'status') send('status', args[0]);
      else if (event === 'token expiring' || event === 'token expired') {
        try { sock.send(JSON.stringify({ event: 'auth', args: [(await auth()).token] })); } catch { sock.close(); }
      }
    };
    sock.onclose = () => { if (ws === sock) ws = null; };
    sock.onerror = () => addLog('[website] Console connection error');
  } catch (err) {
    addLog('[website] ' + err.message);
  } finally {
    connecting = false;
  }
}
// Sirf tab reconnect jab koi website dekh raha ho
setInterval(() => { if (clients.size) connectConsole(); }, 5000);

const PAGE = require('fs').readFileSync(require('path').join(__dirname, 'index.html'));

function json(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (d) => { s += d; if (s.length > 2000) { reject(new Error('Too big')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { reject(new Error('Bad request')); } });
  });
}

function loggedIn(req) {
  const m = /(?:^|; )sid=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  return !!m && sessions.get(m[1]) > Date.now();
}

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();

http.createServer(async (req, res) => {
  try {
    const url = req.url.split('?')[0];
    if (req.method === 'GET' && url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' });
      return res.end(PAGE);
    }
    if (req.method === 'POST' && url === '/api/login') {
      // proxy (Render) asal IP aakhir mein jodta hai
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();
      const f = fails.get(ip) || { n: 0, until: 0 };
      if (f.until > Date.now()) return json(res, 429, { error: 'Bohat ghalat tries. 10 minute baad.' });
      const { password } = await readBody(req);
      if (!crypto.timingSafeEqual(hash(password), hash(PASS))) {
        f.n++;
        if (f.n >= 5) { f.n = 0; f.until = Date.now() + 600000; }
        fails.set(ip, f);
        return json(res, 401, { error: 'Ghalat password' });
      }
      fails.delete(ip);
      const sid = crypto.randomBytes(32).toString('hex');
      sessions.set(sid, Date.now() + 86400000);
      const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      return json(res, 200, { ok: true }, { 'Set-Cookie': `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400${secure}` });
    }
    if (!loggedIn(req)) return json(res, 401, { error: 'Login karein' });

    if (req.method === 'GET' && url === '/api/status') {
      const r = await api('/servers/' + (await serverId()) + '/resources');
      const list = await api('');
      const srv = list.data.find((s) => s.attributes.identifier === SID);
      const all = srv?.attributes.relationships?.allocations?.data || [];
      const al = (all.find((x) => x.attributes.is_default) || all[0])?.attributes;
      const address = al ? (al.ip_alias || al.ip) + ':' + al.port : '';
      return json(res, 200, { state: r.attributes.current_state, address });
    }
    if (req.method === 'GET' && url === '/api/console') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
      res.write(': ok\n\n');
      for (const line of logs) res.write('data: ' + JSON.stringify({ type: 'log', data: line }) + '\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return connectConsole();
    }
    if (req.method === 'POST' && url === '/api/power') {
      const { signal } = await readBody(req);
      if (!['start', 'stop', 'restart'].includes(signal)) return json(res, 400, { error: 'Ghalat signal' });
      await api('/servers/' + (await serverId()) + '/power', { signal });
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url === '/api/command') {
      const { command } = await readBody(req);
      if (!command) return json(res, 400, { error: 'Command khali hai' });
      await api('/servers/' + (await serverId()) + '/command', { command: String(command) });
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'Nahi mila' });
  } catch (err) {
    if (!res.headersSent) json(res, 502, { error: err.message });
  }
}).listen(PORT, () => console.log('Website chal rahi hai, port ' + PORT));
