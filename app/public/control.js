'use strict';
/* 暖暖生贺 · 控制台
   只下命令、只显示状态，不碰大屏渲染 */

const $ = (id) => document.getElementById(id);
const liveDot = $('liveDot');
const toastEl = $('toast');
const footEl = document.querySelector('.foot');
const pgList = $('pgList');
// 页面自己带过来的版本号（control.html 里给 script 加了 ?v=）。服务端版本跟它不一样，
// 说明浏览器还在用旧脚本，顶上那条会亮出来提醒强刷
const UI_VER = (() => {
  try { return new URL(document.currentScript.src).searchParams.get('v') || ''; }
  catch (e) { return ''; }
})();

let TOKEN = null;
let state = null;
let draggingSeek = false;
let draggingMuSeek = false;

/* ---------- 基础 ---------- */
function toast(msg, isErr) {
  toastEl.textContent = msg;
  footEl.classList.toggle('err', !!isErr);
  if (msg) {
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { toastEl.textContent = ''; footEl.classList.remove('err'); }, 4000);
  }
}

async function init() {
  try {
    const r = await fetch('/api/session');
    const j = await r.json();
    TOKEN = j.token;
    if (!TOKEN) toast('本机之外打开控制台拿不到控制令牌，请在大屏那台机器上操作', true);
    if (j.extKey) $('extKey').value = j.extKey;
  } catch (e) {
    toast('连不上本地服务，先确认服务是否在跑', true);
  }
  connect();
}

async function send(cmd, args) {
  try {
    const r = await fetch('/api/cmd', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cmd, args: args || {}, token: TOKEN }),
    });
    const j = await r.json();
    if (j.ok === false) toast(j.error || '命令没生效', true);
    return j;
  } catch (e) {
    toast('命令发送失败：' + e.message, true);
    return { ok: false };
  }
}

/* ---------- SSE ---------- */
function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('state', (e) => { liveDot.classList.add('on'); render(JSON.parse(e.data)); });
  es.addEventListener('danmaku', (e) => addFeed('dmFeed', JSON.parse(e.data)));
  es.addEventListener('draw_result', (e) => {
    const d = JSON.parse(e.data);
    const list = d.winners || (d.winner ? [{ name: d.winner, seat: '' }] : []);
    appendFeed('drawFeed', `<b>第 ${d.round} 轮</b><span>${list.map((w) => esc(w.name) + (w.seat ? ' · ' + esc(w.seat) : '')).join('、')}</span><em>${time()}</em>`);
  });
  es.onopen = () => {
    liveDot.classList.add('on');
    fetch('/api/state').then((r) => r.json()).then(render).catch(() => {});
  };
  es.onerror = () => {
    liveDot.classList.remove('on');
    toast('与大屏服务断开，正在自动重连…', true);
  };
}

