'use strict';
/* 暖暖生贺大屏 · 渲染端
   只做三件事：等比缩放舞台、按状态渲染、把弹幕画出来 */

const stage = document.getElementById('stage');
const frameBox = document.getElementById('frameBox');
const dmLayer = document.getElementById('dmLayer');
const imgEl = document.getElementById('imgEl');
const imgCap = document.getElementById('imgCap');
const imgBadge = document.getElementById('imgBadge');
const mvEl = document.getElementById('mvEl');
const mvBar = document.getElementById('mvBar');
const pptEl = document.getElementById('pptEl');
const pptBadge = document.getElementById('pptBadge');
const bgm = document.getElementById('bgm');
const muTitle = document.getElementById('muTitle');
const muBar = document.getElementById('muBar');
const muTime = document.getElementById('muTime');
const muDisc = document.querySelector('.mu-disc');
const muBars = document.querySelector('.mu-bars');
const dwCards = document.getElementById('dwCards');
const dwRound = document.getElementById('dwRound');
const dwSub = document.getElementById('dwSub');
const bdGrid = document.getElementById('bdGrid');
const bdSub = document.getElementById('bdSub');
const bdCount = document.getElementById('bdCount');
const vtQ = document.getElementById('vtQ');
const vtList = document.getElementById('vtList');
const vtTotal = document.getElementById('vtTotal');
const vtHow = document.getElementById('vtHow');
const lvVideo = document.getElementById('lvVideo');
const lvTip = document.getElementById('lvTip');
const vtKicker = document.getElementById('vtKicker');
const vtTimer = document.getElementById('vtTimer');
const qzKicker = document.getElementById('qzKicker');
const qzQText = document.getElementById('qzQText');
const qzState = document.getElementById('qzState');
const qzWinner = document.getElementById('qzWinner');
const qzWinSeat = document.getElementById('qzWinSeat');
const qzWinName = document.getElementById('qzWinName');
const qzAnswer = document.getElementById('qzAnswer');
const qzHow = document.getElementById('qzHow');
const mtKicker = document.getElementById('mtKicker');
const mtNoCard = document.getElementById('mtNoCard');
const mtNoCardNo = document.getElementById('mtNoCardNo');
const mtStage = document.getElementById('mtStage');
const mtImg = document.getElementById('mtImg');
const mtVid = document.getElementById('mtVid');
const mtBadge = document.getElementById('mtBadge');
const mtCap = document.getElementById('mtCap');
const mtWall = document.getElementById('mtWall');
const mtWallIn = document.getElementById('mtWallIn');
const mtBlinds = document.getElementById('mtBlinds');
const mtAward = document.getElementById('mtAward');
const mtAwardKicker = document.getElementById('mtAwardKicker');
const mtAwardIn = document.getElementById('mtAwardIn');
const mtAwardSub = document.getElementById('mtAwardSub');
const mtVote = document.getElementById('mtVote');
const mtVoteT = document.getElementById('mtVoteT');
const mtVoteHow = document.getElementById('mtVoteHow');
const mtEmpty = document.getElementById('mtEmpty');
const pinBox = document.getElementById('pinBox');
const connTip = document.getElementById('connTip');
const sbClock = document.getElementById('sbClock');
const sbKicker = document.getElementById('sbKicker');
const sbTitle = document.getElementById('sbTitle');
const sbSub = document.getElementById('sbSub');
const unlock = document.getElementById('unlock');
const skinLayer = document.getElementById('skinLayer');
const skinEl = document.getElementById('skinEl');
const scenes = Array.from(document.querySelectorAll('.scene'));

const DUCK_RATIO = 0.15;      // MV 播放时背景音乐压到一成半

/** media 下的相对路径可能带中文和斜杠，逐段编码，别整条 encodeURIComponent */
function mediaUrl(rel) {
  return '/media/' + String(rel).split('/').map(encodeURIComponent).join('/');
}
const dmColors = ['#ffffff', '#ffe6f1', '#f5a9c4', '#f2d8a8', '#cdb4f0'];
// 屏上最多同时飞多少条，多了就淘汰最老的，免得分层堆爆。
// 现场可以用 ?max=60 调小一点，画面更清爽，机器也更省。
const DM_MAX = Math.max(20, Math.min(600, Number(new URLSearchParams(location.search).get('max')) || 240));

// 渲染出错就在大屏上留一行红字，免得现场对着黑屏猜
window.addEventListener('error', (e) => {
  connTip.textContent = '脚本出错：' + (e.message || '未知错误');
  connTip.classList.add('on');
});

let state = null;
let unlocked = false;
let lastScene = null;
let lastImage = null;
let lastMvFile = null;
let lastPpt = null;
let lastMusicFile = null;
let lastSeek = null;
let lastMuSeek = null;
/** 把音乐跳到 lastMuSeek 的位置。没拿到时长先等一下，拿到时长再跳 */
function muApplySeek() {
  if (lastMuSeek === null || lastMuSeek === undefined) return;
  if (!bgm.getAttribute('src')) return;
  if (!bgm.duration) { bgm.load(); return; }
  try {
    bgm.currentTime = Math.max(0, Math.min(lastMuSeek, Math.max(0, bgm.duration - 0.05)));
  } catch (e) { /* 还没加载好，等 loadedmetadata 再来 */ }
}
bgm.addEventListener('loadedmetadata', muApplySeek);
let volumeNow = 0;
let volumeTarget = 0;
let rollingTimer = null;
let rollSig = '';
let lastEmoteCount = -1;

/* ---------- 舞台缩放 ---------- */
const PREVIEW = new URLSearchParams(location.search).has('preview');
if (PREVIEW) {
  unlock.classList.add('hide');
  // 自测/预览模式静音，绕开浏览器自动播放限制
  mvEl.muted = true;
  bgm.muted = true;
}
// ?perf=1 开性能探针：每秒帧率 + 主线程卡顿 + 屏上存在多少条弹幕，回报给服务端
const PERF = new URLSearchParams(location.search).has('perf');
if (PERF) unlock.classList.add('hide');
// ?anim=js 走老办法：每条弹幕自己开一个 requestAnimationFrame 循环。
// 平时用不上，只留作对比 —— 条速一高就能看出它多吃主线程。
const LEGACY_ANIM = new URLSearchParams(location.search).get('anim') === 'js';

function fit() {
  const w = window.innerWidth || document.documentElement.clientWidth || 1920;
  const h = window.innerHeight || document.documentElement.clientHeight || 1080;
  const k = Math.max(0.01, Math.min(w / 1920, h / 1080));
  stage.style.transform = `translate(-50%, -50%) scale(${k})`;
}
window.addEventListener('resize', fit);
// 装进控制台的预览小窗时，iframe 的尺寸是后算出来的，光靠 resize 事件不一定触发
if (window.ResizeObserver) {
  new ResizeObserver(() => fit()).observe(document.documentElement);
}
window.addEventListener('load', () => { fit(); setTimeout(fit, 120); });
fit();
setTimeout(fit, 60);

/* ---------- 解锁音频 ---------- */
unlock.addEventListener('click', () => {
  unlocked = true;
  unlock.classList.add('hide');
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) { const ctx = new AC(); ctx.resume(); }
  } catch (e) {}
  if (state && state.music.playing) tryPlay(bgm);
  if (state && state.mv.playing) tryPlay(mvEl);
});
// 与用户交互后再点屏幕也可以补解锁
document.addEventListener('mousedown', () => {
  if (!unlocked) { unlocked = true; unlock.classList.add('hide'); }
}, { once: true });

function tryPlay(el) {
  const p = el.play();
  if (p && p.catch) p.catch(() => {});
}

/* ---------- SSE ---------- */
// 断线的时候屏幕得说人话：断了多久、画面还在不在、要不要人管。
// 现场最怕的是服务停了，屏上还是好看的画面，没人知道控制台已经按不动。
let downSince = 0;
let downTimer = null;

function fmtDur(sec) {
  if (sec < 60) return sec + ' 秒';
  return Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒';
}

function paintDown() {
  if (!downSince) {
    if (downTimer) { clearInterval(downTimer); downTimer = null; }
    return;
  }
  const sec = Math.floor((Date.now() - downSince) / 1000);
  connTip.textContent = '连接断了 ' + fmtDur(sec) + ' · 画面照常，正在自动重连';
  if (!downTimer) downTimer = setInterval(paintDown, 1000);
}

function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('state', (e) => safeApply(JSON.parse(e.data)));
  es.addEventListener('danmaku', (e) => spawn(JSON.parse(e.data)));
  es.addEventListener('clear', () => { dmLayer.innerHTML = ''; });
  es.addEventListener('draw_result', (e) => onDrawResult(JSON.parse(e.data)));
  es.addEventListener('playback', () => {});
  es.onopen = () => {
    const wasDown = downSince;
    downSince = 0;
    paintDown();  // 停表
    connTip.classList.remove('on', 'ok');
    // 重连后补一次快照，防止中间漏事件
    fetch('/api/state').then((r) => r.json()).then(safeApply).catch(() => {});
    if (wasDown) {
      const sec = Math.floor((Date.now() - wasDown) / 1000);
      setTimeout(() => {
        if (downSince) return;  // 这中间又断了就别报喜
        connTip.textContent = '已接回来' + (sec > 1 ? '（断了 ' + fmtDur(sec) + '）' : '');
        connTip.classList.add('on', 'ok');
        setTimeout(() => connTip.classList.remove('on', 'ok'), 3500);
      }, 500);
    }
  };
  es.onerror = () => {
    if (!downSince) downSince = Date.now();
    connTip.classList.remove('ok');
    connTip.classList.add('on');
    paintDown();
    // 浏览器自己会重连；但要是连接被彻底关掉（比如中间有代理不认这种长连接），它就不会再试了，得自己重来
    if (es.readyState === 2 && !connect._retry) {
      connect._retry = true;
      setTimeout(() => { connect._retry = false; connect(); }, 3000);
    }
  };
}
connect();
loadEmotes();

