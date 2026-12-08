'use strict';
/**
 * B 站直播弹幕探针
 *   连进一个真实直播间，数一数弹幕到底有多快，顺便可以灌进本地大屏做真实压测。
 *
 * 用法：
 *   node tools/bili_probe.js --room 6 --sec 60            # 只统计，不灌本地
 *   node tools/bili_probe.js --room 6 --sec 60 --post     # 统计 + 实时灌进本地大屏
 *   node tools/bili_probe.js --room 6 --sec 60 --post --json devlog/probe.json
 *
 * 说明：
 *   - 匿名连接（uid 0）。只收弹幕，不解码视频，不登录。
 *   - protover 3 的包是 brotli 压缩的，用 node 自带 zlib 解。
 *   - getDanmuInfo 现在要 wbi 签名，拿不到就不拿了，直接用公共弹幕服务器。
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { connectWS } = require('./wsraw');

const ROOT = path.resolve(__dirname, '..');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return (v && !v.startsWith('--')) ? v : true;
}

const ROOM = String(arg('room', '6'));
const SEC = Math.max(10, Number(arg('sec', 60)) || 60);
const POST = !!arg('post', false);
const PROTOVER = Number(arg('proto', 3)) || 3;
const JSON_OUT = arg('json', '');

const PORT = Number(process.env.NIKKI_STAGE_PORT || process.env.NIKKI_PORT || 18920);
const HOST = 'http://127.0.0.1:' + PORT;

function get(url, opts) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, Object.assign({
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
        Referer: 'https://live.bilibili.com/',
      },
    }, opts || {}), (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('不是 JSON：' + data.slice(0, 120))); }
      });
    });
    req.on('error', reject);
    req.setTimeout(12000, () => { req.destroy(new Error('超时')); });
  });
}

// ---------- 弹幕协议 ----------
function encode(op, body) {
  const buf = Buffer.from(body == null ? '' : String(body), 'utf8');
  const head = Buffer.alloc(16);
  head.writeUInt32BE(16 + buf.length, 0);
  head.writeUInt16BE(16, 4);
  head.writeUInt16BE(1, 6);      // 发出去的包不加压
  head.writeUInt32BE(op, 8);
  head.writeUInt32BE(1, 12);
  return Buffer.concat([head, buf]);
}

/** 把一帧拆成 [{op, ver, json}]，压缩包会递归解开 */
function parseFrame(buf) {
  const out = [];
  let off = 0;
  while (off + 16 <= buf.length) {
    const total = buf.readUInt32BE(off);
    const headLen = buf.readUInt16BE(off + 4);
    const ver = buf.readUInt16BE(off + 6);
    const op = buf.readUInt32BE(off + 8);
    if (total < 16 || off + total > buf.length) break;
    const body = buf.slice(off + headLen, off + total);
    off += total;
    if (op === 5 && (ver === 2 || ver === 3)) {
      let raw;
      try {
        raw = ver === 3 ? zlib.brotliDecompressSync(body) : zlib.inflateSync(body);
      } catch (e) { continue; }
      out.push(...parseFrame(raw));
    } else if (op === 5) {
      const s = body.toString('utf8');
      if (s.trim()) {
        try { out.push({ op, ver, json: JSON.parse(s) }); } catch (e) { /* 拼包的情况少见，跳过 */ }
      }
    } else {
      out.push({ op, ver, body });
    }
  }
  return out;
}

// ---------- 转发到本地大屏 ----------
let extKey = '';
try { extKey = fs.readFileSync(path.join(ROOT, 'data', 'ext.key'), 'utf8').trim(); } catch (e) {}

const queue = [];
let reqThisSec = 0;
let reqTickAt = Date.now();
let posted = 0;
let postErr = 0;

function flush() {
  if (!POST || !queue.length || !extKey) return;
  const now = Date.now();
  if (now - reqTickAt > 1000) { reqThisSec = 0; reqTickAt = now; }
  if (reqThisSec >= 12) return;   // 别撞本地 15 次/秒的闸

  const batch = queue.splice(0, 20);
  reqThisSec += 1;
  const payload = JSON.stringify({ messages: batch });
  const req = http.request(HOST + '/api/ext/danmaku', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
      'x-nikki-key': extKey,
    },
  }, (res) => {
    let d = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { d += c; });
    res.on('end', () => {
      if (res.statusCode === 200) posted += batch.length;
      else postErr += 1;
    });
  });
  req.on('error', () => { postErr += 1; });
  req.end(payload);
}
setInterval(flush, 100).unref();

// ---------- 统计 ----------
const perSec = [];
let bucket = 0;
let secStart = Date.now();
const senders = new Set();
const samples = Object.create(null);
const cmds = Object.create(null);
let total = 0;

