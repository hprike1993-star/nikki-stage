'use strict';
/**
 * 暖暖生贺大屏总控 —— HTTP 服务
 * 零依赖：只用 node 内置模块。
 *   /            控制台
 *   /screen      大屏
 *   /wall        手机入口（弹幕/签到/投票）
 *   /api/events  SSE 推送
 *   /media/...   媒体文件（支持 Range，视频可拖动）
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Store } = require('./store');
const live = require('../tools/live');
// 公证抽奖存档的读取（导出图片时用）
const fairCore = require('./fair');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(__dirname, 'public');
// 新名字 NIKKI_STAGE_PORT 优先，旧的 NIKKI_PORT 还认（按命名规范逐步迁移，别让老脚本一下子失效）
const PORT = Number(process.env.NIKKI_STAGE_PORT || process.env.NIKKI_PORT || 18920);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.wav': 'audio/wav',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg',
  '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.csv': 'text/csv; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};

const biliTest = require('../tools/bili_test');
const biliIdentity = require('../tools/bili_identity');
const biliLogin = require('../tools/bili_login');
const { DanmakuBridge } = require('../tools/bili_bridge');
const backup = require('../tools/backup');
const store = new Store({ root: ROOT });
// 游客身份（buvid / bili_ticket）缓存在 data 里，重启接着用
biliIdentity.load(path.join(ROOT, 'data', 'bili_guest.json'));

// ---------- B 站弹幕常驻桥 ----------
// 连接、重连、心跳都归它；这里只负责把收到的弹幕交给 store（走白名单和敏感词），
// 再把状态变化推给控制台。推送节流 800ms，弹幕一条一条刷的时候别把 SSE 打满。
let bridgeLastTouch = 0;
let bridgeLastState = '';
const bridge = new DanmakuBridge({
  onDanmaku: (m) => {
    const msg = store.pushDanmaku(m.text, m.name, 'bili', { uid: m.uid, admin: m.admin });
    return !!msg;
  },
  onStatus: (st) => {
    const now = Date.now();
    const urgent = st.state !== bridgeLastState;
    bridgeLastState = st.state;
    if (!urgent && now - bridgeLastTouch < 800) return;
    bridgeLastTouch = now;
    store.touch();
  },
});
store.attachBridge(bridge);

// ---------- 控制令牌 ----------
const TOKEN_FILE = path.join(ROOT, 'data', 'control.token');
let CONTROL_TOKEN = '';
try {
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  CONTROL_TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
} catch (e) {}
if (!CONTROL_TOKEN || CONTROL_TOKEN.length < 16) {
  CONTROL_TOKEN = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(TOKEN_FILE, CONTROL_TOKEN, 'utf8');
}

// ---------- 外部弹幕接入码 ----------
// 给外部弹幕源（DanmakuParty / B 站转发器）用的独立口令，跟控制令牌分开，
// 这样把接入码交给别人也只够发弹幕，动不了场景。
const EXT_KEY_FILE = path.join(ROOT, 'data', 'ext.key');
let EXT_KEY = '';
try { EXT_KEY = fs.readFileSync(EXT_KEY_FILE, 'utf8').trim(); } catch (e) {}
if (!EXT_KEY || EXT_KEY.length < 12) {
  EXT_KEY = 'ext_' + crypto.randomBytes(12).toString('hex');
  fs.writeFileSync(EXT_KEY_FILE, EXT_KEY, 'utf8');
}

function isLocal(req) {
  const ip = (req.socket.remoteAddress || '').replace('::ffff:', '');
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

/**
 * 按来源地址限速：同一个地址在 window 毫秒内超过 max 次就挡。
 * 各接口各记一本账（key），账本整体太大了就清空重记，极端情况下不至于吃光内存。
 */
const hitBooks = new Map();
function tooBusy(key, req, max, window) {
  const ip = (req.socket.remoteAddress || 'x').replace('::ffff:', '');
  const bookKey = key + '|' + ip;
  const now = Date.now();
  const arr = (hitBooks.get(bookKey) || []).filter((t) => now - t < window);
  arr.push(now);
  hitBooks.set(bookKey, arr);
  if (hitBooks.size > 5000) {
    for (const [k, v] of hitBooks) {
      if (!v.some((t) => now - t < window)) hitBooks.delete(k);
    }
    if (hitBooks.size > 5000) hitBooks.clear();
  }
  return arr.length > max;
}