function time() {
  const d = new Date();
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/* ---------- 白名单与拦截 ---------- */
const REASON_LABEL = { whitelist: '不在名单', banned: '敏感词', rate: '刷太快', dup: '重复', open: '放开' };
let wlOpen = false;
let wlCache = null;

function renderPolicy(p) {
  $('wlMode').textContent = p.mode === 'open' ? '全放行' : '严格';
  $('wlMode').classList.toggle('active', p.mode === 'open');
  const rs = p.reasons || {};
  const bits = Object.keys(rs).filter((k) => rs[k]).map((k) => (REASON_LABEL[k] || k) + ' ' + rs[k]);
  $('wlMeta').textContent = `名单 ${p.total || 0} 人 · 敏感词 ${p.bannedCount || 0} 个 · 表情 ${p.emotes || 0} 个`;
  $('dmMeta').textContent = (p.blocked || 0) ? `拦下 ${p.blocked}${bits.length ? '（' + bits.join('，') + '）' : ''}` : '';
  renderFeed('blkFeed', (p.blockedRecent || []).slice().reverse().map((b) =>
    `<b>${REASON_LABEL[b.reason] || b.reason}</b><span>${esc(b.name)}：${esc(b.text)}</span>`));
}

async function loadWhitelist() {
  try {
    const j = await (await fetch('/api/whitelist')).json();
    if (j && j.ok) { wlCache = j; renderWhitelist(); }
  } catch (e) { /* 服务没起来就不刷 */ }
}

function renderWhitelist() {
  const box = $('wlList');
  if (!wlOpen || !wlCache) { box.classList.add('hide'); return; }
  box.classList.remove('hide');
  const people = wlCache.people || [];
  box.innerHTML = people.length
    ? people.map((p, i) => `<button data-i="${i}" title="点一下移出名单">${esc(p.name || ('uid ' + p.uid))}${p.uid ? ' · ' + esc(p.uid) : ''} ✕</button>`).join('')
    : '<span class="empty">名单是空的，这会儿除了标了主播的，谁都上不了墙</span>';
}

function addFeed(id, msg) {
  if (!msg) return;
  // 命中高亮词的，名字前面点一下黄色，主持人一眼能挑出来钉上墙
  const hot = msg.hot ? ' class="hot"' : '';
  appendFeed(id, `<b${hot}>${esc(msg.name || '匿名')}</b><span>${esc(msg.text)}</span><em>${time()}</em>`
    + `<button class="pin" data-pin="${esc(msg.id || '')}" title="钉到大屏 / 再点摘下来">钉</button>`);
}

function appendFeed(id, html) {
  const box = $(id);
  if (!box) return;
  const div = document.createElement('div');
  div.className = 'item';
  div.innerHTML = html;
  box.appendChild(div);
  // 只留最近 40 条
  while (box.children.length > 40) box.removeChild(box.firstChild);
  box.scrollTop = box.scrollHeight;
}

/* ---------- 渲染 ---------- */
function render(s) {
  if (!s) return;
  state = s;
  // 版本显示成「v0.2.0 · 2026-12-08」；还在内测的版本前面会多一个「内测」
  $('ver').textContent = (s.versionLabel ? s.versionLabel + ' ' : '') + 'v' + s.version + (s.versionDate ? ' · ' + s.versionDate : '');
  if (s.author) $('author').textContent = '作者 ' + s.author;
  // 服务端换了新代码、页面还是旧脚本，是最容易查半天的一种情况，直接说清楚
  const stale = !!UI_VER && String(s.version) !== UI_VER;
  $('verWarn').classList.toggle('hide', !stale);
  if (stale && !render._warned) {
    render._warned = true;
    toast('服务是 v' + s.version + '，这个页面还停在 v' + UI_VER + '，按 Ctrl+F5 强刷一次', true);
  }
  $('statParts').textContent = '参与 ' + (s.stats.participants || 0);
  $('statMsgs').textContent = '弹幕 ' + (s.stats.messages || 0);
  $('statVotes').textContent = '票 ' + (s.stats.votes || 0);

  // 场景高亮
  document.querySelectorAll('#sceneGrid button').forEach((b) => {
    b.classList.toggle('active', b.dataset.scene === s.scene);
  });

  // 媒体列表：顶上一份是目录里的全部文件，点一下就跳过去直接播
  renderList('imgList', s.media.images, s.image.index, (name) => jumpTo('image', name));
  renderList('mvList', s.media.mv, s.media.mv.indexOf(s.mv.file), (name) => jumpTo('mv', name));
  renderList('muList', s.media.music, s.media.music.indexOf(s.music.file),
    (name) => jumpTo('music', name),
    '音乐目录是空的，把曲子放进 media/music，再点左下角「重扫媒体」');
  renderList('ppList', (s.media.ppt || []), Math.max(0, (s.media.ppt || []).indexOf((s.ppt || {}).deck)),
    (name) => jumpTo('ppt', name),
    'media/ppt 里还没有 PPT，把 pptx 放进去再点「重扫媒体」');

  $('imgMeta').textContent = s.media.images.length ? `${s.image.index + 1} / ${s.media.images.length}` : '目录里还没有图';
  $('mvMeta').textContent = s.mv.playing ? '播放中' : (s.mv.file ? '已就绪' : '目录里还没有视频');
  $('muMeta').textContent = s.music.playing ? '播放中' : (s.music.file ? '已暂停' : '目录里还没有音乐');
  {
    const P = s.ppt || {};
    const decks = s.media.ppt || [];
    if (P.status === 'converting') $('ppMeta').textContent = '正在把「' + (P.deck || '') + '」导成图片，等几秒';
    else if (P.status === 'error') $('ppMeta').textContent = P.error || '这个 PPT 打不开';
    else if (P.deck) $('ppMeta').textContent = `${P.deck} · 第 ${P.index + 1} / ${P.total} 张`;
    else $('ppMeta').textContent = decks.length ? `目录里 ${decks.length} 个` : '目录里还没有 PPT';
    $('ppTip').textContent = P.status === 'error'
      ? (P.error || '打不开这个 PPT')
      : 'media/ppt 里的 pptx 会自动用本机 PowerPoint 导成图片再上屏，第一次要等几秒，之后走缓存';
  }

  $('imgAuto').checked = !!s.image.autoplay;

  // 进度
  const pb = s.playback || {};
  if (pb.mv && !draggingSeek) {
    const d = pb.mv.duration || 0;
    $('mvSeek').value = d ? Math.round((pb.mv.time / d) * 1000) : 0;
    $('mvTime').textContent = fmt(pb.mv.time) + ' / ' + fmt(d);
  }
  if (pb.music && !draggingMuSeek) {
    const d = pb.music.duration || 0;
    $('muSeek').value = d ? Math.round((pb.music.time / d) * 1000) : 0;
    $('muTime').textContent = fmt(pb.music.time) + ' / ' + fmt(d);
  }
  if (!$('muVol').matches(':active')) {
    $('muVol').value = Math.round((s.music.volume || 0) * 100);
    $('muVolNum').textContent = Math.round((s.music.volume || 0) * 100) + '%';
  }
  $('dmSpeed').value = s.danmaku.speed;
  $('dmSpeedNum').textContent = s.danmaku.speed;
  $('dmPause').textContent = s.danmaku.paused ? '恢复上墙' : '暂停上墙';
  $('dmPause').classList.toggle('active', !!s.danmaku.paused);

  // 高亮词与精选
  const hl = s.danmaku.hl || { on: true, words: [] };
  const words = hl.words || [];
  $('dmHlOn').checked = !!hl.on;
  if (document.activeElement !== $('dmHlWords')) $('dmHlWords').value = words.join('，');
  $('dmHlMeta').textContent = words.length
    ? `高亮 ${words.length} 个词（命中会发光）`
    : '还没设词，设了之后命中的弹幕会在屏上发亮';
  const pins = s.danmaku.pinned || [];
  $('dmPinMeta').textContent = pins.length ? `精选 ${pins.length} 条，在弹幕流里点「钉」加减` : '精选 0 条';

  // 白名单与拦截
  renderPolicy(s.policy || {});

  // 边框皮肤
  renderSkin(s.skin || {});
  // 待机屏文字
  renderStandbyText(s.standby || {});

  // 抽奖
  const winners = s.winners || [];
  $('drawMeta').textContent = `名单 ${s.participantList.length} 人 · 已开 ${s.draw.round || 0} 轮 · 共出 ${winners.length} 人`;
  $('drawExclude').checked = !!s.draw.excludeWinners;
  if (document.activeElement !== $('drawCount')) $('drawCount').value = s.draw.count || 1;
  renderFairPanel(s);

  // 轮次编排：排了就把下一轮是什么写在标题右边
  renderDrawRounds(s.draw);
  const rounds = s.draw.rounds || [];
  const plan = rounds[s.draw.round || 0];
  if (rounds.length && plan) {
    $('drawMeta').textContent = `名单 ${s.participantList.length} 人 · 已开 ${s.draw.round || 0} / ${rounds.length} 轮`
      + (plan.prize ? ' · 这一轮抽 ' + plan.prize : '');
  }
  const byRound = new Map();
  winners.forEach((w) => {
    const r = w.round || 0;
    if (!byRound.has(r)) byRound.set(r, []);
    byRound.get(r).push(w);
  });
  // 回看：把每一轮填进下拉框，标出「正在看」和「最新」的那一轮
  const viewRound = s.draw.viewRound || 0;
  const lastRound = s.draw.round || 0;
  const sel = $('drawPickRound');
  const roundsAll = [...byRound.keys()].sort((a, b) => b - a);   // 新的在上
  const optSig = roundsAll.join(',') + '@' + viewRound + '@' + lastRound;
  if (sel.dataset.sig !== optSig) {
    sel.dataset.sig = optSig;
    sel.innerHTML = '<option value="">选一轮放回大屏…</option>' + roundsAll.map((r) => {
      const rows = byRound.get(r);
      const tags = [];
      if (r === lastRound) tags.push('最新');
      if (viewRound === r) tags.push('正在看');
      if (viewRound === 0 && r === lastRound) tags.push('跟播');
      const label = `第 ${r} 轮 · ${rows.map((w) => w.name).join('、')}`;
      return `<option value="${r}">${esc(label)}${tags.length ? '（' + tags.join(' · ') + '）' : ''}</option>`;
    }).join('');
  }
  // 正在看哪一轮：跟着最新走时是空的，手动回看时选中那一轮
  if (document.activeElement !== sel) sel.value = viewRound ? String(viewRound) : '';

  renderFeed('drawFeed', [...byRound.keys()].sort((a, b) => a - b).map((r) => {
    const rows = byRound.get(r);
    const prize = (rows.find((w) => w.prize) || {}).prize || '';
    const flag = viewRound === r ? '<em class="now">正在看</em>' : '';
    return `<b>第 ${r} 轮${prize ? ' · ' + esc(prize) : ''}${flag}</b><span>${rows.map((w) =>
      esc(w.name) + (w.seat ? ' · ' + esc(w.seat) : '')
      + `<button class="x" data-wdel="${esc(w.name)}" data-wround="${r}" title="把这个人从中奖名单里去掉">✕</button>`
    ).join('、')}</span>`;
  }));

  // 落盘情况：存到哪、什么时候、成没成
  const saved = s.draw.lastSaved;
  const savedDir = (s.drawSaved && s.drawSaved.dir) || s.draw.saveDir || 'data/draw-results';
  // 撤销过的尝试还留在存档里（文件名带时间，不覆盖），计数时不算进去
  const savedCount = (s.drawSaved && (s.drawSaved.rounds || []).filter((r) => r && r.undone !== true).length) || 0;
  $('drawSaveMeta').textContent = saved
    ? (saved.ok === false
      ? '⚠ 上一轮没存上：' + (saved.error || '磁盘写不进去') + '，点「补存一次」再试'
      : `上一轮已存到 ${saved.file || savedDir}（${saved.at ? new Date(saved.at).toLocaleTimeString('zh-CN') : '刚刚'}）· 本地已存 ${savedCount} 份结果`)
    : `每抽完一轮自动存一份到 ${savedDir}（文件名用日期时间），本地已有 ${savedCount} 份`;
  $('drawSaveMeta').classList.toggle('warn', !!(saved && saved.ok === false));

  // 投票
  renderVote(s.vote);

  // 竞猜
  renderQuiz(s.quiz);

  // 搭配赛
  renderMatchPage(s.match);

  // 节目单
  renderProgram(s.program);

  // 抽奖名单（展开时才有内容）
  renderDrawList();

  // 图层、B 站向导、总览
  renderLayers(s.layers);
  renderBili(s.bili);
  renderBridge(s.bili);
  renderStreams(s.streams);
  renderQueues(s);
  renderOverview(s);
}

/* ---------- 边框皮肤 ---------- */
const STANDBY_TEXT_DEFAULT = {
  label: '暖暖生贺大屏',
  kicker: '无限暖暖 · 生日会',
  title: '暖暖生贺大屏',
  sub: '愿你走过的每一段路，都开满花',
};
function renderStandbyText(t) {
  const v = (t && typeof t === 'object') ? t : {};
  const fill = (id, key) => {
    const el = $(id);
    if (!el) return;
    const s = typeof v[key] === 'string' && v[key] ? v[key] : STANDBY_TEXT_DEFAULT[key];
    if (document.activeElement !== el && el.value !== s) el.value = s;
  };
  fill('stLabel', 'label');
  fill('stKicker', 'kicker');
  fill('stTitle', 'title');
  fill('stSub', 'sub');
  // 控制台场景按钮 / 节目单里对这个场景的称呼
  const label = typeof v.label === 'string' && v.label.trim() ? v.label.trim() : STANDBY_TEXT_DEFAULT.label;
  if ($('sceneStandbyLabel')) $('sceneStandbyLabel').textContent = label;
  if (KIND_LABEL.standby !== label) {
    KIND_LABEL.standby = label;
    pgList.dataset.sig = ''; // 节目单里的模块下拉要重画，选项名跟着变
  }
}
function renderSkin(k) {
  const box = $('skinList');
  const list = k.list || [];
  const cur = k.current || '';
  $('skinMeta').textContent = list.length
    ? (cur ? '当前：' + (list.find((x) => x.file === cur) || {}).title : '未启用')
    : '皮肤文件夹是空的';

  const sig = list.map((x) => x.file + '#' + x.title).join('|') + '@' + cur;
  if (box.dataset.sig !== sig) {
    box.dataset.sig = sig;
    if (!list.length) {
      box.innerHTML = '<div class="empty">media/skins 里还没有图，放一张 1920×1080 中间透明的 PNG 就是一套皮肤</div>';
    } else {
      box.innerHTML = list.map((x) => {
        const url = '/media/skins/' + encodeURIComponent(x.file);
        const ext = (x.file.split('.').pop() || '').toUpperCase();
        // 皮肤中间是透明的，缩略图底下垫一层紫底才看得出框长什么样
        const bg = `url('${esc(url)}'), linear-gradient(160deg, #3a1c3c 0%, #241327 55%, #120a18 100%)`;
        return `<button data-skin="${esc(x.file)}" class="${x.file === cur ? 'active' : ''}" style="background-image:${bg}">`
          + `<span class="tag">${esc(ext)}</span><span class="nm">${esc(x.title || x.file)}</span></button>`;
      }).join('');
    }
  }

  if (!$('skinOpacity').matches(':active')) {
    const v = Math.round((k.opacity == null ? 1 : k.opacity) * 100);
    $('skinOpacity').value = v;
    $('skinOpacityNum').textContent = v + '%';
  }

  // 动效三档，亮一个
  const anim = k.anim || 'none';
  document.querySelectorAll('button[data-anim]').forEach((b) => {
    b.classList.toggle('active', b.dataset.anim === anim);
  });
  $('skinAnimMeta').textContent = anim === 'breath' ? '呼吸（7 秒一轮）' : (anim === 'petals' ? '飘花瓣（18 片）' : '不动');

  // 画面让位：缩放和位移
  const vw = k.view || { scale: 1, x: 0, y: 0 };
  if (!$('viewScale').matches(':active')) {
    const s = Math.round((vw.scale == null ? 1 : vw.scale) * 100);
    $('viewScale').value = s;
    $('viewScaleNum').textContent = s + '%';
  }
  const moved = (vw.x || 0) !== 0 || (vw.y || 0) !== 0;
  $('viewMeta').textContent = (vw.scale < 1 || moved)
    ? `画面 ${Math.round((vw.scale == null ? 1 : vw.scale) * 100)}% · 左右 ${vw.x || 0} · 上下 ${vw.y || 0}`
    : '边框图不透明会把画面边压住，把画面缩小一点就露出来了';
}

const KIND_LABEL = {
  standby: '暖暖生贺大屏', danmaku: '弹幕墙', live: '线上分会场', image: '图片', mv: 'MV', music: '音乐',
  ppt: 'PPT', draw: '抽奖', vote: '投票', quiz: '竞猜', board: '中奖名单', black: '黑场',
};
const PG_KINDS = ['standby', 'danmaku', 'live', 'image', 'mv', 'music', 'ppt', 'draw', 'vote', 'quiz', 'board', 'black'];

/** 每个模块对应控制台的哪一页：推完「下一项」自动跳到那一页，接着就能操作 */
const PAGE_OF_KIND = {
  standby: 'overview', danmaku: 'danmaku', live: 'danmaku', image: 'image',
  mv: 'mv', music: 'music', ppt: 'ppt', draw: 'draw', vote: 'vote', quiz: 'quiz',
  board: 'draw', black: 'overview',
};

function renderProgram(pg) {
  if (!pg) return;
  const items = pg.items || [];
  const cur = pg.index >= 0 ? items[pg.index] : null;
  $('pgMeta').textContent = items.length
    ? `第 ${pg.index >= 0 ? pg.index + 1 : 0} / ${items.length} 项`
    : '节目单是空的';
  $('pgTitle').textContent = cur ? cur.title : '还没开始';
  $('pgNote').textContent = cur
    ? '模块：' + (KIND_LABEL[cur.kind] || cur.kind)
    : '按「下一项」往下走，全程人工切换';
  $('pgIdx').textContent = `${pg.index >= 0 ? pg.index + 1 : 0} / ${items.length}`;

  // 只在内容真的变了才重画，不然每次状态刷新都闪一下
  const sig = items.map((it) => [it.i, it.title, it.kind].join('#')).join('§') + '@' + pg.index;
  if (pgList.dataset.sig === sig) return;
  // 正在某个输入框里打字就别重画；按钮上有焦点不算，点完上移得马上看到新顺序
  const act = document.activeElement;
  if (act && pgList.contains(act) && /^(INPUT|SELECT|TEXTAREA)$/.test(act.tagName)) return;
  pgList.dataset.sig = sig;
  pgList.innerHTML = items.length
    ? items.map((it) => `<div class="pg-row${it.i === pg.index ? ' on' : ''}${it.i < pg.index ? ' done' : ''}">
        <button class="pg-go" data-pg="${it.i}" title="跳到这一项播">${String(it.i + 1).padStart(2, '0')}</button>
        <input class="pg-title-in" data-i="${it.i}" data-f="title" value="${esc(it.title)}" maxlength="30" />
        <select class="pg-kind-sel" data-i="${it.i}" data-f="kind">
          ${PG_KINDS.map((k) => `<option value="${k}"${k === it.kind ? ' selected' : ''}>${KIND_LABEL[k] || k}</option>`).join('')}
        </select>
        <button class="pg-mini" data-pgup="${it.i}" title="上移" ${it.i === 0 ? 'disabled' : ''}>↑</button>
        <button class="pg-mini" data-pgdown="${it.i}" title="下移" ${it.i === items.length - 1 ? 'disabled' : ''}>↓</button>
        <button class="pg-mini x" data-pgdel="${it.i}" title="删掉这一项">✕</button>
      </div>`).join('')
    : '<div class="empty">还没有节目。点下面的「加一项」，先选模块</div>';
}

function renderList(id, items, activeIdx, onClick, emptyText) {
  const box = $(id);
  const empty = '<div class="empty">' + esc(emptyText || '空') + '</div>';
  if (!items || !items.length) {
    if (box.dataset.sig !== 'empty:' + (emptyText || '')) {
      box.innerHTML = empty;
      box.dataset.sig = 'empty:' + (emptyText || '');
    }
    return;
  }
  const sig = items.join('|') + '#' + activeIdx;
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  box.innerHTML = '';
  items.forEach((name, i) => {
    const b = document.createElement('button');
    b.textContent = name.replace(/\.[^.]+$/, '');
    b.title = name;
    if (i === activeIdx) b.classList.add('active');
    b.addEventListener('click', () => onClick(name, i));
    box.appendChild(b);
  });
}

/* ---------- 预排播放列表 ----------
   四个模块各一条队列：图片、影像、音乐、PPT。队列里存文件名，序号 -1 = 还没开始走。
   顶上一份清单说的是「目录里有什么」，下面这份说的是「今天这场按什么顺序放」。 */
const QP = { image: 'imgQ', mv: 'mvQ', music: 'muQ', ppt: 'ppQ' };
const Q_MEDIA = { image: 'images', mv: 'mv', music: 'music', ppt: 'ppt' };
const bare = (f) => String(f == null ? '' : f).replace(/\.[^.]+$/, '');

/** 点清单里的文件：在预排列表里就按列表跳（顺便把指针挪过去），不在就直接播 */
async function jumpTo(kind, file) {
  const q = (state && state.queues && state.queues[kind]) || [];
  const at = q.indexOf(file);
  if (at >= 0) return send('queue', { kind, action: 'jump', index: at });
  if (kind === 'image') {
    const i = ((state && state.media.images) || []).indexOf(file);
    return send('image', { action: 'index', index: i });
  }
  if (kind === 'ppt') return send('ppt', { action: 'load', file });
  const r = await send(kind, { action: 'load', file });
  if (kind === 'mv' && r && r.ok) await send('mv', { action: 'play' });
  return r;
}

function renderQueues(s) {
  Object.keys(QP).forEach((kind) => renderQueue(kind, s));
}

function renderQueue(kind, s) {
  const p = QP[kind];
  const list = ((s.media && s.media[Q_MEDIA[kind]]) || []).slice();
  const q = (s.queues && s.queues[kind]) || [];
  const at = (s.qat && typeof s.qat[kind] === 'number') ? s.qat[kind] : -1;

  // 下拉框：目录里的全部文件，按文件名挑
  const sel = $(p + 'Sel');
  const sig = list.join('|');
  if (sel.dataset.sig !== sig) {
    const keep = sel.value;
    sel.dataset.sig = sig;
    sel.innerHTML = list.length
      ? '<option value="">选一个文件…</option>' + list.map((f) => `<option value="${esc(f)}">${esc(bare(f))}</option>`).join('')
      : '<option value="">目录里还没有文件</option>';
    if (list.includes(keep)) sel.value = keep;
  }

  // 排好的顺序
  const box = $(p + 'List');
  const qsig = q.join('|') + '#' + at;
  if (box.dataset.sig !== qsig) {
    box.dataset.sig = qsig;
    box.innerHTML = q.length
      ? q.map((f, i) => `<div class="rt-row${i === at ? ' on' : ''}${at >= 0 && i < at ? ' done' : ''}">`
        + `<span class="rt-i">${String(i + 1).padStart(2, '0')}</span>`
        + `<span class="q-nm" title="${esc(f)}">${esc(bare(f))}</span>`
        + `<button class="pg-mini" data-qup="${i}" title="上移"${i === 0 ? ' disabled' : ''}>↑</button>`
        + `<button class="pg-mini" data-qdown="${i}" title="下移"${i === q.length - 1 ? ' disabled' : ''}>↓</button>`
        + `<button class="pg-mini x" data-qdel="${i}" title="从列表里拿掉，文件不会删">✕</button>`
        + '</div>').join('')
      : '<div class="empty">还没排。上面挑一个文件，点「加入列表」</div>';
  }
  $(p + 'Meta').textContent = q.length ? `第 ${at >= 0 ? at + 1 : 0} / ${q.length} 项` : '还没排';
}

function bindQueue(kind) {
  const p = QP[kind];
  $(p + 'List').addEventListener('click', (e) => {
    const up = e.target.closest('button[data-qup]');
    if (up) return send('queue', { kind, action: 'move', index: Number(up.dataset.qup), dir: 'up' });
    const down = e.target.closest('button[data-qdown]');
    if (down) return send('queue', { kind, action: 'move', index: Number(down.dataset.qdown), dir: 'down' });
    const del = e.target.closest('button[data-qdel]');
    if (del) return send('queue', { kind, action: 'del', index: Number(del.dataset.qdel) });
  });
  $(p + 'Add').addEventListener('click', async () => {
    const f = $(p + 'Sel').value;
    if (!f) { toast('先在下拉框里挑一个文件', true); return; }
    const r = await send('queue', { kind, action: 'add', file: f });
    if (r && r.ok) toast('加进去了，共 ' + r.total + ' 项');
  });
  $(p + 'Prev').addEventListener('click', async () => {
    const r = await send('queue', { kind, action: 'prev' });
    if (r && r.ok) toast(r.atEnd ? '已经是第一项了' : '第 ' + (r.index + 1) + ' / ' + r.total + ' 项 · ' + bare(r.file));
  });
  $(p + 'Next').addEventListener('click', async () => {
    const r = await send('queue', { kind, action: 'next' });
    if (r && r.ok) toast(r.atEnd ? '已经是最后一项了' : '第 ' + (r.index + 1) + ' / ' + r.total + ' 项 · ' + bare(r.file));
  });
  $(p + 'Clear').addEventListener('click', async () => {
    if (!confirm('清空这个预排列表？只是把这场的顺序清掉，文件不会删。')) return;
    const r = await send('queue', { kind, action: 'clear' });
    if (r && r.ok) toast('清空了');
  });
}
Object.keys(QP).forEach(bindQueue);

function renderFeed(id, rows, opts) {
  const box = $(id);
  const sig = rows.join('|');
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  // 用户在翻旧记录时别把人家拽回底部：只有原本就在底部（或者从没动过）才自动跟到最新
  const stick = !opts || opts.stick !== false;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
  const keep = box.scrollTop;
  // 每条包一层 .item：.feed 的样式是按 .item 写的，裸着塞进去会一行一个标签竖着堆
  box.innerHTML = rows.map((r) => `<div class="item">${r}</div>`).join('');
  if (stick && atBottom) box.scrollTop = box.scrollHeight;
  else if (!atBottom) box.scrollTop = keep;
}

function renderVote(v) {
  if (!v) return;
  const total = v.options.reduce((n, o) => n + (o.count || 0), 0);
  const twoWay = v.channel === 'both';
  const rows = v.options.map((o) => {
    const pct = total ? Math.round(((o.count || 0) / total) * 100) : 0;
    // 两边都收的时候把现场和线上分开写，一眼能看出两拨人口味是不是不一样
    const split = twoWay ? `　现场 ${o.wCount || 0} · 线上 ${o.dCount || 0}` : '';
    return `<b>${esc(o.label)}</b><span>${o.count || 0} 票 · ${pct}%${split}</span>`;
  });
  if (!v.options.length) rows.push('<b>还没设定</b><span>填题目和选项</span>');
  else {
    const tail = twoWay ? `　现场 ${v.totalW || 0} · 线上 ${v.totalD || 0}` : '';
    rows.push(`<b>${v.open ? '进行中' : (v.closed ? '已结束' : '未开始')}</b><span>共 ${v.total || 0} 票${tail}</span>`);
  }
  renderFeed('voteFeed', rows);
  $('voteOpen').classList.toggle('active', !!v.open);

  // 收票途径：三个按钮只能选一个
  const ch = v.channel || 'danmaku';
  document.querySelectorAll('button[data-vc]').forEach((b) => {
    b.classList.toggle('active', b.dataset.vc === ch);
  });
  $('voteStrict').textContent = v.strict ? '只认名单' : '谁都能投';
  $('voteStrict').classList.toggle('active', !!v.strict);
  // 题库：存了几套、播到投票项会自动按顺序出一套
  const bankN = (v.bank || []).length;
  $('voteBankMeta').textContent = bankN
    ? '题库 ' + bankN + ' 套，节目单播到投票项自动按顺序出一套'
    : '题库是空的，提前存几套题，节目单播到投票项就按顺序自动出一套';
  // 弹幕这边的账：收了多少、为什么没收下，主持人得看得见
  const dm = v.dm || {};
  const bits = [];
  if (dm.accepted) bits.push(`收 ${dm.accepted}`);
  if (dm.dup) bits.push(`重复 ${dm.dup}`);
  if (dm.outsider) bits.push(`名单外 ${dm.outsider}`);
  if (dm.invalid) bits.push(`没认出来 ${dm.invalid}`);
  $('voteDmStat').textContent = bits.join(' · ');

  if (!v.question) return;
  if (document.activeElement !== $('voteQ')) $('voteQ').value = v.question;
  if (document.activeElement !== $('voteOpts') && !$('voteOpts').value) {
    $('voteOpts').value = v.options.map((o) => o.label).join('\n');
  }
}

function fmt(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  return String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0');
}

/* ---------- 竞猜 ---------- */
function fmtAt(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function renderQuiz(q) {
  if (!q) return;
  const bank = q.bank || [];
  const nth = q.index >= 0 ? q.index + 1 : 0;
  $('qzMeta').textContent = bank.length
    ? `第 ${nth} / ${bank.length} 题`
    : '题库是空的，先在下面录几道';

  let stateTxt;
  if (q.winner) stateTxt = `答对了：${q.winner.seat ? q.winner.seat + ' · ' : ''}${q.winner.name}`;
  else if (q.open) stateTxt = '抢答中，等第一个答对的人';
  else if (q.showAnswer) stateTxt = '已公布答案';
  else if (q.q) stateTxt = '题目就位，点开始抢答';
  else stateTxt = '还没有题目';

  const dm = q.dm || {};
  const bits = [];
  if (dm.accepted) bits.push(`答对 ${dm.accepted}`);
  if (dm.late) bits.push(`慢了 ${dm.late}`);
  if (dm.outsider) bits.push(`名单外 ${dm.outsider}`);
  if (dm.invalid) bits.push(`没对上 ${dm.invalid}`);

  $('qzNow').innerHTML = `<div class="qz-line"><b>${esc(q.q || '（还没出题）')}</b>`
    + `<span class="${q.winner ? 'win' : (q.open ? 'run' : '')}">${esc(stateTxt)}</span></div>`
    + (q.showAnswer && q.a ? `<div class="qz-ans">答案：${esc(q.a)}</div>` : '')
    + (bits.length ? `<div class="qz-bits">${bits.join(' · ')}</div>` : '');

  $('qzStrict').textContent = q.strict ? '只认名单' : '谁都能答';
  $('qzStrict').classList.toggle('active', !!q.strict);
  // 抢答中不点「开始抢答」加压暗样式：那个浅色底配深字在缩略图上根本看不出字
  $('qzStart').textContent = q.open ? '重新亮题' : '开始抢答';

  // 输入框跟着当前题走，但正在打字的时候别抢
  if (document.activeElement !== $('qzQ') && q.q) $('qzQ').value = q.q;
  if (document.activeElement !== $('qzA') && q.a) $('qzA').value = q.a;

  const bankText = bank.map((x) => x.q + '=' + (x.a || '')).join('\n');
  if (document.activeElement !== $('qzBank') && $('qzBank').dataset.sig !== bankText) {
    $('qzBank').dataset.sig = bankText;
    $('qzBank').value = bankText;
  }
  $('qzBankMeta').textContent = bank.length ? `${bank.length} 题` : '还没录题';

  const answers = q.answers || [];
  $('qzFeedMeta').textContent = answers.length ? `${answers.length} 题有结果` : '';
  renderFeed('qzFeed', answers.slice().reverse().map((a) =>
    `<b>${esc(a.seat || '无座号')} · ${esc(a.name)}</b>`
    + `<span>${esc(a.q)}　答：${esc(a.a)}</span><em>${fmtAt(a.at)}</em>`));
}

/* ---------- 搭配赛 ----------
   控制台这边只负责下命令和把赛况摊开给人看。
   整备后如果有视频没封面，就在本机浏览器里截一帧传上去——不装 ffmpeg 也能有封面。 */
let mtVoteEnd = 0;
let mtVoteSecs = 0;

function mtPad(n) { return String(n || 0).padStart(3, '0'); }

function renderMatchPage(M) {
  if (!M) return;
  const sel = $('mtFolder');
  const sig = (M.folders || []).map((f) => f.name + ':' + f.photo + ':' + f.video).join('|');
  // 下拉只在文件夹本身变了才重建，不然选到一半会被刷回去
  if (sel.dataset.sig !== sig) {
    sel.dataset.sig = sig;
    sel.innerHTML = '<option value="">（选一个比赛文件夹）</option>'
      + (M.folders || []).map((f) => '<option value="' + esc(f.name) + '">'
        + esc(f.name) + ' · 图 ' + f.photo + ' / 视频 ' + f.video + '</option>').join('');
  }
  if (sel.value !== (M.folder || '')) sel.value = M.folder || '';

  document.querySelectorAll('[data-mtk]').forEach((b) => {
    const on = b.dataset.mtk === M.kind;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });

  const phaseText = {
    idle: '没开始', prep: '整备完了', showing: '正在展示', wall: '瀑布墙',
    voting: '投票中', result: '本轮结果', award: '颁奖画面',
  }[M.phase] || M.phase;
  $('mtMeta').textContent = (M.folder ? M.folder + ' · ' : '还没选文件夹')
    + (M.total || 0) + ' 个作品 · ' + phaseText
    + (M.round >= 0 ? ' · 第 ' + (M.round + 1) + ' 轮' : '');

  // 输入框别在人家打字的时候回填
  if (document.activeElement !== $('mtRounds')) $('mtRounds').value = (M.rounds || []).join(',');
  if (document.activeElement !== $('mtHold')) $('mtHold').value = M.hold || 8;
  if (document.activeElement !== $('mtPerVote')) $('mtPerVote').value = M.perVote || 1;
  if ($('mtAnim').value !== M.anim) $('mtAnim').value = M.anim || 'fade';

  const V = M.vote || {};
  mtVoteEnd = V.open && V.closesAt ? V.closesAt : 0;
  $('mtSort').textContent = M.sortDesc ? '得分墙：票多在前' : '得分墙：票少在前';
  $('mtNote').textContent = M.note || '选文件夹 → 参赛整备 → 开始展示。';

  const alive = (M.works || []).filter((w) => w.alive).length;
  const logs = (M.roundLogs || []).length;
  $('mtStat').textContent = '本轮 ' + alive + ' 个上场 · 已收 ' + (V.total || 0) + ' 票'
    + ' · ' + (V.ballots || 0) + ' 人投了'
    + (V.dm && V.dm.outsider ? ' · 名单外 ' + V.dm.outsider : '')
    + (V.dm && V.dm.over ? ' · 超票 ' + V.dm.over : '')
    + (V.dm && V.dm.invalid ? ' · 无效 ' + V.dm.invalid : '')
    + (logs ? ' · 存档 ' + logs + ' 轮' : '');

  // 投票资格：开了之后只有白名单里的人发编号才算票
  const wlN = (state && state.policy && state.policy.total) || 0;
  $('mtVoteWl').textContent = M.onlyWl ? '白名单筛选：开' : '白名单筛选：关';
  $('mtVoteWl').classList.toggle('active', !!M.onlyWl);
  $('mtWlMeta').textContent = M.onlyWl
    ? (wlN ? '只有白名单里这 ' + wlN + ' 人的编号算票，名单外的记「名单外」' : '名单是空的，这会儿谁投票都会被挡下')
    : '关着的时候谁发编号都算票';

  // 同一个作品能不能重复投：开着时多票能堆给同一个作品
  const perVote = M.perVote || 1;
  $('mtRepeat').textContent = M.allowRepeat ? '同一作品可重复投：开' : '同一作品可重复投：关';
  $('mtRepeat').classList.toggle('active', !!M.allowRepeat);
  $('mtRepeatMeta').textContent = M.allowRepeat
    ? (perVote > 1 ? '每人 ' + perVote + ' 票可以都投给同一个作品' : '每人只有 1 票，开了也堆不起来，先调每人票数')
    : '关着时一个人对同一个作品只能算一票';

  // 颁奖：赛程走完自动上屏，按钮这时候换成「回到得分墙」，再点一次能把入场重放一遍
  const podium = M.podium || [];
  const awarding = M.phase === 'award';
  $('mtAward').textContent = awarding ? '回到得分墙' : '颁奖画面';
  $('mtAward').classList.toggle('active', awarding);
  $('mtAward').disabled = !awarding && !(M.finished && podium.length);
  $('mtAwardMeta').textContent = awarding
    ? '现在大屏是颁奖画面。点上面「回到得分墙」能回去看完整名次。'
    : (M.finished && podium.length
      ? '这一场的' + (podium.length > 1 ? '前三甲' : '冠军') + '：'
        + podium.map((p) => mtPad(p.no) + ' ' + (p.name || '')).join('、') + '（再点能把入场重放一遍）'
      : '赛程走完会自动切到颁奖画面：冠军一个人一屏，出了前三甲就摆成领奖台。');

  // 作品清单：编号、名字、票数、还在不在场上
  const rows = (M.works || []).map((w) => {
    const on = w.alive ? '' : ' <em style="opacity:.45">已淘汰</em>';
    const votes = (M.phase === 'voting' || M.phase === 'result' || M.phase === 'award') && w.alive
      ? ' · <em>' + (w.votes || 0) + ' 票</em>' : '';
    return '<div class="item"><b>' + mtPad(w.no) + '</b><span>' + esc(w.name) + votes + on + '</span></div>';
  });
  $('mtList').innerHTML = rows.length ? rows.join('') : '<div class="item"><span>这个文件夹里还没有作品</span></div>';
}

// 倒计时自己跳，不用等推送
setInterval(() => {
  const el = $('mtVoteLeft');
  if (!el) return;
  if (!mtVoteEnd) { el.textContent = ''; return; }
  const left = Math.max(0, mtVoteEnd - Date.now());
  el.textContent = '剩 ' + Math.floor(left / 60000) + ':'
    + String(Math.floor((left % 60000) / 1000)).padStart(2, '0');
}, 500);

/** 把一批视频各截一帧当封面。浏览器本来就会解码，不用额外装东西 */
async function mtGrabCovers(list, folder) {
  let done = 0;
  for (const w of list) {
    try {
      const url = '/media/match/' + encodeURIComponent(folder) + '/'
        + String(w.file).split('/').map(encodeURIComponent).join('/');
      const v = document.createElement('video');
      v.src = url; v.muted = true; v.preload = 'auto';
      v.style.cssText = 'position:fixed;left:-9999px;width:2px;height:2px;opacity:0';
      document.body.appendChild(v);
      await new Promise((res, rej) => {
        const to = setTimeout(() => rej(new Error('timeout')), 20000);
        v.onloadeddata = () => { clearTimeout(to); res(); };
        v.onerror = () => { clearTimeout(to); rej(new Error('load')); };
      });
      // 截中间一点的位置，片头常常是黑的
      const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
      v.currentTime = dur ? Math.min(dur * 0.4, dur - 0.1) : 0;
      await new Promise((res) => {
        const to = setTimeout(res, 4000);
        v.onseeked = () => { clearTimeout(to); res(); };
      });
      const w0 = v.videoWidth || 640;
      const h0 = v.videoHeight || 360;
      const scale = Math.min(1, 640 / w0);
      const c = document.createElement('canvas');
      c.width = Math.max(2, Math.round(w0 * scale));
      c.height = Math.max(2, Math.round(h0 * scale));
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      const dataUrl = c.toDataURL('image/jpeg', 0.72);
      await fetch('/api/match/cover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder, file: w.file, dataUrl, token: TOKEN }),
      });
      done += 1;
    } catch (e) {
      // 一个截不出来不影响别的，最后统一报数
      toast('「' + w.name + '」封面没截出来，那个位置会显示编号占位', true);
    }
    // 收尾：把临时 video 摘掉，别攒一堆在页面里
    const junk = document.querySelectorAll('video[style*="-9999px"]');
    junk.forEach((x) => x.remove());
  }
  if (done) toast('给 ' + done + ' 个视频截好了封面');
  return done;
}

$('mtScan').addEventListener('click', async () => {
  const r = await send('match', { action: 'scan' });
  if (r.ok) toast('扫到 ' + ((r.folders || []).length) + ' 个比赛文件夹');
});

$('mtFolder').addEventListener('change', async () => {
  const folder = $('mtFolder').value;
  if (!folder) return;
  const kind = state && state.match ? state.match.kind : 'photo';
  const r = await send('match', { action: 'open', folder, kind });
  if (r && r.ok) toast('选了「' + folder + '」，' + ((r.match && r.match.total) || 0) + ' 个作品，还没整备');
});

document.querySelectorAll('[data-mtk]').forEach((b) => {
  b.addEventListener('click', async () => {
    const kind = b.dataset.mtk;
    const now = state && state.match ? state.match.kind : 'photo';
    if (kind === now) { toast(kind === 'video' ? '现在就是视频赛' : '现在就是照片赛'); return; }
    // 先给本地反馈：别等服务器回包才亮，现场点下去就得有反应
    document.querySelectorAll('[data-mtk]').forEach((x) => {
      const on = x === b;
      x.classList.toggle('on', on);
      x.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const r = await send('match', { action: 'config', kind });
    if (r && r.ok) toast('切到' + (kind === 'video' ? '视频赛' : '照片赛') + '，这一项的比赛进度已重置');
    else toast((r && r.error) || '切不过去', true);
  });
});

$('mtRoundsSave').addEventListener('click', async () => {
  const r = await send('match', { action: 'config', rounds: $('mtRounds').value });
  if (r && r.ok) toast('赛程：' + (r.match.rounds.join(' → ') || '空'));
});

$('mtConfigSave').addEventListener('click', async () => {
  const r = await send('match', {
    action: 'config',
    rounds: $('mtRounds').value,
    hold: Number($('mtHold').value),
    anim: $('mtAnim').value,
    perVote: Number($('mtPerVote').value),
  });
  if (r && r.ok) toast('设置存好了');
});

/* 搭配赛投票资格：开了之后只有白名单里的人发编号才算票 */
$('mtVoteWl').addEventListener('click', async () => {
  const on = !(state && state.match && state.match.onlyWl);
  const wlN = (state && state.policy && state.policy.total) || 0;
  if (on && !wlN && !confirm('白名单现在是空的，开了以后谁都投不了票。还是要开？')) return;
  const r = await send('match', { action: 'config', onlyWl: on });
  if (r && r.ok) toast(on ? ('只认白名单，' + wlN + ' 人可以投票') : '谁都能投了');
});

/* 同一作品能不能重复投：一个人几票全堆给同一个作品 */
$('mtRepeat').addEventListener('click', async () => {
  const on = !(state && state.match && state.match.allowRepeat);
  const perVote = (state && state.match && state.match.perVote) || 1;
  const r = await send('match', { action: 'config', allowRepeat: on });
  if (!r || !r.ok) { toast((r && r.error) || '改不动', true); return; }
  if (on && perVote <= 1) toast('开了，但每人只有 1 票，先把「每人票数」调大才堆得起来');
  else toast(on ? '同一个作品可以重复投了' : '同一个作品只算一票了');
});

$('mtPrep').addEventListener('click', async () => {
  const r = await send('match', { action: 'prep' });
  if (!r || !r.ok) return;
  toast('整备完成：' + r.total + ' 个作品' + (r.renamed ? '，改了 ' + r.renamed + ' 个文件名' : ''));
  if (r.needCovers && r.needCovers.length) {
    toast('正在给 ' + r.needCovers.length + ' 个视频截封面，稍等一下');
    await mtGrabCovers(r.needCovers, (state && state.match && state.match.folder) || $('mtFolder').value);
  }
});

$('mtStart').addEventListener('click', async () => {
  const r = await send('match', { action: 'start' });
  if (r && r.ok) toast('第 ' + (r.match.round + 1) + ' 轮开始');
});

$('mtPrev').addEventListener('click', () => send('match', { action: 'prev' }));
$('mtNext').addEventListener('click', () => send('match', { action: 'next' }));
$('mtWallBtn').addEventListener('click', () => send('match', { action: 'wall' }));
$('mtStop').addEventListener('click', () => send('match', { action: 'stop' }));

document.querySelectorAll('[data-mtt]').forEach((b) => {
  b.addEventListener('click', () => {
    mtVoteSecs = Number(b.dataset.mtt) || 0;
    document.querySelectorAll('[data-mtt]').forEach((x) => x.classList.toggle('primary', x === b));
    toast(mtVoteSecs ? '倒计时 ' + mtVoteSecs + ' 秒，点「开始投票」就生效' : '不计时，等你手动结束');
  });
});

$('mtVoteOpen').addEventListener('click', async () => {
  const r = await send('match', { action: 'vote_open', secs: mtVoteSecs });
  if (r && r.ok) toast('投票开始，每人 ' + r.match.perVote + ' 票');
});

$('mtVoteClose').addEventListener('click', async () => {
  const r = await send('match', { action: 'vote_close' });
  if (r && r.ok) toast('统计完了：' + r.match.vote.total + ' 票');
});

$('mtNextRound').addEventListener('click', async () => {
  const r = await send('match', { action: 'next_round' });
  if (r && r.ok) toast(r.finished ? (r.match.note || '赛程走完') : ('第 ' + (r.match.round + 1) + ' 轮开始'));
});

/* 颁奖画面：走完赛程后自动上屏，这个按钮负责「重放」和「回到得分墙」 */
$('mtAward').addEventListener('click', async () => {
  const M = (state && state.match) || {};
  if (M.phase === 'award') {
    const r = await send('match', { action: 'award', on: false });
    if (r && r.ok) toast('回到得分墙');
    return;
  }
  if (!M.finished) { toast('赛程还没走完，先把最后一轮落定', true); return; }
  const r = await send('match', { action: 'award', on: true });
  if (r && r.ok) toast('颁奖画面已经上屏');
  else if (r && r.error) toast(r.error, true);
});

/* 整场清空：不弹系统框，出一排复核按钮，3 秒内点「确认清空」才真清。
   现场手快是常事，这一步是防误触的，不是走流程 */
let mtResetTimer = null;
function mtResetAsk(on) {
  const bar = $('mtResetConfirm');
  if (!bar) return;
  bar.classList.toggle('on', on);
  clearTimeout(mtResetTimer);
  if (on) mtResetTimer = setTimeout(() => bar.classList.remove('on'), 8000);
}

$('mtReset').addEventListener('click', () => {
  if ($('mtResetConfirm').classList.contains('on')) { mtResetAsk(false); return; }
  mtResetAsk(true);
});
$('mtResetNo').addEventListener('click', () => mtResetAsk(false));
$('mtResetYes').addEventListener('click', async () => {
  mtResetAsk(false);
  const r = await send('match', { action: 'reset' });
  toast(r && r.ok ? '整场清空了' : ((r && r.error) || '清空失败'), !(r && r.ok));
});

/* 投票存档导出：服务端把 data/match-archive 里的记录拼成 CSV 甩下来，Excel 打开不乱码 */
function mtDownload(url, name) {
  const a = document.createElement('a');
  a.href = url;
  if (name) a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

$('mtExportRound').addEventListener('click', () => {
  const M = state && state.match;
  if (!M || !M.folder) { toast('先选一项比赛', true); return; }
  const logs = (M.roundLogs || []);
  // 优先导当前这一轮；还没收票过就退回最近的那条
  const log = logs.filter((x) => x.round === M.round).pop() || logs[logs.length - 1];
  if (!log) { toast('这一项还没收过票，先点「结束并统计」', true); return; }
  mtDownload('/api/match/archive?folder=' + encodeURIComponent(M.folder)
    + '&id=' + encodeURIComponent(log.id) + '&t=' + encodeURIComponent(TOKEN));
  toast('正在导出第 ' + (log.round + 1) + ' 轮投票');
});

$('mtExportAll').addEventListener('click', () => {
  const M = state && state.match;
  if (!M || !M.folder) { toast('先选一项比赛', true); return; }
  mtDownload('/api/match/archive?folder=' + encodeURIComponent(M.folder)
    + '&t=' + encodeURIComponent(TOKEN));
  toast('正在导出「' + M.folder + '」的整场投票存档');
});

$('mtSort').addEventListener('click', () => {
  const desc = state && state.match ? !state.match.sortDesc : true;
  send('match', { action: 'sort', desc });
});

/* ---------- 交互绑定 ---------- */
document.querySelectorAll('#sceneGrid button').forEach((b) => {
  b.addEventListener('click', () => send('set_scene', { scene: b.dataset.scene }));
});

/* 线上分会场投屏。收起来回待机 —— 连线完了通常是回待机等下一项，不是接着放弹幕 */
$('lvOn').addEventListener('click', async () => {
  const r = await send('set_scene', { scene: 'live' });
  if (r && r.ok) toast('已经投到大屏');
});
$('lvOff').addEventListener('click', async () => {
  const r = await send('set_scene', { scene: 'standby' });
  if (r && r.ok) toast('收起来了');
});

/* ---------- 直播流模块 ----------
   流源三选一：B 站直播间（房间号在下面弹幕页填）、摄像头/采集卡（设备清单
   由大屏页面授权后报上来）、自定义拉流地址。设备列表不在每次快照里拉，
   按需要取：进场、切到设备源、点刷新，三个时机。 */
let lvDevices = [];
let lvDevLoading = false;

async function loadDevices() {
  if (lvDevLoading) return;
  lvDevLoading = true;
  try {
    const r = await fetch('/api/streams/devices');
    const j = await r.json();
    if (j && j.ok) lvDevices = j.devices || [];
    fillDeviceOptions();
  } catch (e) { /* 大屏还没上报过就先空着 */ }
  lvDevLoading = false;
}

let lvDevSig = '';

function fillDeviceOptions() {
  const sel = $('lvDevice');
  const storedId = sel.dataset.stored || '';
  const storedLabel = sel.dataset.storedLabel || '';
  const known = new Set(lvDevices.map((d) => d.id));
  // 清单和已存设备都没变就别动 DOM，正下拉到一半被重置很恼人
  const sig = JSON.stringify(lvDevices) + '#' + storedId + '#' + storedLabel;
  if (sig === lvDevSig) return;
  lvDevSig = sig;
  // 已存下的设备这轮没报上来（比如大屏还没授权），也留个名儿，别把选择悄悄丢了
  const opts = [{ id: '', label: '自动（第一个能用的）' }]
    .concat(lvDevices)
    .concat(storedId && !known.has(storedId) ? [{ id: storedId, label: storedLabel || '上次选的设备' }] : []);
  sel.innerHTML = opts.map((d) => `<option value="${esc(d.id)}">${esc(d.label || d.id)}</option>`).join('');
  sel.value = storedId;
  $('lvDevHint').textContent = lvDevices.length
    ? '清单来自大屏页面，插拔设备后点刷新'
    : '还没拿到设备清单，投一次屏让大屏授权后自动上报';
}

function renderStreams(st) {
  if (!st) return;
  const src = st.source || 'bili';
  $('lvSource').value = src;
  $('lvUrlRow').hidden = src !== 'url';
  $('lvDevRow').hidden = src !== 'device';
  const meta = { bili: 'B 站直播间', device: '摄像头 / 采集卡', url: '自定义拉流' }[src] || '';
  $('lvSrcMeta').textContent = meta ? '当前源：' + meta : '';
  if (src === 'url' && document.activeElement !== $('lvUrl') && $('lvUrl').value !== st.url) {
    $('lvUrl').value = st.url || '';
  }
  const sel = $('lvDevice');
  sel.dataset.stored = st.deviceId || '';
  sel.dataset.storedLabel = st.deviceLabel || '';
  if (src === 'device' && !lvDevices.length) loadDevices();
  if (sel.value !== (st.deviceId || '') && !sel.options.length) fillDeviceOptions();
  // 设备清单到手后把已存的设备名对上号
  fillDeviceOptions();
}

$('lvSource').addEventListener('change', async (e) => {
  const r = await send('streams', { action: 'set', source: e.target.value });
  if (r && r.ok) {
    toast('直播流已切到「' + ({ bili: 'B 站直播间', device: '摄像头 / 采集卡', url: '自定义拉流' }[e.target.value] || e.target.value) + '」');
    if (e.target.value === 'device') loadDevices();
  }
});
$('lvUrlSave').addEventListener('click', async () => {
  const v = $('lvUrl').value.trim();
  if (!v) { toast('地址不能是空的', true); return; }
  const r = await send('streams', { action: 'set', url: v });
  if (r && r.ok) toast('拉流地址已存下');
});
$('lvUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('lvUrlSave').click(); });
$('lvDevice').addEventListener('change', async (e) => {
  const id = e.target.value;
  const d = lvDevices.find((x) => x.id === id);
  const r = await send('streams', { action: 'set', deviceId: id, deviceLabel: d ? d.label : '' });
  if (r && r.ok) toast(d && d.label ? '已选：' + d.label : '已选：自动');
});
$('lvDevRefresh').addEventListener('click', () => { loadDevices(); toast('去大屏那头重新数一遍设备'); });
$('btnBlack').addEventListener('click', () => {
  if (confirm('切到黑场？大屏会全黑，声音也会停。')) send('panic', { mode: 'black' });
});
$('btnRefresh').addEventListener('click', async () => {
  const r = await send('refresh_media');
  if (r && r.ok) toast('媒体已重新扫描');
});

/* ---------- 边框 ---------- */
$('skinList').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-skin]');
  if (!b) return;
  send('skin', { action: 'set', file: b.dataset.skin });
});
$('skinOff').addEventListener('click', () => send('skin', { action: 'off' }));
$('skinReload').addEventListener('click', async () => {
  const r = await send('skin', { action: 'reload' });
  if (r && r.ok) toast('皮肤已重扫，共 ' + r.total + ' 个');
});
$('skinOpacity').addEventListener('input', (e) => {
  $('skinOpacityNum').textContent = e.target.value + '%';
});
$('skinOpacity').addEventListener('change', (e) => {
  send('skin', { action: 'opacity', value: Number(e.target.value) / 100 });
});
$('stSave').addEventListener('click', async () => {
  const r = await send('standby_text', {
    action: 'set',
    label: $('stLabel').value,
    kicker: $('stKicker').value,
    title: $('stTitle').value,
    sub: $('stSub').value,
  });
  if (r && r.ok) toast('待机屏文字已更新');
});
$('stReset').addEventListener('click', async () => {
  const r = await send('standby_text', { action: 'reset' });
  if (r && r.ok) {
    ['stLabel', 'stKicker', 'stTitle', 'stSub'].forEach((id) => { if (document.activeElement === $(id)) $(id).blur(); });
    renderStandbyText(r.standby || {});
    toast('已恢复默认待机屏文字');
  }
});
['stLabel', 'stKicker', 'stTitle', 'stSub'].forEach((id) => {
  $(id).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('stSave').click(); }
  });
});
document.querySelectorAll('button[data-anim]').forEach((b) => {
  b.addEventListener('click', () => send('skin', { action: 'anim', value: b.dataset.anim }));
});

