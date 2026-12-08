#!/usr/bin/env node
'use strict';
/**
 * B站表情码 → 本地图片
 *
 * 两个来源：
 *   1. 公开表情包（不用登录就能拿）：api.bilibili.com/x/emote/package?business=reply&ids=1,2,...
 *      小黄脸、tv_小电视、颜文字这些人人都有，直播间弹幕里最常见的就是这几套。
 *   2. 登录态专属（要 cookie）：直播间的粉丝勋章表情、大航海表情、自己收藏的表情包。
 *      拿法：浏览器登录 b 站 → F12 → Network 随便点个请求 → 复制 Cookie 头里的
 *      SESSDATA=xxx; bili_jct=xxx; DedeUserID=xxx 这一段。
 *
 * 用法：
 *   node tools/fetch_emotes.js                       # 只下公开包（默认 21 套常用）
 *   node tools/fetch_emotes.js --ids 1,2,53          # 指定包号
 *   node tools/fetch_emotes.js --cookie "SESSDATA=..." --room 房间号   # 顺带补登录态专属
 *   node tools/fetch_emotes.js --from-json dump.json # 用存好的接口返回，不走网络
 *   node tools/fetch_emotes.js --dry                 # 只列清单不下载
 *
 * 结果：图片进 media/emote/，映射写进 config/emotes.json。
 * 大屏收到 [表情名] 就换成那张图，认不出的码直接抹掉。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'media', 'emote');
const MAP_FILE = path.join(ROOT, 'config', 'emotes.json');

// 常用包：小黄脸、tv_小电视、喵、颜文字、小电视、2233娘、蛆音娘、芮小凸小凹、
// 洛天依、小A和小B、红小豆、正经人、星梦手记、冷兔、那兔、大师兄、耳朵、小绿和小蓝、
// 一人之下、狐妖、热词系列一
const DEFAULT_IDS = '1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,53';

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) return true;
  return v;
}
const COOKIE = String(arg('cookie', process.env.BILI_COOKIE || '') || '');
const ROOM = String(arg('room', process.env.BILI_ROOM || '') || '');
const IDS = String(arg('ids', DEFAULT_IDS) || DEFAULT_IDS);
const DRY = !!arg('dry', false);
const FROM_JSON = arg('from-json', null);

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

function get(url, cookie) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'GET',
      headers: {
        'User-Agent': UA,
        Referer: 'https://live.bilibili.com/',
        Origin: 'https://live.bilibili.com',
        Cookie: cookie || '',
        Accept: 'application/json, text/plain, */*',
      },
      timeout: 15000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode, type: res.headers['content-type'] || '', body: Buffer.concat(chunks) });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('超时')); });
    req.end();
  });
}

async function getJson(url) {
  const r = await get(url, COOKIE);
  try { return JSON.parse(r.body.toString('utf8')); } catch (e) {
    throw new Error('返回的不是 JSON（HTTP ' + r.status + '）：' + r.body.toString('utf8').slice(0, 120));
  }
}

function slugOf(em, url) {
  const raw = String(em.emoticon_unique || em.uniq || em.id || '').replace(/[^A-Za-z0-9_-]/g, '_');
  if (raw) return raw.slice(0, 60);
  return 'e' + crypto.createHash('md5').update(String(url)).digest('hex').slice(0, 12);
}

function keyOf(em) {
  let k = em.emoji || em.text || em.descript || '';
  k = String(k).trim().replace(/^\[|\]$/g, '');
  return k;
}

/**
 * 公开包：data.packages[]，每包 emote[]（部分接口字段叫 emoticons）
 * 每个 emote 有 text="[doge_金箍]"、url（静态 png）、gif_url（动图，可选）
 */
function flattenPublic(pkgs) {
  const out = [];
  for (const p of pkgs) {
    const list = p.emote || p.emoticons || p.emote_list || [];
    for (const em of list) {
      const key = keyOf(em);
      // 优先静态图，体积小；没静态图才退回动图
      const url = em.url || em.gif_url || '';
      if (!key || !url) continue;
      const file = (p.id ? p.id + '-' : '') + slugOf(em, url);
      out.push({
        key,
        url,
        file,
        pkg: String(p.text || p.name || p.id || ''),
        w: em.width || 0,
        h: em.height || 0,
      });
    }
  }
  return out;
}

/** 老格式：直播接口 data.data[] 每包 emoticons[] */
function flatten(json) {
  const out = [];
  const data = json && json.data;
  if (!data) return out;

  const pkgs = Array.isArray(data.data) ? data.data : (Array.isArray(data.packages) ? data.packages : []);
  for (const pkg of pkgs) {
    const list = pkg.emoticons || pkg.emote || [];
    for (const em of list) {
      const key = keyOf(em);
      const url = em.url || em.emoticon_url || '';
      if (!key || !url) continue;
      out.push({
        key,
        url,
        file: slugOf(em, url),
        pkg: String(pkg.pkg_name || pkg.text || pkg.pkg_id || ''),
        w: em.width || (em.meta && em.meta.size) || 0,
        h: em.height || (em.meta && em.meta.size) || 0,
      });
    }
  }
  return out;
}

