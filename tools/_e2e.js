// 沙盒端到端自测：竞猜、节目单、场景
const http = require('http');
const B = process.env.NIKKI_STAGE_BASE || process.env.NIKKI_BASE || 'http://127.0.0.1:18921';

function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(B + p);
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      method, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
    }, (res) => {
      let t = '';
      res.on('data', (c) => t += c);
      res.on('end', () => {
        try { resolve({ code: res.statusCode, j: JSON.parse(t) }); }
        catch (e) { resolve({ code: res.statusCode, raw: t }); }
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

const cmd = (c, a) => req('POST', '/api/cmd', { cmd: c, args: a || {} });
const state = async () => (await req('GET', '/api/state')).j;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0, skip = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
// 环境不具备就跳过不算挂：比如沙盒里没有 PowerPoint，PPT 转图天生跑不了
function skipIt(name, why) {
  skip++; console.log('  - 跳过 ' + name + '（' + why + '）');
}

(async () => {
  const s0 = await state();
  console.log('版本 ' + s0.version + ' · 节目单 ' + (s0.program.items || []).length + ' 项');

  // ---- 1. 竞猜：主持人本机发答案 ----
  console.log('\n[1] 竞猜 · 主持人本机发弹幕');
  await cmd('quiz', { action: 'set', question: '暖暖的生日是', answer: '1206' });
  let r = await cmd('quiz', { action: 'start' });
  ok('开始抢答', r.j && r.j.ok);
  let s = await state();
  ok('状态为 open', s.quiz.open === true);
  await req('POST', '/api/wall/send', { text: '1206', name: '主持人' });
  await sleep(200);
  s = await state();
  ok('答对锁题', !!s.quiz.winner, JSON.stringify(s.quiz.winner || s.quiz.dm));
  ok('winner 是主持人', s.quiz.winner && s.quiz.winner.name === '主持人', s.quiz.winner && s.quiz.winner.name);

  // ---- 2. 竞猜：手机端（wall 来源，昵称在名单里） ----
  console.log('\n[2] 竞猜 · 手机端发弹幕');
  await cmd('quiz', { action: 'set', question: '暖暖最好的伙伴是', answer: '大喵|momo' });
  await cmd('quiz', { action: 'start' });
  await req('POST', '/api/wall/send', { text: '大喵！', name: '大喵的雨伞' });
  await sleep(200);
  s = await state();
  ok('手机端答对', !!s.quiz.winner, JSON.stringify(s.quiz.dm));

  // ---- 3. 竞猜答案不判错 ----
  console.log('\n[3] 竞猜 · 错误答案不锁题');
  await cmd('quiz', { action: 'set', question: '测试题', answer: '勿忘我' });
  await cmd('quiz', { action: 'start' });
  await req('POST', '/api/wall/send', { text: '不知道', name: '主持人' });
  await sleep(150);
  s = await state();
  ok('错答不锁题', !s.quiz.winner);
  await req('POST', '/api/wall/send', { text: '勿忘我！', name: '主持人' });
  await sleep(200);
  s = await state();
  ok('带标点也判对', !!s.quiz.winner);

  // ---- 4. 未开始抢答也能切到竞猜画面 ----
  console.log('\n[4] 总览切竞猜画面');
  await cmd('quiz', { action: 'close' });
  r = await cmd('set_scene', { scene: 'quiz' });
  ok('未开始时切场景成功', r.j && r.j.ok, JSON.stringify(r.j));

  // ---- 5. 节目单上下移 ----
  console.log('\n[5] 节目单上下移');
  const before = (await state()).program.items.map((x) => x.title);
  r = await cmd('play', { action: 'move', index: 2, dir: 'up' });
  await sleep(150);
  const after = (await state()).program.items.map((x) => x.title);
  ok('上移换了位置', after[1] === before[2] && after[2] === before[1], after.slice(0, 4).join(' / '));
  r = await cmd('play', { action: 'move', index: 1, dir: 'down' });
  await sleep(150);
  const back = (await state()).program.items.map((x) => x.title);
  ok('下移还原', back.join() === before.join(), back.slice(0, 4).join(' / '));

  // ---- 6. 下一项跳页 & 场景跟随 ----
  console.log('\n[6] 下一项');
  r = await cmd('play', { action: 'goto', index: 0 });
  ok('跳到第一项', r.j && r.j.ok);
  r = await cmd('play', { action: 'next' });
  ok('下一项返回 kind', r.j && !!r.j.kind, JSON.stringify(r.j));
  s = await state();
  ok('大屏场景跟到 ' + r.j.kind, s.scene === r.j.kind, s.scene);

  // ---- 7. 音乐 ----
  console.log('\n[7] 音乐控制');
  r = await cmd('music', { action: 'volume', value: 0.5 });
  ok('音量指令', r.j && r.j.ok, JSON.stringify(r.j));
  s = await state();
  ok('音量记账', Math.abs(s.music.volume - 0.5) < 0.01, String(s.music.volume));

  // ---- 8. 预排播放列表（图片）----
  console.log('\n[8] 预排播放列表');
  await cmd('refresh_media');
  const imgs = (await state()).media.images;
  ok('图片有 ' + imgs.length + ' 张', imgs.length >= 2, imgs.join(','));
  r = await cmd('queue', { kind: 'image', action: 'clear' });
  r = await cmd('queue', { kind: 'image', action: 'add', file: imgs[1] });
  ok('加入第 2 张', r.j && r.j.ok && r.j.total === 1, JSON.stringify(r.j));
  r = await cmd('queue', { kind: 'image', action: 'add', file: imgs[0] });
  ok('加入第 1 张', r.j && r.j.ok && r.j.total === 2, JSON.stringify(r.j));
  r = await cmd('queue', { kind: 'image', action: 'add', file: imgs[0] });
  ok('重复加入被挡', r.j && r.j.ok === false, JSON.stringify(r.j));
  r = await cmd('queue', { kind: 'image', action: 'next' });
  ok('下一项走到第 1 项', r.j && r.j.index === 0, JSON.stringify(r.j));
  s = await state();
  ok('大屏已是图片画面', s.scene === 'image', s.scene);
  ok('图跳到 ' + imgs[1], s.media.images[s.image.index] === imgs[1], s.media.images[s.image.index]);
  r = await cmd('queue', { kind: 'image', action: 'next' });
  ok('下一项走到第 2 项', r.j && r.j.index === 1, JSON.stringify(r.j));
  r = await cmd('queue', { kind: 'image', action: 'next' });
  ok('到最后一项不越界', r.j && r.j.index === 1 && r.j.atEnd === true, JSON.stringify(r.j));
  r = await cmd('queue', { kind: 'image', action: 'prev' });
  ok('上一项回到第 1 项', r.j && r.j.index === 0, JSON.stringify(r.j));
  r = await cmd('queue', { kind: 'image', action: 'jump', index: 1 });
  ok('直接跳到第 2 项', r.j && r.j.ok, JSON.stringify(r.j));
  r = await cmd('queue', { kind: 'image', action: 'move', index: 1, dir: 'up' });
  ok('顺序可上下移', r.j && r.j.ok, JSON.stringify(r.j));
  r = await cmd('queue', { kind: 'image', action: 'del', index: 0 });
  ok('删掉一项', r.j && r.j.total === 1, JSON.stringify(r.j));
  r = await cmd('queue', { kind: 'music', action: 'next' });
  ok('空列表按下一项会报错', r.j && r.j.ok === false, JSON.stringify(r.j));

  // ---- 9. PPT ----
  console.log('\n[9] PPT 转图与翻页');
  s = await state();
  const decks = s.media.ppt || [];
  if (!decks.length) {
    skipIt('PPT 转图与翻页（整段）', 'media/ppt 里没有文件，放一个进去就会跑');
  } else {
    const deck = decks.find((d) => !d.endsWith('/')) || decks[0];
    r = await cmd('ppt', { action: 'load', file: deck });
    ok('打开 ' + deck, r.j && r.j.ok, JSON.stringify(r.j));
    let waited = 0;
    while (waited < 150000) {
      s = await state();
      if (s.ppt.status !== 'converting') break;
      await sleep(1500);
      waited += 1500;
    }
    ok('转图完成（等了 ' + Math.round(waited / 1000) + ' 秒）', s.ppt.status === 'idle', s.ppt.status + ' ' + (s.ppt.error || ''));
    ok('导出 ' + s.ppt.total + ' 张', s.ppt.total > 0, String(s.ppt.total));
    ok('大屏是 PPT 画面', s.scene === 'ppt', s.scene);
    const slides = s.ppt.slides || [];
    ok('第一张是 1.png', slides[0] && slides[0].endsWith('/1.png'), String(slides[0]));
    const url = '/media/' + String(slides[0] || '').split('/').map(encodeURIComponent).join('/');
    const got = await req('GET', url);
    ok('图片能取到（' + url + '）', got.code === 200, String(got.code));
    r = await cmd('ppt', { action: 'next' });
    ok('翻到第 2 张', r.j && r.j.index === 1, JSON.stringify(r.j));
    r = await cmd('ppt', { action: 'prev' });
    ok('翻回第 1 张', r.j && r.j.index === 0, JSON.stringify(r.j));
    r = await cmd('ppt', { action: 'index', index: 99 });
    s = await state();
    ok('页码越界被夹住', s.ppt.index === s.ppt.total - 1, s.ppt.index + '/' + s.ppt.total);
    r = await cmd('queue', { kind: 'ppt', action: 'add', file: deck });
    ok('PPT 也能进预排', r.j && r.j.ok, JSON.stringify(r.j));
    r = await cmd('set_scene', { scene: 'standby' });
    r = await cmd('queue', { kind: 'ppt', action: 'next' });
    s = await state();
    ok('预排下一项把 PPT 推上屏', s.scene === 'ppt' && s.ppt.deck === deck, s.scene + ' / ' + s.ppt.deck);
  }

  // ---- 10. 搭配赛 ----
  console.log('\n[10] 搭配赛 · 展示 / 投票 / 晋级');
  s = await state();
  let folders = (s.match && s.match.folders) || [];
  if (!folders.length) {
    r = await cmd('match', { action: 'scan' });
    folders = (r.j && r.j.folders) || [];
  }
  const pool = folders.find((f) => f.photo >= 3);
  if (!pool) {
    skipIt('搭配赛（整段）', 'media/match 里没有至少 3 张图的比赛文件夹');
  } else {
    r = await cmd('match', { action: 'open', folder: pool.name, kind: 'photo' });
    const total = r.j && r.j.match ? r.j.match.total : 0;
    ok('打开素材夹 ' + pool.name + '（' + total + ' 个作品）', r.j && r.j.ok && total >= 3, JSON.stringify(r.j && r.j.error));

    r = await cmd('match', { action: 'config', rounds: [3, 1], hold: 2, perVote: 2, anim: 'blinds' });
    ok('赛程设成 ' + (r.j && r.j.match ? r.j.match.rounds.join('→') : ''),
      r.j && r.j.ok && r.j.match.rounds.length === 2, JSON.stringify(r.j));
    ok('每人票数 2、切换方向百叶窗', r.j && r.j.match.perVote === 2 && r.j.match.anim === 'blinds', JSON.stringify(r.j && r.j.match));

    r = await cmd('match', { action: 'prep' });
    const works = (r.j && r.j.match && r.j.match.works) || [];
    const nos = works.map((w) => w.no);
    ok('整备后每个作品都有编号', r.j && r.j.ok && nos.length === total && nos.every((n) => n >= 1), nos.join(','));
    ok('编号不重复', new Set(nos).size === nos.length, nos.join(','));

    r = await cmd('match', { action: 'start' });
    s = await state();
    ok('开始后大屏切到搭配赛', s.scene === 'match' && s.match.phase === 'showing', s.scene + '/' + (s.match && s.match.phase));

    r = await cmd('match', { action: 'next' });
    ok('翻到第 2 个作品', r.j && r.j.ok && r.j.at === 1, JSON.stringify(r.j));
    r = await cmd('match', { action: 'prev' });
    ok('能翻回第 1 个', r.j && r.j.ok && r.j.at === 0, JSON.stringify(r.j));

    r = await cmd('match', { action: 'wall' });
    s = await state();
    ok('切到瀑布墙', r.j && r.j.ok && s.match.phase === 'wall', s.match && s.match.phase);

    r = await cmd('match', { action: 'vote_open', secs: 0 });
    ok('开票（每人 2 票）', r.j && r.j.ok && r.j.match.phase === 'voting', JSON.stringify(r.j && r.j.error));

    // 票要用「这场里真实存在的编号」投：素材文件名自带 001-xxx 时编号是 1、2、3，
    // 但真素材常见 067-贝壳收音机 这种，编号就是 67。写死 001 会全部算无效票，
    // 后面几项跟着一起挂，看着像功能坏了，其实是脚本和数据对不上
    const voteNos = nos.slice(0, 3);
    const pad = (n) => String(n).padStart(3, '0');
    // 正常观众：两个编号正好用满配额，第三个要算超票
    await req('POST', '/api/wall/send', { text: pad(voteNos[0]), name: '观众甲' });
    await req('POST', '/api/wall/send', { text: pad(voteNos[1]), name: '观众甲' });
    await req('POST', '/api/wall/send', { text: pad(voteNos[2]), name: '观众甲' });
    s = await state();
    ok('同一观众第三票被配额挡下', s.match.vote.dm.over >= 1, JSON.stringify(s.match.vote.dm));

    // 第三件作品得有人真投到票：0 票不晋级（v0.2.7 起的规矩），
    // 只靠上面那两票，晋级的只会是 2 个，后面「晋级前 3」就对不上了
    await req('POST', '/api/wall/send', { text: pad(voteNos[2]), name: '观众乙' });

    // 作弊弹幕：控制台那条不设上限，同一个号连投三次都得算
    for (let i = 0; i < 3; i++) await req('POST', '/api/wall/send', { text: pad(voteNos[0]), name: '作弊', cheat: true });
    s = await state();
    const w1 = (s.match.works || []).find((w) => w.no === voteNos[0]);
    ok('作弊票不受配额限制（' + pad(voteNos[0]) + ' 拿到 4 票）', w1 && w1.votes === 4, w1 && String(w1.votes));

    r = await cmd('match', { action: 'vote_close' });
    const top = (r.j && r.j.match && r.j.match.result) || [];
    ok('统计后按票数降序', top.length > 0 && top[0].no === voteNos[0] && top.every((x, i) => i === 0 || top[i - 1].votes >= x.votes),
      top.slice(0, 3).map((x) => x.no + ':' + x.votes).join(' '));
    ok('晋级标记按赛程取前 3', top.filter((x) => x.next).length === 3, String(top.filter((x) => x.next).length));

    r = await cmd('match', { action: 'next_round' });
    ok('下一轮只剩 3 个作品', r.j && r.j.ok && r.j.match.aliveCount === 3, String(r.j && r.j.match && r.j.match.aliveCount));

    r = await cmd('match', { action: 'sort', desc: false });
    const asc = (r.j && r.j.match && r.j.match.result) || [];
    ok('得分墙能切升序', asc.length > 1 && asc[0].votes <= asc[asc.length - 1].votes, JSON.stringify(asc.slice(0, 2)));

    await cmd('match', { action: 'reset' });
    r = await cmd('set_scene', { scene: 'standby' });
    ok('收尾：重置并把大屏切回待机', (await state()).scene === 'standby');
  }

  console.log('\n结果：' + pass + ' 过 / ' + fail + ' 挂' + (skip ? ' / ' + skip + ' 跳过' : ''));
  process.exit(fail ? 1 : 0);
})();