$('imgAuto').addEventListener('change', (e) => send('image', { action: 'autoplay', on: e.target.checked }));

/* PPT 翻页。翻页是主持人的手，不是自动的：幻灯片一般掐着讲 */
$('ppPrev').addEventListener('click', () => send('ppt', { action: 'prev' }));
$('ppNext').addEventListener('click', () => send('ppt', { action: 'next' }));
$('ppRebuild').addEventListener('click', async () => {
  if (!state || !state.ppt || !state.ppt.deck) { toast('先在上面点一个 PPT', true); return; }
  if (!confirm('重新导一遍这个 PPT？会花几秒，屏上暂时没内容。')) return;
  const r = await send('ppt', { action: 'rebuild' });
  if (r && r.ok) toast('重新导好了，共 ' + (r.total || 0) + ' 张');
});

// 音乐进度条：拖着的时候只改自己显示的时间，松手才让大屏跳过去
$('muSeek').addEventListener('input', (e) => {
  draggingMuSeek = true;
  const pb = (state && state.playback && state.playback.music) || {};
  const d = pb.duration || 0;
  $('muTime').textContent = fmt((e.target.value / 1000) * d) + ' / ' + fmt(d);
});
$('muSeek').addEventListener('change', (e) => {
  const pb = (state && state.playback && state.playback.music) || {};
  const d = pb.duration || 0;
  send('music', { action: 'seek', position: (e.target.value / 1000) * d });
  draggingMuSeek = false;
});

