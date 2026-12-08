'use strict';
/**
 * B 站弹幕 · 连通性自检
 *
 * 控制台「B站直连」向导点一下就走这里：查房间 → wbi 签名 → 拿 token → 连弹幕流 →
 * 数几秒钟的弹幕 → 报结论。不灌大屏、不落文件，纯看通不通。
 *
 * 和 bili_probe.js 的区别：那个是用来压测和真实灌流的，这个只做体检，
 * 每一步失败都要能说清是哪一步，好让向导给出对应的提示。
 *
 * 用法（命令行）：
 *   node tools/bili_test.js --room 14709735
 *   node tools/bili_test.js --room 14709735 --sec 8 --json
 */
const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');
const { connectWS } = require('./wsraw');
const identity = require('./bili_identity');

// 别换成"完整版"浏览器 UA：带上 (KHTML, like Gecko) 和四位版本号反而会被 wbi 风控判成伪装脚本（-352），
// 这个残缺的短 UA 实测能过，和探针保持一致。
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

// wbi 混淆用的固定置换表，B 站前端里写死的那张
const MIXIN_TABLE = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52];

function get(url, cookie, referer) {
  return new Promise((resolve, reject) => {
    // 头要少而正：多带 Origin / Accept 反而会被风控判成脚本（-352）
    const headers = {
      'User-Agent': UA,
      Referer: referer || 'https://live.bilibili.com/',
    };
    if (cookie) headers.Cookie = cookie;
    const req = https.get(url, { headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('接口返回的不是 JSON')); }
      });
    });
    req.on('error', (e) => reject(new Error('网络不通：' + e.message)));
    req.setTimeout(10000, () => req.destroy(new Error('接口超时')));
  });
}

/** nav 里的两张图混成 32 位密钥，wbi 签名的核心。顺手把登录态带出来，10 分钟内复用 */
let navCache = { at: 0, cookie: '', mix: '', login: null };
async function mixinKey(cookie) {
  if (navCache.mix && navCache.cookie === (cookie || '') && Date.now() - navCache.at < 600000) {
    return { mix: navCache.mix, login: navCache.login };
  }
  const nav = await get('https://api.bilibili.com/x/web-interface/nav', cookie, 'https://www.bilibili.com/');
  const w = nav && nav.data && nav.data.wbi_img;
  if (!w || !w.img_url || !w.sub_url) throw new Error('拿不到 wbi 密钥（接口结构变了？）');
  const pick = (u) => String(u).split('/').pop().split('.')[0];
  const raw = pick(w.img_url) + pick(w.sub_url);
  const out = {
    mix: MIXIN_TABLE.map((i) => raw[i] || '').join('').slice(0, 32),
    login: {
      isLogin: !!(nav.data && nav.data.isLogin),
      uname: (nav.data && nav.data.uname) || '',
      uid: (nav.data && nav.data.mid) || 0,
    },
  };
  navCache = { at: Date.now(), cookie: cookie || '', mix: out.mix, login: out.login };
  return out;
}

async function signedQuery(params, cookie) {
  const { mix } = await mixinKey(cookie);
  const all = Object.assign({}, params, { wts: Math.floor(Date.now() / 1000) });
  const q = Object.keys(all).sort().map((k) => {
    const v = String(all[k]).replace(/[!'()*]/g, '');
    return encodeURIComponent(k) + '=' + encodeURIComponent(v);
  }).join('&');
  const rid = crypto.createHash('md5').update(q + mix).digest('hex');
  return q + '&w_rid=' + rid;
}

/** 一帧拆成多条，压缩包递归解开 */
function parseFrame(buf, out) {
  out = out || [];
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
      parseFrame(raw, out);
    } else if (op === 5) {
      const s = body.toString('utf8');
      if (s.trim()) { try { out.push({ op, json: JSON.parse(s) }); } catch (e) {} }
    } else {
      out.push({ op, body });
    }
  }
  return out;
}

function encode(op, body) {
  const buf = Buffer.from(body == null ? '' : String(body), 'utf8');
  const head = Buffer.alloc(16);
  head.writeUInt32BE(16 + buf.length, 0);
  head.writeUInt16BE(16, 4);
  head.writeUInt16BE(1, 6);
  head.writeUInt32BE(op, 8);
  head.writeUInt32BE(1, 12);
  return Buffer.concat([head, buf]);
}

