'use strict';
// v0.2.7 的投票规则验证：0 票淘汰、同一作品可重复投、每轮存档与导出。临时目录里跑，不碰真实数据。
const fs = require('fs');
const path = require('path');
const os = require('os');
const ROOT = path.resolve(process.argv[2] || '.');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-v27-'));
for (const d of ['config', 'data', 'media/ppt', 'media/music', 'media/match']) fs.mkdirSync(path.join(dir, d), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'version.json'), path.join(dir, 'version.json'));
fs.writeFileSync(path.join(dir, 'config', 'roster.json'), '[]');
const { Store } = require(path.join(ROOT, 'app', 'store.js'));
const s = new Store({ root: dir });
let ok = 0, bad = 0;
const t = (n, c, x) => { if (c) ok++; else { bad++; console.log('  ✗ ' + n + (x ? ' → ' + x : '')); } };

// 手搭一轮投票：3 个作品，晋级名额 2
const M = s.state.match;
M.folder = 'round1';
M.kind = 'photo';
M.rounds = [2];
M.round = 0;
M.perVote = 2;
M.onlyWl = false;
M.allowRepeat = false;
M.runId = 'runA';
M.phase = 'voting';
M.vote.open = true;
M.works = [
  { no: 1, name: '甲', file: '001-甲.jpg', cover: '', alive: true, votes: 0 },
  { no: 2, name: '乙', file: '002-乙.jpg', cover: '', alive: true, votes: 0 },
  { no: 3, name: '丙', file: '003-丙.jpg', cover: '', alive: true, votes: 0 },
];
M.result = [];
s.matchBallots = Object.create(null);

// ---------- 1 同一作品可重复投 ----------
t('默认关着（不重复）', M.allowRepeat === false);
let r = s.castMatchBallot('001', '甲观众', '1001', {});
t('第一票投上', r.took && M.works[0].votes === 1, JSON.stringify(r));
r = s.castMatchBallot('001', '甲观众', '1001', {});
t('关着时同一作品第二票不算', r.took === false && r.why === 'over', JSON.stringify(r));
t('票数没长', M.works[0].votes === 1);

s.command('match', { action: 'config', allowRepeat: true });
t('开关进了状态', s.state.match.allowRepeat === true && s.snapshot().match.allowRepeat === true);
r = s.castMatchBallot('001', '甲观众', '1001', {});
t('开着时第二票能堆上去', r.took === true && M.works[0].votes === 2, JSON.stringify(r));
r = s.castMatchBallot('001 001', '乙观众', '1002', {});
t('一条写两遍算两票', r.took === true && (r.picks || []).length === 2 && M.works[0].votes === 4, JSON.stringify(r));
r = s.castMatchBallot('001', '乙观众', '1002', {});
t('票数用完就超票', r.took === false && r.why === 'over', JSON.stringify(r));

// ---------- 2 收票：0 票不占名额 ----------
M.works[1].votes = 1;   // 乙只有 1 票，丙 0 票，名额 2
const closed = s.command('match', { action: 'vote_close' });
t('收票成功', closed.ok, JSON.stringify(closed));
const res = s.state.match.result;
const byNo = (n) => res.find((x) => x.no === n) || {};
t('0001 晋级', byNo(1).next === true);
t('0002 晋级', byNo(2).next === true);
t('0 票的 0003 不晋级', byNo(3).next === false && byNo(3).votes === 0);

// 0 票不该被拿来补名额：名额 3，只有 2 个有票
M.rounds = [3];
M.phase = 'voting';
M.vote.open = true;
s.command('match', { action: 'vote_close' });
t('名额 3 也只标记 2 个晋级', s.state.match.result.filter((x) => x.next).length === 2,
  JSON.stringify(s.state.match.result.map((x) => [x.no, x.votes, x.next])));

// ---------- 3 每轮存档 ----------
const archiveFile = path.join(dir, 'data', 'match-archive', 'round1.json');
t('存档文件落盘', fs.existsSync(archiveFile));
const saved = JSON.parse(fs.readFileSync(archiveFile, 'utf8'));
t('存档里有一轮', Array.isArray(saved.rounds) && saved.rounds.length === 1, JSON.stringify(saved && saved.rounds && saved.rounds.length));
const one = saved.rounds[0];
t('存档记了场次和轮次', one.runId === 'runA' && one.round === 0, JSON.stringify({ runId: one.runId, round: one.round }));
t('存档记了每个作品的票和名次', one.items.length === 3 && one.items.every((x) => 'rank' in x && 'next' in x));
t('存档记了投票明细', Array.isArray(one.detail) && one.detail.length >= 2, JSON.stringify(one.detail));
t('存档索引进了快照', s.snapshot().match.roundLogs.length === 1);

// 同一场同一轮再收一次：替换，不叠加
M.phase = 'voting';
M.vote.open = true;
s.command('match', { action: 'vote_close' });
const saved2 = JSON.parse(fs.readFileSync(archiveFile, 'utf8'));
t('同轮重收只留一条', saved2.rounds.length === 1, String(saved2.rounds.length));

// ---------- 4 导出 CSV ----------
const exp = s.matchArchiveCsv('round1', {});
t('导出成功', exp.ok && /\.csv$/.test(exp.name || ''), JSON.stringify(exp && { ok: exp.ok, name: exp.name }));
t('CSV 带 BOM（Excel 不乱码）', (exp.csv || '').charCodeAt(0) === 0xFEFF);
t('CSV 用 CRLF', /\r\n/.test(exp.csv || ''));
const txt = exp.csv || '';
t('CSV 有两个表头段', /轮次,收票时间,晋级名额/.test(txt) && /投票明细/.test(txt));
t('CSV 里写了作品和结果', /甲/.test(txt) && /0 票淘汰/.test(txt));
const only = s.matchArchiveCsv('round1', { id: s.state.match.roundLogs[0].id });
t('按 id 只导这一轮', only.ok && only.csv.includes('第 1 轮'));
t('没存档的比赛导出会报错', s.matchArchiveCsv('no-such', {}).ok === false);

// ---------- 5 0 票全员：不许落定 ----------
M.phase = 'result';
M.result = [{ no: 1, name: '甲', votes: 0, next: false }];
M.works.forEach((w) => { w.votes = 0; w.alive = true; });
M.finished = false;
const nr = s.command('match', { action: 'next_round' });
t('全 0 票时拒绝晋级', nr.ok === false && /0 票/.test(nr.error || ''), JSON.stringify(nr));

// ---------- 6 整场清空 ----------
const reset = s.command('match', { action: 'reset' });
t('清空成功', reset.ok);
t('清空后轮次和存档索引都空', s.state.match.round === -1 && s.state.match.roundLogs.length === 0,
  JSON.stringify({ round: s.state.match.round, logs: s.state.match.roundLogs.length }));
t('磁盘存档还在（留给公示）', fs.existsSync(archiveFile));

// ---------- 7 设定重启还在 ----------
s.state.match.onlyWl = true;
s.state.match.allowRepeat = true;
s._saveNow();
const s2 = new Store({ root: dir });
t('重启后两个投票开关还在', s2.state.match.onlyWl === true && s2.state.match.allowRepeat === true,
  JSON.stringify({ onlyWl: s2.state.match.onlyWl, allowRepeat: s2.state.match.allowRepeat }));
t('作品票数不写进存档（现场状态重扫）', !s2.state.match.works.some((w) => w.votes > 0));

fs.rmSync(dir, { recursive: true, force: true });
console.log(bad ? `\n✗ ${bad} 项没过（通过 ${ok}）` : `\n✓ 全部通过（${ok} 项）`);
process.exit(bad ? 1 : 0);