/* ---------- 场景 ---------- */
function setScene(name) {
  scenes.forEach((s) => s.classList.toggle('on', s.dataset.scene === name));
  // 投屏时样式要把边框收掉，靠 body 上这个标记去认
  document.body.dataset.scene = name;
  if (name === 'black') document.body.classList.add('blackout');
  else document.body.classList.remove('blackout');
  lastScene = name;
}

/* ---------- 待机屏文字 ----------
   小标题 / 大标题 / 寄语都能在控制台「外观 → 待机屏文字」里改；
   老存档没有这个字段时用默认文字（页面里的静态文字也是同一套默认值）。 */
const STANDBY_TEXT_DEFAULT = {
  kicker: '无限暖暖 · 生日会',
  title: '暖暖生贺大屏',
  sub: '愿你走过的每一段路，都开满花',
};
function renderStandbyText(t) {
  try {
    const v = (t && typeof t === 'object') ? t : {};
    const pick = (k) => (typeof v[k] === 'string' ? v[k] : STANDBY_TEXT_DEFAULT[k]);
    if (sbKicker) { const s = pick('kicker'); sbKicker.textContent = s; sbKicker.style.display = s ? '' : 'none'; }
    if (sbSub) { const s = pick('sub'); sbSub.textContent = s; sbSub.style.display = s ? '' : 'none'; }
    if (sbTitle) {
      const s = pick('title');
      sbTitle.textContent = s;
      sbTitle.style.display = s ? '' : 'none';
      // 1920 画布左右各留 140px；标题带 0.1em 字距，字号约等于 1.1em 宽。超过 11 个字自动收小，长句不顶出画面
      const n = Array.from(s).length;
      sbTitle.style.fontSize = (n > 11 ? Math.max(48, Math.floor(1640 / (n * 1.1))) : 128) + 'px';
    }
  } catch (err) {}
}

/* ---------- 直播流模块 ----------
   场景 live 播什么由直播流模块决定，三种源：
   · bili  —— B 站直播间。自己拉流自己播，不嵌 B 站页面：那个极简播放页会跳回完整
              直播间还带滑块验证，嵌进大屏就是一屏导航栏。拿 m3u8 用 hls.js 播，
              画面干净、延迟也低一截。
   · url   —— 自定义拉流地址。mp4/webm 直接喂 video，其余当 HLS 试。
   · device—— 摄像头/采集卡。走 getUserMedia 拿本机设备，授权后把设备清单报给
              服务端，控制台就能列出来挑。
   切走就把播放器拆了：直播流一直跑很占带宽和解码，主持人切走就是不想看了。 */
let lvKey = '';        // 正在播的源：bili:<房间号> / url:<地址> / dev:<设备id>
let lvHls = null;
let lvTimer = null;
let lvRetry = 0;
let lvCam = null;      // 摄像头/采集卡的 MediaStream，切走要停轨道，让设备的灯灭掉
let lvDevSeq = 0;      // 摄像头申请的流水号：授权要等几秒，期间源换了又换回来，只认最后一次
let lvDevTimer = null;

function lvSay(text) {
  lvTip.textContent = text;
  lvTip.classList.add('on');
}

/** 走到死路时说一句，顺手把那个「12 秒还没接上」的闹钟撤了，别让它待会儿把话说回去 */
function lvFail(text) {
  if (lvTimer) { clearTimeout(lvTimer); lvTimer = null; }
  lvSay(text);
}

function lvStop() {
  if (lvTimer) { clearTimeout(lvTimer); lvTimer = null; }
  if (lvDevTimer) { clearTimeout(lvDevTimer); lvDevTimer = null; }
  lvDevSeq += 1;      // 正在等授权的那次申请作废，回来后自己放手
  if (lvHls) { try { lvHls.destroy(); } catch (e) { /* 拆的时候报错不用管 */ } lvHls = null; }
  if (lvCam) { lvCam.getTracks().forEach((t) => t.stop()); lvCam = null; }
  lvVideo.srcObject = null;
  lvVideo.removeAttribute('src');
  try { lvVideo.load(); } catch (e) { /* 同上 */ }
  lvTip.classList.remove('on');
}

/** 配置不完整，没法播：把正在播的那路收掉再提示，别一边提示一边还放着上一个源 */
function lvDrop(text) {
  if (lvKey) { lvKey = ''; lvRetry = 0; lvStop(); }
  lvFail(text);
}

// 被自动播放策略拦下时会先静音出画面，提示「点一下屏开声音」——这里真的把声音开回来
document.addEventListener('click', () => {
  if (!lvKey) return;
  if (lvVideo.muted) { lvVideo.muted = false; lvTip.classList.remove('on'); }
});

async function lvStart(room, key) {
  lvSay('正在接上直播间…');
  if (lvTimer) clearTimeout(lvTimer);
  lvTimer = setTimeout(() => {
    if (lvVideo.readyState < 2) lvSay('还没接上。看看这台机器能不能打开 B 站');
  }, 12000);

  let info = null;
  try {
    const r = await fetch('/api/live/stream?room=' + encodeURIComponent(room) + (lvRetry ? '&force=1' : ''));
    info = await r.json();
  } catch (e) {
    if (lvKey === key) lvFail('取直播流失败，网络不通');
    return;
  }
  // 等待这段里源被切走了，别把旧画面顶上去
  if (lvKey !== key) return;
  if (!info || !info.ok) { lvFail('取不到直播流：' + ((info && info.error) || '不知道为啥')); return; }
  if (!info.live) { lvFail('这个直播间现在没开播'); return; }
  if (!info.url) { lvFail('B 站没给流地址'); return; }
  lvPlayHls(info.url, key);
}

function lvPlayHls(src, key) {
  const H = window.Hls;
  if (!H || !H.isSupported()) {
    lvFail('这台机器的浏览器播不了这种直播流');
    return;
  }
  if (lvHls) { try { lvHls.destroy(); } catch (e) {} }
  const hls = new H({ lowLatencyMode: true });
  lvHls = hls;
  hls.loadSource(src);
  hls.attachMedia(lvVideo);
  hls.on(H.Events.MANIFEST_PARSED, () => {
    lvVideo.play().catch(() => {
      // 被自动播放拦了就静音先顶上，画面比声音要紧
      lvVideo.muted = true;
      lvVideo.play().catch(() => {});
      lvSay('画面接上了，点一下屏开声音');
      setTimeout(() => lvTip.classList.remove('on'), 4000);
    });
  });
  hls.on(H.Events.FRAG_LOADED, () => {
    // 接上一次就把重试次数归零，不然后面再断就不给重接了
    if (lvKey === key) lvRetry = 0;
    if (lvTimer) { clearTimeout(lvTimer); lvTimer = null; }
    lvTip.classList.remove('on');
  });
  hls.on(H.Events.ERROR, (evt, data) => {
    if (!data || !data.fatal || lvKey !== key) return;
    // 流地址过期是最常见的一种，重接一次就好。B 站要重取地址，自定义的重连原地址
    if (lvRetry < 2) {
      lvRetry += 1;
      lvSay('流断了，重新接一次');
      if (key.indexOf('bili:') === 0) lvStart(key.slice(5), key);
      else lvPlayHls(src, key);
    } else {
      lvFail('直播断了：' + (data.details || '重连不上'));
    }
  });
}

/** mp4/webm 这类浏览器自己会播的，不用 hls.js */
function lvPlayDirect(src, key) {
  lvVideo.src = src;
  lvVideo.play().catch(() => {
    lvVideo.muted = true;
    lvVideo.play().catch(() => { if (lvKey === key) lvFail('这个地址播不起来，浏览器不认'); });
  });
  lvVideo.addEventListener('playing', () => {
    if (lvKey !== key) return;
    if (lvTimer) { clearTimeout(lvTimer); lvTimer = null; }
    lvTip.classList.remove('on');
  }, { once: true });
  lvVideo.addEventListener('error', () => {
    if (lvKey === key) lvFail('这个地址播不起来，浏览器不认');
  }, { once: true });
}

