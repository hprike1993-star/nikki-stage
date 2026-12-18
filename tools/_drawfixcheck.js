// 本轮五项修正的接口验收
const BASE = process.env.NIKKI_STAGE_BASE || 'http://127.0.0.1:18921';
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const savedDir = path.join(ROOT, 'data', 'draw-results');
const archiveDir = path.join(ROOT, 'data', 'draw-archive');

const cmd = async (c, a) => (await fetch(BASE + '/api/cmd', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ cmd: c, args: a || {} }),
})).json();
const get = async (p) => (await fetch(BASE + p)).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x ? '  → ' + x : '')); } };

(async () => {
  // 先把上一轮测试留下的存档清干净（这是专门的「重置」动作，会清掉本地结果）
  await cmd('draw', { action: 'resetRecords' });
  console.log('[1] 公示名单不再截断到 120');
  await cmd('draw', { action: 'clear' });
  for (let i = 1; i <= 150; i++) await cmd('draw', { action: 'add', name: '测试' + i, seat: i + '桌' });
  await cmd('fair', { action: 'mode', on: true });
  await cmd('fair', { action: 'phase', phase: 'roster' });
  let s = await get('/api/state');
  ok('名单 150 人', s.participantList.length === 150, String(s.participantList.length));
  ok('rosterPreview 是全部 150 人', s.draw.fair.rosterPreview.length === 150, String(s.draw.fair.rosterPreview.length));
  ok('rosterTotal = 150', s.draw.fair.rosterTotal === 150, String(s.draw.fair.rosterTotal));

  console.log('\n[2] 重置开奖记录');
  await cmd('fair', { action: 'mode', on: false });
  await cmd('draw', { action: 'count', value: 2 });
  let r = await cmd('draw', { action: 'start' });
  ok('第一轮开始', r.ok, JSON.stringify(r));
  await sleep(3400);
  s = await get('/api/state');
  ok('已抽 1 轮', s.draw.round === 1, String(s.draw.round));
  ok('有 2 个中奖', s.winners.length === 2, String(s.winners.length));
  ok('存了 1 个 CSV', fs.readdirSync(savedDir).filter((f) => f.endsWith('.csv')).length === 1, fs.readdirSync(savedDir).join(','));

  console.log('\n[3] 撤销重抽不覆盖旧记录');
  const filesBefore = fs.readdirSync(savedDir).filter((f) => f.endsWith('.csv'));
  r = await cmd('draw', { action: 'undo' });
  ok('撤销成功', r.ok, JSON.stringify(r));
  r = await cmd('draw', { action: 'start' });
  ok('重抽开始', r.ok, JSON.stringify(r));
  await sleep(3400);
  s = await get('/api/state');
  const filesAfter = fs.readdirSync(savedDir).filter((f) => f.endsWith('.csv'));
  ok('重抽后轮次还是 1', s.draw.round === 1, String(s.draw.round));
  ok('CSV 数量变成 2 份（旧的不被覆盖）', filesAfter.length === 2, filesAfter.join(','));
  ok('文件名不带「轮」字，是日期+时间', filesAfter.every((f) => /^\d{4}-\d{2}-\d{2}-\d{6}(-\d+)?\.csv$/.test(f)), filesAfter.join(','));
  const all = JSON.parse(fs.readFileSync(path.join(savedDir, 'draw-results.json'), 'utf8'));
  const sameRound = (all.rounds || []).filter((x) => x.round === 1);
  ok('json 里同一轮有两条记录', sameRound.length === 2, JSON.stringify(sameRound.map((x) => ({ id: x.id, round: x.round, undone: x.undone }))));
  ok('其中一条标了 undone', sameRound.some((x) => x.undone === true), JSON.stringify(sameRound.map((x) => x.undone)));
  const fresh = sameRound.find((x) => !x.undone);
  ok('未撤销的那条就是当前中奖者', !!fresh && JSON.stringify(fresh.winners.map((w) => w.name).sort()) === JSON.stringify(s.winners.map((w) => w.name).sort()),
    JSON.stringify(fresh && fresh.winners));

  console.log('\n[4] 清空开奖记录并重置轮次');
  r = await cmd('draw', { action: 'resetRecords' });
  ok('resetRecords 成功', r.ok, JSON.stringify(r));
  s = await get('/api/state');
  ok('中奖名单清空', s.winners.length === 0, String(s.winners.length));
  ok('轮次归零', s.draw.round === 0, String(s.draw.round));
  ok('lastResults 清空', (s.draw.lastResults || []).length === 0, String((s.draw.lastResults || []).length));
  ok('本地 draw-results 清掉', !fs.existsSync(savedDir) || fs.readdirSync(savedDir).length === 0, fs.existsSync(savedDir) ? fs.readdirSync(savedDir).join(',') : 'no dir');
  ok('本地 draw-archive 清掉', !fs.existsSync(archiveDir) || fs.readdirSync(archiveDir).length === 0, fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir).join(',') : 'no dir');
  r = await cmd('draw', { action: 'resetRecords' });
  ok('再清一次也不报错', r.ok, JSON.stringify(r));

  console.log('\n结果：' + pass + ' 过 / ' + fail + ' 挂');
  process.exit(fail ? 1 : 0);
})();
