'use strict';
// 搭配赛整条流程冒烟（对着已启动的服务跑）：scan → open → prep → start → wall → 投票 → 收票 → 导出。
// 只建一个临时比赛文件夹，跑完删掉；不动别的比赛。
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.NIKKI_STAGE_PORT || 18921);
const BASE = 'http://127.0.0.1:' + PORT;
const FOLDER = 'smoke-' + Date.now().toString(36);
const dir = path.join(ROOT, 'media', 'match', FOLDER);

let session;
const cmd = async (action, extra) => {
  const r = await fetch(BASE + '/api/cmd', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cmd: 'match', args: Object.assign({ action }, extra || {}), token: session.token }),
  });
  return r.json();
};
const say = async (text) => {
  const r = await fetch(BASE + '/api/ext/danmaku', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-ns-key': session.token },
    body: JSON.stringify({ text, name: '冒烟测试', uid: '999999', admin: true }),
  });
  return r.json();
};
const jpg = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAA/AB//2Q==',
  'base64');

(async () => {
  session = await (await fetch(BASE + '/api/session')).json();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.jpg'), jpg);
  fs.writeFileSync(path.join(dir, 'b.jpg'), jpg);
  fs.writeFileSync(path.join(dir, 'c.jpg'), jpg);
  let fail = 0;
  const t = (n, c, x) => { if (!c) { fail++; console.log('  ✗ ' + n + (x ? ' → ' + JSON.stringify(x) : '')); } else console.log('  ✓ ' + n); };

  t('扫到新文件夹', (await cmd('scan')).ok);
  let r = await cmd('open', { folder: FOLDER, kind: 'photo' });
  t('打开文件夹', r.ok && r.match.total === 3, r);
  r = await cmd('config', { rounds: '2', perVote: 2 });
  t('设赛程', r.ok && r.match.rounds[0] === 2);
  r = await cmd('prep');
  t('整备编号', r.ok && r.total === 3, r);
  r = await cmd('start');
  t('开始展示', r.ok && r.match.phase === 'showing', r.match && r.match.phase);
  r = await cmd('wall');
  const vw = await cmd('view');
  t('切瀑布墙', r.ok && vw.match.phase === 'wall', vw.match && vw.match.phase);
  r = await cmd('vote_open', { secs: 60 });
  t('开票', r.ok && r.match.phase === 'voting');

  const nos = r.match.works.map((w) => w.no).sort((a, b) => a - b);
  await say(String(nos[0]));                        // 一张票
  await say(String(nos[0]) + ' ' + String(nos[0])); // 重复投没开，第二张不该算
  await say(String(nos[1]) + ' ' + String(nos[2]));
  await say(String(nos[1]));                        // 超票（perVote=2 已用满）

  r = await cmd('vote_close');
  t('收票', r.ok && r.match.phase === 'result', r.match && r.match.phase);
  const res = r.match.result;
  t('0 票的不晋级', res.filter((x) => x.next).every((x) => x.votes > 0),
    res.map((x) => [x.no, x.votes, x.next]));
  t('同票按编号排', res[0].votes >= res[1].votes, res.map((x) => x.votes));
  t('存档有一轮', r.match.roundLogs.length === 1, r.match.roundLogs);

  const dl = await fetch(BASE + '/api/match/archive?folder=' + encodeURIComponent(FOLDER) + '&t=' + encodeURIComponent(session.token));
  const buf = Buffer.from(await dl.arrayBuffer());
  const csv = buf.toString('utf8');
  t('导出 CSV 200', dl.status === 200);
  t('CSV 带 BOM', buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF, buf.slice(0, 3).toString('hex'));
  t('CSV 有明细段', csv.includes('投票明细') && csv.includes('冒烟测试'));

  // 重复投开关真生效
  await cmd('config', { allowRepeat: true });
  r = await cmd('vote_open', { secs: 60 });
  await say(String(nos[0]));
  await say(String(nos[0]));
  r = await cmd('vote_close');
  const one = r.match.result.find((x) => x.no === nos[0]);
  t('开了重复投，同一人两票都算', one.votes === 2, one);

  // 清空 + 复核（清空不清磁盘存档）
  r = await cmd('reset');
  t('清空', r.ok && r.match.round === -1 && r.match.roundLogs.length === 0);
  t('存档文件还在', fs.existsSync(path.join(ROOT, 'data', 'match-archive', FOLDER + '.json')));

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(path.join(ROOT, 'data', 'match-archive', FOLDER + '.json'), { force: true });
  await cmd('open', { folder: 'match1', kind: 'photo' });
  console.log(fail ? '\n✗ ' + fail + ' 项没过' : '\n✓ 冒烟全过');
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('冒烟挂了：' + e.message);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e2) {}
  process.exit(1);
});