$('mvPlay').addEventListener('click', () => send('mv', { action: 'play' }));
$('mvPause').addEventListener('click', () => send('mv', { action: 'pause' }));
$('mvStop').addEventListener('click', () => send('mv', { action: 'stop' }));
$('mvSeek').addEventListener('input', (e) => {
  draggingSeek = true;
  const pb = (state && state.playback && state.playback.mv) || {};
  const d = pb.duration || 0;
  $('mvTime').textContent = fmt((e.target.value / 1000) * d) + ' / ' + fmt(d);
});
$('mvSeek').addEventListener('change', (e) => {
  const pb = (state && state.playback && state.playback.mv) || {};
  const d = pb.duration || 0;
  send('mv', { action: 'seek', position: (e.target.value / 1000) * d });
  draggingSeek = false;
});

$('muPlay').addEventListener('click', () => send('music', { action: 'play' }));
$('muPause').addEventListener('click', () => send('music', { action: 'pause' }));
$('muVol').addEventListener('input', (e) => {
  $('muVolNum').textContent = e.target.value + '%';
});
$('muVol').addEventListener('change', (e) => send('music', { action: 'volume', value: e.target.value / 100 }));

/* 总览上也放一份播放器：主持人在总览盯着场面，暂停一下不用切页 */
$('ovMuPlay').addEventListener('click', () => send('music', { action: 'play' }));
$('ovMuPause').addEventListener('click', () => send('music', { action: 'pause' }));
$('ovMuPrev').addEventListener('click', () => send('music', { action: 'prev' }));
$('ovMuNext').addEventListener('click', () => send('music', { action: 'next' }));
$('ovMuVol').addEventListener('input', (e) => { $('ovMuVolNum').textContent = e.target.value + '%'; });
$('ovMuVol').addEventListener('change', (e) => send('music', { action: 'volume', value: e.target.value / 100 }));

function renderOverviewMusic(s) {
  const m = s.music || {};
  const list = s.media.music || [];
  const name = m.file ? m.file.replace(/\.[^.]+$/, '') : '';
  $('ovMuMeta').textContent = m.file
    ? (m.playing ? '播放中 · ' : '已暂停 · ') + name
    : '还没选曲子，点下面列表挑一首';
  renderList('ovMuList', list, list.indexOf(m.file), (f) => send('music', { action: 'load', file: f }),
    '音乐目录是空的，把曲子放进 media/music，再点左下角「重扫媒体」');
  if (!$('ovMuVol').matches(':active')) {
    const v = Math.round((m.volume == null ? 0.8 : m.volume) * 100);
    $('ovMuVol').value = v;
    $('ovMuVolNum').textContent = v + '%';
  }
}

$('dmPause').addEventListener('click', () => {
  if (!state) return;
  send('danmaku_ctl', { action: 'pause', on: !state.danmaku.paused });
});
$('dmClear').addEventListener('click', async () => {
  const n = (state && state.stats && state.stats.messages) || 0;
  if (!confirm('清屏会把屏上正在飞的擦掉，累计条数（现在是 ' + n + ' 条）也一起归零。继续？')) return;
  const r = await send('danmaku_ctl', { action: 'clear' });
  if (r && r.ok) toast('屏擦干净了，计数也归零了');
});
$('dmReload').addEventListener('click', async () => {
  await send('danmaku_ctl', { action: 'reload' });
  await loadWhitelist();
  toast('名单、敏感词、表情表都重读了');
});
$('wlMode').addEventListener('click', async () => {
  if (!state) return;
  const next = (state.policy && state.policy.mode === 'open') ? 'strict' : 'open';
  if (next === 'open' && !confirm('放开以后谁发都能上墙，散场记得改回来。确定？')) return;
  const r = await send('whitelist', { action: 'mode', mode: next });
  if (r && r.ok) {
    toast(next === 'open' ? '已放开，所有人发的都能上墙' : '已恢复严格，只放名单里的');
    loadWhitelist();
  }
});
$('wlToggle').addEventListener('click', () => {
  wlOpen = !wlOpen;
  $('wlToggle').textContent = wlOpen ? '收起名单' : '展开名单';
  if (wlOpen) { loadWhitelist(); renderWhitelist(); }
});
$('wlAdd').addEventListener('click', async () => {
  const name = $('wlName').value.trim();
  const uid = $('wlUid').value.trim();
  if (!name && !uid) return toast('名字或 uid 至少填一个', true);
  const r = await send('whitelist', { action: 'add', name, uid });
  if (r && r.ok) {
    $('wlName').value = '';
    $('wlUid').value = '';
    toast('已加入名单');
    loadWhitelist();
  }
});
$('wlName').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('wlAdd').click(); });
$('wlUid').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('wlAdd').click(); });

/* 白名单整份导入：报名表、粉丝团名单，选文件或者直接粘都行 */
let wlCsvOpen = false;
$('wlCsvToggle').addEventListener('click', () => {
  wlCsvOpen = !wlCsvOpen;
  $('wlPaste').classList.toggle('hide', !wlCsvOpen);
  $('wlCsvToggle').textContent = wlCsvOpen ? '取消导入' : '导入 CSV';
});
bindCsvPick('wlPasteFile', 'wlPasteInput', 'wlPasteText', $('wlPasteMeta'), '选覆盖还是合并');
$('wlPasteText').addEventListener('input', () => {
  const n = csvLineCount($('wlPasteText').value);
  $('wlPasteMeta').textContent = n ? '约 ' + n + ' 行，选覆盖还是合并' : '只填 uid 也行；表头自动跳过';
});
async function submitWlPaste(replace) {
  const text = $('wlPasteText').value;
  if (!text.trim()) return toast('先把名单粘进来', true);
  if (replace && !confirm('整份覆盖：现有白名单会被清空（主播那条留着），继续？')) return;
  const r = await send('whitelist', { action: 'import_text', text, replace });
  if (r && r.ok) {
    $('wlPasteText').value = '';
    importHint(r, $('wlPasteMeta'));
    loadWhitelist();
  } else if (r && r.error) {
    toast(r.error, true);
  }
}
$('wlPasteReplace').addEventListener('click', () => submitWlPaste(true));
$('wlPasteAppend').addEventListener('click', () => submitWlPaste(false));
$('wlList').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-i]');
  if (!b || !wlCache) return;
  const p = (wlCache.people || [])[Number(b.dataset.i)];
  if (!p) return;
  if (!confirm('把「' + (p.name || p.uid) + '」移出名单？')) return;
  const args = p.uid ? { action: 'remove', uid: p.uid } : { action: 'remove', name: p.name };
  const r = await send('whitelist', args);
  if (r && r.ok) { toast('已移出'); loadWhitelist(); }
});
$('dmSpeed').addEventListener('input', (e) => { $('dmSpeedNum').textContent = e.target.value; });
$('dmSpeed').addEventListener('change', (e) => send('danmaku_ctl', { action: 'speed', value: Number(e.target.value) }));

/* 关键词高亮：整行粘进去，逗号空格顿号都当分隔 */
async function saveHl() {
  const words = $('dmHlWords').value.split(/[,，、;；\s|]+/).map((s) => s.trim()).filter(Boolean);
  const r = await send('danmaku_ctl', { action: 'hl', words, on: true });
  if (r && r.ok) {
    $('dmHlOn').checked = true;
    toast(words.length ? `高亮词存了 ${words.length} 个` : '高亮词清空了');
  }
}
$('dmHlSave').addEventListener('click', saveHl);
$('dmHlWords').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveHl(); });
$('dmHlOn').addEventListener('change', (e) => send('danmaku_ctl', { action: 'hl', on: e.target.checked }));

/* 精选上墙：弹幕流里每条后面那个「钉」 */
$('dmFeed').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-pin]');
  if (!b || !b.dataset.pin) return;
  const r = await send('danmaku_ctl', { action: 'pin', id: b.dataset.pin });
  if (r && r.ok) toast(r.removed ? '从精选里摘下来了' : '钉上大屏了，最多三条');
});
$('dmPinClear').addEventListener('click', async () => {
  const r = await send('danmaku_ctl', { action: 'unpin' });
  if (r && r.ok) toast('精选清空了');
});
$('dmSend').addEventListener('click', sendDanmaku);
$('dmInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendDanmaku(); });

async function sendDanmaku() {
  const text = $('dmInput').value.trim();
  if (!text) return;
  // 控制台发的这条一律署名「作弊」并带上 cheat：
  // 搭配赛彩排时一个人就能把一整轮票投完，上台前大屏上也一眼认得出是测试数据
  // 令牌一起带上：在手机或另一台电脑上打开控制台时，服务端认令牌才肯给无限票
  const r = await fetch('/api/wall/send', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, name: '作弊', cheat: true, token: TOKEN }),
  });
  const j = await r.json().catch(() => ({ ok: false }));
  if (j.ok) { $('dmInput').value = ''; }
  else toast(j.error || '没发出去', true);
}

