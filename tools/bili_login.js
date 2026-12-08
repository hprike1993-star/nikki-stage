'use strict';
/**
 * B 站扫码登录。
 *
 * 为什么做这个：让主持人去 F12 里翻 cookie 太难为人了，SESSDATA 又是 HttpOnly，
 * 从 document.cookie 里根本复制不到。二维码这条路是官方登录流程：
 *   生成二维码 → 手机 B 站 App 扫 → 手机上点确认 → 轮询拿到 cookie
 * 全程不用碰 cookie 字符串。
 *
 * 扫码成功后 B 站把凭证放在两处：回包的 data.url 查询串，和 Set-Cookie 头。
 * 两边都收，按 SESSDATA / bili_jct / DedeUserID / DedeUserID__ckMd5 挑出来拼成一行。
 */
const https = require('https');
const identity = require('./bili_identity');

const UA = identity.UA;
const SOURCE = 'main-fe-header';

function request(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.get(u, {
      headers: {
        'User-Agent': UA,
        Referer: 'https://www.bilibili.com/',
      },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (e) { /* 下面统一报 */ }
        resolve({ json, headers: res.headers, status: res.statusCode });
      });
    });
    req.on('error', (e) => reject(new Error('网络不通：' + e.message)));
    req.setTimeout(12000, () => req.destroy(new Error('接口超时')));
  });
}

/** 生成二维码。返回 { url, key }，url 是给二维码画的那串 */
async function start() {
  const r = await request('https://passport.bilibili.com/x/passport-login/web/qrcode/generate?source=' + SOURCE);
  if (!r.json || r.json.code !== 0 || !r.json.data || !r.json.data.url) {
    throw new Error('生成二维码失败：' + ((r.json && r.json.message) || ('HTTP ' + r.status)));
  }
  return { url: String(r.json.data.url), key: String(r.json.data.qrcode_key) };
}

const KEEP = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid'];

/** 从回包的两处凭证里拼 cookie，data.url 优先（值更全） */
function pickCookie(dataUrl, setCookie) {
  const got = Object.create(null);
  const put = (k, v) => { if (v && !got[k]) got[k] = String(v); };

  // 1. data.url 的查询串
  try {
    const u = new URL(String(dataUrl || ''));
    for (const k of KEEP) {
      const v = u.searchParams.get(k);
      if (v) put(k, v);
    }
  } catch (e) { /* 没有 url 就靠 Set-Cookie */ }

  // 2. Set-Cookie（可能有多条，也可能合并成一条）
  const list = Array.isArray(setCookie) ? setCookie : (setCookie ? [setCookie] : []);
  for (const line of list) {
    for (const seg of String(line).split(/,(?=\s*[A-Za-z0-9_]+=)/)) {
      const first = seg.split(';')[0].trim();
      const i = first.indexOf('=');
      if (i <= 0) continue;
      const k = first.slice(0, i).trim();
      if (KEEP.includes(k)) put(k, first.slice(i + 1));
    }
  }

  return KEEP.filter((k) => got[k]).map((k) => k + '=' + got[k]).join('; ');
}

/**
 * 轮询扫码结果。
 * @returns {{status:'wait'|'scan'|'expired'|'ok'|'error', message:string, cookie?:string, uname?:string, uid?:number}}
 */
async function poll(key) {
  if (!key) return { status: 'error', message: '没有二维码 key，重新生成一次' };
  const r = await request('https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key='
    + encodeURIComponent(key) + '&source=' + SOURCE);
  const j = r.json;
  if (!j || j.code !== 0 || !j.data) {
    return { status: 'error', message: '查询扫码结果失败：' + ((j && j.message) || ('HTTP ' + r.status)) };
  }
  const code = Number(j.data.code);
  if (code === 86101) return { status: 'wait', message: '等手机扫码' };
  if (code === 86090) return { status: 'scan', message: '扫到了，在手机上点一下确认' };
  if (code === 86100 || code === 86038) return { status: 'expired', message: '二维码过期了，点「重新生成」' };
  if (code !== 0) return { status: 'error', message: j.data.message || ('返回码 ' + code) };

  const cookie = pickCookie(j.data.url, r.headers['set-cookie']);
  if (!/SESSDATA=/.test(cookie)) return { status: 'error', message: '登录成功了，但没从回包里拿到 SESSDATA，再扫一次' };

  // 认一下是谁：nav 会给出昵称和 uid，控制台能显示「已登录 某某」
  let info = { isLogin: false, uname: '', uid: 0 };
  try { info = await identity.whoami(cookie); } catch (e) { /* 认不出来也不影响存 cookie */ }
  return {
    status: 'ok',
    message: '登录成功',
    cookie,
    uname: info.uname || '',
    uid: info.uid || 0,
  };
}

module.exports = { start, poll, pickCookie };
