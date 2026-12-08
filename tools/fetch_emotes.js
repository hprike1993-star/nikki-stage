#!/usr/bin/env node
'use strict';
/**
 * B站表情码 → 本地图片
 *
 * B 站的表情清单要登录才给，所以要带一份网页版的 cookie。
 * 拿法：浏览器登录 b 站 → F12 → Network 里随便点一个请求 → 复制 Cookie 头里
 *       的 SESSDATA=xxx; bili_jct=xxx; DedeUserID=xxx 这一段。
 *
 * 用法：
 *   node tools/fetch_emotes.js --cookie "SESSDATA=xxx; bili_jct=xxx" --room 你的房间号
 *   node tools/fetch_emotes.js --from-json dump.json        # 用存好的接口返回，不走网络
 *   node tools/fetch_emotes.js --cookie ... --dry           # 只列清单不下载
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

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) return true;
  return v;
}
const COOKIE = String(arg('cookie', process.env.BILI_COOKIE || '') || '');
const ROOM = String(arg('room', process.env.BILI_ROOM || '') || '');
const DRY = !!arg('dry', false);
const FROM_JSON = arg('from-json', null);

function get(url, cookie) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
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
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, type: res.headers['content-type'] || '', body: buf });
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

/** 把两种接口的返回都摊平成 [{key, url, w, h, unique}] */
function flatten(json) {
  const out = [];
  const data = json && json.data;
  if (!data) return out;

  // 直播接口：data.data[] 每个包里有 emoticons[]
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
        w: em.width || (em.meta && em.meta.size) || 0,
        h: em.height || (em.meta && em.meta.size) || 0,
        unique: slugOf(em, url),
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

(async () => {
  let json = null;

  if (FROM_JSON) {
    console.log('从文件读取：' + FROM_JSON);
    json = JSON.parse(fs.readFileSync(FROM_JSON, 'utf8'));
  } else {
    if (!COOKIE) {
      console.error('缺 cookie。B站表情清单要登录才给，带上 --cookie "SESSDATA=..." 再跑。');
      console.error('也可以先用浏览器把接口返回存成 json，再用 --from-json 导入。');
      process.exit(2);
    }
    const urls = [];
    if (ROOM) urls.push('https://api.live.bilibili.com/xlive/web-ucenter/v2/emoticon/GetEmoticons?platform=pc&room_id=' + encodeURIComponent(ROOM));
    urls.push('https://api.bilibili.com/x/emote/user/panel/web?business=reply');
    urls.push('https://api.bilibili.com/x/emote/user/panel/web?business=dynamic');
    for (const u of urls) {
      try {
        const j = await getJson(u);
        console.log('取 ' + u.split('?')[0] + ' → code ' + j.code + (j.message ? ' ' + j.message : ''));
        if (j.code === 0 && (!json || flatten(j).length > flatten(json).length)) json = j;
      } catch (e) {
        console.log('取 ' + u.split('?')[0] + ' 失败：' + e.message);
      }
    }
  }

  const list = flatten(json);
  if (!list.length) {
    console.error('没拿到表情。多半是 cookie 过期了，重新复制一份再试。');
    process.exit(3);
  }
  const seen = new Set();
  const uniq = list.filter((e) => {
    if (seen.has(e.key)) return false;
    seen.add(e.key);
    return true;
  });
  console.log('拿到 ' + uniq.length + ' 个表情（去重后）');
  if (DRY) {
    uniq.slice(0, 40).forEach((e) => console.log('  [' + e.key + '] → ' + e.url.replace(/^https?:\/\/[^/]+/, '')));
    console.log('...共 ' + uniq.length + ' 个，没下载（--dry）');
    return;
  }

  // 保留已有的映射，这次没下到的别丢
  let existing = { items: {} };
  try { existing = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8')); } catch (e) {}
  const items = (existing && existing.items) || {};

  fs.mkdirSync(OUT_DIR, { recursive: true });
  let ok = 0, skip = 0;
  await pool(uniq, 5, async (e) => {
    const ext = (e.url.match(/\.(png|jpg|jpeg|gif|webp)(\?|$)/i) || [null, 'png'])[1].toLowerCase();
    const file = e.unique + '.' + ext;
    const r = await download(e.url, path.join(OUT_DIR, file));
    if (r === 'ok') ok++; else skip++;
    items[e.key] = { file, w: e.w || 0, h: e.h || 0 };
  });

  fs.writeFileSync(MAP_FILE, JSON.stringify({
    _readme: '表情码表：key -> 本地文件名。key 不带方括号，弹幕里写 [key] 就会换成图。用 tools/fetch_emotes.js 生成。',
    items,
  }, null, 2), 'utf8');

  console.log('下载 ' + ok + ' 个，已存在跳过 ' + skip + ' 个');
  console.log('映射写到 config/emotes.json，共 ' + Object.keys(items).length + ' 条');
  console.log('回控制台点「重载规则」就生效。');
})().catch((e) => { console.error('出错：' + e.message); process.exit(1); });