/**
 * 体检主流程。任何一步断了就立刻返回，并在 step 里标出断在哪。
 * @param {{roomId:string, cookie?:string, sec?:number}} opts
 */
async function connectTest(opts) {
  opts = opts || {};
  const roomId = String(opts.roomId || '').trim();
  const userCookie = String(opts.cookie || '').trim();
  const sec = Math.max(3, Math.min(20, Number(opts.sec) || 6));
  // 用户 cookie 优先，缺的 buvid / bili_ticket 用游客身份补上；补不上也不拦着，继续试
  let cookie = userCookie;
  try { cookie = await identity.effective(userCookie); } catch (e) { /* 拿不到游客身份就裸连 */ }
  const res = {
    ok: false,
    step: 'room',
    message: '',
    room: { input: roomId, real: '', live: false, title: '' },
    login: { hasCookie: !!userCookie, isLogin: false, uname: '', uid: 0, guest: identity.status() },
    token: { got: false, host: '', port: 0 },
    stats: { authed: false, msgs: 0, sec, uniques: 0, sample: [] },
  };

  if (!/^\d{2,12}$/.test(roomId)) {
    res.message = '房间号看着不对，应该是纯数字';
    return res;
  }

  // 1. 房间
  let real = roomId;
  try {
    const init = await get('https://api.live.bilibili.com/room/v1/Room/room_init?id=' + roomId, cookie);
    if (!init || init.code !== 0) {
      res.message = '查不到这个房间：' + ((init && init.message) || '房间号可能不存在');
      return res;
    }
    real = init.data.room_id;
    res.room.real = String(real);
    res.room.live = init.data.live_status === 1;
    res.step = 'sign';
  } catch (e) {
    res.message = e.message;
    return res;
  }

  try {
    const info = await get('https://api.live.bilibili.com/room/v1/Room/get_info?room_id=' + real, cookie);
    if (info && info.code === 0) res.room.title = info.data.title || '';
  } catch (e) { /* 标题拿不到不影响体检 */ }

  // 2. 签名 + token
  let token = '';
  let host = 'broadcastlv.chat.bilibili.com';
  let port = 443;
  try {
    // nav 顺手带回登录态：比 getDanmuInfo 里的 uid 可靠（游客时那个字段干脆没有）
    const mk = await mixinKey(cookie);
    if (mk && mk.login) {
      res.login.isLogin = !!mk.login.isLogin;
      res.login.uname = mk.login.uname || '';
      res.login.uid = mk.login.uid || 0;
    }
    const q = await signedQuery({ id: real, type: 0 }, cookie);
    const dm = await get('https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?' + q, cookie);
    if (!dm || dm.code !== 0) {
      res.step = 'sign';
      const code = dm && dm.code;
      res.message = code === -101 || code === -352
        ? '签名没过（' + code + '），cookie 可能失效了，重新登录一次'
        : '拿不到弹幕凭证：' + ((dm && dm.message) || '返回码 ' + code);
      return res;
    }
    token = dm.data.token || '';
    // getDanmuInfo 的 uid 只在登录时给；nav 那次已经判过登录态了，这里只补个兜底
    if (dm.data.uid && !res.login.uid) res.login.uid = dm.data.uid;
    // 新版接口 data 里可能压根没有 uid，登录态就从 cookie 的 DedeUserID 取——
    // 认证包发 uid=0 会被服务端立刻剪断，游客能连、登录反而连不上就是这么来的。
    if (!res.login.uid) res.login.uid = identity.uidOf(cookie);
    const h = (dm.data.host_list || []).find((x) => x.wss_port) || (dm.data.host_list || [])[0];
    if (h) { host = h.host; port = h.wss_port || 443; }
    res.token = { got: !!token, host, port };
    res.step = 'connect';
  } catch (e) {
    res.step = 'sign';
    res.message = e.message;
    return res;
  }

  // 3. 连上去数几条
  const stats = await new Promise((resolve) => {
    const out = { authed: false, msgs: 0, uniques: 0, sample: [] };
    const senders = new Set();
    let settled = false;
    let authedAt = 0;
    let ws = null;
    const finish = (message) => {
      if (settled) return;
      settled = true;
      try { if (ws) ws.close(); } catch (e) {}
      out.uniques = senders.size;
      resolve({ out, message });
    };
    try {
      ws = connectWS(host, port, '/sub');
    } catch (e) {
      return finish('连不上弹幕服务器：' + e.message);
    }
    const guard = setTimeout(() => finish(out.authed ? '' : '连上了但没收到认证回执，多半被限流了，过一会儿再试'), (sec + 8) * 1000);
    const stop = setTimeout(() => finish(''), sec * 1000);

    ws.on('open', () => {
      ws.send(encode(7, JSON.stringify({
        uid: res.login.uid || 0, roomid: real, protover: 3, platform: 'web', type: 2, key: token,
        // 带上 buvid，服务端才当「有身份的客户端」，不会优先剪掉
        buvid: identity.buvidOf(cookie),
      })));
      ws.send(encode(2, ''));
    });
    ws.on('message', (buf) => {
      for (const p of parseFrame(buf)) {
        if (p.op === 8) { out.authed = true; authedAt = Date.now(); continue; }
        if (p.op !== 5 || !p.json || !p.json.cmd) continue;
        if (!String(p.json.cmd).startsWith('DANMU_MSG')) continue;
        const info = p.json.info || [];
        const text = String(info[1] || '');
        const user = info[2] || [];
        out.msgs += 1;
        if (user[0] != null) senders.add(String(user[0]));
        if (text && out.sample.length < 5) out.sample.push({ name: String(user[1] || '观众'), text: text.slice(0, 30) });
      }
    });
    ws.on('error', (e) => finish('连接出错：' + (e && e.message ? e.message : '未知原因')));
    ws.on('close', () => {
      if (settled) return;
      // 认证过了却在 3 秒内被剪，等于没连上——以前这里只看 authed 就报通过，
      // 把「登录态 uid 对不上、认证完立刻被踢」判成了体检合格（2026-12-08 修）。
      if (out.authed && Date.now() - authedAt < 3000) {
        finish('认证过了但马上被服务器踢了（多半是 uid 和 token 对不上，或者被风控）');
        return;
      }
      finish(out.authed ? '' : '连接被服务器关掉了');
    });
    // 到点收工
    setTimeout(() => { clearTimeout(guard); clearTimeout(stop); finish(''); }, (sec + 9) * 1000).unref();
  });

  res.stats = Object.assign({ sec }, stats.out);
  res.step = stats.out.authed ? 'done' : 'connect';
  if (!stats.out.authed) {
    res.message = stats.message || '没连上弹幕流';
    return res;
  }
  res.ok = true;
  res.message = stats.out.msgs
    ? `连上了，${sec} 秒收到 ${stats.out.msgs} 条弹幕`
    : `连上了，这 ${sec} 秒这个房间没人说话（连接是通的）`;
  return res;
}

