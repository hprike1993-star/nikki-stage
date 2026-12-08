'use strict';
/**
 * B 站身份：游客 buvid、bili_ticket、cookie 合并。
 *
 * 为什么要单独一个文件：
 *   以前不带 cookie 就直接请求接口，B 站每次给一个新面孔，风控看着就是「没有身份的脚本」，
 *   表现是随机 -352、连上了被优先踢、认证包里的 uid 永远是 0。
 *   现在先把「游客身份证」办齐：buvid3 / buvid4 从 finger/spi 拿，bili_ticket 用
 *   HMAC 签名换（3 天有效），再跟用户自己的 cookie 合并 —— 用户有的字段优先，缺的用游客的补。
 *
 * 缓存落在 data/bili_guest.json：buvid 7 天有效，ticket 到期前自动续，重启不用重新办。
 * 这个文件不含账号凭证，丢了也无所谓，下次自动重新拿。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

// 和 bili_test 保持一致：这个"残缺"的 UA 反而不会被判成伪装脚本
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

// bili_ticket 的签名密钥，B 站前端里写死的
const TICKET_KEY = 'XgwSnGZ1p';
const GUEST_TTL_MS = 7 * 86400000;
const TICKET_SAFE_MS = 3600000;   // 提前一小时续，别卡在开场前过期

const cache = { guest: null, ticket: null, file: '', lastErr: '' };

function request(method, url, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const h = Object.assign({ 'User-Agent': UA, Referer: 'https://www.bilibili.com/' }, headers || {});
    if (body != null) h['Content-Length'] = Buffer.byteLength(body);
    const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method, headers: h }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('接口返回的不是 JSON')); }
      });
    });
    req.on('error', (e) => reject(new Error('网络不通：' + e.message)));
    req.setTimeout(10000, () => req.destroy(new Error('接口超时')));
    if (body != null) req.write(body);
    req.end();
  });
}

function load(file) {
  if (file) cache.file = file;
  if (!cache.file || cache.guest || cache.ticket) return;
  try {
    const raw = JSON.parse(fs.readFileSync(cache.file, 'utf8'));
    if (raw && raw.guest && raw.guest.buvid3) cache.guest = raw.guest;
    if (raw && raw.ticket && raw.ticket.value) cache.ticket = raw.ticket;
  } catch (e) { /* 第一次跑没有文件，正常 */ }
}

function save() {
  if (!cache.file) return;
  try {
    fs.mkdirSync(path.dirname(cache.file), { recursive: true });
    fs.writeFileSync(cache.file, JSON.stringify({ guest: cache.guest, ticket: cache.ticket }, null, 2), 'utf8');
  } catch (e) { /* 存不下也不影响本次运行 */ }
}

/** 游客身份证：buvid3 + buvid4 是 B 站认人的主键，_uuid 是配套的指纹 */
async function guest(force) {
  load();
  if (!force && cache.guest && Date.now() - cache.guest.at < GUEST_TTL_MS) return cache.guest;
  const r = await request('GET', 'https://api.bilibili.com/x/frontend/finger/spi');
  if (!r || r.code !== 0 || !r.data || !r.data.b_3) throw new Error('拿不到游客身份（' + ((r && r.message) || '返回结构变了') + '）');
  const uuid = crypto.randomUUID().toUpperCase() + String(Math.floor(Math.random() * 90000) + 10000) + 'infoc';
  cache.guest = {
    buvid3: String(r.data.b_3),
    buvid4: String(r.data.b_4 || ''),
    nut: Math.floor(Date.now() / 1000),
    uuid,
    at: Date.now(),
  };
  save();
  return cache.guest;
}

/** bili_ticket：不带它，部分接口会当成可疑请求直接 -352 */
async function ticket() {
  load();
  if (cache.ticket && cache.ticket.exp - TICKET_SAFE_MS > Date.now()) return cache.ticket.value;
  const ts = Math.floor(Date.now() / 1000);
  const hex = crypto.createHmac('sha256', TICKET_KEY).update('ts' + ts).digest('hex');
  const url = 'https://api.bilibili.com/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket'
    + '?key_id=ec02&hexsign=' + hex + '&context%5Bts%5D=' + ts + '&csrf=';
  const r = await request('POST', url, { 'Content-Length': 0 }, '');
  if (!r || r.code !== 0 || !r.data || !r.data.ticket) throw new Error('拿不到 bili_ticket（' + ((r && r.message) || '返回结构变了') + '）');
  cache.ticket = {
    value: String(r.data.ticket),
    exp: Date.now() + Math.max(3600, Number(r.data.ttl) || 259200) * 1000,
  };
  save();
  return cache.ticket.value;
}