// 外部推入限流：同一来源一秒内超过 15 条就挡掉，防有人拿接入码刷屏
const extHits = new Map();
function extBusy(req) {
  const ip = (req.socket.remoteAddress || 'x').replace('::ffff:', '');
  const now = Date.now();
  const arr = (extHits.get(ip) || []).filter((t) => now - t < 1000);
  arr.push(now);
  extHits.set(ip, arr);
  if (extHits.size > 500) extHits.clear(); // 极端情况下防止无限增长
  return arr.length > 15;
}

// ---------- SSE ----------
const sseClients = new Set();

store.subscribe((type, payload) => {
  const frame = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(frame); } catch (e) { sseClients.delete(res); }
  }
});

setInterval(() => {
  // 心跳，防止中间层把空闲连接掐掉
  for (const res of sseClients) {
    try { res.write(': ping\n\n'); } catch (e) { sseClients.delete(res); }
  }
}, 15000).unref();

// ---------- 工具 ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let data = '';
    let size = 0;
    let over = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      // 超了就只记一笔、把后面的数据丢掉，别掐连接：掐了对方拿到的是断线，不是「请求太大」
      if (size > limit) { over = true; data = ''; return; }
      data += chunk;
    });
    req.on('end', () => {
      if (over) return resolve(null);
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

function safeDecode(u) {
  try { return decodeURIComponent(u); } catch (e) { return null; }
}

function serveStatic(res, filePath, req) {
  let stat;
  try { stat = fs.statSync(filePath); } catch (e) { return false; }
  if (!stat.isFile()) return false;
  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  // 版本靠 ETag 认：文件一改，etag 就变，浏览器不会再拿旧的 js 顶着用
  const etag = 'W/"' + stat.size.toString(16) + '-' + Math.floor(stat.mtimeMs).toString(16) + '"';
  // 浏览器带着上次的 etag 来问「变没变」，没变就回 304，省得整个文件再传一遍
  const ims = req.headers['if-none-match'];
  if (!req.headers.range && ims && ims.split(',').map((s) => s.trim()).includes(etag)) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
    res.end();
    return true;
  }
  const range = req.headers.range;
  if (range && /^bytes=/.test(range)) {
    const parts = range.replace(/^bytes=/, '').split('-');
    let start = parseInt(parts[0], 10);
    let end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
    // bytes=-500 是「最后 500 字节」，不是「从开头 500 字节」
    if (parts[0] === '' && parts[1]) {
      start = stat.size - parseInt(parts[1], 10);
      if (start < 0) start = 0;
      end = stat.size - 1;
    }
    if (isNaN(start)) { start = 0; end = stat.size - 1; }
    if (isNaN(end) || end >= stat.size) end = stat.size - 1;
    if (start < 0) start = 0;
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return true;
    }
    res.writeHead(206, {
      'Content-Type': type,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Cache-Control': 'no-cache',
    });
    pipeFile(res, filePath, { start, end });
    return true;
  }
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-cache',
    'ETag': etag,
    'Last-Modified': stat.mtime.toUTCString(),
  });
  pipeFile(res, filePath);
  return true;
}

/** 读文件流进响应。文件中途被删、对方中途关页都会报错，接住就行，别让整个服务跟着倒 */
function pipeFile(res, filePath, opts) {
  let done = false;
  const finish = () => { if (!done) { done = true; try { res.destroy(); } catch (e) { /* 已经断了 */ } } };
  const rs = fs.createReadStream(filePath, opts);
  rs.on('error', finish);
  res.on('error', finish);
  res.on('close', () => { if (!rs.destroyed) rs.destroy(); });
  rs.pipe(res);
}

/**
 * 页面不缓存，并且把 __V__ 换成当前版本号。
 * 这样控制台里引的 control.js?v=0.13.1 每次升级都会变，浏览器不会再用旧的脚本。
 */
