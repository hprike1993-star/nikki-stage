#!/usr/bin/env node
'use strict';
/**
 * 弹幕桥 —— 把外部弹幕源接进大屏总控
 *
 * 总控自己只管收：任何东西只要能 POST /api/ext/danmaku，大屏就会飘。
 * 这个脚本负责「把别人的弹幕抓过来」，支持两种源：
 *
 *   1) Socket.IO（DanmakuParty、各种年会墙都是这个）
 *      node tools/danmaku_bridge.js --socketio http://192.168.1.9:8000 --event danmaku
 *      不知道事件名就先加 --probe 看一眼它到底发什么
 *
 *   2) 普通 HTTP 接口（B 站中转器、自己写的转发器都可以）
 *      node tools/danmaku_bridge.js --poll http://127.0.0.1:8080/api/messages --interval 1000
 *
 * 零依赖：用的是 Node 自带的 WebSocket 和 fetch，不用 npm install。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

/* ---------- 命令行 ---------- */
const argv = process.argv.slice(2);
const opt = { _flags: new Set() };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const eq = a.indexOf('=');
  if (eq > 0) {
    opt[a.slice(2, eq)] = a.slice(eq + 1);
  } else {
    const k = a.slice(2);
    const nxt = argv[i + 1];
    if (nxt && !nxt.startsWith('--')) { opt[k] = nxt; i++; }
    else opt._flags.add(k);
  }
}
const flag = (k) => opt._flags.has(k);

const TARGET = (opt.to || 'http://127.0.0.1:18920').replace(/\/+$/, '');
const POLL_URL = opt.poll || '';
const SIO_URL = opt.socketio || opt['socket-io'] || '';
const EVENT = opt.event || 'danmaku';
const INTERVAL = Math.max(300, Number(opt.interval || 1000));

function readKey() {
  if (opt.key) return String(opt.key).trim();
  try { return fs.readFileSync(path.join(ROOT, 'data', 'ext.key'), 'utf8').trim(); } catch (e) {}
  return '';
}
const KEY = readKey();

function log(...a) {
  const d = new Date();
  const t = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
  console.log('[' + t + ']', ...a);
}

if (!POLL_URL && !SIO_URL) {
  console.log(`
用法：node tools/danmaku_bridge.js <源> [参数]

  --socketio <url>    连 Socket.IO 服务（DanmakuParty 之类）
  --event <名字>      事件名，默认 danmaku；不确定就加 --probe 看日志
  --poll <url>        轮询一个返回 JSON 的接口（数组，或者 {data:[...]}）
  --interval <毫秒>   轮询间隔，默认 1000
  --to <url>          总控地址，默认 http://127.0.0.1:18920
  --key <接入码>      默认读 data/ext.key
  --probe             只打印收到的事件，不转发，用来摸事件名

例：
  node tools/danmaku_bridge.js --socketio http://127.0.0.1:8000 --probe
  node tools/danmaku_bridge.js --socketio http://127.0.0.1:8000 --event danmaku
`);
  process.exit(1);
}
if (!KEY) {
  log('没读到接入码：data/ext.key 不存在，或者用 --key 传一个');
  process.exit(1);
}

/* ---------- 推给总控 ---------- */
const seen = new Set();
function remember(id) {
  if (!id) return false;
  if (seen.has(String(id))) return true;
  seen.add(String(id));
  if (seen.size > 2000) seen.clear();
  return false;
}

async function push(text, name, via, id, uid) {
  const t = String(text || '').replace(/[\r\n\t]/g, ' ').trim();
  if (!t) return;
  if (remember(id)) return;
  const payload = { text: t, name: name || '观众', via: via || 'ext' };
  if (uid) payload.uid = String(uid);
  try {
    const r = await fetch(TARGET + '/api/ext/danmaku', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-nikki-key': KEY },
      body: JSON.stringify(payload),
    });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      log('被总控挡了：' + (j.error || r.status));
    } else {
      const j = await r.json().catch(() => ({}));
      if (j && j.blocked) log('总控拦下 ' + j.blocked + ' 条（多半是不在名单）');
    }
  } catch (e) {
    log('推不进去：' + e.message);
  }
}

/* ---------- 把各种各样的事件整理成 {text, name, id, uid} ---------- */
function normalize(data) {
  if (typeof data === 'string') return { text: data, name: '观众' };
  if (!data || typeof data !== 'object') return null;
  if (Array.isArray(data)) return normalize(data[0]);
  const user = (data.user && typeof data.user === 'object') ? data.user : null;
  const text = data.text || data.content || data.message || data.msg || data.danmaku || data.body || '';
  const name = data.name || data.nickname || data.nick || data.username ||
    (typeof data.user === 'string' ? data.user : '') ||
    (user && (user.name || user.nickname)) || '观众';
  const uid = data.uid || data.user_id || data.uid_str ||
    (user && (user.uid || user.id)) || '';
  const id = data.id || data.msg_id || data.message_id || data.uuid || data.ts || data.timestamp ||
    (text ? String(text) + '|' + String(uid || name) : null);
  return { text: String(text), name: String(name), id, uid: uid ? String(uid) : '' };
}

