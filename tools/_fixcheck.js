'use strict';
// v0.2.0 修复项的针对性验证。在临时目录里跑，不碰真实数据。
const fs = require('fs');
const path = require('path');
const os = require('os');
const ROOT = path.resolve(process.argv[2] || '.');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-t-'));
for (const d of ['config', 'data', 'media/ppt', 'media/music']) fs.mkdirSync(path.join(dir, d), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'version.json'), path.join(dir, 'version.json'));
fs.writeFileSync(path.join(dir, 'config', 'roster.json'), '[]');
const { Store } = require(path.join(ROOT, 'app', 'store.js'));
const s = new Store({ root: dir });
let ok = 0, bad = 0;
const t = (n, c, x) => { if (c) ok++; else { bad++; console.log('  ✗ ' + n + (x ? ' → ' + x : '')); } };

// 1 白名单超过 800 人，主播那条还在；长昵称按前 12 字比
s.whitelist.mode = 'strict';   // 临时目录里没有名单文件，默认是「全放」，这里按严格模式测
s.whitelist.people = [{ name: '主播', uid: '1', note: 'host' }];
const text = 'uid,昵称\n' + Array.from({ length: 900 }, (_, i) => (1000 + i) + ',名字' + i).join('\n');
s.importUids(text, { replace: true });
t('导入 900 人后截到 800，主播还在最前', s.whitelist.people[0].note === 'host' && s.whitelist.people.length === 800,
  JSON.stringify([s.whitelist.people[0], s.whitelist.people.length]));
const longName = '一二三四五六七八九十1234';
t('不在名单的长昵称进不来', s._admit(longName, '', false, 'bili').ok === false);
s.whitelist.people.push({ name: longName, uid: '', note: '报名' });
s._reindexWhitelist();
t('名单里的长昵称按前 12 字对得上', s._admit(longName, '', false, 'bili').ok === true);

// 2 投票：开着倒计时换题，倒计时和票一起清
s.state.vote.channel = 'both';
s.command('vote', { action: 'bank_set', bank: [{ q: 'A?', options: ['x', 'y'] }, { q: 'B?', options: ['p', 'q'] }] });
s.command('vote', { action: 'bank_apply', index: 0 });
s.state.vote.open = true; s.state.vote.endsAt = Date.now() + 60000; s.state.vote.remain = 60000;
s.command('vote', { action: 'bank_next' });
t('换题后倒计时清零、票清零、没开票', s.state.vote.endsAt === 0 && s.state.vote.remain === 0 && s.state.vote.total === 0 && s.state.vote.open === false);

// 3 音乐
s.state.media.music = ['a.mp3', 'b.mp3', 'c.mp3'];
s.state.music.file = 'zzz.mp3';
s.command('music', { action: 'prev' });
t('当前曲不在清单时，上一首 = 最后一首', s.state.music.file === 'c.mp3', s.state.music.file);
s.state.music.file = 'zzz.mp3';
s.command('music', { action: 'next' });
t('当前曲不在清单时，下一首 = 第一首', s.state.music.file === 'a.mp3', s.state.music.file);
s.command('music', { action: 'seek', position: 12.5 });
t('拖进度条', s.state.music.seekTo === 12.5);
s.command('music', { action: 'seek', position: 'abc' });
t('坏位置被忽略', s.state.music.seekTo === 12.5);
s.command('music', { action: 'volume', value: 'abc' });
t('坏音量不会变成 NaN', Number.isFinite(s.state.music.volume), String(s.state.music.volume));

// 4 抽奖滚动中清空名单：两秒后不该有人被写回
s.participants = Array.from({ length: 30 }, (_, i) => ({ name: '人' + i, seat: '', id: 'i' + i }));
s.command('draw', { action: 'start' });
s.command('draw', { action: 'clear' });
setTimeout(() => {
  t('清空后不再有人被写回中奖名单', s.winners.length === 0 && s.state.draw.rolling === false, String(s.winners.length));

  // 5 节目单到头提示
  s.playlist = [{ title: '一', kind: 'standby' }, { title: '二', kind: 'standby' }];
  s.state.program.index = 0;
  const p = s.command('play', { action: 'prev' });
  t('第一项再往回报 atStart', p.ok && p.atStart === true && p.atEnd === false, JSON.stringify(p));
  s.command('play', { action: 'next' });
  const n2 = s.command('play', { action: 'next' });
  t('最后一项再往后报 atEnd', n2.atEnd === true && n2.atStart === false, JSON.stringify(n2));

  // 6 手机端报名上限
  s.participants = [];
  for (let i = 0; i < 5000; i++) s.wallJoin('客' + i);
  t('名单到 5000 后拒收', s.wallJoin('再多一个').ok === false && s.participants.length === 5000);

  console.log('结果: ' + ok + ' 过 / ' + bad + ' 挂');
  process.exit(bad ? 1 : 0);
}, 2900);
