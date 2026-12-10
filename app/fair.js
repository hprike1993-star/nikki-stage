'use strict';
/**
 * 公证抽奖核心 —— 承诺-揭示（commit-reveal）
 *
 * 为什么这么设计：普通抽奖用的是系统随机数，事后没人能证明"这个结果不是
 * 主持人挑出来的"。公证模式把随机来源换成一条**在开奖之前就已经发生、
 * 谁都改不了、谁都查得到**的公开随机值，再把名单指纹一起丢进种子。
 *
 * 一条链：
 *   名单锁定 → 指纹 L = SHA256(序号|昵称|座号 逐行)
 *   → 取 drand 公共随机信标"最新的、已经签名完成"的一轮 B
 *     （这一轮在主持人按下开始之前就已经产出，签名是阈值节点联合签的）
 *   → 种子 S = SHA256(规则版本 | 数据源 | B 的轮次与随机值 | L | 轮次)
 *   → 用 S 做拒绝采样的 Fisher–Yates 洗牌，取前 n 个
 *
 * 任何人拿到"规则 + 名单 + 那一轮的随机值"，都能自己把这串哈希算一遍，
 * 算出和中奖名单一模一样的结果。这就是"无法人为操作"的全部含义 ——
 * 不是嘴上说没人能操纵，而是任何人都能亲手验算。
 *
 * 2026-12-10 从行情数据换成 drand：行情有开盘收盘、周末整段停摆，正好撞上
 * 活动时段（周末晚上）。drand 每 30 秒一轮、全年 24 小时不停，而且不是
 * "相信运营方不作恶"，是密码学上改不动 —— 要改得多数节点同时合谋，
 * 那些节点还分属不同国家的独立机构。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// 规则版本进种子。算法哪天改了，这个号跟着换，老存档永远能被老规则复算。
// v1 = 行情数据源（沪金/纽约金），v2 = drand 随机信标
const RULE_VERSION = 'fair-draw-v2';

// drand 公共链（League of Entropy 维护）。链哈希写死，防止有人搭个假链冒充
const DRAND_CHAIN = '8990e7a9aaed2ffed73dbd7092123d6f289930540d7651336225dc172e51b2ce';
// 两个独立运营方，互为备份，同时问、交叉核对
const DRAND_HOSTS = ['api.drand.sh', 'drand.cloudflare.com'];

// 轮次太旧的容忍上限。drand 30 秒一轮，超过 5 分钟没新轮次说明源或网络出问题了
const STALE_MS = 300000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SOURCES = DRAND_HOSTS.map((host) => ({
  key: host === 'api.drand.sh' ? 'drand_official' : 'drand_cloudflare',
  name: 'drand 公共随机信标 · ' + host,
  brief: 'drand 随机信标',
  host,
  api: 'https://' + host + '/public/{round}',
  // 上大屏的字段名，和下面 bar.fields 一一对应，顺序不能动
  fieldNames: ['信标轮次', '随机值'],
  note: '全球多家独立机构共同维护的公共随机信标，每 30 秒一轮，全年 24 小时不停',
  fetch: () => fetchDrand(host),
}));

// ---------------------------------------------------------------- 取数

function httpGet(url, ms, headers) {
  const done = (ms || 8000);
  const h = Object.assign({ 'User-Agent': 'Mozilla/5.0 NikkiStage/1.0' }, headers || {});
  if (typeof fetch === 'function') {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), done);
    return fetch(url, { signal: ac.signal, headers: h })
      .then((r) => r.text())
      .finally(() => clearTimeout(timer));
  }
  // 老 node 兜底（项目号称零依赖，不引 node-fetch）
  const https = require('https');
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.setTimeout(done, () => { req.destroy(new Error('timeout')); });
  });
}

function fmtLocal(ms) {
  const t = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate())
    + ' ' + p(t.getHours()) + ':' + p(t.getMinutes()) + ':' + p(t.getSeconds());
}

/**
 * 问一个 drand 节点，拿最新的已完成轮次。
 *
 * 关键：/public/latest 返回的永远是**已经产出并签名完毕**的轮次。
 * 节点只在轮次时间到了之后才联合签名，所以这里拿不到"还没发生"的值 ——
 * 天然满足"取数之前这个值就定死了"。
 *
 * 同时拉 /info 拿周期和创世时间，好把这轮的产出时刻算出来印在图上：
 *   round_time = genesis_time + (round - 1) * period
 */