function servePage(res, name, req) {
  let html;
  try {
    html = fs.readFileSync(path.join(PUBLIC, name), 'utf8');
  } catch (e) {
    res.writeHead(500);
    return res.end('缺少页面文件 ' + name);
  }
  const v = String(store.state.version || '0');
  if (html.indexOf('__V__') >= 0) html = html.split('__V__').join(v);
  const body = Buffer.from(html, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
  });
  res.end(body);
}

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  // 整个处理过程包起来：任何一处抛错都只回 500，不能变成没人接的 Promise 拒绝把服务带崩
  try {
    await handle(req, res);
  } catch (e) {
    try {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: '服务内部出错：' + (e && e.message ? e.message : String(e)) });
      else res.destroy();
    } catch (e2) { /* 连接已经没了 */ }
  }
});

async function handle(req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { res.writeHead(400); return res.end('bad request'); }
  const p = safeDecode(url.pathname);
  if (p === null) { res.writeHead(400); return res.end('bad request'); }
  const method = req.method;

  // 页面
  if (method === 'GET' && (p === '/' || p === '/control')) return servePage(res, 'control.html', req);
  if (method === 'GET' && p === '/screen') return servePage(res, 'screen.html', req);
  if (method === 'GET' && p === '/wall') return servePage(res, 'wall.html', req);

  // 静态
  if (method === 'GET' && p.startsWith('/assets/')) {
    const f = path.join(PUBLIC, p.replace('/assets/', ''));
    if (!insideDir(f, PUBLIC)) { res.writeHead(403); return res.end(); }
    if (serveStatic(res, f, req)) return;
    res.writeHead(404); return res.end('not found');
  }

  // 名单 CSV 范例：全程序只放一份在根目录，控制台下载和发布包里用的是同一个文件，
  // 不会出现「网页上那份改了、包里那份还是老的」
  if (method === 'GET' && p === '/samples/names.csv') {
    if (serveStatic(res, path.join(ROOT, 'names-sample.csv'), req)) return;
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('范例文件没了，重新下载一份完整包');
  }

  // 媒体
  if (method === 'GET' && p.startsWith('/media/')) {
    const mediaRoot = path.join(ROOT, 'media');
    const f = path.join(mediaRoot, p.replace('/media/', ''));
    if (!insideDir(f, mediaRoot)) { res.writeHead(403); return res.end(); }
    if (serveStatic(res, f, req)) return;
    res.writeHead(404); return res.end('not found');
  }

  // 状态快照
  if (method === 'GET' && p === '/api/state') {
    return sendJson(res, 200, store.snapshot());
  }

  // 只报版本和启动时间。启动脚本靠它判断"跑着的这个是不是新代码"
  if (method === 'GET' && p === '/api/ping') {
    return sendJson(res, 200, {
      ok: true, app: 'NikkiStage',
      version: store.state.version,
      startedAt: store.state.startedAt,
      pid: process.pid,
    });
  }

  // 会话（仅本机可取控制令牌）
  if (method === 'GET' && p === '/api/session') {
    if (!isLocal(req)) return sendJson(res, 200, { local: false, token: null });
    return sendJson(res, 200, { local: true, token: CONTROL_TOKEN, extKey: EXT_KEY, port: PORT });
  }

  // 表情码表（key -> 本地图片地址），大屏和手机页共用
  if (method === 'GET' && p === '/api/emotes') {
    return sendJson(res, 200, { ok: true, map: store.emoteMap() });
  }

  // 搭配赛投票存档导出：每轮收票时已经自动存到 data/match-archive，
  // 这里读出来拼成 CSV 直接下载。带 ?id= 只导那一轮，不带就整份导。
  if (method === 'GET' && p === '/api/match/archive') {
    const t = url.searchParams.get('t') || '';
    if (!isLocal(req) && t !== CONTROL_TOKEN) {
      return sendJson(res, 403, { ok: false, error: '没有控制权限' });
    }
    const folder = url.searchParams.get('folder') || '';
    const id = url.searchParams.get('id') || '';
    const r = store.matchArchiveCsv(folder, id ? { id } : {});
    if (!r.ok) return sendJson(res, 404, r);
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': "attachment; filename=\"match-archive.csv\"; filename*=UTF-8''" + encodeURIComponent(r.name),
      'Cache-Control': 'no-store',
    });
    return res.end(r.csv);
  }

  // 公证抽奖的存档：控制台导出图片时要把那一轮的原件读回去（名单、种子、行情、结果）
  if (method === 'GET' && p === '/api/draw/fair/record') {
    const t = url.searchParams.get('t') || '';
    if (!isLocal(req) && t !== CONTROL_TOKEN) {
      return sendJson(res, 403, { ok: false, error: '没有控制权限' });
    }
    const runId = url.searchParams.get('runId') || '';
    const round = Number(url.searchParams.get('round') || 0);
    const rec = runId && round ? fairCore.loadRecord(ROOT, runId, round) : fairCore.loadLatest(ROOT);
    if (!rec) return sendJson(res, 404, { ok: false, error: '还没存过公证记录' });
    return sendJson(res, 200, { ok: true, rec });
  }

  // 一键备份：直接把 zip 甩给浏览器存盘，不落临时文件
  if (method === 'GET' && p === '/api/backup') {
    const t = url.searchParams.get('t') || '';
    if (!isLocal(req) && t !== CONTROL_TOKEN) {
      return sendJson(res, 403, { ok: false, error: '没有控制权限' });
    }
    try {
      if (store._saveNow) store._saveNow();   // 先把内存里的名单和中奖记录落盘，别打出一个旧的
      const r = backup.buildBackup(ROOT, store);
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="' + r.name + '"',
        'Content-Length': r.size,
        'Cache-Control': 'no-store',
      });
      return res.end(r.buffer);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: '打包失败：' + e.message });
    }
  }

  // 白名单完整名单（snapshot 里只放计数，名单用这个取）
  if (method === 'GET' && p === '/api/whitelist') {
    const w = store.whitelist;
    return sendJson(res, 200, {
      ok: true,
      mode: w.mode,
      total: w.people.length,
      people: w.people.slice(-500),
    });
  }

  // 外部弹幕接入：给桥脚本 / 转发器用
  if (method === 'GET' && p === '/api/ext/hello') {
    return sendJson(res, 200, {
      ok: true,
      app: 'NikkiStage',
      version: store.state.version,
      port: PORT,
      hint: 'POST /api/ext/danmaku，头里带 x-ns-key（旧的 x-nikki-key 也认）',
    });
  }
  if (method === 'POST' && p === '/api/ext/danmaku') {
    // 接入码头：新名字 x-ns-key 优先，旧的 x-nikki-key 还认，转发器不用跟着一起改
    const key = req.headers['x-ns-key'] || req.headers['x-nikki-key'] || '';
    if (key !== EXT_KEY && key !== CONTROL_TOKEN) {
      return sendJson(res, 403, { ok: false, error: '接入码不对' });
    }
    if (extBusy(req)) return sendJson(res, 429, { ok: false, error: '发得太快了' });
    const body = await readBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: '请求格式不对' });
    const list = Array.isArray(body.messages) ? body.messages.slice(0, 20) : [body];
    const out = [];
    let blocked = 0;
    for (const m of list) {
      const text = String((m && (m.text || m.content)) || '');
      if (!text.trim()) continue;
      const msg = store.pushDanmaku(
        text,
        (m && (m.name || m.user)) || '观众',
        (m && m.via) || 'ext',
        { uid: m && m.uid, admin: !!(m && m.admin) }
      );
      if (msg) out.push(msg.id); else blocked += 1;
    }
    if (!out.length) {
      return sendJson(res, 200, { ok: true, count: 0, blocked, note: blocked ? '被白名单或过滤挡住了' : '没有可发的弹幕' });
    }
    return sendJson(res, 200, { ok: true, count: out.length, blocked });
  }

  // SSE
  if (method === 'GET' && p === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    res.write(`event: state\ndata: ${JSON.stringify(store.snapshot())}\n\n`);
    sseClients.add(res);
    store.metrics.clients = sseClients.size;
    req.on('close', () => { sseClients.delete(res); store.metrics.clients = sseClients.size; });
    return;
  }

  // 控制指令
  if (method === 'POST' && p === '/api/cmd') {
    const body = await readBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: '请求格式不对' });
    const tokenOk = isLocal(req) || body.token === CONTROL_TOKEN;
    if (!tokenOk) return sendJson(res, 403, { ok: false, error: '没有控制权限' });
    const result = await store.command(body.cmd, body.args || {});
    return sendJson(res, result.ok === false ? 400 : 200, result);
  }

  // B 站连通性自检：真连一次弹幕服务器，几秒钟，结果只回给控制台
  if (method === 'POST' && p === '/api/bili/test') {
    const body = await readBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: '请求格式不对' });
    const tokenOk = isLocal(req) || body.token === CONTROL_TOKEN;
    if (!tokenOk) return sendJson(res, 403, { ok: false, error: '没有控制权限' });
    const roomId = String(body.roomId || store.bili.roomId || '').trim();
    if (!roomId) return sendJson(res, 400, { ok: false, error: '还没填直播间号' });
    try {
      const r = await biliTest.connectTest({ roomId, cookie: store.bili.cookie, sec: Number(body.sec) || 6 });
      return sendJson(res, 200, r);
    } catch (e) {
      return sendJson(res, 200, { ok: false, step: 'connect', message: '自检崩了：' + e.message });
    }
  }

  // 扫码登录：生成二维码（控制台画出来，手机 App 扫）
  if (method === 'POST' && p === '/api/bili/qr/start') {
    // 每要一次都要去 B 站开一张码，别让脚本一秒钟刷一百张
    if (tooBusy('qstart', req, 15, 60000)) return sendJson(res, 429, { ok: false, error: '要码太勤了，等一分钟再试' });
    const body = await readBody(req);
    const tokenOk = isLocal(req) || (body && body.token === CONTROL_TOKEN);
    if (!tokenOk) return sendJson(res, 403, { ok: false, error: '没有控制权限' });
    try {
      const q = await biliLogin.start();
      return sendJson(res, 200, { ok: true, url: q.url, key: q.key });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message });
    }
  }

  // 扫码登录：轮询结果，成功就直接把 cookie 存进 store
  if (method === 'POST' && p === '/api/bili/qr/poll') {
    // 正常两秒问一次，一分钟三十来次；给到九十，多开几个页面也不会被误伤
    if (tooBusy('qpoll', req, 90, 60000)) return sendJson(res, 429, { ok: false, status: 'error', error: '查得太勤了，慢一点' });
    const body = await readBody(req);
    const tokenOk = isLocal(req) || (body && body.token === CONTROL_TOKEN);
    if (!tokenOk) return sendJson(res, 403, { ok: false, error: '没有控制权限' });
    if (!body || !body.key) return sendJson(res, 400, { ok: false, error: '缺二维码 key' });
    try {
      const r = await biliLogin.poll(String(body.key));
      if (r.status === 'ok') {
        const cmd = store.command('bili', { action: 'set', cookie: r.cookie, uname: r.uname, hostUid: r.uid });
        // cookie 已经存进 store 了，不用再回给浏览器，少一处明文的凭证
        const out = Object.assign({}, r);
        delete out.cookie;
        return sendJson(res, 200, Object.assign({ ok: true }, out, { bili: cmd.bili }));
      }
      return sendJson(res, 200, Object.assign({ ok: true }, r));
    } catch (e) {
      return sendJson(res, 200, { ok: false, status: 'error', message: e.message });
    }
  }

  // 手机端
  // 手机端报名：这个口子不需要令牌，同一个地址一分钟最多报 20 次，防脚本刷名单
  if (method === 'POST' && p === '/api/wall/join') {
    if (tooBusy('join', req, 20, 60000)) return sendJson(res, 429, { ok: false, error: '操作太快了，歇会儿再试' });
    const body = await readBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: '请求格式不对' });
    return sendJson(res, 200, store.wallJoin(body.name));
  }
  // 手机端发弹幕：同一个地址一分钟最多 120 条（名单里另有按人限速，这是门口那一道）。
  // 原来写 30 条，一百来号人一起投票、又都走同一条隧道时，全被这一个数堵在门口；
  // 每人每轮的票数配额另有把关，门口的额度放宽到够一场投票用就行
  if (method === 'POST' && p === '/api/wall/send') {
    const body = await readBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: '请求格式不对' });
    // 主持人本机、或带着控制令牌来发的（远程控制台彩排）不吃门口这道限速，
    // 不然用作弊刷一百个编号，第三十一条就卡住了
    const trusted = isLocal(req) || body.token === CONTROL_TOKEN;
    if (!trusted && tooBusy('send', req, 120, 60000)) return sendJson(res, 429, { ok: false, error: '发得太快了，歇会儿再说' });
    const text = String(body.text || '');
    if (!text.trim()) return sendJson(res, 400, { ok: false, error: '说点什么吧' });
    if (text.length > 40) return sendJson(res, 400, { ok: false, error: '最多四十个字' });
    // ballot: 彩排用。手机页发的话不算弹幕票，但主持人想试投票链路时能顶一条
    // admin: 本机控制台发的那条算主持人自己发的，不受名单限制（彩排、试题都靠它）
    // cheat: 搭配赛彩排专用。控制台发的那条不看每人配额，一个人也能把整轮票走完，
    //        而且控制台会把它署名成「作弊」，大屏上一眼能看出是测试数据
    const msg = store.pushDanmaku(text, body.name, 'wall', {
      ballot: body.ballot === true,
      admin: isLocal(req),
      // 作弊票：本机直接认，在外面用控制台打开时凭控制令牌也认（令牌等于全场控制权，
      // 给不给无限票没有新的风险；不给的话主持人拿手机彩排就投不动）
      cheat: body.cheat === true && (isLocal(req) || body.token === CONTROL_TOKEN),
    });
    if (!msg) {
      const why = ({
        empty: '说点什么吧',
        whitelist: '不在名单里，弹幕上不了墙',
        banned: '这句里有被屏蔽的词',
        rate: '发得太快了，等一秒再来',
        dup: '刚发过一句一样的，隔几秒',
      })[store.dropReason] || '这条没发出去';
      return sendJson(res, 400, { ok: false, error: why, reason: store.dropReason || '' });
    }
    return sendJson(res, 200, { ok: true, msg });
  }
  if (method === 'POST' && p === '/api/wall/vote') {
    // 一分钟最多 20 次够点了（选错重选也够）；票本身还有一人一票把关，这是门口那一道
    if (tooBusy('vote', req, 20, 60000)) return sendJson(res, 429, { ok: false, error: '操作太快了，歇会儿再试' });
    const body = await readBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: '请求格式不对' });
    const r = store.wallVote(body.option, body.token);
    if (r.ok) r.voted = store.wallVoted(body.token);
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  // 线上分会场：给大屏一条能直接播的 m3u8。取不到就把原话带回去
  if (method === 'GET' && p === '/api/live/stream') {
    const room = url.searchParams.get('room') || store.bili.roomId;
    const force = url.searchParams.get('force') === '1';
    try {
      const info = await live.streamInfo(room, store.bili.cookie, force);
      return sendJson(res, 200, Object.assign({ ok: true }, info));
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e.message || '取不到直播流' });
    }
  }
  // 直播流模块：大屏把本机摄像头/采集卡清单报上来（要在屏上授权一次才能看到名字），控制台从这里取
  if (method === 'POST' && p === '/api/streams/devices') {
    const body = await readBody(req);
    if (body && Array.isArray(body.devices)) store.setStreamDevices(body.devices);
    return sendJson(res, 200, { ok: true });
  }
  if (method === 'GET' && p === '/api/streams/devices') {
    return sendJson(res, 200, { ok: true, devices: store.streamDevicesView() });
  }
  if (method === 'GET' && p === '/api/wall/info') {
    const s = store.snapshot();
    const token = url.searchParams.get('t') || '';
    return sendJson(res, 200, {
      vote: s.vote,
      participants: s.stats.participants,
      voted: store.wallVoted(token),
      danmakuSpeed: s.danmaku.speed,
      // 手机上也能看到谁中奖了，不用抬头盯大屏。只给名字和座号，别的不必给。
      winners: (s.winners || []).slice(-80).map((w) => ({
        name: w.name, seat: w.seat || '', round: w.round || 1,
      })),
      round: (s.draw && s.draw.round) || 0,
    });
  }

  // 搭配赛封面：控制台在本机浏览器里把视频截一帧传上来，落到
  // media/match/<文件夹>/_cover/<作品名>.jpg。不用 ffmpeg——浏览器本来就会解码
  if (method === 'POST' && p === '/api/match/cover') {
    const body = await readBody(req, 8 * 1024 * 1024);
    if (!body) return sendJson(res, 413, { ok: false, error: '这张图太大了，压小一点再传' });
    if (!isLocal(req) && body.token !== CONTROL_TOKEN) return sendJson(res, 403, { ok: false, error: '没有控制权限' });
    const folder = String(body.folder || '');
    const file = String(body.file || '');
    const grabbed = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.dataUrl || ''));
    if (!grabbed) return sendJson(res, 400, { ok: false, error: '要一张 jpeg 或 png 的 base64 图片' });
    if (!folder || folder.includes('..') || /[\\/]/.test(folder)) return sendJson(res, 400, { ok: false, error: '文件夹名不对' });
    if (!file || file.includes('..') || /[\\/]/.test(file)) return sendJson(res, 400, { ok: false, error: '文件名不对' });
    const dir = path.join(ROOT, 'media', 'match', folder);
    const src = path.join(dir, file);
    if (!insideDir(src, dir) || !fs.existsSync(src)) return sendJson(res, 404, { ok: false, error: '找不到这个视频' });
    const base = file.replace(/\.[^.]+$/, '');
    const ext = grabbed[1] === 'jpeg' ? '.jpg' : '.' + grabbed[1];
    const coverName = base + ext;
    try {
      fs.mkdirSync(path.join(dir, '_cover'), { recursive: true });
      fs.writeFileSync(path.join(dir, '_cover', coverName), Buffer.from(grabbed[2], 'base64'));
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: '封面写不进去：' + e.message });
    }
    const r = store._matchSetCover(file, '_cover/' + coverName);
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  // 大屏回报播放状态
  if (method === 'POST' && p === '/api/report') {
    const body = await readBody(req);
    if (body) store.reportPlayback(body);
    return sendJson(res, 200, { ok: true });
  }

  // 媒体刷新（会顺带在后台预转 PPT）。只许本机，或者带着控制令牌的
  if (method === 'POST' && p === '/api/refresh') {
    const body = await readBody(req);
    if (!isLocal(req) && (!body || body.token !== CONTROL_TOKEN)) {
      return sendJson(res, 403, { ok: false, error: '没有控制权限' });
    }
    return sendJson(res, 200, { ok: true, media: store.refreshMedia() });
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404');
}