function lvPlayUrl(u, key) {
  lvSay('正在接上直播流…');
  if (lvTimer) clearTimeout(lvTimer);
  lvTimer = setTimeout(() => {
    if (lvVideo.readyState < 2) lvSay('还没接上。确认地址是不是直播流、网络通不通');
  }, 12000);
  if (/\.(mp4|webm)(\?|#|$)/i.test(u)) { lvPlayDirect(u, key); return; }
  // 没写后缀的也先当 HLS 试，大多数拉流地址都是它
  lvPlayHls(u, key);
}

async function lvPlayDevice(deviceId) {
  const md = navigator.mediaDevices;
  if (!md || !md.getUserMedia) { lvFail('这台机器的浏览器拿不到摄像头/采集卡'); return; }
  lvSay('正在打开摄像头/采集卡…');
  const seq = ++lvDevSeq;
  if (lvDevTimer) clearTimeout(lvDevTimer);
  lvDevTimer = setTimeout(() => {
    if (seq === lvDevSeq) lvSay('还没拿到画面。要是屏上有权限提示，点一下允许');
  }, 8000);
  const constraints = deviceId
    ? { video: { deviceId: { exact: deviceId } }, audio: false }
    : { video: true, audio: false };
  let stream = null;
  try {
    stream = await md.getUserMedia(constraints);
  } catch (e) {
    if (seq !== lvDevSeq) return;
    if (lvDevTimer) { clearTimeout(lvDevTimer); lvDevTimer = null; }
    lvFail('拿不到画面：' + (e && e.name === 'NotAllowedError'
      ? '浏览器拦了摄像头权限，在屏上点一次允许'
      : (e && e.name) || '设备忙或者不存在'));
    return;
  }
  // 授权那几秒里源被切走了、或者又发了一次新的申请，这一路立刻放手，别占着设备
  if (seq !== lvDevSeq || lvKey !== 'dev:' + (deviceId || '')) { stream.getTracks().forEach((t) => t.stop()); return; }
  if (lvDevTimer) { clearTimeout(lvDevTimer); lvDevTimer = null; }
  if (lvCam) lvCam.getTracks().forEach((t) => t.stop());   // 保险：上一路还没关的话先关
  lvCam = stream;
  lvRetry = 0;
  lvVideo.srcObject = stream;
  lvVideo.play().catch(() => {});
  lvTip.classList.remove('on');
  lvReportDevices();
}

/** 把本机的视频输入设备报给服务端，控制台的设备下拉框从这里来 */
async function lvReportDevices() {
  const md = navigator.mediaDevices;
  if (!md || !md.enumerateDevices) return;
  try {
    const list = (await md.enumerateDevices())
      .filter((d) => d.kind === 'videoinput')
      .map((d) => ({ id: d.deviceId, label: d.label || '未命名设备' }));
    await fetch('/api/streams/devices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ devices: list }),
    });
  } catch (e) { /* 报不上去也不影响播放，控制台少了几个名字而已 */ }
}

function renderLive(s) {
  const st = s.streams || { source: 'bili' };
  const source = st.source || 'bili';
  if (s.scene !== 'live') {
    if (lvKey) {
      lvKey = '';
      lvRetry = 0;
      lvStop();
    }
    return;
  }
  if (source === 'device') {
    const id = String(st.deviceId || '');
    const key = 'dev:' + id;
    if (key === lvKey) return;
    lvKey = key; lvRetry = 0;
    lvStop();
    lvPlayDevice(id);
    return;
  }
  if (source === 'url') {
    const u = String(st.url || '').trim();
    if (!u) { lvDrop('直播流选的是自定义链接，先在控制台填拉流地址'); return; }
    const key = 'url:' + u;
    if (key === lvKey) return;
    lvKey = key; lvRetry = 0;
    lvStop();
    lvPlayUrl(u, key);
    return;
  }
  const room = String((s.bili && s.bili.roomId) || '');
  if (!room) { lvDrop('直播流选的是 B 站直播间，还没填房间号'); return; }
  const key = 'bili:' + room;
  if (key === lvKey) return;
  lvKey = key; lvRetry = 0;
  lvStop();
  lvStart(room, key);
}

// 插拔摄像头/采集卡时刷新设备清单，控制台的列表能跟上
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', () => {
    if (lvKey.indexOf('dev:') === 0) lvReportDevices();
  });
}

/* ---------- 渲染 ---------- */
function safeApply(s) {
  try {
    apply(s);
  } catch (e) {
    connTip.textContent = '渲染出错：' + (e && e.message ? e.message : e);
    connTip.classList.add('on');
    console.error(e);
  }
}

/* ---------- 画面让位 ----------
   边框图四边不透明会压住画面，把场景容器整体缩一缩、挪一挪就露出来了。
   边框、弹幕、精选都在容器外面，不跟着动。 */
let lastView = '';

function applyView(v) {
  const sc = v && typeof v.scale === 'number' ? Math.max(0.5, Math.min(1, v.scale)) : 1;
  const x = v && typeof v.x === 'number' ? v.x : 0;
  const y = v && typeof v.y === 'number' ? v.y : 0;
  const sig = sc + ',' + x + ',' + y;
  if (sig === lastView) return;
  lastView = sig;
  if (sc === 1 && x === 0 && y === 0) {
    frameBox.style.transform = '';
    return;
  }
  frameBox.style.transform = `translate(${x}%, ${y}%) scale(${sc})`;
}

function apply(s) {
  if (!s) return;
  state = s;

  // 图层先算，后面弹幕和边框的透明度要乘它
  renderLayers(s.layers);

  // 画面让位：边框压边的时候只缩场景这一层，边框和弹幕留在原地
  applyView(s.skin && s.skin.view);

  // 待机屏三行文字
  renderStandbyText(s.standby);

  if (s.scene !== lastScene) setScene(s.scene);
  renderLive(s);

  // 表情表有变动就重拉一次（控制台点了「重载规则」）
  if (s.policy && s.policy.emotes !== lastEmoteCount) {
    lastEmoteCount = s.policy.emotes;
    if (lastEmoteCount !== undefined) loadEmotes();
  }

  // 图片
  const imgs = s.media.images || [];
  const cur = imgs[s.image.index];
  if (cur && cur !== lastImage) {
    lastImage = cur;
    const url = '/media/images/' + encodeURIComponent(cur);
    imgEl.classList.remove('on');
    setTimeout(() => {
      imgEl.src = url;
      imgEl.classList.add('on');
    }, 260);
    const base = cur.replace(/\.[^.]+$/, '');
    imgCap.textContent = base.replace(/^\d+[_\-.\s]*/, '');
    imgBadge.textContent = `${s.image.index + 1} / ${imgs.length}`;
  } else if (cur) {
    imgBadge.textContent = `${s.image.index + 1} / ${imgs.length}`;
  }

  // 视频
  const mvFile = s.mv.file;
  if (mvFile && mvFile !== lastMvFile) {
    lastMvFile = mvFile;
    mvEl.src = '/media/mv/' + encodeURIComponent(mvFile);
    mvEl.load();
    if (s.mv.playing) tryPlay(mvEl);
  }
  if (s.mv.seekTo !== null && s.mv.seekTo !== undefined && s.mv.seekTo !== lastSeek) {
    lastSeek = s.mv.seekTo;
    try { mvEl.currentTime = s.mv.seekTo; } catch (e) {}
  }
  if (s.mv.playing && mvEl.paused) tryPlay(mvEl);
  if (!s.mv.playing && !mvEl.paused) mvEl.pause();

  // PPT：后端导好的图，翻页就是换 src
  const P = s.ppt || {};
  const slide = (P.slides || [])[P.index] || '';
  if (P.status === 'converting') {
    // 换了一个还没导完的 PPT：先把上一份擦掉，免得屏上挂着旧的一页让人误会
    lastPpt = null;
    pptEl.classList.remove('on');
  }
  if (slide && slide !== lastPpt) {
    lastPpt = slide;
    pptEl.classList.remove('on');
    setTimeout(() => {
      pptEl.src = mediaUrl(slide);
      pptEl.classList.add('on');
    }, 160);
  }
  if (P.status === 'converting') pptBadge.textContent = '正在转图…';
  else if (P.status === 'error') pptBadge.textContent = '这个 PPT 打不开';
  else if (slide) pptBadge.textContent = `${P.index + 1} / ${P.total || 0}`;

  // 音乐
  const musicFile = s.music.file;
  if (musicFile && musicFile !== lastMusicFile) {
    lastMusicFile = musicFile;
    lastMuSeek = null;   // 换歌了，上一首的跳转位置作废
    bgm.src = '/media/music/' + encodeURIComponent(musicFile);
    bgm.load();
    muTitle.textContent = musicFile.replace(/\.[^.]+$/, '');
    if (s.music.playing) tryPlay(bgm);
  }
  if (s.music.playing && bgm.paused) tryPlay(bgm);
  // 控制台拖了音乐进度：记下目标位置，真正跳过去交给 muApplySeek（音频没加载完时设置会不生效，得等时长出来）
  if (s.music.seekTo !== null && s.music.seekTo !== undefined && s.music.seekTo !== lastMuSeek) {
    lastMuSeek = s.music.seekTo;
    muApplySeek();
  }
  if (!s.music.playing && !bgm.paused) bgm.pause();
  muDisc.classList.toggle('spinning', !!s.music.playing);
  muBars.style.opacity = s.music.playing ? '1' : '0.25';

  // 音量（含压低）
  const ducked = !!(s.mv.playing && s.scene === 'mv');
  volumeTarget = (s.music.volume || 0) * (ducked ? DUCK_RATIO : 1);

  // 抽奖
  if (s.draw.rolling) {
    startRolling(s);
  } else {
    if (rollingTimer) { clearInterval(rollingTimer); rollingTimer = null; }
    const list = (s.draw.lastResults && s.draw.lastResults.length) ? s.draw.lastResults : [];
    // 轮次号跟着「正在看的那一轮」走：主持人回看第 2 轮时，屏上就该写第 2 轮，
    // 不能写最新的第 5 轮（那样人会以为刚抽完 5 个人）
    const shownRound = (s.draw.viewRound || 0) || (s.draw.round || 0);
    const sig = JSON.stringify(list) + '#' + shownRound;
    if (sig !== rollSig) {
      rollSig = sig;
      if (list.length) {
        renderDrawCards(list, shownRound, false);
        const pz = (list.find((w) => w.prize) || {}).prize || '';
        dwSub.textContent = pz ? '恭喜！' + pz : '恭喜！';
      } else {
        renderDrawCards([{ name: '准备开始', seat: '' }], 0, false);
        dwSub.textContent = '等待主持人开始抽奖';
      }
    }
  }
  // 公证模式的规则屏 / 名单屏 / 取数屏，以及结果页右侧的参数卡
  if (window.renderFairScene) window.renderFairScene(s);

  // 投票
  renderVote(s.vote);

  // 竞猜
  renderQuiz(s.quiz);

  // 精选上墙
  renderPinned(s.danmaku ? s.danmaku.pinned : [], s.scene);

  // 搭配赛
  renderMatch(s.match);

  // 中奖名单
  renderBoard(s);

  // 边框皮肤（先算，图层透明度要乘它的）
  renderSkin(s.skin || {});

  // 弹幕透明度（含图层系数）
  applyLayerAlpha();
}