$('drawAdd').addEventListener('click', () => {
  const name = $('drawAddInput').value.trim();
  if (!name) return;
  const seat = $('drawSeatInput').value.trim();
  send('draw', { action: 'add', name, seat }).then(() => {
    $('drawAddInput').value = '';
    $('drawSeatInput').value = '';
  });
});
$('drawAddInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('drawAdd').click(); });
$('drawSeatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('drawAdd').click(); });
$('drawCount').addEventListener('change', (e) => {
  send('draw', { action: 'count', value: Number(e.target.value) });
});
$('drawStart').addEventListener('click', async () => {
  // 公证模式开着的时候，「开始抽奖」也走公证那条路，免得两个按钮各抽各的。
  // 这是**唯一**能开新奖的入口：公证卡片里那些按钮只管公示和回看，不会抽
  const F = (state && state.draw && state.draw.fair) || {};
  if (F.on) {
    const btn = $('drawStart');
    btn.disabled = true;
    $('fairMeta').textContent = '正在取随机信标…';
    const r = await send('fair', { action: 'start' });
    btn.disabled = false;
    if (r && r.ok) {
      const p = r.param || {};
      toast('第 ' + r.round + ' 轮开奖：' + (r.picked || []).map((x) => x.name).join('、')
        + '（' + (p.sourceBrief || '') + ' ' + (p.d || '') + '）');
      if (r.saved && r.saved.ok === false) toast('结果存本地失败：' + (r.saved.error || '不知道为啥'), true);
    }
    return;
  }
  const r = await send('draw', { action: 'start' });
  if (r && r.ok) toast('开始抽取，等大屏落定');
});
$('drawImport').addEventListener('click', async () => {
  const r = await send('draw', { action: 'import' });
  if (r && r.ok) toast('已导入预置名单 ' + r.count + ' 人（config/roster.json）');
});
$('drawUndo').addEventListener('click', async () => {
  const r = await send('draw', { action: 'undo' });
  if (r && r.ok) toast('已撤销第 ' + r.round + ' 轮：' + r.undone);
  else if (r) toast(r.error || '没有可撤销的', true);
});
$('drawClear').addEventListener('click', () => {
  if (confirm('清空名单和中奖记录？这个不能恢复。')) send('draw', { action: 'clear' });
});
$('drawExclude').addEventListener('change', (e) => send('draw', { action: 'exclude', on: e.target.checked }));

$('voteSet').addEventListener('click', () => {
  const q = $('voteQ').value.trim();
  const opts = $('voteOpts').value.split('\n').map((s) => s.trim()).filter(Boolean);
  if (!q || opts.length < 2) return toast('题目和至少两个选项都要有', true);
  send('vote', { action: 'set', question: q, options: opts }).then(() => toast('题目已设定，点开始投票'));
});
$('voteOpen').addEventListener('click', () => send('vote', { action: 'open' }));
$('voteClose').addEventListener('click', () => send('vote', { action: 'close' }));

/* 收票途径：弹幕当主路，扫码当备选，也能两条一起收。
   换途径不清票 —— 临场改主意不该把已经投掉的作废 */
document.querySelectorAll('button[data-vc]').forEach((b) => {
  b.addEventListener('click', async () => {
    const r = await send('vote', { action: 'channel', value: b.dataset.vc });
    if (r && r.ok) toast(b.dataset.vc === 'danmaku' ? '只收线上分会场的弹幕'
      : b.dataset.vc === 'web' ? '只收现场扫码' : '现场和线上都收');
  });
});

/* 投票资格：默认只认名单。关掉就是谁都能投，现场临时放开用 */
$('voteStrict').addEventListener('click', async () => {
  const on = state && state.vote ? !state.vote.strict : true;
  const r = await send('vote', { action: 'strict', on });
  if (r && r.ok) toast(on ? '只认名单里的人' : '谁都能投了');
});

/* 投票题库：提前存几套题，节目单播到投票项就按顺序自动出一套并开票 */
let voteBankOpen = false;
$('voteBankToggle').addEventListener('click', () => {
  voteBankOpen = !voteBankOpen;
  $('voteBank').classList.toggle('hide', !voteBankOpen);
  $('voteBankToggle').textContent = voteBankOpen ? '收起题库' : '题库';
});
$('voteBankSave').addEventListener('click', async () => {
  const lines = $('voteBankText').value.split('\n').map((s) => s.trim()).filter(Boolean);
  const bank = lines
    .map((line) => {
      const at = line.indexOf('=');
      if (at <= 0) return null;
      return {
        q: line.slice(0, at).trim(),
        options: line.slice(at + 1).split(/[|｜]/).map((s) => s.trim()).filter(Boolean),
      };
    })
    .filter(Boolean);
  if (!bank.length) return toast('一行都没认出来，格式是「题目=选项1|选项2」', true);
  const r = await send('vote', { action: 'bank_set', bank });
  if (r && r.ok) {
    toast('题库存好了，' + bank.length + ' 套');
    $('voteBankText').value = '';
  }
});
$('voteBankNext').addEventListener('click', async () => {
  const r = await send('vote', { action: 'bank_next' });
  if (r && r.ok) toast('已换成第 ' + ((r.index || 0) + 1) + ' 套，点「开始投票」开票');
});

/* 计时投票：点一下就开始倒，到点服务端自己收票 */
async function voteTimer(sec) {
  const r = await send('vote', { action: 'timer', seconds: sec });
  if (r && r.ok) toast(sec ? Math.round(sec / 60 * 10) / 10 + ' 分钟后自动收票' : '取消计时');
}
document.querySelectorAll('button[data-vt]').forEach((b) => {
  b.addEventListener('click', () => voteTimer(Number(b.dataset.vt) || 0));
});
$('voteTimerSet').addEventListener('click', () => {
  const sec = Number($('voteSecs').value);
  if (!sec || sec < 10) return toast('秒数至少 10', true);
  voteTimer(sec);
});
$('voteTimerOff').addEventListener('click', () => voteTimer(0));

// 剩多少秒本地自己数，不等服务端推：一秒一次的全量状态太浪费
setInterval(() => {
  if (!state || !state.vote) return;
  const v = state.vote;
  if (!v.endsAt) { $('voteLeft').textContent = v.closed ? '已收票' : ''; return; }
  const left = Math.max(0, Math.round((v.endsAt - Date.now()) / 1000));
  $('voteLeft').textContent = left ? fmt(left) + ' 后收票' : '时间到，正在收票';
}, 500);

/* ---------- 竞猜 ---------- */
$('qzStart').addEventListener('click', async () => {
  const r = await send('quiz', { action: 'start' });
  if (r && r.ok) toast('开始抢答：' + (r.q || ''));
});
$('qzNext').addEventListener('click', async () => {
  const r = await send('quiz', { action: 'next' });
  if (r && r.ok) toast('第 ' + (r.index + 1) + ' 题：' + (r.q || ''));
});
$('qzPrev').addEventListener('click', async () => {
  const r = await send('quiz', { action: 'prev' });
  if (r && r.ok) toast('回到第 ' + (r.index + 1) + ' 题');
});
$('qzSet').addEventListener('click', async () => {
  const question = $('qzQ').value.trim();
  const answer = $('qzA').value.trim();
  if (!question) return toast('先写题目', true);
  await send('quiz', { action: 'set', question, answer });
  const r = await send('quiz', { action: 'start' });
  if (r && r.ok) toast('出题了：' + question);
});
$('qzClose').addEventListener('click', () => send('quiz', { action: 'close' }));
$('qzReveal').addEventListener('click', () => send('quiz', { action: 'reveal' }));
$('qzStrict').addEventListener('click', () => {
  const on = state && state.quiz ? !state.quiz.strict : true;
  send('quiz', { action: 'strict', on });
});
$('qzBankSave').addEventListener('click', async () => {
  const list = $('qzBank').value.split('\n').map((line) => {
    const s = line.trim();
    if (!s) return null;
    const i = s.search(/[=＝:：]/);
    if (i < 0) return { q: s, a: '' };
    return { q: s.slice(0, i).trim(), a: s.slice(i + 1).trim() };
  }).filter((x) => x && x.q);
  if (!list.length) return toast('先写一道题再保存，一行一道：题目=答案', true);
  const r = await send('quiz', { action: 'bank', list });
  if (r && r.ok) {
    $('qzBank').dataset.sig = '';
    toast('题库已存，共 ' + list.length + ' 题');
  }
});
$('qzBankClear').addEventListener('click', async () => {
  if (!confirm('清空题库？已经录好的题会没掉。')) return;
  const r = await send('quiz', { action: 'bank', list: [] });
  if (r && r.ok) { $('qzBank').dataset.sig = ''; toast('题库清空了'); }
});

/* ---------- 节目单 ---------- */
/** 推完一项就跳到对应模块那一页，主持人不用再自己找 */
function followProgram(r) {
  if (!r || r.ok === false) return;
  const page = PAGE_OF_KIND[r.kind];
  if (page) showPage(page);
}

async function goProgram(dir) {
  const r = await send('play', { action: dir > 0 ? 'next' : 'prev' });
  if (!r) return;
  if (r.ok === false) return toast(r.error || '走不动', true);
  followProgram(r);
  const edge = r.atEnd ? '（已经是最后一项）' : (r.atStart ? '（已经是第一项）' : '');
  toast((r.title || '') + (r.note ? ' · ' + r.note : '') + edge);
}
$('pgNext').addEventListener('click', () => goProgram(1));
$('pgPrev').addEventListener('click', () => goProgram(-1));
$('pgReload').addEventListener('click', async () => {
  const r = await send('play', { action: 'reload' });
  if (r && r.ok) toast('节目单已重载，共 ' + r.total + ' 项');
});

/* 彩排：从头到尾干跑一遍，只看不动画面 */
$('pgRehearse').addEventListener('click', async () => {
  const btn = $('pgRehearse');
  btn.disabled = true;
  btn.textContent = '彩排中…';
  const r = await send('play', { action: 'rehearse' });
  btn.disabled = false;
  btn.textContent = '彩排一遍';
  if (!r || r.ok === false) return toast((r && r.error) || '彩排没跑起来', true);
  renderRehearse(r);
});

function renderRehearse(r) {
  const box = $('pgRehearseBox');
  box.classList.remove('hide');
  if (!r.total) {
    box.innerHTML = '<div class="rsum"><span class="rv bad">节目单是空的</span></div>'
      + '<div class="hint">先去 config/playlist.json 排一下，或者看看文件是不是写坏了</div>';
    return;
  }
  const c = r.counts || { ok: 0, warn: 0, bad: 0 };
  const cls = c.bad ? 'bad' : (c.warn ? 'warn' : 'ok');
  const head = c.bad
    ? `有 ${c.bad} 项过不去`
    : (c.warn ? `${c.warn} 项要留意，但能演` : '全都过了，可以上场');

  const rows = (r.items || []).filter((it) => it.issues.length).map((it) => {
    const ms = it.issues.map((x) => (x.level === 'warn'
      ? `<i>${esc(x.text)}</i>` : `<b>${esc(x.text)}</b>`)).join('；');
    return `<div class="rit ${it.level}">
      <span class="nm">${it.i + 1}</span>
      <span class="tt">${esc(it.title)}</span>
      <span class="ms">${ms}</span>
    </div>`;
  }).join('');

  const chks = (r.checks || []).map((x) => `<div class="chk ${x.level}">
    <span class="cn">${esc(x.name)}</span><span class="cv">${esc(x.text)}</span>
  </div>`).join('');

  box.innerHTML = `<div class="rsum">
      <span class="rv ${cls}">${head}</span>
      <span class="hint">共 ${r.total} 项 · ${c.ok} 项没问题${c.warn ? ' · ' + c.warn + ' 项留意' : ''}${c.bad ? ' · ' + c.bad + ' 项拦路' : ''}</span>
    </div>
    ${chks ? `<div class="rlist">${chks}</div>` : ''}
    ${rows ? `<div class="rlist" style="margin-top:6px;border-top:1px solid var(--line);padding-top:6px">${rows}</div>` : ''}`;
  toast(head);
}

/** 用服务端返回的权威顺序重画：不自己猜，猜错一次后面全错位 */
function applyProgramResult(r) {
  if (!state || !r || !r.items) return false;
  state.program.items = r.items;
  if (typeof r.index === 'number') state.program.index = r.index;
  state.program.total = r.items.length;
  pgList.dataset.sig = '';
  renderProgram(state.program);
  return true;
}

pgList.addEventListener('click', async (e) => {
  const go = e.target.closest('button[data-pg]');
  if (go) {
    const r = await send('play', { action: 'goto', index: Number(go.dataset.pg) });
    if (r && r.ok) {
      followProgram(r);
      toast('跳到第 ' + (r.index + 1) + ' 项 · ' + (r.title || ''));
    }
    return;
  }
  // 挪完直接拿服务端返回的新顺序重画，点一下顺序就换，不用手动重载
  const up = e.target.closest('button[data-pgup]');
  if (up) {
    const r = await send('play', { action: 'move', index: Number(up.dataset.pgup), dir: 'up' });
    if (r && r.error) { toast(r.error, true); return; }
    applyProgramResult(r);
    return;
  }
  const down = e.target.closest('button[data-pgdown]');
  if (down) {
    const r = await send('play', { action: 'move', index: Number(down.dataset.pgdown), dir: 'down' });
    if (r && r.error) { toast(r.error, true); return; }
    applyProgramResult(r);
    return;
  }
  const del = e.target.closest('button[data-pgdel]');
  if (del) {
    const i = Number(del.dataset.pgdel);
    const it = (state.program.items || [])[i];
    if (!confirm('删掉第 ' + (i + 1) + ' 项「' + (it ? it.title : '') + '」？')) return;
    const r = await send('play', { action: 'remove', index: i });
    if (r && r.error) toast(r.error, true);
    pgList.dataset.sig = '';
    if (state) renderProgram(state.program);
  }
});

// 改名字、换模块：退出输入框就存，不用点保存
pgList.addEventListener('change', async (e) => {
  const t = e.target;
  const i = Number(t.dataset.i);
  const f = t.dataset.f;
  if (!f || Number.isNaN(i)) return;
  const args = { action: 'update', index: i };
  if (f === 'title') args.title = t.value.trim();
  else if (f === 'kind') args.kind = t.value;
  else return;
  const r = await send('play', args);
  if (r && r.error) toast(r.error, true);
  else pgList.dataset.sig = '';
});

/* ---------- 节目单：加一项 ---------- */
const pgPick = $('pgPick');
let pgPickOpen = false;

pgPick.innerHTML = PG_KINDS.map((k) =>
  `<button class="ghost" data-pk="${k}">${KIND_LABEL[k] || k}</button>`).join('');

$('pgAdd').addEventListener('click', () => {
  pgPickOpen = !pgPickOpen;
  pgPick.classList.toggle('hide', !pgPickOpen);
  $('pgAdd').textContent = pgPickOpen ? '收起类型' : '加一项';
});

pgPick.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-pk]');
  if (!b) return;
  const pg = (state && state.program) || { index: -1, total: 0 };
  // 插在正在播的那一项后面；还没开始就放在最前面
  const at = pg.index >= 0 ? pg.index + 1 : pg.total;
  const r = await send('play', { action: 'add', kind: b.dataset.pk, index: at });
  if (r && r.error) { toast(r.error, true); return; }
  pgPickOpen = false;
  pgPick.classList.add('hide');
  $('pgAdd').textContent = '加一项';
  toast('已加一项：' + (KIND_LABEL[b.dataset.pk] || b.dataset.pk));
});

/* ---------- 抽奖轮次编排 ---------- */
/** 把列表里的当前值收成数组，改一格就整份发上去，省得增删时错位 */
function readRounds() {
  return [...$('drawRounds').querySelectorAll('.rt-row')].map((row) => ({
    people: Number(row.querySelector('[data-rf="people"]').value) || 1,
    prize: row.querySelector('[data-rf="prize"]').value.trim(),
    dedupe: row.querySelector('[data-rf="dedupe"]').checked,
  }));
}

function pushRounds(list) {
  $('drawRounds').dataset.sig = '';
  return send('draw', { action: 'rounds', list });
}

function renderDrawRounds(d) {
  if (!d) return;
  const box = $('drawRounds');
  const list = d.rounds || [];
  const done = d.round || 0;
  $('drawRoundsMeta').textContent = list.length
    ? `共 ${list.length} 轮 · 已开 ${done} 轮`
    : '没排轮次，就按上面填的人数直接抽';

  const sig = JSON.stringify(list) + '@' + done;
  if (box.dataset.sig === sig) return;
  if (box.contains(document.activeElement)) return;
  box.dataset.sig = sig;
  box.innerHTML = list.length
    ? list.map((r, i) => `<div class="rt-row${i < done ? ' done' : ''}${i === done ? ' on' : ''}">
        <span class="rt-i">${i + 1}</span>
        <span class="lbl">抽</span>
        <input class="pf tiny" type="number" data-rt="${i}" data-rf="people" value="${r.people || 1}" min="1" max="20" />
        <span class="lbl">人 · 奖品</span>
        <input class="pf" data-rt="${i}" data-rf="prize" value="${esc(r.prize || '')}" placeholder="奖叫什么（可空）" maxlength="20" />
        <label class="switch"><input type="checkbox" data-rt="${i}" data-rf="dedupe" ${r.dedupe ? 'checked' : ''} /> 不重复中奖</label>
        <button class="pg-mini x" data-rtdel="${i}" title="删掉这一轮">✕</button>
      </div>`).join('')
    : '<span class="empty">还没排。点「加一轮」，填几个人、奖叫什么</span>';
}

$('drawRoundAdd').addEventListener('click', () => {
  const list = readRounds();
  list.push({ people: 1, prize: '', dedupe: true });
  pushRounds(list);
});

$('drawRoundsClear').addEventListener('click', () => {
  if (!readRounds().length) return;
  if (!confirm('清空轮次编排？已经抽出来的中奖记录不动')) return;
  pushRounds([]);
});

$('drawRounds').addEventListener('change', () => pushRounds(readRounds()));

$('drawRounds').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-rtdel]');
  if (!b) return;
  const list = readRounds();
  list.splice(Number(b.dataset.rtdel), 1);
  pushRounds(list);
});

/* ---------- 画面让位：缩放和位置 ---------- */
function pushView(extra) {
  const v = (state && state.skin && state.skin.view) || { scale: 1, x: 0, y: 0 };
  const args = { action: 'view', scale: Number($('viewScale').value) / 100, x: v.x || 0, y: v.y || 0 };
  Object.assign(args, extra || {});
  send('skin', args);
}

$('viewScale').addEventListener('input', (e) => { $('viewScaleNum').textContent = e.target.value + '%'; });
$('viewScale').addEventListener('change', () => pushView());

document.querySelectorAll('button[data-vscale]').forEach((b) => {
  b.addEventListener('click', () => {
    const next = Math.max(50, Math.min(100, Number($('viewScale').value) + Number(b.dataset.vscale) * 2));
    $('viewScale').value = next;
    $('viewScaleNum').textContent = next + '%';
    pushView();
  });
});

document.querySelectorAll('button[data-vmove]').forEach((b) => {
  b.addEventListener('click', () => {
    const v = (state && state.skin && state.skin.view) || { scale: 1, x: 0, y: 0 };
    const step = 2;
    const d = b.dataset.vmove;
    pushView({
      x: (v.x || 0) + (d === 'left' ? -step : d === 'right' ? step : 0),
      y: (v.y || 0) + (d === 'up' ? -step : d === 'down' ? step : 0),
    });
  });
});

$('viewReset').addEventListener('click', () => send('skin', { action: 'view', reset: true }));

$('rosterSearch').addEventListener('input', () => renderDrawListForce());

// 舞台上的快捷键：PageDown / → / 空格 下一项，PageUp / ← 上一项
document.addEventListener('keydown', (e) => {
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
  if (e.key === 'PageDown' || e.key === 'ArrowRight' || e.key === ' ') {
    e.preventDefault(); goProgram(1);
  } else if (e.key === 'PageUp' || e.key === 'ArrowLeft') {
    e.preventDefault(); goProgram(-1);
  }
});

/* ---------- 名单导出 ---------- */
function download(name, text) {
  // 加 BOM，Excel 打开中文不乱码
  const blob = new Blob(['\ufeff' + text], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}
const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
};

$('drawExport').addEventListener('click', () => {
  const list = (state && state.winners) || [];
  if (!list.length) return toast('还没有中奖记录', true);
  download(`暖暖生贺_中奖名单_${stamp()}.csv`, buildWinnerCsv(list));
  toast('已导出 ' + list.length + ' 条中奖记录');
});

/** 中奖名单转 CSV，纯函数方便自测 */
function buildWinnerCsv(list) {
  const rows = ['轮次,座号,昵称,时间'];
  (list || []).forEach((w) => {
    const t = w.at ? new Date(w.at).toLocaleString('zh-CN') : '';
    rows.push([w.round || 1, w.seat || '', w.name || '', t].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','));
  });
  return rows.join('\r\n');
}

$('drawBoard').addEventListener('click', () => send('set_scene', { scene: 'board' }));

// 回看某一轮：只让大屏改放那一轮，不抽新的
$('drawPickShow').addEventListener('click', async () => {
  const v = $('drawPickRound').value;
  if (!v) return toast('先在下拉框里选一轮', true);
  const r = await send('draw', { action: 'viewRound', round: Number(v) });
  if (r && r.ok) toast('大屏已放回第 ' + r.round + ' 轮（' + r.shown + ' 人）');
});
$('drawPickClear').addEventListener('click', async () => {
  const r = await send('draw', { action: 'viewRound', round: 0 });
  if (r && r.ok) toast(r.round ? '已回到最新一轮：第 ' + r.round + ' 轮' : '还没有开奖记录');
});
// 开奖记录一多就靠框右边的滚动条上下滚着看（不再放「最早/最新」两个按钮）。
// 清空开奖记录：点一下先展开复核条，再点「确认清空」才真清
function drawResetAsk(on) {
  const bar = $('drawResetConfirm');
  if (!bar) return;
  bar.classList.toggle('on', !!on);
}
$('drawReset').addEventListener('click', () => drawResetAsk(true));
$('drawResetNo').addEventListener('click', () => drawResetAsk(false));
$('drawResetYes').addEventListener('click', async () => {
  drawResetAsk(false);
  const r = await send('draw', { action: 'resetRecords' });
  if (r && r.ok) toast('开奖记录已清空，轮次从 1 重新开始；名单和轮次编排没动');
});

