'use strict';
/**
 * 弹幕压力分档测试
 *   按给定的条速，从低到高一档一档往本地大屏灌，每档记一段时间的
 *   服务端吞吐、HTTP 延迟、大屏帧率和主线程卡顿。
 *
 * 用法：
 *   node tools/loadtest.js                         # 默认 3,10,30,60,120 条/秒，每档 20 秒
 *   node tools/loadtest.js --levels 3,15 --sec 30
 *   node tools/loadtest.js --json devlog/load.json
 *
 * 前提：
 *   - 服务已经起在 18920（node app/server.js）
 *   - 先开一个带 ?perf=1 的大屏页面，否则测不到帧率
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.NIKKI_STAGE_PORT || process.env.NIKKI_PORT || 18920);

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return (v && !v.startsWith('--')) ? v : true;
}

const LEVELS = String(arg('levels', '3,10,30,60,120')).split(',').map((x) => Number(x)).filter((x) => x > 0);
const SEC = Math.max(8, Number(arg('sec', 20)) || 20);
const WARM = 5;
const JSON_OUT = arg('json', '');

let extKey = '';
try { extKey = fs.readFileSync(path.join(ROOT, 'data', 'ext.key'), 'utf8').trim(); } catch (e) {
  console.error('读不到 data/ext.key，先起一次服务');
  process.exit(1);
}

function req(method, url, body, headers) {
  return new Promise((resolve) => {
    const payload = body ? JSON.stringify(body) : null;
    const t0 = process.hrtime.bigint();
    const r = http.request('http://127.0.0.1:' + PORT + url, {
      method,
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Content-Length': payload ? Buffer.byteLength(payload) : 0,
      }, headers || {}),
    }, (res) => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        let json = null;
        try { json = JSON.parse(d); } catch (e) {}
        resolve({ code: res.statusCode, json, ms });
      });
    });
    r.on('error', (e) => resolve({ code: 0, json: null, ms: 0, err: e.message }));
    if (payload) r.write(payload);
    r.end();
  });
}

const WORDS = ['暖暖生日快乐', '生日快乐呀', '愿你一路繁花', '这套裙子好好看', '大喵喵', '冲鸭',
  '生日快乐！永远美丽', '来了来了', '现场太美了吧', '今天的暖暖真好看', '好想和她一起旅行'];
let seq = 0;

function makeMsg() {
  seq += 1;
  const w = WORDS[seq % WORDS.length];
  return {
    text: w + '#' + seq,
    name: '同好' + (seq % 400),
    uid: 'u' + seq,          // 每条一个 uid，绕开单人每秒两条的限制
    via: 'ext',
  };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function setMode(mode) {
  return req('POST', '/api/cmd', { cmd: 'whitelist', args: { action: 'mode', mode } });
}

async function clearWall() {
  await req('POST', '/api/cmd', { cmd: 'danmaku_ctl', args: { action: 'clear' } });
  await req('POST', '/api/cmd', { cmd: 'danmaku_ctl', args: { action: 'clear_blocked' } });
}

async function state() {
  const r = await req('GET', '/api/state');
  return r.json;
}

/** 跑一档：先热 5 秒，再量 SEC 秒 */
async function runLevel(rate) {
  await clearWall();
  await sleep(1200);

  const samples = [];
  let sent = 0, okBatch = 0, bad = 0, throttled = 0;
  const lat = [];
  let stop = false;
  let carry = 0;

  const sampler = setInterval(async () => {
    const s = await state();
    if (s) samples.push({ t: Date.now(), m: s.metrics, perf: s.perf || null });
  }, 1000);

  const shipper = (async () => {
    while (!stop) {
      const t0 = Date.now();
      carry += rate / 10;
      const n = Math.floor(carry);
      carry -= n;
      if (n > 0) {
        const batch = [];
        for (let i = 0; i < Math.min(20, n); i++) batch.push(makeMsg());
        sent += batch.length;
        const r = await req('POST', '/api/ext/danmaku', { messages: batch }, { 'x-nikki-key': extKey });
        if (r.code === 200) okBatch += 1;
        else if (r.code === 429) throttled += 1;
        else bad += 1;
        lat.push(r.ms);
      }
      const dt = Date.now() - t0;
      const wait = Math.max(0, 100 - dt);
      await sleep(wait);
    }
  })();

  await sleep(WARM * 1000);
  const markIn = samples.length;
  const t0 = Date.now();
  const inTotalAtStart = (samples[samples.length - 1] || { m: { out: 0 } }).m.out || 0;
  await sleep(SEC * 1000);
  stop = true;
  await shipper;
  clearInterval(sampler);

  const win = samples.slice(markIn);
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const outRates = win.map((s) => s.m.secOut);
  const fpsArr = win.filter((s) => s.perf).map((s) => s.perf.fps);
  const lagArr = win.filter((s) => s.perf).map((s) => s.perf.lag);
  const nodeArr = win.filter((s) => s.perf).map((s) => s.perf.nodes);
  const outDelta = ((win.length ? win[win.length - 1].m.out : 0) - inTotalAtStart);
  const dur = (Date.now() - t0) / 1000;

  lat.sort((a, b) => a - b);
  const p50 = lat.length ? lat[Math.floor(lat.length * 0.5)] : 0;
  const p95 = lat.length ? lat[Math.floor(lat.length * 0.95)] : 0;

  return {
    rate,
    sentInWindow: Math.round((sent / (SEC + WARM)) * SEC),
    admittedPerSec: Number((outDelta / dur).toFixed(1)),
    secOutAvg: Number(avg(outRates).toFixed(1)),
    secOutMin: outRates.length ? Math.min(...outRates) : 0,
    secOutMax: outRates.length ? Math.max(...outRates) : 0,
    fps: Math.round(avg(fpsArr)),
    fpsMin: fpsArr.length ? Math.min(...fpsArr) : 0,
    lag: Math.round(avg(lagArr)),
    lagMax: lagArr.length ? Math.max(...lagArr) : 0,
    nodes: Math.round(avg(nodeArr)),
    httpP50: Number(p50.toFixed(1)),
    httpP95: Number(p95.toFixed(1)),
    batches: okBatch, bad, throttled,
    sampleCount: win.length,
  };
}