/** 拆 cookie 字符串，保留顺序，值里的 = 不动 */
function parse(cookie) {
  const out = [];
  String(cookie || '').split(';').forEach((seg) => {
    const s = seg.trim();
    if (!s) return;
    const i = s.indexOf('=');
    if (i <= 0) return;
    out.push([s.slice(0, i).trim(), s.slice(i + 1)]);
  });
  return out;
}

function stringify(pairs) {
  return pairs.map(([k, v]) => k + '=' + v).join('; ');
}

/**
 * 用户 cookie + 游客身份证 = 实际发出去的 cookie。
 * 用户有的字段一个都不覆盖（buvid3 尤其不能换，换了等于换个人）。
 */
async function effective(userCookie) {
  const pairs = parse(userCookie);
  const have = new Set(pairs.map(([k]) => k));
  const add = (k, v) => { if (!have.has(k) && v) { pairs.push([k, String(v)]); have.add(k); } };

  let g = null;
  try { g = await guest(); } catch (e) { cache.lastErr = e.message; }
  if (g) {
    add('buvid3', g.buvid3);
    add('buvid4', g.buvid4);
    add('b_nut', g.nut);
    add('_uuid', g.uuid);
    // buvid_fp 是设备指纹，B 站不校验得很死，填 buvid3 的 md5 就够用
    add('buvid_fp', crypto.createHash('md5').update(g.buvid3).digest('hex'));
  }
  try {
    const t = await ticket();
    add('bili_ticket', t);
    if (cache.ticket) add('bili_ticket_expires', Math.floor(cache.ticket.exp / 1000));
  } catch (e) { cache.lastErr = e.message; }

  return stringify(pairs);
}

/** WS 认证包里要带 buvid，不然服务端只当匿名客户端 */
function buvidOf(cookie) {
  const p = parse(cookie).find(([k]) => k === 'buvid3');
  return p ? p[1] : '';
}

/**
 * 登录态的真实 uid，从 cookie 的 DedeUserID 取。
 *
 * 2026-12-08 踩的坑：getDanmuInfo 返回的 data 里已经没有 uid 字段了（以前有），
 * 代码回退成 0 发认证包，而 token 是用 SESSDATA 换的、绑在账号上——uid=0 对不上，
 * 服务端认证完一秒内就把连接剪了。游客态 uid 本来就是 0，所以「游客反而能连」。
 */
function uidOf(cookie) {
  const p = parse(cookie).find(([k]) => k === 'DedeUserID');
  const n = p ? Number(p[1]) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function hasLogin(cookie) {
  return /(^|;\s*)SESSDATA=[^;]+/.test(String(cookie || ''));
}

/** 问一下 nav：这个 cookie 到底认不认得出来，认出来是谁 */
async function whoami(cookie) {
  const ck = await effective(cookie).catch(() => String(cookie || ''));
  const r = await request('GET', 'https://api.bilibili.com/x/web-interface/nav', { Cookie: ck }, null);
  const d = (r && r.data) || {};
  return {
    isLogin: !!d.isLogin,
    uname: d.uname || '',
    uid: d.mid || 0,
    code: r ? r.code : -1,
  };
}

/** 给控制台看的摘要，不带任何凭证内容 */
function status() {
  load();
  const g = cache.guest;
  return {
    guestReady: !!(g && g.buvid3),
    guestAgeDays: g ? Math.floor((Date.now() - g.at) / 86400000) : 0,
    ticketReady: !!(cache.ticket && cache.ticket.exp > Date.now()),
    ticketHours: cache.ticket ? Math.max(0, Math.round((cache.ticket.exp - Date.now()) / 3600000)) : 0,
    err: cache.lastErr || '',
  };
}

module.exports = { load, guest, ticket, effective, buvidOf, uidOf, hasLogin, whoami, status, parse, stringify, UA };