/* ---------- 图层 ----------
   控制台「图层」页调出来的叠放顺序、显隐、透明度。
   数组顺序 = 叠放顺序，z 每层差 10。提示条和解锁遮罩固定在 90/100，永远在最上面。 */
let layerCfg = {};

function layerEl(key) {
  if (key === 'bg') return document.querySelector('.bg-layer');
  if (key === 'danmaku') return dmLayer;
  if (key === 'skin') return skinLayer;
  return null;
}

function renderLayers(list) {
  if (!Array.isArray(list) || !list.length) return;
  const cfg = {};
  list.forEach((l, i) => {
    cfg[l.key] = { z: i * 10, on: l.on !== false, opacity: typeof l.opacity === 'number' ? l.opacity : 1 };
  });
  layerCfg = cfg;

  list.forEach((l, i) => {
    const c = cfg[l.key];
    if (l.key === 'scene') {
      // 场景的显隐另有状态机（.scene.on），只能用 CSS 变量插进去，不能直接写 visibility
      for (const el of scenes) el.style.zIndex = String(c.z);
      stage.style.setProperty('--scene-vis', c.on ? 'visible' : 'hidden');
      return;
    }
    const el = layerEl(l.key);
    if (!el) return;
    el.style.zIndex = String(c.z);
    el.style.visibility = c.on ? '' : 'hidden';
  });
  applyLayerAlpha();
}

/** 透明度：背景直接设；主画面走 CSS 变量（不然会盖掉淡入淡出）；弹幕和边框乘自己那份 */
function applyLayerAlpha() {
  const op = (k) => (layerCfg[k] ? layerCfg[k].opacity : 1);
  const bg = document.querySelector('.bg-layer');
  if (bg) bg.style.opacity = String(op('bg'));
  stage.style.setProperty('--scene-op', String(op('scene')));
  const paused = !!(state && state.danmaku && state.danmaku.paused);
  dmLayer.style.opacity = String(op('danmaku') * (paused ? 0.25 : 1));
  skinLayer.style.opacity = String(op('skin') * lastSkinOp);
}

let lastSkin = null;
let lastSkinOp = 1;
let lastSkinAnim = '';
function renderSkin(k) {
  const file = k.current || '';
  if (file !== lastSkin) {
    lastSkin = file;
    if (!file) {
      skinLayer.classList.remove('on');
      setTimeout(() => { if (!lastSkin) skinEl.removeAttribute('src'); }, 460);
    } else {
      skinEl.src = '/media/skins/' + encodeURIComponent(file);
      skinLayer.classList.add('on');
    }
  }
  // 皮肤自己的透明度和图层那份相乘
  lastSkinOp = typeof k.opacity === 'number' ? k.opacity : 1;
  const op = lastSkinOp * (layerCfg.skin ? layerCfg.skin.opacity : 1);
  if (skinLayer.style.opacity !== String(op)) skinLayer.style.opacity = String(op);
  applySkinAnim(k.anim || 'none');
}

/* 动效就三种：不动、呼吸、飘花瓣。
   都做成纯 CSS 动画，不占主线程 —— 弹幕那边已经够忙了。 */
function applySkinAnim(anim) {
  if (anim === lastSkinAnim) return;
  lastSkinAnim = anim;
  skinLayer.classList.remove('anim-breath', 'anim-petals');
  const old = skinLayer.querySelectorAll('.petal');
  for (const p of old) p.remove();
  if (anim === 'breath') {
    skinLayer.classList.add('anim-breath');
  } else if (anim === 'petals') {
    skinLayer.classList.add('anim-petals');
    spawnPetals();
  }
}

function spawnPetals() {
  const n = 18;
  for (let i = 0; i < n; i++) {
    const p = document.createElement('i');
    p.className = 'petal';
    // 随机散开：位置、大小、下落时间、延迟都不一样，才不会看着像一排
    p.style.left = (Math.random() * 100).toFixed(2) + '%';
    p.style.setProperty('--sz', (10 + Math.random() * 12).toFixed(1) + 'px');
    p.style.setProperty('--dur', (11 + Math.random() * 10).toFixed(1) + 's');
    p.style.setProperty('--delay', (-Math.random() * 14).toFixed(1) + 's');
    p.style.setProperty('--drift', (-70 + Math.random() * 140).toFixed(0) + 'px');
    p.style.opacity = (0.22 + Math.random() * 0.3).toFixed(2);
    skinLayer.appendChild(p);
  }
}

/* ---------- 搭配赛 ----------
   一段比赛走完是这样：依次展示（换作品中间先亮编号）→ 瀑布墙 → 投票 → 得分墙 → 颁奖画面。
   展示的翻页由服务端推（图片按秒数、视频按播完上报），大屏只管把当前这一个画出来。

   时序是这套东西最容易翻车的地方：以前编号卡和画面各走各的过渡，
   图有时比编号先出来，台下会以为这个号就是那张图。现在合成一条直线：
     ① 先把舞台收干净（不留过渡，上一件一帧都不许露）
     ② 编号卡立刻亮
     ③ 等这一件的素材真能画了（图 decode、视频 canplay，最多等 1.2 秒）
     ④ 编号卡停 0.95 秒再淡出，淡完才点亮舞台
   每一步都带一个代数号，下一件来了就把前一件的回调全部作废。 */
let mtSig = '';        // 现在屏上是哪个作品，没变就不重画
let mtNoTimer = null;  // 编号卡这一串定时器
let mtWallSig = '';
let mtGen = 0;         // 展示代数：换一件就 +1，旧回调看到对不上就自己退出

const MT_CARD_MS = 950;   // 编号卡停多久
const MT_FADE_MS = 200;   // 编号卡淡出、舞台点亮的交界
const MT_READY_MS = 1200; // 等素材就绪的上限，超了先上画面，别让大屏空着

/** 作品文件 → 可访问的地址。cover 可能是 _cover/xxx.jpg，路径要分段编码 */
function mtUrl(rel) {
  const folder = state && state.match ? state.match.folder : '';
  if (!folder || !rel) return '';
  const tail = String(rel).split('/').map((x) => encodeURIComponent(x)).join('/');
  return '/media/match/' + encodeURIComponent(folder) + '/' + tail;
}

function mtPad(n) { return String(n || 0).padStart(3, '0'); }

/** 一张瀑布墙卡片：编号 + 封面，得分墙上多一票数 */
function mtCard(w, mode, rank) {
  const card = document.createElement('div');
  card.className = 'mt-card' + (mode === 'score' ? ' score' : '')
    + (w.next && mode === 'score' ? ' up' : '')
    + (!w.next && mode === 'score' ? ' out' : '');
  const no = document.createElement('div');
  no.className = 'mt-card-no';
  no.textContent = mtPad(w.no);
  const pic = document.createElement('div');
  pic.className = 'mt-card-pic';
  const cover = mtUrl(w.cover || w.file);
  if (cover) pic.style.backgroundImage = 'url("' + cover + '")';
  else pic.classList.add('blank');
  const name = document.createElement('div');
  name.className = 'mt-card-name';
  name.textContent = w.name || '';
  card.appendChild(no);
  card.appendChild(pic);
  card.appendChild(name);
  if (mode === 'score') {
    const v = document.createElement('div');
    v.className = 'mt-card-vote';
    v.innerHTML = '<b>' + (w.votes || 0) + '</b> 票';
    card.appendChild(v);
    if (rank) {
      const r = document.createElement('div');
      r.className = 'mt-card-rank';
      r.textContent = '#' + rank;
      card.appendChild(r);
    }
  }
  return card;
}