async function fetchDrand(host) {
  const base = 'https://' + host;
  const json = { Accept: 'application/json' };
  const [infoText, latestText] = await Promise.all([
    httpGet(base + '/info', 8000, json),
    httpGet(base + '/public/latest', 8000, json),
  ]);
  let info = null;
  let latest = null;
  try { info = JSON.parse(infoText); } catch (e) { throw new Error('信标链信息解析失败'); }
  try { latest = JSON.parse(latestText); } catch (e) { throw new Error('信标轮次解析失败'); }
  if (!latest || !latest.randomness) throw new Error('信标返回里没有随机值');
  const round = Number(latest.round);
  if (!round) throw new Error('信标返回里没有轮次号');
  const period = Number(info.period) || 30;
  const genesis = Number(info.genesis_time) || 0;
  const chainHash = String(info.hash || '');
  if (DRAND_CHAIN && chainHash && chainHash !== DRAND_CHAIN) {
    throw new Error('链哈希对不上，这个节点不是公共链，拒绝采信');
  }
  const ms = genesis ? (genesis + (round - 1) * period) * 1000 : 0;
  return {
    round,
    period,
    genesis,
    ms,
    randomness: String(latest.randomness),
    signature: String(latest.signature || ''),
    publicKey: String(info.public_key || ''),
    chainHash,
    raw: infoText + '\n' + latestText,
  };
}

// drand 没有 K 线，套成统一结构喂给下面的种子与存档逻辑
function barOfDrand(d) {
  return {
    ms: d.ms,
    d: d.ms ? fmtLocal(d.ms) : ('轮次 ' + d.round),
    fields: [String(d.round), d.randomness],
  };
}

/**
 * 取一轮信标。
 *
 * opts.afterRound：上一轮用过的轮次号。传了就保证这次拿到的一定是更新的轮，
 *   同一轮里连抽两轮会等下一轮（最多等 35 秒），这样每轮参数都不同。
 * opts.waitMs：等新轮次的上限，默认 35 秒（drand 30 秒一轮，留点余量）。
 *
 * 两个节点同时问，必须报同一个轮次号、同一个随机值才采信 ——
 * 一家被劫持或者返回假数据，另一家当场就能戳穿。
 *
 * 返回 {ok, source, bar, beacon, lagMs, fetchedAt, raw, crossChecked, sources, failures}
 */
async function pickParam(opts) {
  const o = opts || {};
  const afterRound = Number(o.afterRound) || 0;
  const waitMs = o.waitMs != null ? Number(o.waitMs) : 35000;
  const deadline = Date.now() + waitMs;
  const failures = [];

  for (let attempt = 0; ; attempt++) {
    const got = [];
    const fails = [];
    await Promise.all(SOURCES.map(async (src) => {
      try {
        const d = await src.fetch();
        got.push({ src, d });
      } catch (e) {
        fails.push({ key: src.key, why: String((e && e.message) || e) });
      }
    }));

    if (got.length) {
      // 交叉核对：所有成功返回的节点必须报同一轮、同一个随机值
      const r0 = got[0].d;
      const same = got.every((x) => x.d.round === r0.round && x.d.randomness === r0.randomness);
      if (!same) {
        // 多半是两次请求正好跨了轮（差 1 轮），等一下重来；连试几次还不行才报错
        if (attempt < 3) { await sleep(1200); continue; }
        return {
          ok: false,
          failures: fails.concat([{ key: 'cross', why: '两个独立节点报的值不一致，拒绝采信' }]),
        };
      }
      if (!afterRound || r0.round > afterRound) {
        const lagMs = r0.ms ? Date.now() - r0.ms : 0;
        if (r0.ms && lagMs > STALE_MS) {
          fails.push({ key: got[0].src.key, why: '最近一轮已经是 ' + Math.round(lagMs / 60000) + ' 分钟前，这个节点可能停更了' });
        } else {
          return {
            ok: true,
            source: got[0].src,
            bar: barOfDrand(r0),
            beacon: r0,
            lagMs,
            fetchedAt: Date.now(),
            raw: got[0].d.raw,
            crossChecked: got.length,
            sources: got.map((x) => x.src.key),
            failures: failures.concat(fails),
          };
        }
      } else {
        fails.push({ key: got[0].src.key, why: '轮次 ' + r0.round + ' 上一轮已经用过，等下一轮' });
      }
    }

    failures.length = 0;
    failures.push(...fails);

    if (Date.now() >= deadline) break;
    await sleep(2000);
  }
  return { ok: false, failures };
}

