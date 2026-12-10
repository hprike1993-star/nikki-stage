'use strict';
/**
 * 生成一张公证抽奖的样图用的：拿真实名单跑一轮，记录写到临时目录，
 * 不动项目里的 data/state.json（那是现场的真数据，别拿它做实验）。
 *
 *   node tools/_fairdemo.js out=<目录>
 */
const fs = require('fs');
const path = require('path');
const fair = require('../app/fair');

const ROOT = path.resolve(__dirname, '..');
const arg = process.argv.find((a) => a.startsWith('out='));
const OUT = arg ? path.resolve(arg.slice(4)) : path.join(ROOT, 'data', 'draw-archive');

(async () => {
  const st = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'state.json'), 'utf8'));
  const people = (st.participants || []).map((p) => ({ name: p.name, seat: p.seat || '' }));
  if (!people.length) throw new Error('state.json 里没有名单');
  const roster = fair.rosterOf(people);
  const p = await fair.pickParam();
  if (!p.ok) throw new Error('取不到行情：' + JSON.stringify(p.failures));
  const r = fair.runFairDraw({
    participants: people,
    winners: [],
    count: 3,
    exclude: true,
    round: 1,
    param: p,
    roster,
    runId: 'demo' + Date.now().toString(36),
    at: Date.now(),
    root: OUT,
  });
  if (!r.ok) throw new Error(r.error);
  const file = path.join(OUT, r.rec.runId + '-r' + r.rec.round + '.json');
  console.log(JSON.stringify({
    file,
    people: people.length,
    winners: r.rec.picked.map((w) => w.name),
    param: r.rec.param.d + ' ' + r.rec.param.fields.join('/'),
    source: r.rec.source.brief || r.rec.source.name,
  }, null, 2));
})();
