'use strict';
// v0.2.8 的验证：入场动画收敛成三种、编号卡时序、冠军/前三甲颁奖画面。
// 临时目录里跑，不碰真实素材与存档。
const fs = require('fs');
const path = require('path');
const os = require('os');
const ROOT = path.resolve(process.argv[2] || '.');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-v28-'));
for (const d of ['config', 'data', 'media/ppt', 'media/music', 'media/match']) fs.mkdirSync(path.join(dir, d), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'version.json'), path.join(dir, 'version.json'));
fs.writeFileSync(path.join(dir, 'config', 'roster.json'), '[]');
const { Store } = require(path.join(ROOT, 'app', 'store.js'));
const s = new Store({ root: dir });
let ok = 0, bad = 0;
const t = (n, c, x) => { if (c) ok++; else { bad++; console.log('  ✗ ' + n + (x ? ' → ' + x : '')); } };

const M = s.state.match;

// ---------- 1 入场动画只剩三种 ----------
t('默认是淡入', M.anim === 'fade', M.anim);
let r = s.command('match', { action: 'config', anim: 'blinds' });
t('能选百叶窗', r.ok && s.state.match.anim === 'blinds');
r = s.command('match', { action: 'config', anim: 'rise' });
t('能选上浮', r.ok && s.state.match.anim === 'rise');
r = s.command('match', { action: 'config', anim: 'lr' });
t('老的左进映射到淡入', r.ok && s.state.match.anim === 'fade', s.state.match.anim);
r = s.command('match', { action: 'config', anim: 'zoom' });
t('老的缩放映射到淡入', r.ok && s.state.match.anim === 'fade', s.state.match.anim);

// ---------- 2 老存档里的动画值读回来也能用 ----------
s.state.match.anim = 'lr';
s._save();
const s2 = new Store({ root: dir });
t('存档里是 lr 也读成淡入', s2.state.match.anim === 'fade', s2.state.match.anim);

// ---------- 3 最后一轮：整份名次都留着，前三甲进 podium ----------
const m = s.state.match;
m.folder = 'final';
m.kind = 'photo';
m.rounds = [3];
m.round = 0;
m.perVote = 1;
m.finished = false;
m.phase = 'result';
m.runId = 'runF';
m.works = [
  { no: 1, name: '晨雾初雪', file: '001-晨雾初雪.jpg', cover: '', alive: true, votes: 5 },
  { no: 2, name: '星灯小夜曲', file: '002-星灯小夜曲.jpg', cover: '', alive: true, votes: 3 },
  { no: 3, name: '午后三点的风', file: '003-午后三点的风.jpg', cover: '', alive: true, votes: 1 },
  { no: 4, name: '玻璃花房', file: '004-玻璃花房.jpg', cover: '', alive: true, votes: 0 },
];
m.result = m.works.map((w) => ({ no: w.no, name: w.name, votes: w.votes, cover: w.cover }));
s.matchBallots = Object.create(null);

r = s.command('match', { action: 'next_round' });
t('落定最后一轮', r.ok && r.finished, JSON.stringify(r && r.error));
t('得分墙保留整份名次', s.state.match.result.length === 4, String(s.state.match.result.length));
t('前三甲是 3 个', s.state.match.podium.length === 3, JSON.stringify(s.state.match.podium.map((p) => p.no)));
t('冠军是 001', s.state.match.podium[0].no === 1 && s.state.match.podium[0].rank === 1);
t('0 票的不上台', !s.state.match.podium.some((p) => p.votes === 0));
t('冠军出来就切到颁奖画面', s.state.match.phase === 'award', s.state.match.phase);
t('快照带上 podium', s.snapshot().match.podium.length === 3);
t('得分墙前三名标金', s.state.match.result.slice(0, 3).every((x) => x.next));

// ---------- 4 颁奖画面能来回切，重放会换 awardAt ----------
const t1 = s.state.match.awardAt || 0;
r = s.command('match', { action: 'award', on: false });
t('能回到得分墙', r.ok && s.state.match.phase === 'result', JSON.stringify(r && r.error));
r = s.command('match', { action: 'award', on: true });
t('能再切回颁奖', r.ok && s.state.match.phase === 'award');
t('重放会刷新 awardAt', (s.state.match.awardAt || 0) >= t1);

// ---------- 5 没走完赛程不让颁奖 ----------
s.state.match.finished = false;
s.state.match.phase = 'result';
r = s.command('match', { action: 'award', on: true });
t('没走完赛程拦下来', r.ok === false && /走完/.test(r.error || ''), JSON.stringify(r));

// ---------- 6 清空会把颁奖数据一起收掉 ----------
s.state.match.finished = true;
s.state.match.podium = [{ no: 1, name: 'x', votes: 1, rank: 1 }];
r = s.command('match', { action: 'reset' });
t('清空后 podium 空', r.ok && !s.state.match.podium.length && s.state.match.phase === 'idle');

// ---------- 7 页面骨架：颁奖和百叶窗的挂点都在 ----------
const screenHtml = fs.readFileSync(path.join(ROOT, 'app/public/screen.html'), 'utf8');
t('大屏有百叶窗挂点', /id="mtBlinds"/.test(screenHtml));
t('大屏有颁奖区块', /id="mtAward"/.test(screenHtml) && /id="mtAwardIn"/.test(screenHtml));
const screenJs = fs.readFileSync(path.join(ROOT, 'app/public/screen.js'), 'utf8');
t('编号卡是 950ms', /MT_CARD_MS = 950/.test(screenJs));
t('素材就绪等了才揭牌', /mtWhenReady/.test(screenJs));
t('每一件都带代数号作废旧回调', /mtGen/.test(screenJs));
const screenCss = fs.readFileSync(path.join(ROOT, 'app/public/screen.css'), 'utf8');
t('CSS 里不再有 .play 入场', !/\.mt-stage\.play\[data-anim/.test(screenCss));
t('三种动画的样式都在', /data-anim="fade"/.test(screenCss) && /data-anim="rise"/.test(screenCss) && /data-anim="blinds"/.test(screenCss));
const controlHtml = fs.readFileSync(path.join(ROOT, 'app/public/control.html'), 'utf8');
t('控制台有颁奖按钮', /id="mtAward"/.test(controlHtml));
t('切换方式只剩三个选项', (controlHtml.match(/<option value="(fade|blinds|rise)"/g) || []).length === 3);

console.log(bad ? '\n✗ ' + bad + ' 项没过（通过 ' + ok + '）' : '\n✓ 全部通过（' + ok + ' 项）');
process.exit(bad ? 1 : 0);