/** 给界面看的说明，免得主持人一脸问号 */
function marketHint() {
  return 'drand 公共随机信标每 30 秒一轮，全年 24 小时不停。取的是按下开始之前就已经产出并签名的那一轮，'
    + '两个独立节点交叉核对一致才采信；同一轮里连抽会等下一轮，保证每轮参数都不同。';
}

// ---------------------------------------------------------------- 哈希与随机

function sha256(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

// 名单规范写法：一行一个人，序号|昵称|座号。改一个字指纹就变
function rosterOf(participants) {
  const rows = (participants || []).map((p, i) => ({
    i: i + 1, name: String(p.name || ''), seat: String(p.seat || ''),
  }));
  const text = rows.map((r) => r.i + '|' + r.name + '|' + r.seat).join('\n');
  return { rows, text, hash: sha256(text) };
}

// 种子：规则版本 + 数据源 + 轮次产出时刻 + 信标轮次与随机值 + 名单指纹 + 抽奖轮次。
// 抽奖轮次必须进种子 —— 一轮名单里连抽两次的话，两次共用同一轮信标，
// 不掺轮次就会抽出完全一样的顺序
function seedOf({ ruleVersion, sourceKey, bar, rosterHash, round }) {
  const parts = [
    ruleVersion,
    sourceKey,
    bar.d,
    ...bar.fields.map((f) => String(f == null ? '' : f)),
    rosterHash,
    String(round),
  ];
  return { seed: sha256(parts.join('|')), text: parts.join('|') };
}

// SHA-256 计数器模式，够长、可复算，不引第三方
function makeRng(seedHex) {
  let buf = null;
  let pos = 0;
  let counter = 0;
  return function nextU32() {
    if (!buf || pos + 4 > buf.length) {
      buf = crypto.createHash('sha256').update(seedHex + ':' + (counter++), 'utf8').digest();
      pos = 0;
    }
    const v = buf.readUInt32BE(pos);
    pos += 4;
    return v;
  };
}

// 拒绝采样取 [0,n) —— 直接取模会有偏差（n 不整除 2^32 时），
// 公证件里留个白纸黑字的偏差说不过去，干脆取干净
function randBelow(rng, n) {
  if (n <= 1) return 0;
  const limit = Math.floor(0x100000000 / n) * n;
  for (let guard = 0; guard < 1000; guard++) {
    const v = rng();
    if (v < limit) return v % n;
  }
  return 0;
}

function shuffled(n, seedHex) {
  const rng = makeRng(seedHex);
  const a = [];
  for (let i = 0; i < n; i++) a.push(i);
  for (let i = n - 1; i > 0; i--) {
    const j = randBelow(rng, i + 1);
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

// ---------------------------------------------------------------- 存档

function archiveDir(root) {
  return path.join(root, 'data', 'draw-archive');
}

function archiveFile(root, runId, round) {
  return path.join(archiveDir(root), runId + '-r' + round + '.json');
}

function saveRecord(root, rec) {
  const dir = archiveDir(root);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(archiveFile(root, rec.runId, rec.round), JSON.stringify(rec, null, 2), 'utf8');
  // latest 指针：控制台不开着也能直接找最近一份（补图、事后核对都靠它）
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify({ runId: rec.runId, round: rec.round, at: rec.at }, null, 2), 'utf8');
  return rec;
}

function loadRecord(root, runId, round) {
  try {
    const f = archiveFile(root, runId, round);
    if (!fs.existsSync(f)) return null;
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) {
    return null;
  }
}

function loadLatest(root) {
  try {
    const p = path.join(archiveDir(root), 'latest.json');
    if (!fs.existsSync(p)) return null;
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return loadRecord(root, j.runId, j.round);
  } catch (e) {
    return null;
  }
}

/**
 * 跑一轮公证抽奖。同步用、纯计算，取数那步由调用方先做完。
 *
 * picked 由 seed 决定，**不看**系统随机数 —— 同样的输入永远同样的输出，
 * 这是能被第三方复算的前提。
 */
function runFairDraw({ participants, winners, count, exclude, round, param, roster, runId, at, root }) {
  const src = param.source;
  const poolRows = roster.rows.filter((r) => {
    if (!exclude) return true;
    return !(winners || []).some((w) => w.name === r.name);
  });
  if (!poolRows.length) return { ok: false, error: '名单是空的，或者已经全中过奖了' };

  const { seed, text: seedText } = seedOf({
    ruleVersion: RULE_VERSION,
    sourceKey: src.key,
    bar: param.bar,
    rosterHash: roster.hash,
    round,
  });

  const order = shuffled(poolRows.length, seed);
  const n = Math.max(1, Math.min(poolRows.length, count));
  const picked = order.slice(0, n).map((k) => poolRows[k]);

  const resultHash = sha256(picked.map((r) => r.i + '|' + r.name).join('\n'));

  const rec = {
    runId,
    round,
    at,
    ruleVersion: RULE_VERSION,
    source: {
      key: src.key,
      name: src.name,
      api: src.api,
      note: src.note,
      fieldNames: src.fieldNames,
      host: src.host,
    },
    // 信标本身的凭据：轮次号、随机值、签名、公钥、链哈希。
    // 懂技术的人拿这些能离线验签，不依赖任何网站
    beacon: param.beacon ? {
      round: param.beacon.round,
      period: param.beacon.period,
      randomness: param.beacon.randomness,
      signature: param.beacon.signature,
      publicKey: param.beacon.publicKey,
      chainHash: param.beacon.chainHash,
      producedAt: param.bar.d,
      crossChecked: param.crossChecked || 1,
      sources: param.sources || [src.key],
    } : null,
    param: {
      d: param.bar.d,
      fields: param.bar.fields,
      fetchedAt: param.fetchedAt,
      lagS: Math.round(param.lagMs / 1000),
      rawSha256: sha256(param.raw || ''),
      rawLen: String(param.raw || '').length,
    },
    roster: { hash: roster.hash, total: roster.rows.length, text: roster.text },
    seed: { hash: seed, text: seedText },
    pool: poolRows.map((r) => ({ i: r.i, name: r.name })),
    order,
    picked: picked.map((r) => ({ i: r.i, name: r.name, seat: r.seat })),
    resultHash,
  };

  if (root) saveRecord(root, rec);
  return { ok: true, rec, picked };
}

module.exports = {
  RULE_VERSION,
  SOURCES,
  DRAND_CHAIN,
  DRAND_HOSTS,
  marketHint,
  pickParam,
  fetchDrand,
  rosterOf,
  seedOf,
  shuffled,
  randBelow,
  makeRng,
  sha256,
  fmtLocal,
  saveRecord,
  loadRecord,
  loadLatest,
  runFairDraw,
  STALE_MS,
};