// 导出公证图：悬停在按钮上 1 秒，提示文件导出到哪里、叫什么名字
(function bindFairImgTip() {
  const btn = $('fairImg');
  const tip = $('fairImgTip');
  if (!btn || !tip) return;
  const wrap = btn.closest('.tip-wrap') || btn.parentNode;
  let timer = null;
  function tipText() {
    const F = (state && state.draw && state.draw.fair) || {};
    const rec = F.record || {};
    const round = rec.round || F.round;
    const runId = rec.runId || F.runId || '';
    const name = (round && runId)
      ? '公证抽奖-第' + round + '轮-' + runId + '.png'
      : '公证抽奖-第N轮-存档号.png';
    return '导出到浏览器默认下载文件夹（一般在「下载 / Downloads」，可在浏览器设置里查看或修改）。'
      + '文件名：' + name;
  }
  wrap.addEventListener('mouseenter', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { tip.textContent = tipText(); tip.classList.add('on'); }, 1000);
  });
  wrap.addEventListener('mouseleave', () => {
    clearTimeout(timer);
    tip.classList.remove('on');
  });
  wrap.addEventListener('focusin', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { tip.textContent = tipText(); tip.classList.add('on'); }, 1000);
  });
  wrap.addEventListener('focusout', () => { clearTimeout(timer); tip.classList.remove('on'); });
})();

// 中奖记录里单独摘一个人：撤整轮太重，人走了就得能单删
$('drawFeed').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-wdel]');
  if (!b) return;
  const name = b.dataset.wdel;
  const round = Number(b.dataset.wround);
  if (!confirm(`把「${name}」从第 ${round} 轮的中奖名单里去掉？同轮其他人不受影响。`)) return;
  const r = await send('draw', { action: 'removeWinner', name, round });
  if (r && r.ok) toast('已去掉 ' + r.removed + '（第 ' + r.round + ' 轮）');
});

/* 抽奖名单：能改名字和座号，也能单独移出；人多了走粘贴导入一次性覆盖 */
let drawListOpen = true;   // 名单单独一页，常展开
let drawPasteOpen = false;

function renderDrawList() {
  const box = $('drawList');
  if (!state) { box.classList.add('hide'); return; }
  box.classList.remove('hide');
  box.classList.add('draw-edit');
  const all = state.participantList || [];
  const kw = ($('rosterSearch') ? $('rosterSearch').value : '').trim().toLowerCase();
  // 过滤以后下标会错位，所以把原始下标一起带着走
  const rows = all.map((p, i) => ({ p, i })).filter(({ p }) =>
    !kw || (p.name || '').toLowerCase().includes(kw) || (p.seat || '').toLowerCase().includes(kw));
  const won = new Set((state.winners || []).map((w) => w.name));
  const sig = rows.map(({ p }) => p.name + '|' + (p.seat || '')).join('§')
    + '#' + [...won].sort().join(',') + '@' + kw;
  if (box.dataset.sig === sig) return;
  // 正在某个输入框里打字就别重画，不然打到一半被打断
  if (box.contains(document.activeElement)) return;
  box.dataset.sig = sig;
  box.innerHTML = rows.length
    ? rows.map(({ p, i }) => `<div class="pr">
        <input class="seat" data-i="${i}" data-f="seat" value="${esc(p.seat || '')}" placeholder="座号" maxlength="8" />
        <input class="nm" data-i="${i}" data-f="name" value="${esc(p.name)}" maxlength="12" />
        ${won.has(p.name) ? '<span class="tag2">已中</span>' : ''}
        <button class="x" data-del="${esc(p.name)}" title="移出名单">✕</button>
      </div>`).join('')
    : `<span class="empty">${kw ? '没有匹配的人' : '名单是空的，点「导入 CSV」或者「导入预置名单」'}</span>`;
  $('drawListMeta').textContent = kw
    ? `${rows.length} / ${all.length} 人`
    : (all.length ? all.length + ' 人' : '');
  $('rosterMeta').textContent = all.length
    ? `${all.length} 人 · ${new Set(all.map((p) => p.seat).filter(Boolean)).size} 个座号 · 已中奖 ${won.size} 人`
    : '还没有人';
}

function renderDrawListForce() {
  $('drawList').dataset.sig = '';
  renderDrawList();
}

// 改名字 / 改座号：失焦或者回车就存
$('drawList').addEventListener('change', async (e) => {
  const t = e.target;
  if (!t.dataset.i) return;
  const p = (state.participantList || [])[Number(t.dataset.i)];
  if (!p) return;
  const name = (t.dataset.f === 'name' ? t.value.trim() : p.name);
  const seat = (t.dataset.f === 'seat' ? t.value.trim() : (p.seat || ''));
  if (!name) { toast('名字不能空着', true); renderDrawListForce(); return; }
  if (name === p.name && seat === (p.seat || '')) return;
  const r = await send('draw', { action: 'update', name: p.name, newName: name, seat });
  if (r && r.ok) toast('已保存：' + (r.name || name) + (r.seat ? ' · ' + r.seat : ''));
  else renderDrawListForce();
});
$('drawList').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.dataset.i) e.target.blur();
});

$('drawList').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-del]');
  if (!b) return;
  const name = b.dataset.del;
  if (!confirm('把「' + name + '」从抽奖名单里移掉？')) return;
  const r = await send('draw', { action: 'remove', name });
  if (r && r.ok) { toast('已移出名单'); renderDrawListForce(); }
});

/* ---------- 名单导入：粘贴和选 CSV 文件走同一条路 ---------- */

/** 读成文本。编码不对的时候说人话，别让人对着乱码猜。 */
function readCsvFile(file, done) {
  if (!file) return;
  if (file.size > 4 * 1024 * 1024) return toast('文件有点太大了，名单没有这么大', true);
  const fr = new FileReader();
  fr.onload = () => {
    const t = String(fr.result || '');
    // 用 UTF-8 读 GBK 会读到替换字符，这时候换编码重读也没用，直接告诉人怎么另存
    if (/\uFFFD/.test(t)) return toast('这个文件不是 UTF-8，用 Excel 另存为「CSV UTF-8」再来', true);
    done(t.replace(/^\uFEFF/, ''), file);
  };
  fr.onerror = () => toast('文件读不出来，换个文件试试', true);
  fr.readAsText(file, 'utf-8');
}

/** 粗算几行，只用来提示，真正的解析在后端 */
function csvLineCount(text) {
  return String(text || '').split(/\r?\n/).filter((l) => l.trim()).length;
}

/** 导入结果统一说人话 */
function importHint(r, metaEl) {
  const bits = [];
  if (r.added) bits.push('新增 ' + r.added);
  if (r.dup) bits.push('已有 ' + r.dup);
  if (r.bad) bits.push('跳过 ' + r.bad + ' 行');
  const body = bits.length ? bits.join(' · ') : '没有变化';
  const tail = (r.bad && r.skipped && r.skipped.length) ? '（跳过例：' + r.skipped[0] + '）' : '';
  if (metaEl) metaEl.textContent = body + ' · 共 ' + r.total + ' 人' + tail;
  toast(body + '，共 ' + r.total + ' 人');
}

/** 把一个隐藏的 file 输入接到按钮上，读完把文本塞进指定 textarea */
function bindCsvPick(btnId, inputId, textId, metaEl, hintText) {
  const btn = $(btnId);
  const input = $(inputId);
  if (!btn || !input) return;
  btn.addEventListener('click', () => input.click());
  input.addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    readCsvFile(f, (t) => {
      $(textId).value = t.trim();
      const n = csvLineCount(t);
      if (metaEl) metaEl.textContent = '读进来约 ' + n + ' 行' + (hintText ? '，' + hintText : '');
      toast('已读入 ' + f.name + '，约 ' + n + ' 行');
    });
    e.target.value = '';  // 允许重复选同一个文件
  });
}

$('drawPasteToggle').addEventListener('click', () => {
  drawPasteOpen = !drawPasteOpen;
  $('drawPaste').classList.toggle('hide', !drawPasteOpen);
  $('drawPasteToggle').textContent = drawPasteOpen ? '取消导入' : '导入 CSV';
});

bindCsvPick('drawPasteFile', 'drawPasteInput', 'drawPasteText', $('drawPasteMeta'), '选覆盖还是合并');

$('drawPasteText').addEventListener('input', () => {
  const n = csvLineCount($('drawPasteText').value);
  $('drawPasteMeta').textContent = n
    ? '约 ' + n + ' 行，选覆盖还是合并'
    : '覆盖会先清空现有名单，中奖记录不动';
});

async function submitPaste(replace) {
  const text = $('drawPasteText').value;
  if (!text.trim()) return toast('先把名单粘进来', true);
  const n = csvLineCount(text);
  if (replace && !confirm('整份覆盖：现有名单会被清掉，这次导入约 ' + n + ' 行（表头不算），中奖记录不动。继续？')) return;
  const r = await send('draw', { action: 'import_text', text, replace });
  if (r && r.ok) {
    $('drawPasteText').value = '';
    importHint(r, $('drawPasteMeta'));
    // 刚导进来的名单直接摊开，让人一眼看出名字对不对
    renderDrawListForce();
  } else if (r && r.error) {
    toast(r.error, true);
  }
}
$('drawPasteReplace').addEventListener('click', () => submitPaste(true));
$('drawPasteAppend').addEventListener('click', () => submitPaste(false));

$('voteExport').addEventListener('click', () => {
  const v = (state && state.vote) || { options: [], total: 0 };
  if (!v.options.length) return toast('还没有投票结果', true);
  download(`暖暖生贺_投票结果_${stamp()}.csv`, buildVoteCsv(v));
  toast('已导出投票结果');
});

/** 投票结果转 CSV，按票数从高到低 */
function buildVoteCsv(v) {
  const total = v.total || v.options.reduce((n, o) => n + (o.count || 0), 0) || 1;
  const rows = ['题目,' + `"${String(v.question || '').replace(/"/g, '""')}"`, '', '选项,票数,占比,现场,线上'];
  v.options.slice().sort((a, b) => (b.count || 0) - (a.count || 0)).forEach((o) => {
    rows.push([`"${String(o.label).replace(/"/g, '""')}"`, o.count || 0, Math.round(((o.count || 0) / total) * 100) + '%', o.wCount || 0, o.dCount || 0].join(','));
  });
  return rows.join('\r\n');
}

/* ---------- 结果出图（canvas 手绘，零依赖，存下来直接发群） ---------- */
const IMG_W = 1080;

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function ctext(ctx, s, x, y, font, color, align) {
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textAlign = align || 'left';
  ctx.fillText(s, x, y);
}

function baseCanvas(h) {
  const dpr = 2;
  const cv = document.createElement('canvas');
  cv.width = IMG_W * dpr;
  cv.height = h * dpr;
  const ctx = cv.getContext('2d');
  ctx.scale(dpr, dpr);
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#171021');
  g.addColorStop(1, '#251633');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, IMG_W, h);
  const rg = ctx.createRadialGradient(IMG_W * 0.12, -80, 0, IMG_W * 0.12, -80, IMG_W * 0.85);
  rg.addColorStop(0, 'rgba(240,150,190,0.16)');
  rg.addColorStop(1, 'rgba(240,150,190,0)');
  ctx.fillStyle = rg;
  ctx.fillRect(0, 0, IMG_W, h);
  return { cv, ctx };
}

function saveCanvas(cv, name) {
  cv.toBlob((b) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(b);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }, 'image/png');
}

function exportWinnerImage() {
  const list = (state && state.winners) || [];
  if (!list.length) return toast('还没有中奖记录', true);
  const byRound = new Map();
  list.forEach((w) => {
    const r = w.round || 1;
    if (!byRound.has(r)) byRound.set(r, []);
    byRound.get(r).push(w);
  });
  const rounds = [...byRound.keys()].sort((a, b) => a - b);
  const headH = 196;
  const footH = 92;
  const rowH = 58;
  let body = 0;
  rounds.forEach((r) => { body += 34 + byRound.get(r).length * rowH + 18; });
  const H = headH + body + footH;
  const { cv, ctx } = baseCanvas(H);

  ctext(ctx, '暖暖生贺 · 中奖名单', 64, 92, '700 44px "Microsoft YaHei", sans-serif', '#f7f0f6');
  ctext(ctx, '共 ' + list.length + ' 人 · ' + rounds.length + ' 轮 · ' + new Date().toLocaleString('zh-CN'),
    64, 136, '22px "Microsoft YaHei", sans-serif', '#a396ab');

  let y = headH;
  rounds.forEach((r) => {
    ctext(ctx, '第 ' + r + ' 轮', 64, y + 4, '700 25px "Microsoft YaHei", sans-serif', '#f0a6c4');
    y += 34;
    byRound.get(r).forEach((w) => {
      ctx.fillStyle = 'rgba(255,255,255,0.045)';
      roundRect(ctx, 64, y - 26, IMG_W - 128, 46, 11);
      ctx.fill();
      ctext(ctx, w.seat || '—', 92, y + 4, '600 23px "Microsoft YaHei", sans-serif', '#f0a6c4');
      ctext(ctx, w.name || '', 300, y + 4, '600 26px "Microsoft YaHei", sans-serif', '#f7f0f6');
      y += rowH;
    });
    y += 18;
  });

  ctext(ctx, 'NikkiStage', 64, H - 40, '20px "Microsoft YaHei", sans-serif', '#7e7189');
  ctext(ctx, '暖暖生贺大屏总控', IMG_W - 64, H - 40, '20px "Microsoft YaHei", sans-serif', '#7e7189', 'right');

  saveCanvas(cv, `暖暖生贺_中奖名单_${stamp()}.png`);
  toast('图片已存好，可以直接发群里');
}

function exportVoteImage() {
  const v = (state && state.vote) || { options: [] };
  if (!v.options.length) return toast('还没有投票结果', true);
  const opts = v.options.slice().sort((a, b) => (b.count || 0) - (a.count || 0));
  const total = v.total || opts.reduce((n, o) => n + (o.count || 0), 0) || 1;
  const headH = 210;
  const rowH = 84;
  const H = headH + opts.length * rowH + 96;
  const { cv, ctx } = baseCanvas(H);

  ctext(ctx, '投票结果', 64, 88, '700 44px "Microsoft YaHei", sans-serif', '#f7f0f6');
  ctext(ctx, v.question || '', 64, 134, '600 26px "Microsoft YaHei", sans-serif', '#f0a6c4');
  ctext(ctx, '共 ' + total + ' 票 · ' + new Date().toLocaleString('zh-CN'),
    64, 170, '22px "Microsoft YaHei", sans-serif', '#a396ab');

  const barW = IMG_W - 128 - 150;
  let y = headH;
  opts.forEach((o, i) => {
    const c = o.count || 0;
    const pct = Math.round((c / total) * 1000) / 10;
    ctext(ctx, o.label || '', 64, y, '600 25px "Microsoft YaHei", sans-serif', '#f7f0f6');
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    roundRect(ctx, 64, y + 14, barW, 22, 11);
    ctx.fill();
    const w = Math.max(6, (barW * c) / total);
    const g = ctx.createLinearGradient(64, 0, 64 + barW, 0);
    g.addColorStop(0, i === 0 ? '#f5a9c4' : '#b98ec9');
    g.addColorStop(1, i === 0 ? '#e0749b' : '#8d6aa8');
    ctx.fillStyle = g;
    roundRect(ctx, 64, y + 14, w, 22, 11);
    ctx.fill();
    ctext(ctx, c + ' 票', IMG_W - 64 - 96, y + 34, '600 24px "Microsoft YaHei", sans-serif', '#f2d8a8', 'right');
    ctext(ctx, pct + '%', IMG_W - 64, y + 34, '600 24px "Microsoft YaHei", sans-serif', '#a396ab', 'right');
    y += rowH;
  });

  ctext(ctx, 'NikkiStage', 64, H - 40, '20px "Microsoft YaHei", sans-serif', '#7e7189');
  ctext(ctx, '暖暖生贺大屏总控', IMG_W - 64, H - 40, '20px "Microsoft YaHei", sans-serif', '#7e7189', 'right');

  saveCanvas(cv, `暖暖生贺_投票结果_${stamp()}.png`);
  toast('图片已存好，可以直接发群里');
}

$('drawExportImg').addEventListener('click', exportWinnerImage);
$('voteExportImg').addEventListener('click', exportVoteImage);

/* ---------- 外部接入码 ---------- */
$('extCopy').addEventListener('click', async () => {
  const v = $('extKey').value;
  if (!v) return toast('本机打开控制台才有接入码', true);
  try {
    await navigator.clipboard.writeText(v);
    toast('接入码已复制');
  } catch (e) {
    $('extKey').select();
    toast('选中了，按 Ctrl+C 复制');
  }
});

/* ---------- 页面切换 ---------- */
function showPage(name) {
  document.querySelectorAll('#sideNav .nav-i').forEach((a) => a.classList.toggle('on', a.dataset.page === name));
  document.querySelectorAll('main .page').forEach((p) => p.classList.toggle('on', p.dataset.page === name));
  if (location.hash.replace('#', '') !== name) location.hash = name;
}
document.querySelectorAll('#sideNav .nav-i').forEach((a) => {
  a.addEventListener('click', () => showPage(a.dataset.page));
});
// 刷新页面回到上次那一栏，现场手忙脚乱时省一步
{
  const want = location.hash.replace('#', '');
  if (want && document.querySelector(`main .page[data-page="${want}"]`)) showPage(want);
}