async function main() {
  const base = await state();
  if (!base) { console.error('连不上服务，先 node app/server.js'); process.exit(1); }
  const clients = base.metrics.clients;
  console.log('大屏连接数 ' + clients + (base.perf ? '，当前帧率 ' + base.perf.fps + ' fps' : '（没开 ?perf=1，测不到帧率）'));
  console.log('分档：' + LEVELS.join(' / ') + ' 条每秒，每档热 ' + WARM + ' 秒 + 量 ' + SEC + ' 秒\n');

  // 压测期间放开白名单，不然全被拦在门外
  await setMode('open');
  await sleep(500);

  const rows = [];
  for (const rate of LEVELS) {
    process.stdout.write('测 ' + rate + ' 条/秒 …');
    const r = await runLevel(rate);
    rows.push(r);
    process.stdout.write(' 推 ' + r.secOutAvg + '/秒，帧率 ' + r.fps + '，卡顿 ' + r.lag + 'ms\n');
  }

  await setMode('strict');
  await clearWall();

  const head = ['目标条速', '实际上屏', '最低', '最高', '帧率', '最低帧', '卡顿ms', '峰值卡顿', '屏上条数', 'HTTP p50/p95', '失败'];
  const body = rows.map((r) => [
    r.rate + '/s', r.secOutAvg + '/s', r.secOutMin, r.secOutMax,
    r.fps, r.fpsMin, r.lag, r.lagMax, r.nodes,
    r.httpP50 + '/' + r.httpP95 + 'ms',
    (r.bad + r.throttled) ? (r.bad + r.throttled) : '0',
  ]);

  const widths = head.map((h, i) => Math.max(strw(h), ...body.map((b) => strw(String(b[i])))));
  const line = (cells) => cells.map((c, i) => pad(String(c), widths[i])).join('  ');

  console.log('\n================ 分档结果 ================');
  console.log(line(head));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  body.forEach((b) => console.log(line(b)));
  console.log('==========================================\n');

  if (JSON_OUT) {
    const f = path.resolve(ROOT, JSON_OUT);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ at: new Date().toISOString(), sec: SEC, levels: rows }, null, 2), 'utf8');
    console.log('[load] 结果写到 ' + f);
  }
  process.exit(0);
}

function strw(s) {
  let n = 0;
  for (const ch of s) n += /[\u4e00-\u9fa5\uff00-\uffef]/.test(ch) ? 2 : 1;
  return n;
}
function pad(s, w) {
  const d = w - strw(s);
  return s + ' '.repeat(Math.max(0, d));
}

main().catch((e) => {
  console.error('[load] 失败：' + e.message);
  process.exit(1);
});
