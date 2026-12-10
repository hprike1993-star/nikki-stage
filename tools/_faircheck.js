'use strict';
/**
 * 公证抽奖端到端自检（2026-12-10）
 *
 * 起一个测试实例，走完整流程：开公证模式 → 导名单 → 公示 → 取数开奖 → 读存档，
 * 再用存档里的种子自己复算一遍，确认结果能被第三方重现。
 * 跑法见 tools/_fairrun.js，本文件只做逻辑。
 */

const BASE = process.env.FAIR_BASE || 'http://127.0.0.1:18931';

async function cmd(c, args) {
  const r = await fetch(BASE + '/api/cmd', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cmd: c, args: args || {} }),
  });
  const j = await r.json().catch(() => ({ ok: false, error: '返回不是 JSON' }));
  return j;
}

function check(name, cond, extra) {
  const ok = !!cond;
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (extra ? '  ' + extra : ''));
  if (!ok) process.exitCode = 1;
  return ok;
}

(async () => {
  console.log('== 公证抽奖自检 ==');
  const names = [
    '开公交车的大喵', '大喵的雨伞', '大喵的保温杯', '骑电动车的大喵', '大喵的耳机',
    '大喵的拖鞋', '开地铁的大喵', '大喵的水杯', '大喵的鼠标', '坐高铁的大喵',
    '大喵的台灯', '开卡车的大喵', '大喵的背包', '大喵的钥匙扣', '骑自行车的大喵',
  ];

  let r = await cmd('fair', { action: 'mode', on: true });
  check('开公证模式', r.ok && r.on === true);

  r = await cmd('draw', { action: 'clear' });
  r = await cmd('draw', { action: 'import_text', text: names.join('\n'), replace: true });
  check('导入名单 ' + names.length + ' 人', r.ok, r.error || '');

  r = await cmd('fair', { action: 'phase', phase: 'roster' });
  check('公示名单并锁指纹', r.ok && r.rosterTotal === names.length, (r.rosterHash || '').slice(0, 12));

  r = await cmd('fair', { action: 'start' });
  if (!r.ok) {
    console.log('  开奖失败：' + r.error);
    process.exitCode = 1;
    return;
  }
  check('开奖出结果', r.ok && r.picked && r.picked.length === 1, r.picked.map((x) => x.name).join('、'));
  console.log('  参数：' + r.param.sourceBrief + ' ' + r.param.d + '  '
    + r.param.fieldNames.map((n, i) => n + '=' + r.param.fields[i]).join(' '));
  console.log('  种子：' + String(r.seed).slice(0, 40) + '…');

  r = await cmd('fair', { action: 'view' });
  const rec = r.fair;
  check('状态里带得出本轮记录', rec && rec.phase === 'result' && rec.picked.length === 1);

  // 存档读回来
  const rr = await fetch(BASE + '/api/draw/fair/record?runId=' + encodeURIComponent(rec.record.runId)
    + '&round=' + rec.record.round);
  const jj = await rr.json();
  check('存档能读回来', jj.ok && jj.rec && jj.rec.seed && jj.rec.seed.hash);

  // 用存档自己复算：第三方拿这三份数据也该算出同样的名字
  const fair = require('../app/fair');
  const saved = jj.rec;
  const rosterRows = saved.roster.text.split('\n').map((line) => {
    const [i, name, seat] = line.split('|');
    return { i: Number(i), name, seat };
  });
  const param = {
    source: { key: saved.source.key },
    bar: { d: saved.param.d, fields: saved.param.fields },
  };
  const re = fair.runFairDraw({
    participants: rosterRows.map((x) => ({ name: x.name, seat: x.seat })),
    winners: [],
    count: saved.picked.length,
    exclude: true,
    round: saved.round,
    param,
    roster: { rows: rosterRows, text: saved.roster.text, hash: saved.roster.hash },
    runId: saved.runId,
    at: saved.at,
    root: null,
  });
  check('复算能重现同一批中奖者', re.ok && re.rec.resultHash === saved.resultHash,
    re.ok ? re.rec.picked.map((x) => x.name).join('、') : re.error);

  // 同一分钟、换轮次必须换结果（轮次进了种子）
  const re2 = fair.runFairDraw({
    participants: rosterRows.map((x) => ({ name: x.name, seat: x.seat })),
    winners: [],
    count: saved.picked.length,
    exclude: true,
    round: saved.round + 1,
    param,
    roster: { rows: rosterRows, text: saved.roster.text, hash: saved.roster.hash },
    runId: saved.runId,
    at: saved.at,
    root: null,
  });
  check('换轮次结果不同（轮次进种子）', re2.ok && re2.rec.resultHash !== saved.resultHash);

  console.log('== 完成 ==');
})();