function tick() {
  const now = Date.now();
  if (now - secStart >= 1000) {
    perSec.push(bucket);
    bucket = 0;
    secStart = now;
  }
}

// ---------- WBI 签名（拿 token 用，匿名也能签） ----------
const MIXIN_TABLE = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52];

async function mixinKey() {
  const nav = await get('https://api.bilibili.com/x/web-interface/nav', {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
      Referer: 'https://www.bilibili.com/',
    },
  });
  const w = nav && nav.data && nav.data.wbi_img;
  if (!w) throw new Error('拿不到 wbi 密钥');
  const img = w.img_url.split('/').pop().split('.')[0];
  const sub = w.sub_url.split('/').pop().split('.')[0];
  const raw = img + sub;
  return MIXIN_TABLE.map((i) => raw[i] || '').join('').slice(0, 32);
}

async function signedQuery(params) {
  const mix = await mixinKey();
  const all = Object.assign({}, params, { wts: Math.floor(Date.now() / 1000) });
  const q = Object.keys(all).sort().map((k) => {
    const v = String(all[k]).replace(/[!'()*]/g, '');
    return encodeURIComponent(k) + '=' + encodeURIComponent(v);
  }).join('&');
  const w_rid = require('crypto').createHash('md5').update(q + mix).digest('hex');
  return q + '&w_rid=' + w_rid;
}

async function main() {
  console.log('[probe] 解析房间 ' + ROOM + ' …');
  const init = await get('https://api.live.bilibili.com/room/v1/Room/room_init?id=' + ROOM);
  if (!init || init.code !== 0) throw new Error('room_init 失败：' + JSON.stringify(init).slice(0, 160));
  const real = init.data.room_id;
  console.log('[probe] 真实房间号 ' + real + '，直播状态 ' + (init.data.live_status === 1 ? '在播' : '未开播'));

  // 拉一次房间信息，只为打印标题
  let title = '';
  try {
    const info = await get('https://api.live.bilibili.com/room/v1/Room/get_info?room_id=' + real);
    if (info && info.code === 0) title = info.data.title;
  } catch (e) {}

  // 弹幕服务器和 token 都要签名，匿名的 token 也能拿到
  let wsHost = 'broadcastlv.chat.bilibili.com';
  let wsPort = 443;
  let token = '';
  try {
    const q = await signedQuery({ id: real, type: 0 });
    const dm = await get('https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?' + q);
    if (dm && dm.code === 0) {
      token = (dm.data.token || '');
      const h = (dm.data.host_list || []).find((x) => x.wss_port) || (dm.data.host_list || [])[0];
      if (h) { wsHost = h.host; wsPort = h.wss_port || 443; }
      console.log('[probe] 拿到 token（' + token.slice(0, 8) + '…），弹幕服务器 ' + wsHost + ':' + wsPort);
    } else {
      console.log('[probe] getDanmuInfo 没成功：' + JSON.stringify(dm).slice(0, 120));
    }
  } catch (e) {
    console.log('[probe] 签名/getDanmuInfo 失败：' + e.message + '，退回公共服务器');
  }

  let authed = false;
  const timer = setInterval(tick, 200);

  // 灌之前先把本地计数器归零，不然报出来的是上一轮的累计值
  if (POST) {
    http.request(HOST + '/api/cmd', { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (r) => {
      r.resume();
    }).end(JSON.stringify({ cmd: 'danmaku_ctl', args: { action: 'reset_metrics' } }));
    await new Promise((r) => setTimeout(r, 300));
  }

  const done = () => new Promise((resolve) => {
    authed = false;
    const ws = connectWS(wsHost, wsPort, '/sub');
    let authTimer = setTimeout(() => {
      if (!authed) {
        console.log('[probe] 8 秒没收到认证回执，判定连接被踢，准备重连');
        try { ws.close(); } catch (e) {}
        resolve('retry');
      }
    }, 8000);

    ws.on('open', () => {
      console.log('[probe] socket 已开，发认证包（protover ' + PROTOVER + '）');
      ws.send(encode(7, JSON.stringify({
        uid: 0, roomid: real, protover: PROTOVER, platform: 'web', type: 2, key: token,
      })));
      ws.send(encode(2, ''));
    });

    ws.on('message', (buf) => {
      for (const p of parseFrame(buf)) {
        if (p.op === 8) {
          authed = true;
          if (authTimer) { clearTimeout(authTimer); authTimer = null; }
          console.log('[probe] 已连上弹幕流，开始统计 ' + SEC + ' 秒');
        } else if (p.op === 5 && p.json && p.json.cmd) {
          const cmd = p.json.cmd;
          cmds[cmd] = (cmds[cmd] || 0) + 1;
          if (cmd.startsWith('DANMU_MSG')) {
            total += 1;
            bucket += 1;
            const info = p.json.info || [];
            const text = String((info[1]) || '');
            const user = info[2] || [];
            if (user[0] != null) senders.add(user[2] ? user[2] : 'u' + user[0]);
            const uid = user[0] != null ? user[0] : 0;
            const name = String(user[1] || '观众');
            if (text) {
              samples[text.slice(0, 24)] = (samples[text.slice(0, 24)] || 0) + 1;
              if (POST) queue.push({ text, name, uid, via: 'ext' });
            }
          }
        }
      }
    });

    ws.on('error', (e) => console.log('[probe] 连接出错', e && e.message));
    ws.on('close', (e) => console.log('[probe] 连接关闭 code=' + (e && e.code) + ' reason=' + (e && e.reason)));

    // 心跳
    const hb = setInterval(() => {
      try { if (ws.readyState() === 1) ws.send(encode(2, '')); } catch (e) {}
    }, 30000);

    setTimeout(() => {
      clearInterval(timer);
      clearInterval(hb);
      if (authTimer) clearTimeout(authTimer);
      try { ws.close(); } catch (e) {}
      resolve('ok');
    }, SEC * 1000);
  });

  let tries = 0;
  let status = 'retry';
  while (status === 'retry' && tries < 4) {
    tries += 1;
    status = await done();
    if (status === 'retry') {
      await new Promise((r) => setTimeout(r, 1500));
      // 重连要重新拿 token，老 token 用一次就作废了
      try {
        const q2 = await signedQuery({ id: real, type: 0 });
        const dm2 = await get('https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?' + q2);
        if (dm2 && dm2.code === 0 && dm2.data.token) token = dm2.data.token;
      } catch (e) {}
    }
  }
  clearInterval(timer);
  // 把最后一秒补进去
  const avg = perSec.length ? perSec.reduce((a, b) => a + b, 0) / perSec.length : 0;
  const sorted = perSec.slice().sort((a, b) => a - b);
  const p95 = sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : 0;
  const peak = sorted.length ? sorted[sorted.length - 1] : 0;
  const top = Object.keys(samples).sort((a, b) => samples[b] - samples[a]).slice(0, 8)
    .map((t) => ({ text: t, n: samples[t] }));

  let server = null;
  if (POST) {
    try {
      const s = await new Promise((resolve) => {
        http.get(HOST + '/api/state', (res) => {
          let d = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { d += c; });
          res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { resolve(null); } });
        }).on('error', () => resolve(null));
      });
      if (s) server = { metrics: s.metrics, perf: s.perf || null, policy: s.policy };
    } catch (e) {}
  }

  const report = {
    at: new Date().toISOString(),
    room: real,
    title,
    sec: SEC,
    total,
    avgPerSec: Number(avg.toFixed(2)),
    peakPerSec: peak,
    p95PerSec: p95,
    senders: senders.size,
    authed,
    topCmds: Object.keys(cmds).sort((a, b) => cmds[b] - cmds[a]).slice(0, 6).map((c) => c + ':' + cmds[c]),
    topTexts: top,
    posted,
    postErr,
    server,
  };

  console.log('\n================ 结果 ================');
  console.log('房间       ' + real + '  ' + (title || ''));
  console.log('统计时长   ' + SEC + ' 秒');
  console.log('弹幕总数   ' + total + ' 条');
  console.log('平均条速   ' + report.avgPerSec + ' 条/秒');
  console.log('峰值条速   ' + peak + ' 条/秒（最高的那一秒）');
  console.log('95% 分位   ' + p95 + ' 条/秒');
  console.log('发言人     ' + senders.size + ' 个');
  if (top.length) console.log('出现最多   ' + top.slice(0, 3).map((t) => t.text + '×' + t.n).join(' / '));
  if (POST) {
    console.log('已灌本地   ' + posted + ' 条，失败 ' + postErr + ' 次');
    if (server && server.metrics) {
      console.log('大屏侧     收到 ' + server.metrics.in + '，推给屏幕 ' + server.metrics.out
        + '，峰值 ' + server.metrics.peakOut + ' 条/秒');
    }
    if (server && server.perf) {
      console.log('大屏帧率   ' + server.perf.fps + ' fps，主线程卡顿 ' + server.perf.lag + 'ms，屏上 ' + server.perf.nodes + ' 条');
    }
  }
  console.log('=====================================\n');

  if (JSON_OUT) {
    const f = path.resolve(ROOT, JSON_OUT);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(report, null, 2), 'utf8');
    console.log('[probe] 结果写到 ' + f);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error('[probe] 失败：' + e.message);
  process.exit(1);
});