/* ---------- 总览 ---------- */
function renderOverview(s) {
  const set = (id, v) => { const el = $(id); if (el) el.textContent = v; };
  renderOverviewMusic(s);
  set('ovParts', s.stats.participants || 0);
  set('ovMsgs', s.stats.messages || 0);
  set('ovBlocked', (s.policy && s.policy.blocked) || 0);
  set('ovWinners', (s.winners || []).length);
  set('ovVotes', s.stats.votes || 0);
  set('ovRate', (s.metrics && s.metrics.secIn) || 0);
  set('statPerf', s.perf ? '大屏 ' + Math.round(s.perf.fps) + ' 帧' : '大屏 --');
  set('pvFoot', (KIND_LABEL[s.scene] || s.scene) + ' · ' +
    (s.perf ? Math.round(s.perf.fps) + ' 帧 · 屏上 ' + (s.perf.nodes || 0) + ' 条' : '大屏没回报帧率'));

  const b = s.bili || {};
  const br = b.bridge || {};
  const brLive = br.state === 'live';
  const mediaTotal = s.media.images.length + s.media.mv.length + s.media.music.length;
  const wlTotal = (s.policy && s.policy.total) || 0;
  const wlOpen = (s.policy && s.policy.mode) === 'open';
  const clients = (s.metrics && s.metrics.clients) || 0;
  // 三态：ok 正常 / warn 该看一眼 / bad 会出事。红色那几项开场前必须消掉。
  const rows = [
    ['媒体已就绪', mediaTotal > 0 ? 'ok' : 'bad',
      `${s.media.images.length} 图 / ${s.media.mv.length} 片 / ${s.media.music.length} 曲`],
    ['抽奖名单已导入', s.participantList.length > 0 ? 'ok' : 'bad', `${s.participantList.length} 人`],
    ['节目单已读', (s.program.items || []).length > 0 ? 'ok' : 'bad', `${(s.program.items || []).length} 项`],
    ['白名单不是空的', (wlTotal || wlOpen) ? 'ok' : 'bad',
      wlOpen ? '全放行，谁发都能上墙' : (wlTotal ? `${wlTotal} 人` : '严格模式下一条都上不了墙')],
    ['大屏窗口已连上', clients > 0 ? 'ok' : 'bad', clients ? `${clients} 个` : '大屏没连过来'],
    ['B 站直连已配齐', b.step >= 4 ? (b.cookieStale ? 'warn' : 'ok') : 'warn',
      b.step >= 4
        ? (b.cookieStale ? `cookie 存了 ${b.cookieDays} 天，最好重登一次` : '四步都齐了')
        : '还差 ' + (4 - (b.step || 0)) + ' 步'],
    // 填了房间号却没在收，是现场最容易忽略的：看着一切正常，弹幕一条都不来
    ['弹幕桥在接收', brLive ? 'ok' : (b.roomId ? 'bad' : 'warn'),
      brLive ? `收到 ${br.recv || 0} 条 · 上墙 ${br.pass || 0}`
        : (b.roomId ? ('没在收：' + (BR_LABEL[br.state] || '没开')) : '还没填直播间号')],
    ['边框已选', (s.skin && s.skin.current) ? 'ok' : 'warn', (s.skin && s.skin.current) || '未启用'],
  ];
  $('ovChecks').innerHTML = rows.map(([name, lv, note]) => {
    const mark = lv === 'ok' ? '✓' : (lv === 'bad' ? '!' : '·');
    return `<div class="chk ${lv}"><i>${mark}</i><span>${esc(name)}</span><span class="hint">${esc(note)}</span></div>`;
  }).join('');
  const bad = rows.filter((r) => r[1] === 'bad').length;
  $('ovCheckHead').textContent = bad ? `有 ${bad} 项会出事` : '开场前照着过一遍';
  $('ovCheckHead').classList.toggle('err', bad > 0);
}

/* ---------- 一键备份 ---------- */
$('btnBackup').addEventListener('click', () => {
  toast('正在打包，一会儿浏览器就开始下载');
  const url = '/api/backup' + (TOKEN ? '?t=' + encodeURIComponent(TOKEN) : '');
  const a = document.createElement('a');
  a.href = url;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => {
    $('backupMeta').textContent = '已经下载了。包里有名单和中奖记录，建议顺手拷一份到 U 盘或网盘';
  }, 3000);
});

/* ---------- 图层 ---------- */
const LAYER_TIP = {
  bg: '背景的暖色光斑和颗粒，关掉就是纯黑底',
  scene: '待机、图片、影像、抽奖这些主画面',
  danmaku: '飞过去的弹幕，压到主画面下面就不挡内容了',
  skin: '四周的边框皮肤，默认压在所有东西上面',
};

function renderLayers(list) {
  const box = $('layerList');
  if (!Array.isArray(list) || !list.length) return;
  // 正在拖滑杆就别重画，不然拖到一半被打断
  const act = document.activeElement;
  if (act && act.type === 'range' && box.contains(act)) return;
  const sig = list.map((l) => l.key + (l.on ? '1' : '0') + Math.round((l.opacity == null ? 1 : l.opacity) * 100)).join('|');
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  box.innerHTML = list.map((l, i) => {
    const op = Math.round((l.opacity == null ? 1 : l.opacity) * 100);
    const key = esc(l.key);
    return `<div class="lyr ${l.on ? '' : 'dim'}">
      <span class="ord">${i + 1}</span>
      <span class="nm" title="${esc(LAYER_TIP[l.key] || '')}">${esc(l.name)}</span>
      <button class="ghost" data-lyr="${key}" data-act="down" ${i === 0 ? 'disabled' : ''} title="往下压一层">↓</button>
      <button class="ghost" data-lyr="${key}" data-act="up" ${i === list.length - 1 ? 'disabled' : ''} title="往前提一层">↑</button>
      <label class="switch"><input type="checkbox" data-lyr="${key}" data-act="on" ${l.on ? 'checked' : ''} /> 显示</label>
      <input type="range" min="10" max="100" value="${op}" data-lyr="${key}" data-act="opacity" style="max-width:132px" />
      <span class="mono" style="min-width:38px;text-align:right">${op}%</span>
    </div>`;
  }).join('');
}

$('layerList').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-lyr]');
  if (!b) return;
  send('layers', { action: b.dataset.act, key: b.dataset.lyr });
});
$('layerList').addEventListener('change', (e) => {
  const t = e.target;
  if (!t.dataset.lyr) return;
  if (t.dataset.act === 'on') send('layers', { action: 'toggle', key: t.dataset.lyr, on: t.checked });
  else if (t.dataset.act === 'opacity') send('layers', { action: 'opacity', key: t.dataset.lyr, value: Number(t.value) / 100 });
});
$('layerList').addEventListener('input', (e) => {
  const t = e.target;
  if (t.dataset.act !== 'opacity') return;
  const out = t.parentElement.querySelector('.mono');
  if (out) out.textContent = t.value + '%';
});
$('layerReset').addEventListener('click', async () => {
  const r = await send('layers', { action: 'reset' });
  if (r && r.ok) toast('图层顺序恢复默认');
});

/* ---------- B 站直连向导 ---------- */
let guideStep = -1;   // -1 = 还没定，第一帧按进度自动展开

function setGuideStep(i) {
  guideStep = i;
  document.querySelectorAll('.gpanel').forEach((p) => p.classList.toggle('on', Number(p.dataset.panel) === i));
  document.querySelectorAll('#biliSteps .stp').forEach((s, k) => s.classList.toggle('on', k === i));
  // 人已经切到别的步骤了，二维码就别在后台一直轮询
  if (i !== 1 && typeof qrHide === 'function' && $('biliQrBox') && !$('biliQrBox').classList.contains('hide')) qrHide();
}

document.querySelectorAll('#biliSteps .stp').forEach((b) => {
  b.addEventListener('click', () => setGuideStep(Number(b.dataset.go)));
});

const STEP_TIP = {
  room: '房间号这一步就没过，看看是不是把链接当成号码了',
  sign: '卡在签名和拿凭证，多半是 cookie 失效了，重新登录一次',
  token: '房间查到了，但没拿到弹幕凭证',
  connect: '凭证拿到了却连不上，等半分钟再试，可能是被限流了',
};

function renderBili(b) {
  if (!b) return;
  $('stpRoom').textContent = b.roomId ? '房间 ' + b.roomId : '未填';
  $('lvRoom').textContent = b.roomId ? '房间 ' + b.roomId : '未填，先去下面填房间号';
  $('stpCookie').textContent = b.hasCookie
    ? (b.uname ? '已登录 ' + b.uname.slice(0, 8) : '已存登录态')
    : '未保存';
  $('stpPerm').textContent = b.permAck ? '已确认' : '未确认';
  $('stpUid').textContent = b.applied ? '已导入 ' + b.applied + ' 人' : '未导入';

  const done = [!!b.roomId, !!b.hasCookie, !!b.permAck, b.applied > 0];
  document.querySelectorAll('#biliSteps .stp').forEach((el, i) => {
    el.classList.toggle('done', done[i]);
    el.classList.toggle('cur', !done[i] && (i === 0 || done[i - 1]));
  });
  $('biliStep').textContent = done.every(Boolean)
    ? '四步都齐了，可以开播了'
    : '还差 ' + done.filter((x) => !x).length + ' 步';

  $('biliCookieMeta').textContent = b.hasCookie
    ? (b.uname ? '当前登录 ' + b.uname + ' · ' : '已保存 ') + b.cookieLen + ' 字节'
      + (b.cookieDays ? ` · 存了 ${b.cookieDays} 天` + (b.cookieStale ? '，建议重登一次' : '') : '')
      + (b.hostUid ? ' · 主播 uid ' + b.hostUid : '')
    : (b.guest && b.guest.guestReady ? '只存在这台机器上，游客身份已就绪' : '只存在这台机器上，不进版本快照');

  const ack = $('biliPermAck');
  if (document.activeElement !== ack) ack.checked = !!b.permAck;

  // 已存的房间号回填进输入框；用户正在敲的内容别动
  if (b.roomId && document.activeElement !== $('biliRoom') && $('biliRoom').value !== b.roomId) {
    $('biliRoom').value = b.roomId;
  }
  if (b.applied) $('biliUidMeta').textContent = '名单里已有 ' + b.applied + ' 位报名的';

  if (guideStep < 0) setGuideStep(Math.min(b.step || 0, 3));

  if (b.lastTest) {
    renderBiliResult(Object.assign({ ok: b.lastTest.ok, message: b.lastTest.message }, b.lastTest.detail || {}), b.lastTest.at);
  }
}

function renderBiliResult(r, at) {
  if (!r) return;
  const box = $('biliResult');
  box.classList.remove('hide', 'ok', 'bad');
  box.classList.add(r.ok ? 'ok' : 'bad');
  const sub = [];
  if (r.room && r.room.real) {
    sub.push('房间 ' + r.room.input + ' → ' + r.room.real + (r.room.live ? '（在播）' : '（未开播）'));
  }
  if (r.login) {
    sub.push(r.login.isLogin ? '登录态 ' + (r.login.uname || '已登录')
      : (r.login.hasCookie ? '带了 cookie 但没被认出来' : '游客身份'));
  }
  if (r.stats && r.stats.authed) sub.push(r.stats.sec + ' 秒 ' + r.stats.msgs + ' 条 · ' + r.stats.uniques + ' 人');
  if (!r.ok && STEP_TIP[r.step]) sub.push(STEP_TIP[r.step]);
  if (at) sub.push(new Date(at).toLocaleString('zh-CN'));
  let html = `<b>${r.ok ? '通了' : '没通'} · ${esc(r.message || '')}</b>`;
  if (sub.length) html += `<div class="sub">${sub.map(esc).join(' · ')}</div>`;
  if (r.stats && r.stats.sample && r.stats.sample.length) {
    html += `<div class="sub">${r.stats.sample.map((x) => x.name + '：' + x.text).map(esc).join(' ／ ')}</div>`;
  }
  box.innerHTML = html;
}

/* ---------- B 站弹幕常驻接收 ---------- */
const BR_LABEL = { idle: '没开', connecting: '正在连…', live: '正在接收', retry: '断了，重连中' };

function agoText(at) {
  if (!at) return '';
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return s + ' 秒前';
  if (s < 3600) return Math.round(s / 60) + ' 分钟前';
  return Math.round(s / 3600) + ' 小时前';
}

function renderBridge(b) {
  const br = (b && b.bridge) || null;
  const st = br ? br.state : 'idle';
  $('brMeta').textContent = BR_LABEL[st] || st;

  const running = st === 'live' || st === 'connecting';
  const btn = $('brStart');
  btn.disabled = running;
  btn.textContent = st === 'live' ? '正在接收' : (st === 'connecting' ? '连接中…' : '开始接收');
  $('brStop').disabled = !running && st !== 'retry';

  $('brCount').textContent = (br && br.recv)
    ? (st === 'live'
      ? `收到 ${br.recv} 条 · 上墙 ${br.pass} · 挡下 ${br.blocked}`
      : `上次收到 ${br.recv} 条 · 上墙 ${br.pass}`)
    : (st === 'live' ? '还一条没收着' : '');

  const bits = [];
  if (br && br.roomReal) bits.push('房间 ' + br.roomReal + (br.live ? '（在播）' : '（未开播）'));
  if (br && br.lastAt) bits.push(`${agoText(br.lastAt)} · ${br.lastName}：${br.lastText}`);
  if (br && br.connects > 1) bits.push('这次连上后重连过 ' + (br.connects - 1) + ' 次');
  const lastEl = $('brLast');
  if (bits.length) lastEl.textContent = bits.join('   ·   ');
  else if (!lastEl.dataset.base) {
    lastEl.dataset.base = '1';
    lastEl.textContent = '开起来以后，直播间收到的弹幕会先过名单和敏感词，再飘上大屏。断了会自己接回来。';
  }

  const errBox = $('brErr');
  const err = br && br.err;
  if (err && (st === 'retry' || st === 'idle' || st === 'connecting')) {
    errBox.classList.remove('hide');
    errBox.classList.add('bad');
    errBox.innerHTML = '<b>' + esc(err) + '</b>';
  } else {
    errBox.classList.add('hide');
  }
}

$('brStart').addEventListener('click', async () => {
  const r = await send('bili', { action: 'start' });
  if (r && r.ok) toast(r.note || '开始接收，直播间一有人说话就飘上大屏', !!r.note);
});
$('brStop').addEventListener('click', async () => {
  const r = await send('bili', { action: 'stop' });
  if (r && r.ok) toast('停了，大屏不再接直播间的弹幕');
});

$('biliRoomSave').addEventListener('click', async () => {
  const v = $('biliRoom').value.trim();
  if (!v) return toast('先填直播间号', true);
  const r = await send('bili', { action: 'set', roomId: v });
  if (r && r.ok) { toast('房间号已存下'); setGuideStep(Math.min((r.bili && r.bili.step) || 1, 3)); }
});
$('biliRoom').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('biliRoomSave').click(); });

$('biliCookieSave').addEventListener('click', async () => {
  const v = $('biliCookie').value.trim();
  if (!v) return toast('先把 cookie 粘进来', true);
  const r = await send('bili', { action: 'set', cookie: v });
  if (r && r.ok) {
    $('biliCookie').value = '';
    toast('cookie 已存，主播 uid 顺手加进名单了');
    // 没有房间号的话 step 还停在第 1 步，别硬跳
    const st = (r.bili && r.bili.step) || 2;
    setGuideStep(Math.min(st, 3));
    if (st < 2) toast('房间号还没填，回去把第一步补上', true);
  }
});
$('biliCookieClear').addEventListener('click', async () => {
  if (!confirm('清掉已保存的 cookie？之后就是游客身份连了，人一多容易被踢。')) return;
  const r = await send('bili', { action: 'clear_cookie' });
  if (r && r.ok) toast('已清掉');
});

/* ---------- 扫码登录 ----------
 * 为什么有这条路：SESSDATA 是 HttpOnly，从页面里读不到，让主持人开 F12 翻 Cookie 太难为人。
 * 走官方扫码流程：要二维码 → 手机 App 扫 → 手机上点确认 → 后端直接拿到 cookie 存进 store。
 * 前端只管画码和轮询，拿到 ok 就收工，状态推送会把界面刷好。
 */
let qrKey = '';
let qrTimer = null;
let qrTries = 0;

function qrStop() {
  if (qrTimer) { clearTimeout(qrTimer); qrTimer = null; }
  qrKey = '';
}

function qrSay(txt, cls) {
  const el = $('biliQrState');
  if (!el) return;
  el.textContent = txt;
  el.classList.remove('ok', 'bad');
  if (cls) el.classList.add(cls);
}

/**
 * 画二维码。
 * vendor/qrcode.js 是 Kazuhiko Arase 那套核心库（只算格子，不画 DOM），
 * 全局暴露的是 qrcode(版本号, 纠错级别) 这个工厂，不是「new QRCode(el, opts)」那种封装。
 * 版本号给 0 让它自己挑；格子自己拼成一条 SVG path，跟着容器缩放，扫码时边缘最清楚。
 */
function qrDraw(text) {
  const box = $('biliQrImg');
  box.innerHTML = '';
  if (typeof qrcode !== 'function') {
    box.innerHTML = '<div class="wait">二维码组件没加载出来<br />按 Ctrl+F5 刷一下页面</div>';
    return false;
  }
  try {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    const quiet = 2;     // 留白太少扫不出来
    let d = '';
    for (let r = 0; r < n; r += 1) {
      for (let c = 0; c < n; c += 1) {
        if (qr.isDark(r, c)) d += 'M' + (c + quiet) + ' ' + (r + quiet) + 'h1v1h-1z';
      }
    }
    const side = n + quiet * 2;
    box.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + side + ' ' + side + '" '
      + 'width="100%" height="100%" shape-rendering="crispEdges">'
      + '<rect width="100%" height="100%" fill="#ffffff" />'
      + '<path d="' + d + '" fill="#000000" /></svg>';
    return true;
  } catch (e) {
    box.innerHTML = '<div class="wait">二维码画不出来：' + (e.message || '文字太长') + '</div>';
    return false;
  }
}

function qrHide() {
  qrStop();
  $('biliQrBox').classList.add('hide');
  $('biliQrImg').innerHTML = '';
}

async function qrStart() {
  qrStop();
  $('biliQrBox').classList.remove('hide');
  $('biliQrImg').innerHTML = '<div class="wait">正在要二维码…</div>';
  qrSay('正在要二维码…');
  qrTries = 0;
  let j = null;
  try {
    const r = await fetch('/api/bili/qr/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    j = await r.json();
  } catch (e) {
    qrSay('要二维码的时候网络断了：' + e.message, 'bad');
    $('biliQrImg').innerHTML = '';
    return;
  }
  if (!j || !j.ok || !j.url) {
    qrSay((j && (j.error || j.message)) || '要不到二维码，看看这台机器能不能上 B 站', 'bad');
    $('biliQrImg').innerHTML = '';
    return;
  }
  if (!qrDraw(j.url)) { qrSay('二维码画不出来，刷新页面再试', 'bad'); return; }
  qrKey = j.key;
  qrSay('等手机扫码');
  qrTimer = setTimeout(qrPoll, 1200);
}

async function qrPoll() {
  qrTimer = null;
  if (!qrKey) return;
  qrTries += 1;
  // 后端二维码本身三分钟过期，这里多等一会儿只是为了不漏掉最后一次轮询
  if (qrTries > 100) { qrSay('等了三分多钟没扫，二维码过期了，点「换一张」', 'bad'); qrStop(); return; }
  let j = null;
  try {
    const r = await fetch('/api/bili/qr/poll', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: qrKey, token: TOKEN }),
    });
    j = await r.json();
  } catch (e) {
    // 网络抖一下不该把整个流程废掉，下一轮接着问
    qrTimer = setTimeout(qrPoll, 2500);
    return;
  }
  if (j && j.status === 'ok') {
    qrStop();
    qrSay('登录成功' + (j.uname ? '，当前账号 ' + j.uname : ''), 'ok');
    $('biliQrImg').innerHTML = '<div class="wait">已登录<br />手机上可以关掉了</div>';
    toast('B 站登录成功' + (j.uname ? '：' + j.uname : ''));
    setTimeout(() => { if (!qrKey) qrHide(); }, 2200);
    return;
  }
  if (j && j.status === 'scan') {
    qrSay('扫到了，在手机上点一下「确认登录」');
  } else if (j && j.status === 'expired') {
    qrStop();
    qrSay('二维码过期了，点「换一张」重新要一个', 'bad');
    return;
  } else if (j && j.status === 'error') {
    qrStop();
    qrSay(j.message || '查询扫码结果失败，重新来一次', 'bad');
    return;
  }
  qrTimer = setTimeout(qrPoll, 2000);
}