/** 路径必须落在目录里面（含目录本身）。光比前缀不够：/x/public-x 也能过 /x/public 的前缀 */
function insideDir(f, dir) {
  const rel = path.relative(dir, f);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function lanIps() {
  const out = [];
  const skip = /vethernet|virtual|vmware|vmnet|hyper-v|wsl|docker|tailscale|zerotier|radmin|tap|tun|loopback/i;
  const ifs = os.networkInterfaces();
  for (const k in ifs) {
    if (skip.test(k)) continue;
    for (const a of ifs[k] || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  // 192.168 开头的最像家里/会场的内网地址，排前面
  return out.sort((a, b) => (b.startsWith('192.168.') ? 1 : 0) - (a.startsWith('192.168.') ? 1 : 0));
}

server.listen(PORT, '0.0.0.0', () => {
  const ip = lanIps()[0] || '127.0.0.1';
  console.log('==============================================');
  const V = store.state;
  const banner = 'NikkiStage v' + V.version + (V.versionLabel ? '（' + V.versionLabel + '）' : '')
    + (V.versionDate ? '  ' + V.versionDate : '') + (V.author ? '  作者 ' + V.author : '');
  console.log('  ' + banner + '  ' + (V.title || ''));
  console.log('  控制台  http://127.0.0.1:' + PORT + '/');
  console.log('  大  屏  http://127.0.0.1:' + PORT + '/screen');
  console.log('  手机端  http://' + ip + ':' + PORT + '/wall');
  console.log('==============================================');
});

process.on('SIGINT', () => { try { bridge.stop(); } catch (e) {} store._saveNow(); process.exit(0); });
process.on('SIGTERM', () => { try { bridge.stop(); } catch (e) {} store._saveNow(); process.exit(0); });
