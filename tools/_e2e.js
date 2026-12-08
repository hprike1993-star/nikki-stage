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

  console.log('\n结果：' + pass + ' 过 / ' + fail + ' 挂' + (skip ? ' / ' + skip + ' 跳过' : ''));
  process.exit(fail ? 1 : 0);
})();