/* ---------- 源一：Socket.IO ---------- */
function connectSocketIo(base) {
  const u = new URL(base);
  const proto = u.protocol === 'https:' ? 'wss:' : 'ws:';
  const sioPath = (opt.path || '/socket.io/').replace(/\/?$/, '/');
  const url = proto + '//' + u.host + sioPath + '?EIO=4&transport=websocket';
  log('连 Socket.IO：' + url);

  let ws;
  try {
    ws = new WebSocket(url);
  } catch (e) {
    log('WebSocket 建不起来：' + e.message + '（Node 需要 22 以上）');
    return scheduleReconnect(base);
  }

  ws.addEventListener('open', () => log('通道已建立，等握手'));
  ws.addEventListener('error', () => log('连接出错'));
  ws.addEventListener('close', () => { log('连接断了，3 秒后重连'); scheduleReconnect(base); });
  ws.addEventListener('message', (ev) => {
    const raw = typeof ev.data === 'string' ? ev.data : '';
    if (!raw) return;
    for (const pkt of raw.split('\x1e')) handlePacket(pkt);
  });

  function send(s) { try { ws.send(s); } catch (e) {} }

  function handlePacket(pkt) {
    if (!pkt) return;
    const type = pkt.slice(0, 2);
    if (pkt[0] === '0') {
      // engine.io 握手，回一个 connect
      send('40');
      log('握手完成' + (flag('verbose') ? ' ' + pkt.slice(1) : ''));
      return;
    }
    if (pkt[0] === '2') { send('3'); return; }          // ping -> pong
    if (type === '40') { log('Socket.IO 已连接，开始收「' + EVENT + '」'); return; }
    if (type === '41') { log('服务端要求断开'); return; }
    if (type === '42') {
      let arr;
      try { arr = JSON.parse(pkt.slice(2)); } catch (e) { return; }
      const name = Array.isArray(arr) ? arr[0] : '';
      const data = Array.isArray(arr) ? arr[1] : null;
      if (flag('probe')) {
        log('事件 ' + name + '：' + JSON.stringify(data).slice(0, 240));
        return;
      }
      if (name !== EVENT) return;
      const n = normalize(data);
      if (n) push(n.text, n.name, 'sio', n.id, n.uid);
    }
  }
}

let reconnectTimer = null;
function scheduleReconnect(base) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectSocketIo(base);
  }, 3000);
}

/* ---------- 源二：HTTP 轮询 ---------- */
let lastStamp = '';
async function pollOnce() {
  try {
    const r = await fetch(POLL_URL, { headers: { Accept: 'application/json' } });
    if (!r.ok) { log('源返回 ' + r.status); return; }
    let j = await r.json();
    const list = Array.isArray(j) ? j
      : (j && Array.isArray(j.data) ? j.data
        : (j && Array.isArray(j.messages) ? j.messages
          : (j && Array.isArray(j.recent) ? j.recent : [])));
    if (!list.length) return;
    // 首次只记位置，不把历史全部倒上去
    const firstRun = !lastStamp;
    const picked = [];
    for (const it of list) {
      const n = normalize(it);
      if (!n) continue;
      if (n.id && String(n.id) === lastStamp) continue;
      picked.push(n);
    }
    if (picked.length) lastStamp = String(picked[picked.length - 1].id || '');
    if (firstRun) { log('首次连接，跳过 ' + picked.length + ' 条历史'); return; }
    for (const n of picked) await push(n.text, n.name, 'poll', n.id, n.uid);
  } catch (e) {
    log('轮询失败：' + e.message);
  }
}

/* ---------- 起 ---------- */
(async () => {
  // 先确认总控在不在
  try {
    const r = await fetch(TARGET + '/api/ext/hello');
    const j = await r.json();
    log('总控在线：' + j.app + ' v' + j.version);
  } catch (e) {
    log('连不上总控 ' + TARGET + '，先把服务开起来');
    process.exit(1);
  }

  if (SIO_URL) connectSocketIo(SIO_URL);
  if (POLL_URL) {
    log('轮询 ' + POLL_URL + '，每 ' + INTERVAL + ' 毫秒一次');
    pollOnce();
    setInterval(pollOnce, INTERVAL);
  }
})();

process.on('SIGINT', () => {
  log('收工');
  process.exit(0);
});