/** 瀑布墙：内容不够一屏就复制一份，靠 CSS 循环上滚做出无缝效果 */
function renderMatchWall(M, skip) {
  const mode = M.phase === 'result' ? 'score' : 'wall';
  // 颁奖画面上屏时瀑布墙让位：一屏只讲一件事，冠军的脸别被一百张卡片糊住
  const showWall = !skip && (M.phase === 'wall' || M.phase === 'voting' || M.phase === 'result');
  if (!showWall) {
    mtWall.classList.remove('on');
    mtWallSig = '';
    return;
  }
  const list = mode === 'score'
    ? (M.result || [])
    : (M.works || []).filter((w) => w.alive);
  const sig = mode + '#' + list.map((w) => w.no + ':' + (w.votes || 0) + ':' + (w.next ? 1 : 0)).join(',');
  if (sig !== mtWallSig) {
    mtWallSig = sig;
    mtWallIn.innerHTML = '';
    if (!list.length) {
      mtWall.classList.remove('on');
      return;
    }
    // 分成几列竖排，每列自己循环上滚：一列的内容复制两遍，
    // 位移刚好等于一份的高度，接回开头看不出缝。列数按作品数收着来：
    // 只有三五个作品时摊成六列会稀稀拉拉，反过来只分两列又会把每张卡拉得极宽，
    // 照片被压成一条横带（真素材是 16:9，卡片 860px 宽时只剩一条缝）。
    // 所以下限按「卡片别超过 460px」来定，再按数量往上加，最多六列。
    const wantCols = Math.max(2, Math.min(list.length, Math.ceil(list.length / 4) + 2));
    const cols = Math.max(2, Math.min(6, wantCols));
    const buckets = [];
    for (let i = 0; i < cols; i++) buckets.push([]);
    // 名次按排序后的顺序给：得分墙滚起来也知道谁在前面
    list.forEach((w, i) => buckets[i % cols].push({ w, rank: i + 1 }));
    for (const b of buckets) {
      const col = document.createElement('div');
      col.className = 'mt-col';
      const loop = b.length >= 5;
      for (const it of b) col.appendChild(mtCard(it.w, mode, it.rank));
      if (loop) {
        for (const it of b) col.appendChild(mtCard(it.w, mode, it.rank));
        col.classList.add('scroll');
      }
      // 每张大约停 3.2 秒，列长不同就靠时长拉开，滚动速度看起来一致
      col.style.setProperty('--mt-scroll', Math.max(14, b.length * 3.2) + 's');
      mtWallIn.appendChild(col);
    }
  }
  mtWall.classList.add('on');
  mtWall.classList.toggle('score-mode', mode === 'score');
}

function renderMatchVote(M) {
  const V = M.vote || {};
  if (M.phase !== 'voting') {
    mtVote.classList.remove('on');
    return;
  }
  mtVote.classList.add('on');
  const left = Math.max(0, Math.ceil((V.remain || 0) / 1000));
  mtVoteT.textContent = V.closesAt ? '投票中 · ' + fmtDur(left) : '投票中';
  mtVoteHow.textContent = '发作品编号给喜欢的，每人 ' + (M.perVote || 1) + ' 票'
    + (M.allowRepeat ? '（同一个作品可以重复投）' : '')
    + ' · 已收 ' + (V.total || 0) + ' 票';
}

function renderMatchShow(M) {
  const on = M.phase === 'showing';
  if (!on) {
    if (mtSig) { mtGen += 1; mtSig = ''; }
    clearTimeout(mtNoTimer);
    mtNoCard.classList.remove('on');
    mtStage.classList.remove('on');
    if (!mtVid.paused) mtVid.pause();
    return;
  }
  const w = (M.works || []).find((x) => x.no === M.showNo);
  if (!w) return;
  const sig = M.showNo + '|' + M.anim + '|' + M.kind;
  if (sig === mtSig) return;
  mtSig = sig;
  const gen = ++mtGen;
  clearTimeout(mtNoTimer);

  // ① 舞台先收干净。这里不用过渡，上一件的画面必须一帧都不留在屏上
  mtStage.classList.remove('on');
  mtStage.dataset.anim = M.anim || 'fade';
  if (!mtVid.paused) mtVid.pause();
  mtBadge.textContent = mtPad(w.no);
  mtCap.textContent = w.name || '';

  // ② 编号卡立刻亮。同一张卡连着用，得先把 class 摘掉再挂回去，动画才会重播
  mtNoCardNo.textContent = mtPad(w.no);
  mtNoCard.classList.remove('on');
  void mtNoCard.offsetWidth;
  mtNoCard.classList.add('on');

  // ③ 素材装进去，等它能画了再揭牌
  mtLoadWork(w, M);
  mtWhenReady(M, () => {
    if (gen !== mtGen) return;
    mtNoTimer = setTimeout(() => {
      if (gen !== mtGen) return;
      // ④ 编号卡先淡出，淡完才点亮舞台。顺序反了就是「图先跳出来、编号后到」
      mtNoCard.classList.remove('on');
      mtNoTimer = setTimeout(() => {
        if (gen !== mtGen) return;
        mtStage.classList.add('on');
        mtPlayWork(w, M);
      }, MT_FADE_MS);
    }, MT_CARD_MS);
  });
}

/**
 * 等这一件的素材真的能画了再回调：图片等 load、视频等 canplay。
 * 素材坏了或者慢得离谱也不要卡住流程，最多等 MT_READY_MS 就放行。
 */
function mtWhenReady(M, cb) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    mtImg.removeEventListener('load', finish);
    mtImg.removeEventListener('error', finish);
    mtVid.removeEventListener('canplay', finish);
    mtVid.removeEventListener('error', finish);
    cb();
  };
  const timer = setTimeout(finish, MT_READY_MS);

  if (M.kind === 'video') {
    if (mtVid.readyState >= 2) { finish(); return; }
    mtVid.addEventListener('canplay', finish);
    mtVid.addEventListener('error', finish);
  } else {
    if (mtImg.complete && mtImg.naturalWidth) { finish(); return; }
    mtImg.addEventListener('load', finish);
    mtImg.addEventListener('error', finish);
  }
}

/** 只把这一件的图/视频装进舞台，不点亮、不放动画 */
function mtLoadWork(w, M) {
  const url = mtUrl(w.file);
  const isVideo = M.kind === 'video';
  if (isVideo) {
    mtImg.classList.remove('on');
    mtImg.removeAttribute('src');
    mtVid.classList.add('on');
    if (mtVid.getAttribute('src') !== url) mtVid.src = url;
    mtVid.currentTime = 0;
    // 播完跟服务端说一声，比按固定秒数掐准得多
    mtVid.onended = () => {
      fetch('/api/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ matchEnded: w.no }),
      }).catch(() => {});
    };
  } else {
    if (mtVid.onended) mtVid.onended = null;
    mtVid.pause();
    mtVid.classList.remove('on');
    mtVid.removeAttribute('src');
    // 同一张图重复上屏时先清掉再设，不然浏览器不认为「换图了」
    mtImg.classList.add('on');
    if (mtImg.getAttribute('src') !== url) mtImg.src = url;
  }
}

/** 舞台点亮那一刻：视频从第一帧开始播。入场动画挂在 .mt-stage.on 上，加 class 就自己播了 */
function mtPlayWork(w, M) {
  if (M.kind === 'video') {
    mtVid.currentTime = 0;
    tryPlay(mtVid);
  }
}

let mtAwardSig = '';

/**
 * 颁奖画面：冠军一个人一屏；出了前三甲就摆成领奖台（2 号左、1 号中、3 号右）。
 * 签名里带上 awardAt，主持人点「再放一次」能把入场动画从头再走一遍。
 */
function renderMatchAward(M) {
  const list = (M.podium || []).filter((p) => p && p.no);
  const on = M.phase === 'award' && list.length > 0;
  const sig = on
    ? list.map((p) => p.no + ':' + (p.name || '') + ':' + (p.votes || 0) + ':' + (p.rank || 0)).join(',')
      + '#' + (M.awardAt || 0)
    : '';
  if (sig !== mtAwardSig) {
    mtAwardSig = sig;
    if (on) {
      mtAwardKicker.textContent = list.length > 1 ? '前三甲' : '冠军';
      // 领奖台顺序：2 号在左、1 号居中、3 号在右。只有一两个人时按名次正着排
      let seq = list;
      if (list.length >= 3) seq = [list[1], list[0], list[2]];
      else if (list.length === 2) seq = [list[1], list[0]];
      mtAwardIn.innerHTML = seq.map((p) => {
        const cover = mtUrl(p.cover || '');
        const rank = Number(p.rank) || 1;
        return `<div class="mt-am-card r${rank}">
          <div class="mt-am-pic${cover ? '' : ' blank'}"${cover ? ` style="background-image:url('${cover}')"` : ''}></div>
          <div class="mt-am-rank">${rank}</div>
          <div class="mt-am-no">${mtPad(p.no)}</div>
          <div class="mt-am-name">${escapeHtml(p.name || '')}</div>
          <div class="mt-am-vote"><b>${p.votes || 0}</b> 票</div>
        </div>`;
      }).join('');
      mtAwardSub.textContent = list.length > 1
        ? '恭喜这一场的前三甲'
        : '这一场的冠军是 ' + mtPad(list[0].no) + ' ' + (list[0].name || '');
    }
  }
  mtAward.classList.toggle('on', on);
  return on;
}

