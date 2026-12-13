'use strict';
// 崩溃恢复：模拟「进程被强杀，state.json 没来得及落盘」，验证大屏结果能从存档补回来。
//
// 为什么要单独测这个：state.json 是延迟写（_save 攒一下再落），断电、任务管理器结束任务
// 的时候最后一次改动根本没进磁盘。结果就是中奖记录还在、lastResults 却空了，
// 大屏显示「准备开始」——现场看着像抽奖结果丢了。data/draw-results 是每轮单独写的，
// 比 state.json 新鲜，启动时从那里补。
//
// 用法：node tools/_drawrestore.js <项目根>
// 会临时改 data/state.json 再起一个独立实例，跑完还原现场，不碰正在跑的那个服务。
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || '.');
const PORT = Number(process.env.NIKKI_STAGE_PORT || 18931);

let pass = 0;
let fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x ? '  → ' + x : '')); } };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(p) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port: PORT, path: p }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => { try { resolve(JSON.parse(t)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(4000, () => req.destroy(new Error('超时')));
  });
}

(async () => {
  // 在临时目录里复制一份能跑的最小项目，不去动现场的 data
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-restore-'));
  for (const d of ['app', 'tools', 'config']) {
    fs.cpSync(path.join(ROOT, d), path.join(tmp, d), { recursive: true });
  }
  fs.copyFileSync(path.join(ROOT, 'version.json'), path.join(tmp, 'version.json'));
  for (const d of ['data', 'media/ppt', 'media/music', 'media/match', 'media/images']) {
    fs.mkdirSync(path.join(tmp, d), { recursive: true });
  }

  // 造三份存档，模拟「已经抽过 3 轮」
  const savedDir = path.join(tmp, 'data', 'draw-results');
  fs.mkdirSync(savedDir, { recursive: true });
  const rounds = [1, 2, 3].map((r) => ({
    round: r,
    at: 1797170000000 + r * 1000,
    prize: '',
    fair: false,
    winners: [{ name: '存档' + r + '号', seat: r + '桌', prize: '' }],
  }));
  fs.writeFileSync(path.join(savedDir, 'draw-results.json'), JSON.stringify({ rounds, updatedAt: Date.now() }, null, 2), 'utf8');

  // 模拟崩溃后的 state.json：lastResults 空、round 落后一轮
  fs.writeFileSync(path.join(tmp, 'data', 'state.json'), JSON.stringify({
    participants: [{ id: 'a', name: '存档1号', seat: '1桌' }],
    winners: rounds.flatMap((r) => r.winners.map((w) => ({ ...w, round: r.round, at: r.at }))),
    lastResults: [],
    draw: { round: 2, viewRound: 0, excludeWinners: true, count: 1, rounds: [] },
    scene: 'draw',
  }, null, 2), 'utf8');

  const srv = spawn(process.execPath, [path.join(tmp, 'app', 'server.js')], {
    cwd: tmp,
    env: { ...process.env, NIKKI_STAGE_PORT: String(PORT) },
    stdio: 'ignore',
  });

  let s = null;
  try {
    for (let i = 0; i < 40; i++) {
      try { s = await getJson('/api/state'); break; } catch (e) { await sleep(250); }
    }
    if (!s) throw new Error('服务没起来');

    console.log('[崩溃恢复]');
    console.log('  state.json 里 lastResults 是空的、round=2；存档里有 3 轮');
    console.log('  启动后：round=' + s.draw.round + ' lastResults='
      + (s.draw.lastResults || []).map((w) => w.name).join('、'));

    ok('大屏结果没变空', (s.draw.lastResults || []).length > 0, String((s.draw.lastResults || []).length));
    ok('补回来的是存档里最后一轮',
      (s.draw.lastResults || []).length === 1 && (s.draw.lastResults[0] || {}).name === '存档3号',
      JSON.stringify((s.draw.lastResults || []).map((w) => w.name)));
    ok('轮次号补到 3（没被落后存档拖小）', s.draw.round === 3, String(s.draw.round));
    ok('记下了从存档恢复过', !!(s.draw.restoredFrom && s.draw.restoredFrom.dir), JSON.stringify(s.draw.restoredFrom));
    ok('落盘清单能读', !!(s.drawSaved && (s.drawSaved.rounds || []).length === 3), String(s.drawSaved && (s.drawSaved.rounds || []).length));

    // 有内容的时候不该被存档覆盖：再启动一次，确认还是同一份
    const before = (s.draw.lastResults || []).map((w) => w.name).join('、');
    srv.kill();
    await sleep(600);
    const srv2 = spawn(process.execPath, [path.join(tmp, 'app', 'server.js')], {
      cwd: tmp, env: { ...process.env, NIKKI_STAGE_PORT: String(PORT) }, stdio: 'ignore',
    });
    let s2 = null;
    for (let i = 0; i < 40; i++) {
      try { s2 = await getJson('/api/state'); break; } catch (e) { await sleep(250); }
    }
    ok('再次启动结果不变', !!s2 && (s2.draw.lastResults || []).map((w) => w.name).join('、') === before,
      s2 && (s2.draw.lastResults || []).map((w) => w.name).join('、'));
    srv2.kill();
  } catch (e) {
    console.log('  ✗ 跑挂了：' + e.message);
    fail++;
  } finally {
    try { srv.kill(); } catch (e) {}
    // Windows 上进程退出和文件句柄释放不是同步的，立刻删目录会 EPERM。
    // 等一会儿、失败再重试几次；实在删不掉就算了（临时目录，系统会自己清）
    await sleep(800);
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); break; } catch (e) { await sleep(500); }
    }
  }

  console.log(fail ? '\n✗ ' + fail + ' 项没过' : '\n✓ 全部通过（' + pass + ' 项）');
  process.exit(fail ? 1 : 0);
})();
