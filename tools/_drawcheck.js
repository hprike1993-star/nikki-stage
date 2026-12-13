// 本轮四件事的验收：
//   ① 「展示本轮结果」只展示，不抽新的一轮
//   ② 开奖只能从顶部「开始抽奖」触发
//   ③ 回看任意一轮：能选、大屏跟着换、轮次号对得上
//   ④ 每抽完一轮自动落盘到 data/draw-results
const BASE = process.env.NIKKI_STAGE_BASE || 'http://127.0.0.1:18921';

const post = async (p, body) => {
  const r = await fetch(BASE + p, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  return r.json();
};
const cmd = (c, a) => post('/api/cmd', { cmd: c, args: a || {} });
const get = async (p) => (await fetch(BASE + p)).json();

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x ? '  → ' + x : '')); } };

(async () => {
  const fs = require('fs');
  const path = require('path');
  const ROOT = path.resolve(__dirname, '..');
  const savedDir = path.join(ROOT, 'data', 'draw-results');
  fs.rmSync(savedDir, { recursive: true, force: true });

  // 准备一份名单
  await cmd('draw', { action: 'clear' });
  for (let i = 1; i <= 20; i++) await cmd('draw', { action: 'add', name: '测试' + i, seat: i + '桌' });
  let s = await get('/api/state');
  ok('名单 20 人', s.participantList.length === 20, String(s.participantList.length));

  // ---------- ④ 普通抽奖：抽一轮就自动落盘 ----------
  console.log('\n[④ 普通抽奖自动落盘]');
  await cmd('draw', { action: 'count', value: 2 });
  let r = await cmd('draw', { action: 'start' });
  ok('开始抽奖', r.ok, JSON.stringify(r));
  await new Promise((res) => setTimeout(res, 3500));
  s = await get('/api/state');
  ok('第 1 轮已落定', s.draw.round === 1, String(s.draw.round));
  ok('落盘目录已建', fs.existsSync(savedDir), savedDir);
  const csvFiles = fs.existsSync(savedDir) ? fs.readdirSync(savedDir).filter((f) => f.endsWith('.csv')) : [];
  ok('生成了当轮 CSV', csvFiles.length === 1, csvFiles.join(','));
  const allFile = path.join(savedDir, 'draw-results.json');
  ok('生成了全量 json', fs.existsSync(allFile));
  if (fs.existsSync(allFile)) {
    const all = JSON.parse(fs.readFileSync(allFile, 'utf8'));
    ok('json 里记着第 1 轮', (all.rounds || []).some((x) => x.round === 1), JSON.stringify((all.rounds || []).map((x) => x.round)));
    const one = (all.rounds || []).find((x) => x.round === 1);
    ok('json 里有两个中奖人', one && one.winners.length === 2, one && String(one.winners.length));
  }
  ok('生成了追加日志', fs.existsSync(path.join(savedDir, 'draw-results.log')));
  const logTxt = fs.existsSync(path.join(savedDir, 'draw-results.log'))
    ? fs.readFileSync(path.join(savedDir, 'draw-results.log'), 'utf8') : '';
  ok('日志里有「第1轮」', /第1轮/.test(logTxt), logTxt.trim());
  ok('state 里带 lastSaved', !!(s.draw.lastSaved && s.draw.lastSaved.ok), JSON.stringify(s.draw.lastSaved));

  // ---------- 再抽两轮，攒够回看素材 ----------
  console.log('\n[攒三轮]');
  for (const n of [1, 3]) {
    await cmd('draw', { action: 'count', value: n });
    await cmd('draw', { action: 'start' });
    await new Promise((res) => setTimeout(res, 3500));
  }
  s = await get('/api/state');
  ok('已经抽了 3 轮', s.draw.round === 3, String(s.draw.round));
  const savedJson = JSON.parse(fs.readFileSync(allFile, 'utf8'));
  ok('json 里有 3 轮', savedJson.rounds.length === 3, String(savedJson.rounds.length));
  ok('最新一轮是 3', s.draw.viewRound === 0, 'viewRound=' + s.draw.viewRound);

  // ---------- ③ 回看某一轮 ----------
  console.log('\n[③ 回看指定轮次]');
  const round1 = s.winners.filter((w) => w.round === 1).map((w) => w.name);
  r = await cmd('draw', { action: 'viewRound', round: 1 });
  ok('回看第 1 轮成功', r.ok && r.round === 1 && r.follow === false, JSON.stringify(r));
  ok('回看人数对得上', r.shown === 2, String(r.shown));
  s = await get('/api/state');
  ok('大屏 viewRound=1', s.draw.viewRound === 1, String(s.draw.viewRound));
  ok('lastResults 换成第 1 轮的人',
    JSON.stringify(s.draw.lastResults.map((w) => w.name).sort()) === JSON.stringify(round1.slice().sort()),
    JSON.stringify(s.draw.lastResults.map((w) => w.name)));
  ok('轮次号没被改（还是 3）', s.draw.round === 3, String(s.draw.round));

  // 回看不存在的轮次要被挡住
  r = await cmd('draw', { action: 'viewRound', round: 99 });
  ok('回看不存在的轮次被拦下', r.ok === false, JSON.stringify(r));

  // 回到最新
  r = await cmd('draw', { action: 'viewRound', round: 0 });
  ok('回到最新一轮', r.ok && r.follow === true && r.round === 3, JSON.stringify(r));
  s = await get('/api/state');
  ok('viewRound 归零', s.draw.viewRound === 0, String(s.draw.viewRound));

  // ---------- ① 公证模式：「展示本轮结果」不抽新一轮 ----------
  console.log('\n[① 展示本轮结果 ≠ 再抽一次]');
  await cmd('fair', { action: 'mode', on: true });
  await cmd('fair', { action: 'phase', phase: 'roster' });
  s = await get('/api/state');
  const roundBefore = s.draw.round;
  ok('公证模式已开', s.draw.fair.on === true);
  ok('开奖前轮次是 ' + roundBefore, s.draw.round === roundBefore, String(s.draw.round));

  // 模拟点「展示本轮结果」：phase 切到 result，轮次不该变
  r = await cmd('fair', { action: 'phase', phase: 'result' });
  ok('切到结果屏成功', r.ok, JSON.stringify(r));
  s = await get('/api/state');
  ok('轮次没变（没偷偷抽一轮）', s.draw.round === roundBefore, `${roundBefore} -> ${s.draw.round}`);
  ok('中奖人数没变', s.winners.length === 6, String(s.winners.length));

  // 连续点十次结果屏，轮次也不许动
  for (let i = 0; i < 10; i++) await cmd('fair', { action: 'phase', phase: 'result' });
  s = await get('/api/state');
  ok('连点十次也不抽奖', s.draw.round === roundBefore, `${roundBefore} -> ${s.draw.round}`);

  console.log('\n结果：' + pass + ' 过 / ' + fail + ' 挂');
  process.exit(fail ? 1 : 0);
})();