function renderMatch(M) {
  if (!M) return;
  const started = !!M.phase && M.phase !== 'idle';
  mtEmpty.classList.toggle('on', !started);
  const kindText = M.kind === 'video' ? '搭配赛 · 视频赛' : '搭配赛 · 照片赛';
  const roundText = M.round >= 0 ? '　第 ' + (M.round + 1) + ' 轮' : '';
  const phaseText = { result: '　得分墙', voting: '　投票中', award: '　颁奖' }[M.phase] || '';
  mtKicker.textContent = kindText + roundText + phaseText;
  // 颁奖画面先算：它亮着的时候瀑布墙要让位，一屏只讲一件事
  const awarding = renderMatchAward(M);
  renderMatchShow(M);
  renderMatchWall(M, awarding);
  renderMatchVote(M);
}

/* 百叶窗竖条的骨架，一次建好就不再动：条数固定，动画全靠 CSS */
if (mtBlinds && !mtBlinds.childElementCount) {
  for (let i = 0; i < 10; i++) {
    const strip = document.createElement('i');
    strip.style.setProperty('--i', i);
    strip.style.top = (i * 10) + '%';
    strip.style.height = '10.4%';
    mtBlinds.appendChild(strip);
  }
}

function renderVote(v) {
  if (!v) return;
  vtQ.textContent = v.question || '还没有设置投票';
  vtKicker.textContent = v.closed ? '投票已结束' : (v.open ? '投票进行中' : '投票');
  const total = v.options.reduce((n, o) => n + (o.count || 0), 0) || 1;
  if (vtList.dataset.sig !== JSON.stringify(v.options.map((o) => o.id + o.label))) {
    vtList.dataset.sig = JSON.stringify(v.options.map((o) => o.id + o.label));
    vtList.innerHTML = v.options.map((o) => `
      <div class="vt-row" data-id="${o.id}">
        <div class="vt-row-top">
          <span class="vt-label">${escapeHtml(o.label)}</span>
          <span class="vt-num" data-num="${o.id}">0 票</span>
        </div>
        <div class="vt-track"><div class="vt-fill" data-fill="${o.id}"></div></div>
      </div>`).join('');
  }
  v.options.forEach((o) => {
    const pct = Math.round(((o.count || 0) / total) * 100);
    const fill = vtList.querySelector(`[data-fill="${o.id}"]`);
    const num = vtList.querySelector(`[data-num="${o.id}"]`);
    if (fill) fill.style.width = pct + '%';
    if (num) num.textContent = `${o.count || 0} 票 · ${pct}%`;
  });
  // 两边都收的时候把现场和线上分开写，台下也看得出两拨人投得不一样
  const dTot = v.totalD || 0;
  const wTot = v.totalW || 0;
  let totTxt = v.options.length ? `共 ${v.total || 0} 票` : '';
  if (v.options.length && v.channel === 'both') totTxt += `　现场 ${wTot} · 线上 ${dTot}`;
  vtTotal.textContent = totTxt;

  // 得告诉台下怎么投，不然大屏上只有票数，观众不知道发什么
  const nums = v.options.map((o, i) => String(i + 1)).join(' / ');
  const how = [];
  if (v.options.length && v.open) {
    if (v.channel === 'danmaku' || v.channel === 'both') how.push(`线上在直播间发弹幕 ${nums} 投票`);
    if (v.channel === 'web' || v.channel === 'both') how.push('现场扫码投票');
    if (v.strict) how.push('只算报名的人');
  }
  vtHow.textContent = how.join('　·　');
  renderVoteTimer(v);
}

/* ---------- 投票倒计时 ----------
   服务端给的是绝对时间（endsAt）和算好的剩余毫秒，这里只负责每秒往下数。
   到 0 不自己改状态，等服务器收票，免得两边各报一套结果。 */
let vtEndsAt = 0;
let vtTimerLoop = null;

function renderVoteTimer(v) {
  vtEndsAt = v.endsAt || 0;
  if (!vtEndsAt) {
    if (vtTimerLoop) { clearInterval(vtTimerLoop); vtTimerLoop = null; }
    vtTimer.classList.remove('on', 'warn');
    vtTimer.textContent = '';
    return;
  }
  if (!vtTimerLoop) {
    vtTimerLoop = setInterval(paintVoteTimer, 250);
  }
  paintVoteTimer();
}

function paintVoteTimer() {
  if (!vtEndsAt) return;
  const left = Math.max(0, Math.ceil((vtEndsAt - Date.now()) / 1000));
  vtTimer.textContent = left ? fmtClock(left) + ' 后收票' : '时间到';
  vtTimer.classList.add('on');
  vtTimer.classList.toggle('warn', left <= 10);
}

function fmtClock(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m ? `${m}:${String(s).padStart(2, '0')}` : String(s) + ' 秒';
}

/* ---------- 竞猜 ----------
   一屏只讲两件事：题是什么，谁答对了。
   签名一样就不重画，不然状态一刷新「答对了」那下动画会反复播。 */
let qzSig = '';

function renderQuiz(q) {
  if (!q) return;
  const win = q.winner;
  const sig = [q.q, q.a, q.open, q.showAnswer, q.strict, q.index,
    win ? win.name + win.seat + win.at : ''].join('|');
  if (sig === qzSig) return;
  qzSig = sig;

  const nth = q.index >= 0 ? ' · 第 ' + (q.index + 1) + ' 题' : '';
  qzQText.textContent = q.q || '还没有出题';
  qzKicker.textContent = win ? '答对了' : ('抢答' + nth);

  qzWinner.classList.toggle('on', !!win);
  if (win) {
    qzWinSeat.textContent = win.seat || '';
    qzWinSeat.style.display = win.seat ? '' : 'none';
    qzWinName.textContent = win.name || '';
  }

  // 有人答对之后就不再催「抢答中」了，剩下只留给台下看是谁
  qzState.classList.toggle('run', !win && !!q.open);
  qzState.textContent = win ? ''
    : (q.open ? '抢答中 · 在直播间把答案发出来'
      : (q.showAnswer ? '' : '等主持人出题'));

  // 一道题可能写好几种说法都算对，屏上只把它们并排写出来，别让竖线露给台下看
  const answerText = String(q.a || '').split(/[|｜\/]/)
    .map((x) => x.trim()).filter(Boolean).join(' ／ ');
  qzAnswer.textContent = q.showAnswer ? answerText : '';
  qzAnswer.classList.toggle('on', !!(q.showAnswer && answerText));

  qzHow.textContent = (q.open && !win)
    ? (q.strict ? '只算报名名单里的人，第一个答对的锁题' : '谁都能答，第一个答对的锁题')
    : '';
}

/* ---------- 精选上墙 ----------
   主持人钉住的几条，最多三条，竖着排在右下角。
   投票、竞猜、抽奖、中奖名单这几个场景画面本身就是主角，精选先收起来 ——
   不然那半张卡会正好压住票数、题目和中奖名单。
   用 id + 当前场景做签名，同一条重复推送不重画，免得闪。 */
let pinSig = '';
const PIN_SCENES = ['standby', 'danmaku', 'image', 'mv', 'music'];

