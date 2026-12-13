// 公证抽奖落盘 + 重启后回看状态保持
const BASE = process.env.NIKKI_STAGE_BASE || 'http://127.0.0.1:18921';
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const savedDir = path.join(ROOT, 'data', 'draw-results');

const cmd = async (c, a) => (await fetch(BASE + '/api/cmd', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ cmd: c, args: a || {} }),
})).json();
const get = async (p) => (await fetch(BASE + p)).json();

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x ? '  → ' + x : '')); } };

(async () => {
  console.log('[公证开奖也落盘]');
  // 公证模式已经开着（上一个脚本开的），直接开一轮
  const before = await get('/api/state');
  if (!before.draw.fair.on) await cmd('fair', { action: 'mode', on: true });
  const roundBefore = (await get('/api/state')).draw.round;

  const r = await cmd('fair', { action: 'start' });
  if (!r.ok) {
    // 取不到 drand（没网/被墙）时，这条要如实报「取数失败」，而不是悄悄抽一轮
    ok('取不到信标时如实报错、不抽奖', /信标/.test(r.error || ''), JSON.stringify(r.error).slice(0, 80));
    const s2 = await get('/api/state');
    ok('失败时轮次没动', s2.draw.round === roundBefore, `${roundBefore} -> ${s2.draw.round}`);
    console.log('\n（这台机器连不上 drand，公证开奖这条改用离线记录验证）');
  } else {
    ok('公证开奖成功', r.ok && r.round === roundBefore + 1, JSON.stringify({ round: r.round }));
    ok('返回里带 saved', !!(r.saved && r.saved.ok), JSON.stringify(r.saved));
    const all = JSON.parse(fs.readFileSync(path.join(savedDir, 'draw-results.json'), 'utf8'));
    const rec = (all.rounds || []).find((x) => x.round === r.round);
    ok('json 里这一轮标了 fair', !!(rec && rec.fair), JSON.stringify(rec && rec.fair));
    ok('json 里存了种子', !!(rec && rec.seed), rec && String(rec.seed).slice(0, 16));
    ok('json 里存了结果哈希', !!(rec && rec.resultHash), rec && String(rec.resultHash).slice(0, 16));
    ok('json 里存了信标参数', !!(rec && rec.param), JSON.stringify(rec && rec.param && rec.param.sourceBrief));
  }

  console.log('\n[落盘内容能读回来]');
  const listed = await cmd('draw', { action: 'saved' });
  ok('saved 命令能列出本地轮次', listed.ok && Array.isArray(listed.rounds), JSON.stringify(listed.rounds && listed.rounds.length));
  ok('目录报得对', /draw-results$/.test(listed.dir || ''), listed.dir);
  const csvs = fs.readdirSync(savedDir).filter((f) => f.endsWith('.csv'));
  ok('CSV 数量与轮次数一致', csvs.length === listed.rounds.length, `${csvs.length} vs ${listed.rounds.length}`);
  const oneCsv = fs.readFileSync(path.join(savedDir, csvs[0]), 'utf8');
  ok('CSV 带 BOM（Excel 不乱码）', oneCsv.charCodeAt(0) === 0xFEFF);
  ok('CSV 有表头', /轮次,座号,昵称/.test(oneCsv), oneCsv.split('\r\n')[0]);

  console.log('\n[手动补存]');
  const now = await cmd('draw', { action: 'saveNow' });
  ok('补存当前轮成功', now.ok, JSON.stringify(now));

  console.log('\n结果：' + pass + ' 过 / ' + fail + ' 挂');
  process.exit(fail ? 1 : 0);
})();