module.exports = { connectTest, signedQuery, get, parseFrame, encode, UA };

// ---------- 命令行 ----------
if (require.main === module) {
  const argv = process.argv;
  const arg = (n, d) => {
    const i = argv.indexOf('--' + n);
    if (i < 0) return d;
    const v = argv[i + 1];
    return (v && !v.startsWith('--')) ? v : true;
  };
  connectTest({
    roomId: String(arg('room', '6')),
    cookie: String(arg('cookie', '') || ''),
    sec: Number(arg('sec', 6)),
  }).then((r) => {
    if (arg('json', false)) { console.log(JSON.stringify(r, null, 2)); return; }
    console.log(`[自检] ${r.ok ? '通过' : '没过'} · ${r.message}`);
    if (r.room.real) console.log(`  房间 ${r.room.input} → ${r.room.real}${r.room.live ? '（在播）' : '（未开播）'} ${r.room.title}`);
    console.log(`  登录态 ${r.login.isLogin ? '已登录 ' + r.login.uname : (r.login.hasCookie ? '带了 cookie 但没认出来' : '游客')}`);
    if (r.token.got) console.log(`  token ${r.token.host}:${r.token.port}`);
    if (r.stats.authed) console.log(`  ${r.stats.sec} 秒 ${r.stats.msgs} 条 · ${r.stats.uniques} 人`);
    r.stats.sample.forEach((s) => console.log(`  · ${s.name}：${s.text}`));
    process.exit(r.ok ? 0 : 1);
  }).catch((e) => {
    console.log('[自检] 崩了：' + e.message);
    process.exit(2);
  });
}