async function download(url, dest) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 200) return 'skip';
  const r = await get(url, '');
  if (r.status !== 200 || r.body.length < 200) throw new Error('HTTP ' + r.status + ' ' + r.body.length + 'B');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, r.body);
  return 'ok';
}

async function pool(items, n, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try { await fn(items[idx], idx); } catch (e) { console.log('  ! ' + items[idx].key + '：' + e.message); }
    }
  });
  await Promise.all(workers);
}

async function grabPublic(ids) {
  const arr = String(ids).split(',').map((s) => s.trim()).filter(Boolean);
  const pkgs = [];
  for (let i = 0; i < arr.length; i += 20) {
    const chunk = arr.slice(i, i + 20);
    const u = 'https://api.bilibili.com/x/emote/package?business=reply&ids=' + chunk.join(',');
    try {
      const j = await getJson(u);
      if (j.code !== 0) {
        console.log('  公开包 ' + chunk[0] + '… → code ' + j.code + ' ' + (j.message || ''));
        continue;
      }
      const got = (j.data && j.data.packages) || [];
      const n = got.reduce((a, p) => a + ((p.emote || []).length), 0);
      console.log('  公开包 ' + chunk[0] + '~' + chunk[chunk.length - 1] + ' → ' + got.length + ' 套 / ' + n + ' 个表情');
      pkgs.push(...got);
    } catch (e) {
      console.log('  公开包 ' + chunk[0] + '… 失败：' + e.message);
    }
  }
  return pkgs;
}

(async () => {
  let list = [];

  if (FROM_JSON) {
    console.log('从文件读取：' + FROM_JSON);
    const json = JSON.parse(fs.readFileSync(FROM_JSON, 'utf8'));
    list = flattenPublic((json.data && json.data.packages) || []).concat(flatten(json));
  } else {
    console.log('拉公开表情包…');
    const pkgs = await grabPublic(IDS);
    list = flattenPublic(pkgs);

    // 有 cookie 的话，再补登录态才看得到的那些（粉丝勋章 / 大航海 / 收藏）
    if (COOKIE) {
      console.log('带登录态补专属表情…');
      const urls = [];
      if (ROOM) urls.push('https://api.live.bilibili.com/xlive/web-ucenter/v2/emoticon/GetEmoticons?platform=pc&room_id=' + encodeURIComponent(ROOM));
      urls.push('https://api.bilibili.com/x/emote/user/panel/web?business=reply');
      for (const u of urls) {
        try {
          const j = await getJson(u);
          const add = flattenPublic((j.data && j.data.packages) || []).concat(flatten(j));
          console.log('  ' + u.split('?')[0].split('/').pop() + ' → code ' + j.code + ' 新增 ' + add.length);
          list = list.concat(add);
        } catch (e) {
          console.log('  ' + u.split('?')[0].split('/').pop() + ' 失败：' + e.message);
        }
      }
    } else if (ROOM) {
      console.log('（没给 cookie，跳过房间专属表情）');
    }
  }

  if (!list.length) {
    console.error('没拿到表情。公开包也可能临时抽风，过会儿再试。');
    process.exit(3);
  }

  // 同名 key 保留先拿到的（公开包在前，优先级更高）
  const seen = new Set();
  const uniq = list.filter((e) => {
    if (seen.has(e.key)) return false;
    seen.add(e.key);
    return true;
  });
  console.log('拿到 ' + uniq.length + ' 个表情（去重后）');
  if (DRY) {
    uniq.slice(0, 40).forEach((e) => console.log('  [' + e.key + '] → ' + e.file));
    console.log('...共 ' + uniq.length + ' 个，没下载（--dry）');
    return;
  }

  // 保留已有的映射，这次没下到的别丢
  let existing = { items: {} };
  try { existing = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8')); } catch (e) {}
  const items = (existing && existing.items) || {};

  fs.mkdirSync(OUT_DIR, { recursive: true });
  let ok = 0, skip = 0;
  await pool(uniq, 8, async (e) => {
    const ext = (e.url.match(/\.(png|jpg|jpeg|gif|webp)(\?|$)/i) || [null, 'png'])[1].toLowerCase();
    const file = e.file + '.' + ext;
    const r = await download(e.url, path.join(OUT_DIR, file));
    if (r === 'ok') ok++; else skip++;
    items[e.key] = { file, w: e.w || 0, h: e.h || 0, pkg: e.pkg || '' };
  });

  fs.writeFileSync(MAP_FILE, JSON.stringify({
    _readme: '表情码表：key -> 本地文件名。key 不带方括号，弹幕里写 [key] 就会换成图。用 tools/fetch_emotes.js 生成。',
    items,
  }, null, 2), 'utf8');

  console.log('下载 ' + ok + ' 个，已存在跳过 ' + skip + ' 个');
  console.log('映射写到 config/emotes.json，共 ' + Object.keys(items).length + ' 条');
  console.log('回控制台点「重载规则」就生效。');
})().catch((e) => { console.error('出错：' + e.message); process.exit(1); });