$('biliQr').addEventListener('click', qrStart);
$('biliQrRefresh').addEventListener('click', qrStart);
$('biliQrHide').addEventListener('click', qrHide);
$('biliQrManual').addEventListener('click', () => {
  const box = $('biliCookiePaste');
  box.classList.toggle('hide');
  $('biliQrManual').textContent = box.classList.contains('hide') ? '还是手动粘 cookie' : '收起手动粘贴';
});
// 页面关掉或刷新时别留着轮询
window.addEventListener('beforeunload', qrStop);

$('biliPermAck').addEventListener('change', async (e) => {
  const r = await send('bili', { action: 'ack', on: e.target.checked });
  if (r && r.ok) {
    toast(e.target.checked ? '记下了' : '标记成没做');
    if (e.target.checked) setGuideStep(3);
  }
});

bindCsvPick('biliUidFile', 'biliUidInput', 'biliUids', $('biliUidMeta'), '点「导入名单」生效');

$('biliUidImport').addEventListener('click', async () => {
  const text = $('biliUids').value;
  if (!text.trim()) return toast('先把要导入的行粘进来', true);
  const r = await send('bili', { action: 'import_uids', text });
  if (r && r.ok) {
    $('biliUids').value = '';
    importHint(r, $('biliUidMeta'));
    // 导入完顺手把名单展开，让人看一眼对不对
    if (!wlOpen) { wlOpen = true; $('wlToggle').textContent = '收起名单'; }
    loadWhitelist().then(() => renderWhitelist());
  } else if (r && r.error) {
    toast(r.error, true);
  }
});

$('biliTest').addEventListener('click', async () => {
  const room = $('biliRoom').value.trim() || (state && state.bili && state.bili.roomId) || '';
  if (!room) { setGuideStep(0); return toast('先填直播间号', true); }
  const btn = $('biliTest');
  btn.disabled = true;
  $('biliTestMeta').textContent = '正在连，最多十几秒…';
  const ctrl = new AbortController();
  const kill = setTimeout(() => ctrl.abort(), 40000);
  try {
    const r = await fetch('/api/bili/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: room, sec: 6, token: TOKEN }),
      signal: ctrl.signal,
    });
    const j = await r.json();
    renderBiliResult(j);
    // 详情跟着存一份，免得下一次状态推送把刚测出来的东西冲掉
    send('bili', {
      action: 'tested',
      ok: j.ok,
      message: j.message || '',
      detail: {
        room: j.room || null,
        login: j.login || null,
        step: j.step || '',
        stats: j.stats ? {
          sec: j.stats.sec, msgs: j.stats.msgs, uniques: j.stats.uniques,
          authed: j.stats.authed, sample: (j.stats.sample || []).slice(0, 3),
        } : null,
      },
    });
  } catch (e) {
    toast(e && e.name === 'AbortError' ? '等太久了，先当成没连通' : '自检请求失败：' + (e && e.message), true);
  } finally {
    clearTimeout(kill);
    btn.disabled = false;
    $('biliTestMeta').textContent = '会真连几秒，看能不能收到弹幕';
  }
});

/* ---------- 公证抽奖（2026-12-10） ---------- */

function renderFairPanel(s) {
  const F = (s && s.draw && s.draw.fair) || {};
  const on = !!F.on;
  if (document.activeElement !== $('fairOn')) $('fairOn').checked = on;
  const phaseName = {
    idle: '未开始', rules: '规则公示中', roster: '名单公示中',
    param: '正在取数', result: '已开奖',
  }[F.phase] || (F.phase || '—');
  $('fairMeta').textContent = on ? ('第 ' + (F.round || 0) + ' 轮 · ' + phaseName) : '未开启';
  const bits = [];
  if (on) {
    bits.push('名单 ' + (F.rosterTotal || 0) + ' 人');
    bits.push('指纹 ' + ((F.rosterHash || '').slice(0, 12) || '—'));
    if (F.param) bits.push('参数 ' + (F.param.sourceBrief || '') + ' ' + (F.param.d || ''));
    if (F.lastError) bits.push('⚠ ' + F.lastError);
  }
  $('fairState').textContent = bits.join(' · ');
  if (F.hint && document.activeElement !== $('fairHint')) $('fairHint').textContent = on ? F.hint : $('fairHint').dataset.def || $('fairHint').textContent;
}

$('fairHint').dataset.def = $('fairHint').textContent;

$('fairOn').addEventListener('change', async (e) => {
  const r = await send('fair', { action: 'mode', on: e.target.checked });
  if (r && r.ok) {
    toast(e.target.checked ? '公证模式已开启，先公示规则再公示名单' : '公证模式已关闭，回到普通抽奖');
  }
});
$('fairRules').addEventListener('click', () => send('fair', { action: 'phase', phase: 'rules' })
  .then((r) => { if (r && r.ok) toast('大屏已切到规则公示'); }));
$('fairRoster').addEventListener('click', () => send('fair', { action: 'phase', phase: 'roster' })
  .then((r) => {
    if (!r || !r.ok) return;
    toast('大屏已切到名单公示，' + r.rosterTotal + ' 人，指纹 ' + String(r.rosterHash || '').slice(0, 10));
  }));
// 「展示本轮结果」只把已经抽出来的那一轮放回大屏，绝不再抽一次。
// 开奖只有页顶那个「开始抽奖」按钮能点——之前公证那格也有个「公证开奖」，
// 点一下就真抽了，跟「看看刚才抽了谁」完全两回事
$('fairShowResult').addEventListener('click', async () => {
  const r = await send('fair', { action: 'phase', phase: 'result' });
  if (!r || !r.ok) return toast('还没有开奖结果，先按上面的「开始抽奖」', true);
  const F = (state && state.draw && state.draw.fair) || {};
  const names = (F.picked || []).map((x) => x.name).join('、');
  toast(names ? '大屏已放回第 ' + (F.round || 0) + ' 轮结果：' + names : '大屏已切到结果屏');
});

async function fetchFairRecord() {
  const F = (state && state.draw && state.draw.fair) || {};
  let q = '/api/draw/fair/record?t=' + encodeURIComponent(TOKEN);
  if (F.record && F.record.runId && F.record.round) {
    q += '&runId=' + encodeURIComponent(F.record.runId) + '&round=' + F.record.round;
  }
  const r = await fetch(q);
  const j = await r.json().catch(() => ({ ok: false }));
  return j.ok ? j.rec : null;
}

/* 一张图装下三份数据：规则、名单、参数与结果。
   事后把这张图发出去，任何人按图上的步骤自己算一遍，能算出一模一样的中奖名单 */
function exportFairImage() {
  fetchFairRecord().then((rec) => {
    if (!rec) return toast('还没有公证记录，先开一轮', true);
    const W = 1080;
    const PAD = 56;
    const CW = W - PAD * 2;
    const DPR = 2;
    // 先画在一张够高的临时画布上，画完再按实际高度裁出来 —— 名单长短不定，
    // 算两遍高度容易算歪，裁一次最省事
    const tmp = document.createElement('canvas');
    tmp.width = W * DPR;
    tmp.height = 6000 * DPR;
    const ctx = tmp.getContext('2d');
    ctx.scale(DPR, DPR);
    const bg = ctx.createLinearGradient(0, 0, 0, 6000);
    bg.addColorStop(0, '#171021');
    bg.addColorStop(1, '#251633');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, 6000);
    const rg = ctx.createRadialGradient(W * 0.12, -80, 0, W * 0.12, -80, W * 0.9);
    rg.addColorStop(0, 'rgba(240,150,190,0.16)');
    rg.addColorStop(1, 'rgba(240,150,190,0)');
    ctx.fillStyle = rg;
    ctx.fillRect(0, 0, W, 1600);

    const F_TITLE = '700 40px "Microsoft YaHei", "PingFang SC", sans-serif';
    const F_SEC = '700 25px "Microsoft YaHei", "PingFang SC", sans-serif';
    const F_BODY = '19px "Microsoft YaHei", "PingFang SC", sans-serif';
    const F_SMALL = '16px "Microsoft YaHei", "PingFang SC", sans-serif';
    const F_MONO = '15px Consolas, "Cascadia Mono", monospace';
    const C_TXT = '#f2ecf4';
    const C_DIM = '#a99cb2';
    const C_PINK = '#f0a6c4';
    const C_GOLD = '#f2d8a8';

    function wrap(text, maxW, font) {
      ctx.font = font;
      const out = [];
      let cur = '';
      const chars = String(text == null ? '' : text).split('');
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        if (ch === '\n') { out.push(cur); cur = ''; continue; }
        if (cur && ctx.measureText(cur + ch).width > maxW) { out.push(cur); cur = ch; } else cur += ch;
      }
      if (cur) out.push(cur);
      return out;
    }

    let y = 66;
    ctext(ctx, '公证抽奖 · 存档', PAD, y, F_TITLE, C_TXT);
    y += 34;
    ctext(ctx, '第 ' + rec.round + ' 轮 · 规则版本 ' + rec.ruleVersion + ' · 生成于 '
      + new Date().toLocaleString('zh-CN'), PAD, y, F_SMALL, C_DIM);
    y += 34;

    function section(no, title) {
      y += 18;
      ctx.fillStyle = 'rgba(240,166,196,0.10)';
      ctx.fillRect(PAD, y - 22, CW, 40);
      ctext(ctx, '①②③④'.charAt(no - 1) + '  ' + title, PAD + 14, y + 6, F_SEC, C_PINK);
      y += 42;
    }
    function body(text, color, font) {
      const lines = wrap(text, CW, font || F_BODY);
      lines.forEach((ln) => {
        ctext(ctx, ln, PAD + 14, y, font || F_BODY, color || C_TXT);
        y += font && font.indexOf('15px') > 0 ? 22 : 30;
      });
    }

    // ① 规则
    section(1, '随机规则（本场采用的算法）');
    if (rec.beacon) {
      body('1. 抽奖开始前先锁定名单，按「序号|昵称|座号」逐行拼成文本，取 SHA-256 当名单指纹，公示后不再增删。');
      body('2. 随机参数取自 drand 公共随机信标 —— 由全球多家独立机构共同维护，每 30 秒产生一轮随机数，全年 24 小时不停。');
      body('3. 只取按下开始之前就已经产出并签名完毕的那一轮，正在生成的轮次绝不使用。');
      body('4. 两个独立节点同时查询，轮次号与随机值必须完全一致才采信，一家造假另一家当场戳穿。');
      body('5. 种子 = SHA-256(规则版本 | 数据源 | 轮次产出时刻 | 信标轮次 | 随机值 | 名单指纹 | 抽奖轮次)。');
      body('6. 用种子做拒绝采样的 Fisher-Yates 洗牌（每轮取 32 位无符号整数，超出范围的丢弃重取），取前 N 位即中奖者。');
      body('7. 中奖者再按「序号|昵称」拼文本算 SHA-256，作为结果指纹。');
    } else {
      body('1. 抽奖开始前先锁定名单，按「序号|昵称|座号」逐行拼成文本，取 SHA-256 当名单指纹，公示后不再增删。');
      body('2. 随机参数取自开奖之前已经走完的那一分钟行情，正在走的这一分钟绝不使用 —— 那一分钟在按下开始前就已经定死。');
      body('3. 数据源：' + rec.source.name + '。字段：' + rec.source.fieldNames.join('、') + '。');
      body('4. 种子 = SHA-256(规则版本 | 数据源 | 各项行情 | 名单指纹 | 轮次)。');
      body('5. 用种子做拒绝采样的 Fisher-Yates 洗牌（每轮取 32 位无符号整数，超出范围的丢弃重取），取前 N 位即中奖者。');
      body('6. 中奖者再按「序号|昵称」拼文本算 SHA-256，作为结果指纹。');
    }

    // ② 名单
    section(2, '抽奖名单（' + rec.roster.total + ' 人）');
    const cols = 4;
    const colW = CW / cols;
    const rowH = 26;
    // 存档里只留了名单原文（「序号|昵称|座号」逐行），没单独存 rows 数组。
    // 以前这里直接读 rec.roster.rows —— undefined，for 循环一碰就抛 TypeError，
    // 整个导出静默失败，看起来就是按钮没反应。现在从原文把每一行拆回来
    const rows = Array.isArray(rec.roster.rows) && rec.roster.rows.length
      ? rec.roster.rows
      : String(rec.roster.text || '').split(/\r?\n/).filter(Boolean).map((line) => {
        const p = line.split('|');
        return { i: p[0] || '', name: p[1] || '', seat: p.slice(2).join('|') || '' };
      });
    for (let i = 0; i < rows.length; i += cols) {
      for (let c = 0; c < cols; c++) {
        const it = rows[i + c];
        if (!it) continue;
        const cell = it.i + '. ' + it.name + (it.seat ? '（' + it.seat + '）' : '');
        ctext(ctx, cell, PAD + 14 + c * colW, y, F_SMALL, C_TXT);
      }
      y += rowH;
    }
    y += 8;
    body('名单指纹 SHA-256：' + rec.roster.hash, C_GOLD, F_MONO);

    // ③ 参数
    section(3, '随机参数（公开可查）');
    if (rec.beacon) {
      const B = rec.beacon;
      body('数据源：' + rec.source.name);
      body('信标轮次 #' + B.round + '　产出时刻 ' + (B.producedAt || '') + '　周期 ' + B.period + ' 秒');
      body('随机值：' + B.randomness, C_GOLD, F_MONO);
      body('签名：' + B.signature, C_DIM, F_MONO);
      body('公钥：' + B.publicKey, C_DIM, F_MONO);
      body('抓取时刻：' + new Date(rec.param.fetchedAt).toLocaleString('zh-CN')
        + '，距该轮产出 ' + rec.param.lagS + ' 秒；'
        + (B.crossChecked > 1 ? '两个独立节点交叉核对一致' : '仅单节点返回'));
      body('查证地址：https://' + (rec.source.host || 'api.drand.sh') + '/public/' + B.round
        + '（链哈希 ' + String(B.chainHash || '').slice(0, 16) + '…）');
      body('接口原文长度 ' + rec.param.rawLen + ' 字节，原文 SHA-256：' + rec.param.rawSha256, C_GOLD, F_MONO);
    } else {
      body('数据源：' + rec.source.name);
      body('取值分钟：' + rec.param.d + '（' + (rec.source.note || '') + '）');
      body(rec.source.fieldNames.map((n, i) => n + ' ' + rec.param.fields[i]).join('　　'));
      body('抓取时刻：' + new Date(rec.param.fetchedAt).toLocaleString('zh-CN')
        + '，距该分钟收盘 ' + rec.param.lagS + ' 秒');
      body('接口原文长度 ' + rec.param.rawLen + ' 字节，原文 SHA-256：' + rec.param.rawSha256, C_GOLD, F_MONO);
    }
    body('种子 SHA-256：' + rec.seed.hash, C_GOLD, F_MONO);
    body('种子原文：' + rec.seed.text, C_DIM, F_MONO);

    // ④ 结果
    section(4, '抽奖结果');
    const names = rec.picked.map((w) => w.name + (w.seat ? '（' + w.seat + '）' : '')).join('　');
    ctx.font = '700 30px "Microsoft YaHei", sans-serif';
    const winLines = wrap(names, CW - 28, '700 30px "Microsoft YaHei", sans-serif');
    winLines.forEach((ln) => {
      ctext(ctx, ln, PAD + 14, y + 4, '700 30px "Microsoft YaHei", sans-serif', C_GOLD);
      y += 44;
    });
    y += 6;
    body('结果指纹 SHA-256：' + rec.resultHash, C_GOLD, F_MONO);

    // 复算步骤
    y += 20;
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.fillRect(PAD, y - 18, CW, 1);
    y += 16;
    ctext(ctx, '怎么自己验', PAD + 14, y, F_SEC, C_PINK);
    y += 34;
    body('一、把 ② 的名单按「序号|昵称|座号」逐行拼接，算 SHA-256，应得 ② 末尾那串。');
    body('二、把 ③ 的规则版本、数据源标识、各项数值、名单指纹、轮次用「|」连起来，算 SHA-256，应得 ③ 里的种子。');
    body('三、用种子做拒绝采样 + Fisher-Yates 洗牌，前 N 位应与 ④ 完全一致。');

    y += 26;
    ctext(ctx, 'NikkiStage · 公证抽奖 · ' + rec.ruleVersion, PAD + 14, y, F_SMALL, C_DIM);

    const H = Math.ceil(y + 42);
    const out = document.createElement('canvas');
    out.width = W * DPR;
    out.height = H * DPR;
    out.getContext('2d').drawImage(tmp, 0, 0, W * DPR, H * DPR, 0, 0, W * DPR, H * DPR);
    const fairPng = '公证抽奖-第' + rec.round + '轮-' + rec.runId + '.png';
    saveCanvas(out, fairPng);
    toast('已导出公证图：' + fairPng + '（在浏览器默认下载文件夹）');
  }).catch((e) => {
    // 以前这里没有 catch，导出中途出错就是一个没人看见的 rejected promise，界面毫无反应
    toast('导出公证图失败：' + ((e && e.message) || e), true);
  });
}

$('fairImg').addEventListener('click', exportFairImage);

init();