function renderPinned(list, scene) {
  const arr = Array.isArray(list) ? list : [];
  const show = arr.length > 0 && PIN_SCENES.indexOf(scene) >= 0;
  const sig = arr.map((x) => x.id + x.text).join('|') + '@' + (show ? '1' : '0');
  if (sig === pinSig) return;
  pinSig = sig;
  if (!show) {
    pinBox.classList.remove('on');
    pinBox.innerHTML = '';
    return;
  }
  pinBox.innerHTML = arr.map((x) => `
    <div class="pin-card">
      <span class="pin-nm">${escapeHtml(x.name || '')}</span>
      <span class="pin-tx">${danmakuHtml(x.text || '')}</span>
    </div>`).join('');
  pinBox.classList.add('on');
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/* ---------- 表情码 ---------- */
// 服务端把 key -> 本地图片地址的表推过来，收到 [key] 就换成图
let emoteMap = Object.create(null);
let emoteRe = null;

function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function buildEmoteRe() {
  const keys = Object.keys(emoteMap);
  if (!keys.length) { emoteRe = null; return; }
  keys.sort((a, b) => b.length - a.length || a.localeCompare(b));
  emoteRe = new RegExp('\\[(' + keys.map(escRe).join('|') + ')\\]', 'g');
}

function loadEmotes() {
  fetch('/api/emotes')
    .then((r) => r.json())
    .then((j) => {
      if (j && j.ok && j.map) { emoteMap = j.map; buildEmoteRe(); }
    })
    .catch(() => {});
}

/** 认不出的表情码直接抹掉，别让 [xxx] 原样挂在大屏上 */
function stripUnknownEmote(text) {
  return String(text).replace(/\[[A-Za-z0-9_\u4e00-\u9fa5]{1,16}\]/g, '');
}

function danmakuHtml(text) {
  const raw = String(text || '');
  if (!emoteRe) return escapeHtml(stripUnknownEmote(raw));
  let out = '';
  let last = 0;
  let m;
  emoteRe.lastIndex = 0;
  while ((m = emoteRe.exec(raw))) {
    out += escapeHtml(stripUnknownEmote(raw.slice(last, m.index)));
    out += `<img class="dm-em" src="${escapeHtml(emoteMap[m[1]])}" alt="" draggable="false">`;
    last = m.index + m[0].length;
  }
  out += escapeHtml(stripUnknownEmote(raw.slice(last)));
  return out;
}

/** 只算看得见的字数，表情码不占宽度 */
function visibleLen(text) {
  return stripUnknownEmote(String(text || '')).length;
}

/**
 * 高亮词加壳。danmakuHtml 出来的已经是转义过的 HTML（里面还有表情 <img>），
 * 所以按标签切开，只处理文本那几段 —— 不然会把 img 的 src 也包上 em。
 */
function markHits(html, words) {
  const list = (words || []).filter(Boolean).sort((a, b) => b.length - a.length);
  if (!list.length) return html;
  return String(html)
    .split(/(<[^>]+>)/)
    .map((part) => {
      if (!part || part[0] === '<') return part;
      let out = part;
      for (const raw of list) {
        const w = escapeHtml(raw);
        if (!w) continue;
        out = out.split(w).join('<em class="dm-hl">' + w + '</em>');
      }
      return out;
    })
    .join('');
}

/* ---------- 中奖名单 ----------
   人一多就没法一屏摆完：要么把字号一路收小（后排看不清），要么出省略号（名字读不全），
   两样都不能要。所以改成**分屏循环**：每屏固定 4 列 × 3 行 = 12 个，
   屏内所有名字用同一个字号（按这 12 个里最长的那个定），放不下的分到下一屏，
   隔几秒自动翻，翻完一轮从头再来。台上挂多久都能看到每个人。
   一屏装几个也要看名字长短：名字短的时候一屏 12 个绰绰有余，
   名字长的时候 12 个会把字号压到看不清，那时就少装几个、多分几屏。 */
const BD_PAGE_MS = 6000;    // 一屏停多久（含淡入淡出）
const BD_MIN_FONT = 30;     // 字号下限：大屏后排还看得清的最小值
const BD_COLS_MAX = 4;      // 一行最多 4 个：5 个以上一行读不过来
const BD_ROWS_MAX = 3;      // 最多 3 行：再多字号撑不住
const BD_COL_GAIN = 1.3;    // 减列要换来 1.3 倍以上的字号才值得

let boardSig = '';
let boardPages = [];        // 每一屏放哪些人
let boardPerPage = 12;      // 一屏放几个（pickBoardLayout 定）
let boardCols = 4;          // 一屏摆几列（同上，全场统一）
let boardPageAt = 0;        // 现在演到第几屏
let boardTimer = null;      // 翻屏的定时器

function renderBoard(s) {
  const winners = s.winners || [];
  const sig = JSON.stringify(winners.map((w) => [w.round || 0, w.seat || '', w.name]));
  if (sig === boardSig) return;
  boardSig = sig;
  bdCount.textContent = winners.length ? `${winners.length} 位` : '';
  if (!winners.length) {
    bdGrid.dataset.n = '0';
    bdGrid.innerHTML = '<div class="bd-empty">还没有开奖</div>';
    bdSub.textContent = '抽完奖会自动挂上来';
    stopBoardLoop();
    return;
  }
  // 一屏装几个、摆几列：按名字长短现场量，不是拍脑袋定的
  const layout = pickBoardLayout(winners);
  boardPerPage = layout.per;
  boardCols = layout.cols;
  boardPages = [];
  for (let i = 0; i < winners.length; i += boardPerPage) boardPages.push(winners.slice(i, i + boardPerPage));
  boardPageAt = 0;
  paintBoardPage();
  startBoardLoop();
}

/** 决定「一屏放几个、摆几列」。
 *  原则：一屏能放下就不分屏（少翻屏），字号只在真的放不下时才缩。
 *  所以 per 先取能取的最大值（12 和人数取小），在这个 per 下再看列数：
 *  4 列是默认排法；只有当减列能让字号明显变大（≥1.3 倍）而且排出来还是整齐的
 *  （不会剩一个孤零零在最后一行）时，才换成少列——比如 4 个人摆成 2×2，
 *  字号能从 38px 到 62px，那就值得换。
 *  不估算，直接临时把这一屏真铺一遍量。量的时候整块 visibility:hidden，
 *  函数同步跑完，中间不会闪一帧出去。 */
function pickBoardLayout(winners) {
  const n = winners.length;
  const longest = winners.reduce(
    (acc, w) => (String(w.name || '').length > String(acc.name || '').length ? w : acc), winners[0]);
  const prev = {
    vis: bdGrid.style.visibility,
    n: bdGrid.dataset.n,
    cols: bdGrid.style.getPropertyValue('--bd-cols'),
    html: bdGrid.innerHTML,
  };
  bdGrid.style.visibility = 'hidden';

  /** 给定「每屏几个 + 几列」，这个名字最大能放到多少号字 */
  const measure = (per, cols) => {
    bdGrid.dataset.n = String(per);
    bdGrid.style.setProperty('--bd-cols', String(cols));
    bdGrid.innerHTML = `<div class="bd-card"><span class="bd-seat">88桌</span>`
      + `<span class="bd-name">${escapeHtml(longest.name || '')}</span>`
      + `<span class="bd-round">第 1 轮</span></div>`;
    const el = bdGrid.querySelector('.bd-name');
    let size = parseFloat(getComputedStyle(el).fontSize) || 44;
    el.style.fontSize = size + 'px';
    // 从这一档的基准字号往下收，收到放得下为止
    for (let i = 0; i < 30 && size > BD_MIN_FONT; i++) {
      if (el.scrollWidth <= el.clientWidth) break;
      size = Math.max(BD_MIN_FONT, Math.floor(size * 0.94));
      el.style.fontSize = size + 'px';
    }
    return size;
  };

  /** 这个 per 下所有合法列数的字号。合法 = 不超过 3 行、最后一行不孤零零一个 */
  const colsFor = (per) => {
    const out = [];
    for (let cols = BD_COLS_MAX; cols >= 1; cols--) {
      if (cols > per) continue;
      if (Math.ceil(per / cols) > BD_ROWS_MAX) continue;
      // 4 个摆 3 列会排成 3+1，最后一行孤零零一个，像漏了人
      if (per > 1 && per % cols === 1) continue;
      out.push({ cols, size: measure(per, cols) });
    }
    return out;
  };

  // per 从大到小试：一屏能放下就不分屏
  let picked = null;
  for (const per of [12, 9, 8, 6, 4, 3, 2, 1]) {
    if (per > n) continue;
    const list = colsFor(per);
    if (!list.length) continue;
    // 这个 per 下有没有放得下的排法
    const fit = list.filter((c) => c.size >= BD_MIN_FONT);
    if (!fit.length) continue;
    // 4 列是默认；别的列数要换来明显更大的字才换
    const four = list.find((c) => c.cols === 4);
    let best = four || fit[0];
    for (const c of fit) {
      if (c.size >= best.size * BD_COL_GAIN) best = c;
    }
    picked = { per, cols: best.cols, size: best.size };
    break;
  }
  if (!picked) picked = { per: 1, cols: 1, size: BD_MIN_FONT };

  // 还原现场
  bdGrid.innerHTML = prev.html;
  bdGrid.style.visibility = prev.vis;
  if (prev.n) bdGrid.dataset.n = prev.n; else delete bdGrid.dataset.n;
  if (prev.cols) bdGrid.style.setProperty('--bd-cols', prev.cols);
  else bdGrid.style.removeProperty('--bd-cols');
  return picked;
}

function paintBoardPage() {
  const page = boardPages[boardPageAt] || [];
  const total = boardPages.length;
  // 人数按「这一屏实际有几个人」给字号档位；最后一屏不满时档位会更大，正好
  bdGrid.dataset.n = String(Math.min(16, Math.max(1, page.length)));
  // 列数跟着布局走，不是每屏重算：pickBoardLayout 定的列数是按全场最长名字量的，
  // 最后一屏人少时如果又按人数重算成 3 列，字号会突然变大，翻屏时一跳一跳
  const cols = Math.min(boardCols, Math.max(1, page.length));
  bdGrid.style.setProperty('--bd-cols', String(cols));
  bdGrid.innerHTML = page.map((w) => `
    <div class="bd-card">
      <span class="bd-seat">${escapeHtml(w.seat || '—')}</span>
      <span class="bd-name">${escapeHtml(w.name)}</span>
      <span class="bd-round">第 ${w.round || 1} 轮</span>
    </div>`).join('');
  // 屏内统一字号：按这一屏里最长的名字定，短的也用这个字号。
  // 一屏之内字号一致，看起来是「一份名单」，不是「一堆大小不一的字」
  fitBoardNames();
  bdSub.textContent = total > 1
    ? `恭喜以上 ${boardSig ? JSON.parse(boardSig).length : page.length} 位同好 · 第 ${boardPageAt + 1} / ${total} 屏`
    : `恭喜以上 ${page.length} 位同好`;
}

/** 这一屏所有名字统一一个字号：收到最长的那个刚好放得下 */
function fitBoardNames() {
  const els = Array.from(bdGrid.querySelectorAll('.bd-name'));
  if (!els.length) return;
  els.forEach((el) => { el.style.fontSize = ''; el.classList.remove('wrap'); });
  const base = parseFloat(getComputedStyle(els[0]).fontSize) || 44;
  const fits = () => els.every((el) => el.scrollWidth <= el.clientWidth);
  let size = base;
  els.forEach((el) => { el.style.fontSize = size + 'px'; });
  for (let i = 0; i < 40 && size > BD_MIN_FONT; i++) {
    if (fits()) break;
    size = Math.max(BD_MIN_FONT, Math.floor(size * 0.94));
    els.forEach((el) => { el.style.fontSize = size + 'px'; });
  }
  // 收到下限还放不下（二十个字那种极端名字）：这一屏折成两行，别用省略号糊过去
  if (!fits()) els.forEach((el) => el.classList.add('wrap'));
}

/** 多屏时定时翻页，翻完一轮从头再来；只有一屏就不开定时器 */
function startBoardLoop() {
  stopBoardLoop();
  if (boardPages.length <= 1) return;
  boardTimer = setInterval(() => {
    // 不在中奖名单这一屏就停下：省得主持人切走了还在后台空转
    if (document.body.dataset.scene !== 'board') return;
    boardPageAt = (boardPageAt + 1) % boardPages.length;
    // 换屏用淡出淡入，别硬切
    bdGrid.classList.add('bd-swap');
    setTimeout(() => {
      paintBoardPage();
      bdGrid.classList.remove('bd-swap');
    }, 220);
  }, BD_PAGE_MS);
}

function stopBoardLoop() {
  if (boardTimer) { clearInterval(boardTimer); boardTimer = null; }
}

/* ---------- 弹幕 ---------- */
const laneBusy = new Map();
let laneCursor = 0;

function pickLane(lanes, busyMs) {
  const h = 1080 - 200;
  const gap = h / lanes;
  const now = performance.now();
  for (let i = 0; i < lanes; i++) {
    const idx = (laneCursor + i) % lanes;
    const last = laneBusy.get(idx) || 0;
    if (now - last > busyMs) {
      laneCursor = (idx + 1) % lanes;
      laneBusy.set(idx, now);
      return 100 + idx * gap;
    }
  }
  const idx = laneCursor % lanes;
  laneCursor = (laneCursor + 1) % lanes;
  laneBusy.set(idx, now);
  return 100 + idx * gap;
}

function spawn(msg) {
  if (!msg || !msg.text) return;
  const st = state || {};
  const lanes = st.danmaku ? st.danmaku.lanes : 10;
  const speed = st.danmaku ? st.danmaku.speed : 9;
  // 条速越快，同一条轨道复用得越急，不然十条轨道根本接不住
  const rate = (st.metrics && st.metrics.secIn) || 0;
  const busyMs = Math.max(260, 900 - rate * 8);

  const el = document.createElement('div');
  el.className = 'dm-item' + (visibleLen(msg.text) > 14 ? ' big' : '') + (msg.hot ? ' hot' : '');
  el.style.color = dmColors[Math.floor(Math.random() * dmColors.length)];
  el.style.background = 'rgba(20, 8, 26, 0.42)';
  let body = danmakuHtml(msg.text);
  if (msg.hot && msg.hit && msg.hit.length) body = markHits(body, msg.hit);
  el.innerHTML = `<span class="dm-nm">${escapeHtml(msg.name || '')}</span>${body}`;
  el.style.left = '100%';
  el.style.top = pickLane(lanes, busyMs) + 'px';
  const duration = Math.max(5.5, 18 - speed);
  if (LEGACY_ANIM) {
    // 老写法：逐帧算位移。每条弹幕一个 rAF 循环，条数一多主线程就顶不住
    el.style.animation = 'none';
    el.style.transform = 'translateX(0)';
    dmLayer.appendChild(el);
    const width = el.offsetWidth || 400;
    const distance = 1920 + width;
    const start = performance.now();
    const anim = (t) => {
      const p = Math.min(1, (t - start) / (duration * 1000));
      el.style.transform = `translateX(${-distance * p}px)`;
      if (p < 1) requestAnimationFrame(anim);
      else el.remove();
    };
    requestAnimationFrame(anim);
  } else {
    el.style.animationDuration = duration + 's';
    el.addEventListener('animationend', () => el.remove(), { once: true });
    dmLayer.appendChild(el);
  }

  // 屏上条数到顶就掐掉最老的，宁可少看见一条，也别让整屏卡住
  let over = dmLayer.childElementCount - DM_MAX;
  while (over-- > 0 && dmLayer.firstElementChild) dmLayer.firstElementChild.remove();
}

/* ---------- 性能探针（只在 ?perf=1 时开） ---------- */
if (PERF) {
  let frames = 0;
  let fps = 0;
  let t0 = performance.now();
  const loop = () => {
    frames += 1;
    const now = performance.now();
    if (now - t0 >= 1000) {
      fps = Math.round((frames * 1000) / (now - t0));
      frames = 0;
      t0 = now;
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);

  // 定时器实际间隔减去期望值，就是主线程被堵了多久
  let expect = performance.now();
  let lag = 0;
  setInterval(() => {
    const now = performance.now();
    lag = Math.round(now - expect - 250);
    expect = now;
  }, 250);

  setInterval(() => {
    fetch('/api/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ perf: { fps, lag, nodes: dmLayer.childElementCount } }),
    }).catch(() => {});
  }, 2500);
}

/* ---------- 抽奖动画 ---------- */
function renderDrawCards(list, round, hit) {
  const n = Math.max(1, Math.min(10, list.length || 1));
  dwCards.dataset.n = String(n);
  dwCards.innerHTML = list.map((w) => `
    <div class="dw-card${hit ? ' hit' : ''}">
      <div class="dw-seat">${escapeHtml(w.seat || '—')}</div>
      <div class="dw-nm">${escapeHtml(w.name)}</div>
    </div>`).join('');
  dwRound.textContent = round ? `第 ${round} 轮` : '';
}

function startRolling(s) {
  const n = Math.max(1, Math.min(10, s.draw.count || 1));
  if (!rollingTimer) {
    dwCards.dataset.n = String(n);
    dwCards.innerHTML = Array.from({ length: n }, () => `
      <div class="dw-card rolling">
        <div class="dw-seat">？？</div>
        <div class="dw-nm">—</div>
      </div>`).join('');
    const pool = (s.participantList && s.participantList.length)
      ? s.participantList
      : [{ name: '虚位以待', seat: '' }];
    rollingTimer = setInterval(() => {
      const cards = dwCards.querySelectorAll('.dw-card');
      cards.forEach((c) => {
        const p = pool[Math.floor(Math.random() * pool.length)];
        c.querySelector('.dw-nm').textContent = p.name;
        c.querySelector('.dw-seat').textContent = p.seat || '—';
      });
    }, 70);
  }
  dwRound.textContent = s.draw.round ? `第 ${s.draw.round} 轮` : '';
  dwSub.textContent = '正在抽取…';
}

function onDrawResult(data) {
  if (rollingTimer) { clearInterval(rollingTimer); rollingTimer = null; }
  const list = (data.winners && data.winners.length)
    ? data.winners
    : (data.winner ? [{ name: data.winner, seat: '' }] : []);
  if (!list.length) return;
  rollSig = JSON.stringify(list) + '#' + (data.round || 0);
  renderDrawCards(list, data.round, true);
  dwSub.textContent = data.prize ? '恭喜！' + data.prize : '恭喜！';
}

/* ---------- 音量平滑 ---------- */
function tickVolume() {
  const diff = volumeTarget - volumeNow;
  if (Math.abs(diff) < 0.004) volumeNow = volumeTarget;
  else volumeNow += diff * 0.18;
  if (bgm.volume !== volumeNow) bgm.volume = Math.max(0, Math.min(1, volumeNow));
  requestAnimationFrame(tickVolume);
}
volumeNow = 0.8; volumeTarget = 0.8;
bgm.volume = 0.8;
requestAnimationFrame(tickVolume);

/* ---------- 播放进度回报 ---------- */
// 预览窗是另一份播放器，不能让它把真实大屏的进度盖掉
if (!PREVIEW) setInterval(() => {
  const payload = {
    mv: { playing: !mvEl.paused, time: mvEl.currentTime || 0, duration: mvEl.duration || 0 },
    music: { playing: !bgm.paused, time: bgm.currentTime || 0, duration: bgm.duration || 0 },
  };
  fetch('/api/report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch(() => {});
}, 1000);

/* ---------- 进度条 ---------- */
mvEl.addEventListener('timeupdate', () => {
  if (mvEl.duration) mvBar.style.width = (mvEl.currentTime / mvEl.duration) * 100 + '%';
});
bgm.addEventListener('timeupdate', () => {
  if (bgm.duration) {
    muBar.style.width = (bgm.currentTime / bgm.duration) * 100 + '%';
    muTime.textContent = fmt(bgm.currentTime) + ' / ' + fmt(bgm.duration);
  }
});
mvEl.addEventListener('ended', () => { if (state) { fetch('/api/cmd', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ cmd: 'mv', args: { action: 'pause' } }) }).catch(() => {}); } });
bgm.addEventListener('ended', () => { if (state && state.music.loopAll) { fetch('/api/cmd', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ cmd: 'music', args: { action: 'next' } }) }).catch(() => {}); } });

function fmt(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return m + ':' + s;
}

/* ---------- 时间 ---------- */
function tickClock() {
  const d = new Date();
  sbClock.textContent = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
tickClock();
setInterval(tickClock, 1000);
