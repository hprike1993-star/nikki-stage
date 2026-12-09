'use strict';
// v0.2.5 的两项改动验证：搭配赛白名单投票 + 统一 CSV。在临时目录里跑，不碰真实数据。
const fs = require('fs');
const path = require('path');
const os = require('os');
const ROOT = path.resolve(process.argv[2] || '.');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-v25-'));
for (const d of ['config', 'data', 'media/ppt', 'media/music', 'media/match']) fs.mkdirSync(path.join(dir, d), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'version.json'), path.join(dir, 'version.json'));
fs.writeFileSync(path.join(dir, 'config', 'roster.json'), '[]');
const { Store } = require(path.join(ROOT, 'app', 'store.js'));
const csv = require(path.join(ROOT, 'tools', 'csv.js'));
const s = new Store({ root: dir });
let ok = 0, bad = 0;
const t = (n, c, x) => { if (c) ok++; else { bad++; console.log('  ✗ ' + n + (x ? ' → ' + x : '')); } };

// ---------- 1 统一 CSV：同一份表两边各取各的列 ----------
const sample = fs.readFileSync(path.join(ROOT, 'names-sample.csv'), 'utf8');
const rows = csv.parse(sample);
const map = csv.mapColumns(rows[0]);
t('表头认全四列', map.uid === 0 && map.name === 1 && map.seat === 2 && map.wl === 3, JSON.stringify(map));

// 白名单：只收「白名单」列打勾的（4 个是、1 个否）
s.whitelist.mode = 'strict';
const w = s.importUids(sample, { replace: true });
t('白名单只收打了勾的 4 人', w.ok && w.added === 4 && w.off === 1, JSON.stringify(w));
t('「否」的那位没进名单', !s.whitelist.people.some((p) => p.name === '戴围巾的大喵'),
  s.whitelist.people.map((p) => p.name).join(','));
t('没座次的那位也进了白名单', s.whitelist.people.some((p) => p.name === '线上看的大喵'));

// 座次名单：同一份表，只取昵称和座次
const d = s.command('draw', { action: 'import_text', text: sample, replace: true });
t('座次名单收下 5 人', d.ok && s.participants.length === 5, JSON.stringify(d));
t('座次带出来了', (s.participants.find((p) => p.name === '大喵的雨伞') || {}).seat === '1桌',
  JSON.stringify(s.participants[0]));
t('座次空着只记名字', (s.participants.find((p) => p.name === '线上看的大喵') || {}).seat === '');

// 一格都没打勾时不许动现有名单
const before = s.whitelist.people.length;
const r0 = s.importUids('uid,昵称,白名单\n200001,甲,否\n200002,乙,', { replace: true });
t('没勾就报错、现有名单不动', r0.ok === false && s.whitelist.people.length === before, JSON.stringify(r0));

// 老格式（没有白名单列）仍然全收
const r1 = s.importUids('uid,昵称\n300001,丙\n300002,丁', { replace: true });
t('老格式全收', r1.ok && r1.added === 2, JSON.stringify(r1));

// ---------- 2 搭配赛白名单投票 ----------
const M = s.state.match;
M.phase = 'voting';
M.vote.open = true;
M.works = [
  { no: 1, name: 'a', file: 'a.jpg', cover: '', alive: true, votes: 0 },
  { no: 2, name: 'b', file: 'b.jpg', cover: '', alive: true, votes: 0 },
];
M.rounds = [1];
M.perVote = 2;

s.whitelist.people = [
  { name: '大喵的雨伞', uid: '100861', note: '报名' },
  { name: '开公交车的大喵', uid: '', note: '报名' },
];
s._reindexWhitelist();

// 开关关着：谁都能投
M.onlyWl = false;
let r = s.castMatchBallot('001', '路人甲', '999999', {});
t('关着时名单外也能投', r.took === true, JSON.stringify(r));

// 开关打开：名单外挡下、名单内（uid）通过、名单内（昵称）通过、作弊票不受限
M.onlyWl = true;
s.matchBallots = Object.create(null);
M.works.forEach((x) => { x.votes = 0; });
M.vote.total = 0;
M.vote.dm = { accepted: 0, dup: 0, outsider: 0, invalid: 0, over: 0, cheat: 0 };

r = s.castMatchBallot('001', '路人甲', '999999', {});
t('开着时名单外被挡', r.took === false && r.why === 'outsider', JSON.stringify(r));
t('挡下的记「名单外」', M.vote.dm.outsider === 1, M.vote.dm.outsider);
t('挡下后票数没变', M.works[0].votes === 0);

r = s.castMatchBallot('001', '大喵的雨伞', '100861', {});
t('名单内按 uid 认，投上了', r.took === true && M.works[0].votes === 1, JSON.stringify(r));

r = s.castMatchBallot('002', '开公交车的大喵', '', {});
t('没 uid 的按昵称认', r.took === true && M.works[1].votes === 1, JSON.stringify(r));

r = s.castMatchBallot('001 002', '作弊', '', { cheat: true });
t('作弊票不受白名单限制', r.took === true, JSON.stringify(r));

// 开关存在存档里，重启还在
t('onlyWl 进了快照', s.snapshot().match.onlyWl === true);
s.command('match', { action: 'config', onlyWl: false });
t('config 能关掉', s.state.match.onlyWl === false);
t('关开关不动赛况提示', !/赛程/.test(s.state.match.note), s.state.match.note);

// ---------- 3 范例文件本身 ----------
const txt = fs.readFileSync(path.join(ROOT, 'names-sample.csv'), 'utf8');
t('范例带 BOM（Excel 不乱码）', txt.charCodeAt(0) === 0xFEFF);
t('范例用 CRLF', /\r\n/.test(txt));

fs.rmSync(dir, { recursive: true, force: true });
console.log(bad ? `\n✗ ${bad} 项没过（通过 ${ok}）` : `\n✓ 全部通过（${ok} 项）`);
process.exit(bad ? 1 : 0);
