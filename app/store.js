'use strict';
/**
 * 暖暖生贺大屏总控 —— 状态机与指令处理
 * 零依赖。所有状态集中在这里，前端只负责渲染，控制台只负责下命令。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const csv = require('../tools/csv');
const pptconv = require('./pptconv');
const biliIdentity = require('../tools/bili_identity');
// 公证抽奖：取 drand 公共随机信标当随机源、名单指纹、确定性洗牌（见 fair.js 的注释）
const fair = require('./fair');

const IMG_EXT = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'];
const AUD_EXT = ['.mp3', '.flac', '.wav', '.m4a', '.aac', '.ogg'];
const VID_EXT = ['.mp4', '.webm', '.m4v', '.mov'];
// PPT 不会真的被浏览器播，是先用 PowerPoint 导成图，再当图片放（见 pptconv.js）
const PPT_EXT = ['.ppt', '.pptx', '.pptm', '.pps', '.ppsx'];
// 有预排列表的四个模块。列表里存文件名，序号 -1 表示「还没开始走」
const QUEUE_KINDS = ['image', 'mv', 'music', 'ppt'];
// 队列叫 image，媒体清单叫 images —— 名字对不上，统一在这儿翻译
const MEDIA_OF_QUEUE = { image: 'images', mv: 'mv', music: 'music', ppt: 'ppt' };
// 边框皮肤：矢量也行，SVG 放到 4K 屏上不掉画质
const SKIN_EXT = ['.png', '.jpg', '.jpeg', '.webp', '.svg'];
// 节目单能用的类型，控制台新建时按这个表给候选
const PROGRAM_KINDS = ['standby', 'danmaku', 'live', 'image', 'mv', 'music', 'ppt', 'draw', 'vote', 'quiz', 'board', 'black'];

// 大屏认得的所有场景。_load 恢复上次场景时要拿它比对：写死一份，
// 漏声明的话整段恢复直接被 catch 吃掉，重启就回不到原来的画面
const SCENES = ['standby', 'danmaku', 'image', 'mv', 'music', 'ppt', 'draw', 'vote', 'quiz', 'board', 'live', 'black', 'match'];

// 搭配赛：一项比赛一个文件夹，文件夹里每张图 / 每个视频就是一个参赛作品
// 入场动画只留三种简单好控的：淡入 / 百叶窗 / 上浮。
// 以前那套左右上下平移在大屏上容易和编号卡的时序打架，砍掉
const MATCH_ANIMS = ['fade', 'blinds', 'rise'];
const MATCH_ANIM_ALIAS = { lr: 'fade', rl: 'fade', tb: 'rise', bt: 'rise', zoom: 'fade' };
const MATCH_KINDS = ['photo', 'video'];
const MATCH_PHASES = ['idle', 'prep', 'showing', 'wall', 'voting', 'result', 'award'];
const KIND_DEFAULT_TITLE = {
  standby: '暖暖生贺大屏', danmaku: '弹幕墙', live: '线上分会场', image: '图片轮播',
  mv: '影像', music: '音乐', ppt: 'PPT', draw: '抽奖', vote: '投票', quiz: '竞猜',
  board: '中奖名单', black: '黑场',
};

/** 座号统一去掉空白：「10 桌」「10桌」「10  桌」都当同一个，不然大屏上一排看着乱 */
function cleanSeat(v) {
  return String(v == null ? '' : v).replace(/\s+/g, '').slice(0, 8);
}

/** 把一个 0~1 的比例收进来。传进来的不是数字（空、文字）就保持原值，别把它算成 NaN */
function clamp01(v, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return typeof fallback === 'number' ? fallback : 1;
  return Math.max(0, Math.min(1, n));
}

function scanDir(dir, exts) {
  try {
    return fs.readdirSync(dir)
      .filter((f) => exts.includes(path.extname(f).toLowerCase()))
      .filter((f) => !f.startsWith('.'))
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  } catch (e) {
    return [];
  }
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * 参赛作品的文件名拆成「编号 + 作品名」。
 * 认这些写法：001-如真亦如我、12-大喵的雨伞、7 拿茶杯的大喵、03—风起时。
 * 没有前置编号就当场给 0，整备的时候再随机补上。
 */
function parseWorkName(file) {
  const base = String(file).replace(/\.[^.]+$/, '');
  // 也有只写编号不放名字的（001.jpg），这种照样认编号，名字就用编号顶着
  const only = /^(\d{1,3})$/.exec(base);
  if (only) {
    const n = parseInt(only[1], 10);
    if (n >= 1 && n <= 999) return { no: n, name: base };
  }
  const m = /^(\d{1,3})\s*[-_—－.、)）\s]\s*(.+)$/.exec(base);
  if (m) {
    const n = parseInt(m[1], 10);
    const name = m[2].trim();
    if (n >= 1 && n <= 999) return { no: n, name: name || base };
  }
  return { no: 0, name: base.trim() || String(file) };
}

class Store {
  constructor({ root }) {
    this.root = root;
    this.mediaRoot = path.join(root, 'media');
    this.dataDir = path.join(root, 'data');
    this.stateFile = path.join(this.dataDir, 'state.json');
    this.listeners = new Set();
    this.seq = 0;
    this.recent = [];          // 最近弹幕，重连补发用
    this.playback = {
      mv: { playing: false, time: 0, duration: 0 },
      music: { playing: false, time: 0, duration: 0 },
    };
    this.voteTokens = Object.create(null); // token -> optionId，手机网页那边投的
    this.voteUids = Object.create(null);   // uid -> {opt, at}，直播间弹幕那边投的
    // 搭配赛选票：一个人一轮一张，记下他投了哪几个编号。
    // 不入 state.json——一百个作品乘上几百号人，存档会肿成好几兆，重启重来就好
    this.matchBallots = Object.create(null);
    this._matchCoverAsked = null;          // 上一次整备要截哪些封面，前端截完来报
    this.participants = [];    // {id, name, at}
    this.winners = [];         // {name, at, round}
    this.messages = [];        // 持久化最近 300 条（只为补发和存档，不是总数）
    this.msgTotal = 0;         // 累计进墙弹幕数，不受 300 条上限影响
    this.playlist = [];        // 节目单
    this._imgTickAt = 0;       // 轮播计时基准
    this._emitPending = false;
    this._saveTimer = null;
    // 弹幕准入
    this.whitelist = { mode: 'strict', people: [] };
    this.wlUids = new Set();
    this.wlNames = new Set();
    this.banned = [];
    this.blocked = { count: 0, reasons: Object.create(null), recent: [] };
    this._rate = new Map();    // 发送人 -> 最近时间戳
    this._lastText = new Map();
    this._lastBlockTouch = 0;
    // 表情表 key -> { file }
    this.emotes = {};
    this._emoteKeys = [];
    // 边框皮肤
    this.skinRoot = path.join(this.mediaRoot, 'skins');
    this._skinOff = false;
    // B 站直连配置，单独放 data/ 不进版本快照（cookie 不能被打包）
    this.biliFile = path.join(this.dataDir, 'bili.json');
    this.bili = { roomId: '', cookie: '', cookieAt: 0, hostUid: '', uname: '', permAck: false, lastTest: null };
    // 大屏本机的摄像头/采集卡清单，由大屏页面授权后报上来，只存内存不落盘
    this.streamDevices = [];
    // 常驻弹幕桥，由 server 注入（store 自己不认识网络）
    this.bridge = null;
    // 压测口径：每秒进/出的弹幕条数，控制台和控制脚本都看这个
    this.metrics = { in: 0, out: 0, secIn: 0, secOut: 0, peakIn: 0, peakOut: 0, _t: Date.now(), _nIn: 0, _nOut: 0, clients: 0 };
    this.perf = null;          // 大屏回报的帧率，不带 perf 参数的大屏不上报
    this.state = this._default();
    this.refreshMedia();
    this._load();
    this.refreshMedia();
    // 上次选的比赛文件夹还在，就把里面的作品重新点一遍（文件名可能被整备改过）
    if (this.state.match.folder) {
      this._matchSync(true);
      // 存档索引也从磁盘捡回来，重启后「导出本轮」还指得到最近那一轮
      this.state.match.roundLogs = this._matchLogIndex(this.state.match.folder);
    }
    // 上次开着 PPT，重启就接着开着；图还在缓存里，不用再等转图
    if (this._restorePpt && this.state.media.ppt.includes(this._restorePpt.deck)) {
      this._openDeck(this._restorePpt.deck, this._restorePpt.index);
      this._restorePpt = null;
    }
    this.refreshSkins();
    this._loadPlaylist();
    this._loadPolicy();
    this._loadEmotes();
    this._loadBili();
    this._startTicker();
  }

  _default() {
    let version = '0.0.0';
    let label = '';
    let date = '';
    let author = '';
    try {
      const v = require(path.join(this.root, 'version.json'));
      version = v.version || version;
      label = v.label || '';
      date = v.date || '';
      author = v.author || '';
    } catch (e) {}
    return {
      version,
      versionLabel: label,
      versionDate: date,
      author,
      startedAt: Date.now(),
      scene: 'standby',
      overlay: { danmaku: true },
      media: { images: [], music: [], mv: [], ppt: [] },
      image: { index: 0, autoplay: false, interval: 8 },
      mv: { file: null, playing: false, seekTo: null },
      music: { file: null, playing: false, volume: 0.8, loopAll: true, seekTo: null },
      // PPT：deck 是 media/ppt 里的文件名；slides 是导出来的图（相对 media 的路径）。
      // status: idle / converting / error —— 转图要几秒，主持人得知道屏上还没起来
      ppt: { deck: null, index: 0, total: 0, slides: [], status: 'idle', error: '' },
      // 预排播放列表：每个模块一条队列，qat 是走到第几项（-1 = 还没开始）
      queues: { image: [], mv: [], music: [], ppt: [] },
      qat: { image: -1, mv: -1, music: -1, ppt: -1 },
      danmaku: {
        speed: 9, paused: false, lanes: 10,
        // 关键词高亮：命中的弹幕在大屏上发光，控制台里也标一下。
        // 现场词表是随手改的，所以跟着 state 一起存，重开不用重填。
        hl: { on: true, words: [] },
        // 精选上墙：主持人挑几条钉在大屏右上角，最多三条，谁也别挤下去
        pinned: [],
      },
      // 直播流模块：场景 live 播什么由它决定。source: bili=B站直播间 / device=摄像头或采集卡 / url=自定义拉流地址
      streams: { source: 'bili', url: '', deviceId: '', deviceLabel: '' },
      // view 是画面自己的位置：边框不透明会压住边缘，靠它把画面缩小挪进去
      skin: { list: [], current: '', opacity: 1, anim: 'none', view: { scale: 1, x: 0, y: 0 } },
      // 待机屏（大屏请柬）的三行文字：控制台「外观 → 待机屏文字」可改，跟着 state 保存
      standby: {
        label: '暖暖生贺大屏',
        kicker: '无限暖暖 · 生日会',
        title: '暖暖生贺大屏',
        sub: '愿你走过的每一段路，都开满花',
      },
      // 大屏图层：数组顺序就是叠放顺序，z 由顺序算（screen.js 里 index*10）。
      // 现场偶尔需要把弹幕提到边框上面，或者把背景光斑关掉，都从这里调。
      layers: [
        { key: 'bg', name: '背景光斑', on: true, opacity: 1 },
        { key: 'scene', name: '主画面', on: true, opacity: 1 },
        { key: 'danmaku', name: '弹幕', on: true, opacity: 1 },
        { key: 'skin', name: '边框', on: true, opacity: 1 },
      ],
      // rounds 是预先排好的轮次：每轮几个人、叫什么奖、要不要和前面几轮去重。
      // 排了轮次就按轮次走，没排就退回 count + excludeWinners 的老路子。
      draw: {
        candidates: [], excludeWinners: true, rolling: false, last: null, lastResults: [],
        count: 1, round: 0, rounds: [], prize: '',
        // 大屏上现在放的是哪一轮的结果。0 = 跟着最新一轮走（抽完自动跟上）；
        // 设成某个轮次号 = 主持人手动回看那一轮，后面再抽也不会把画面抢回去
        viewRound: 0,
        // 每次开奖自动存盘的落点（相对项目根），抽完顺手写一份 CSV，
        // 崩溃、误触、断电都不会把结果丢掉
        saveDir: 'data/draw-results',
        // 公证抽奖（2026-12-10 加）。关着就是老路子：系统随机数、大屏只演动画。
        // 开着走四步：公示规则 → 公示名单（算指纹锁定）→ 取随机信标 → 开奖。
        // 名单只放前 120 个预览，完整名单在 data/draw-archive 的存档里，
        // 不然每 800ms 一次的 SSE 快照会背着几百个名字跑
        fair: {
          on: false, phase: 'idle', ruleVersion: fair.RULE_VERSION,
          runId: '', rosterHash: '', rosterTotal: 0, rosterPreview: [],
          param: null, seed: '', seedText: '', resultHash: '', picked: [],
          // beaconRound：上一轮用掉的信标轮次号。下一轮必须比它大，
          // 不然同一轮里连抽两次会共用同一个随机值
          round: 0, beaconRound: 0, busy: false, lastError: '', hint: fair.marketHint(),
        },
      },
      // 投票：endsAt 是服务器的绝对时间，大屏只拿它算剩余秒数。
      // 用绝对时间而不是倒计时，断线重连以后表还是准的。
      vote: {
        question: '', options: [], open: false, closed: false, total: 0, endsAt: 0, remain: 0,
        // 题库：提前存好的几套题（题目+选项）。节目单播到投票项就按顺序取下一套，直接开票
        bank: [], bankAt: -1,
        // 票从哪来：danmaku 只收直播间弹幕，web 只收手机网页，both 两条都收
        channel: 'danmaku',
        // 默认只认白名单（报名的人）。主持人可以手动放开，放开后谁都能投
        strict: true,
        // 开票时刻。开票之前那些老弹幕不能算，不然一开就有几百票
        openedAt: 0,
        totalD: 0, totalW: 0,
        // 弹幕这边收了多少、为什么没算，给主持人看
        dm: { accepted: 0, dup: 0, outsider: 0, invalid: 0 },
      },
      program: { index: -1, total: 0, title: '', kind: '', items: [] },
      // 搭配赛：一项比赛一个文件夹（media/match/<文件夹名>），里面的每张图 / 每个视频是一个作品。
      // phase 走完一圈：idle → prep（整备完）→ showing（依次展示）→ wall（瀑布墙）→ voting（投票）→ result（得分墙）
      match: {
        kind: 'photo',        // photo 照片赛 / video 视频赛
        folder: '',           // 选中的文件夹
        folders: [],          // 扫出来的文件夹 [{name, photo, video}]
        rounds: [],           // 每轮晋级名额，如 [50, 30, 10, 3, 1]
        round: -1,            // 现在第几轮（0 基），-1 = 还没开始
        perVote: 1,           // 每人每轮能投几票
        onlyWl: false,        // 只让白名单里的人投票（默认关，现场临时开）
        allowRepeat: false,   // 同一个人能不能把几票都投给同一个作品（默认不能）
        hold: 8,              // 每张图展示几秒
        anim: 'fade',         // 入场：fade 淡入 / blinds 百叶窗 / rise 上浮
        works: [],            // [{no, name, file, cover, alive, votes}]，file 是文件夹内的相对路径
        total: 0,             // 这个文件夹里认到的作品数
        phase: 'idle',        // idle / prep / showing / wall / voting / result / award（颁奖画面）
        showAt: -1,           // 展示游标：本轮候选里的第几个
        showNo: 0,            // 正在展示的参赛编号
        podium: [],           // 赛程走完后总排名前三 [{no, name, votes, cover, rank}]，颁奖画面用
        awardAt: 0,           // 颁奖画面是什么时候亮起来的，大屏拿它当签名重播动画
        vote: {
          open: false, closesAt: 0, remain: 0,
          total: 0, ballots: 0,
          dm: { accepted: 0, dup: 0, outsider: 0, invalid: 0, over: 0, cheat: 0 },
        },
        result: [],           // 本轮得分 [{no, name, votes, alive}]，已经按票数排好
        sortDesc: true,       // 得分墙降序 / 升序
        history: [],          // 每轮晋级记录 [{round, in, out, winners, at}]
        roundLogs: [],        // 每轮投票存档的索引 [{id, round, at, total, ballots, inCount, outCount}]，明细在 data/match-archive
        runId: '',            // 这一场的编号。重开一场换一个，存档才分得清同文件夹的两次比赛
        note: '',             // 上一步干了什么，回给控制台一句话
      },
      // 竞猜：主持人预设题目和答案，点开始就在大屏上亮题，同时盯弹幕。
      // bank 是一整套题（节目单里也能单独写一题），index 指到第几题。
      // 抢答是「第一个人答对就停」，所以 winner 一有值就自动收口，别让后来的人也亮出来。
      quiz: {
        bank: [], index: -1, q: '', a: '',
        open: false, showAnswer: false, startedAt: 0,
        strict: true,
        winner: null,     // {name, seat, text, at}
        answers: [],      // 一场下来每题谁先答对
        dm: { accepted: 0, late: 0, outsider: 0, invalid: 0 },
        total: 0,
      },
      stats: { participants: 0, messages: 0, votes: 0 },
    };
  }

  // ---------- 媒体 ----------
  /**
   * media/ppt 里认两种东西：
   *   1）真 PPT 文件，现场导成图片（慢，只导一次）
   *   2）一个装着图片的文件夹（名字结尾加 / 当标识）—— 给没装 PowerPoint 的机器留的退路，
   *      手动把 PPT 另存成图片丢进去就能播
   */
  _scanDecks() {
    const dir = path.join(this.mediaRoot, 'ppt');
    const decks = scanDir(dir, PPT_EXT);
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        if (scanDir(path.join(dir, ent.name), IMG_EXT).length) decks.push(ent.name + '/');
      }
    } catch (e) { /* 目录不存在就是没有 */ }
    return decks.sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }

  refreshMedia() {
    this.state.media = {
      images: scanDir(path.join(this.mediaRoot, 'images'), IMG_EXT),
      music: scanDir(path.join(this.mediaRoot, 'music'), AUD_EXT),
      mv: scanDir(path.join(this.mediaRoot, 'mv'), VID_EXT),
      ppt: this._scanDecks(),
    };
    const m = this.state.media;
    // 修正越界索引
    if (this.state.image.index >= m.images.length) this.state.image.index = 0;
    if (this.state.mv.file && !m.mv.includes(this.state.mv.file)) {
      this.state.mv.file = m.mv[0] || null;
      this.state.mv.playing = false;
    }
    if (!this.state.mv.file && m.mv.length) this.state.mv.file = m.mv[0];
    if (this.state.music.file && !m.music.includes(this.state.music.file)) {
      this.state.music.file = m.music[0] || null;
      this.state.music.playing = false;
    }
    if (!this.state.music.file && m.music.length) this.state.music.file = m.music[0];
    // PPT 预转：没转过的 deck 在后台先转好，主持人点开的时候不用等
    this._preconvertPpt();
    // 文件被删了还挂着，点「下一项」就会一头撞空，这里顺手摘掉
    const P = this.state.ppt;
    if (P.deck && !m.ppt.includes(P.deck)) {
      P.deck = null; P.slides = []; P.index = 0; P.total = 0; P.status = 'idle'; P.error = '';
    }
    // 预排列表里被删掉的文件也摘掉，序号跟着收
    for (const k of QUEUE_KINDS) {
      const list = m[MEDIA_OF_QUEUE[k]] || [];
      const q = (this.state.queues[k] || []).filter((f) => list.includes(f));
      this.state.queues[k] = q;
      const at = this.state.qat[k];
      this.state.qat[k] = at >= q.length ? q.length - 1 : at;
    }
    // 搭配赛的文件夹名字也一起重扫：现场往 media/match 里丢一个新文件夹，
    // 控制台点一下「重扫媒体」就能看见，不用重启
    this._scanMatchFolders();
    return this.state.media;
  }

  // ---------- 搭配赛 ----------
  _matchRoot() { return path.join(this.mediaRoot, 'match'); }

  /** media/match 下有哪些比赛文件夹，各自有多少张图、多少个视频 */
  _scanMatchFolders() {
    const root = this._matchRoot();
    let dirs = [];
    try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { dirs = []; }
    const out = [];
    for (const d of dirs) {
      // 下划线开头的留给封面缓存和说明，别当比赛
      if (!d.isDirectory() || d.name.startsWith('.') || d.name.startsWith('_')) continue;
      let files = [];
      try { files = fs.readdirSync(path.join(root, d.name)); } catch (e) { files = []; }
      const count = (exts) => files.filter((f) => !f.startsWith('.') && exts.includes(path.extname(f).toLowerCase())).length;
      out.push({ name: d.name, photo: count(IMG_EXT), video: count(VID_EXT) });
    }
    out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    this.state.match.folders = out;
    return out;
  }

  /** 当前选中文件夹的绝对路径。名字是从文件夹列表里挑的，还是再挡一道，别让人从外面写路径进来 */
  _matchDir(folder) {
    const name = String(folder == null ? this.state.match.folder : folder);
    if (!name || name.includes('..') || /[\\/]/.test(name)) return null;
    const dir = path.join(this._matchRoot(), name);
    if (!fs.existsSync(dir)) return null;
    return dir;
  }

  /** 作品封面：照片就是自己；视频先找同名图片，再找整备时截下来的 _cover */
  _matchCoverOf(dir, all, file, kind) {
    if (kind !== 'video') return file;
    const base = file.replace(/\.[^.]+$/, '');
    const same = all.find((f) => !f.startsWith('.') && f !== file
      && f.replace(/\.[^.]+$/, '') === base
      && IMG_EXT.includes(path.extname(f).toLowerCase()));
    if (same) return same;
    for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
      if (fs.existsSync(path.join(dir, '_cover', base + ext))) return '_cover/' + base + ext;
    }
    return '';
  }

  /**
   * 按文件夹重新点一遍作品。
   * 已经投出来的票按编号接回来——整备改了文件名，票不能跟着丢。
   */
  _matchSync(silent, reset) {
    const M = this.state.match;
    const dir = this._matchDir();
    if (!dir) {
      M.works = [];
      M.total = 0;
      M.phase = 'idle';
      M.folder = '';
      if (!silent) this.touch();
      return { ok: false, error: '先选一个比赛文件夹' };
    }
    const exts = M.kind === 'video' ? VID_EXT : IMG_EXT;
    let all = [];
    try { all = fs.readdirSync(dir); } catch (e) { all = []; }
    const files = all.filter((f) => !f.startsWith('.') && !f.startsWith('_') && exts.includes(path.extname(f).toLowerCase()))
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    // 换文件夹或者换类型时不能接着继承上一场的「晋级 / 已淘汰」和票数：
    // 编号都是 001 起的，一继承就会把新比赛开局就砍掉大半
    const old = reset ? new Map() : new Map(M.works.map((w) => [w.no, w]));
    M.works = files.map((file) => {
      const p = parseWorkName(file);
      const prev = p.no ? old.get(p.no) : null;
      return {
        no: p.no,
        name: p.name,
        file,
        cover: this._matchCoverOf(dir, all, file, M.kind),
        alive: prev ? prev.alive : true,
        votes: prev ? prev.votes : 0,
      };
    });
    M.total = M.works.length;
    // 文件夹换了或者还没整备过，就退回没开始的状态
    if (M.phase === 'idle' || M.works.some((w) => !w.no)) {
      if (M.phase === 'showing' || M.phase === 'voting' || M.phase === 'wall' || M.phase === 'award') M.phase = 'idle';
    }
    if (!silent) { this._save(); this.touch(); }
    return { ok: true, count: M.works.length };
  }

  /** 编号补三位：7 写成 007，跟「001-作品名」这个约定对齐 */
  _matchPad(n) {
    return String(n).padStart(3, '0');
  }

  /**
   * 参赛整备：
   *   1）文件本来就带「XXX-作品名」的，照它分配编号
   *   2）没编号（或者编号撞了）的，从还空着的号里随机抽一个，顺手把文件名改成「编号-作品名」
   *   3）视频没有封面的，列出来让控制台去截一帧
   * 改名只发生在 media/match 里这个文件夹，别的地方一概不碰。
   */
  _matchPrep() {
    const M = this.state.match;
    const dir = this._matchDir();
    if (!dir) return { ok: false, error: '先选一个比赛文件夹' };
    this._matchSync(true);
    if (!M.works.length) return { ok: false, error: '这个文件夹里没有' + (M.kind === 'video' ? '视频' : '图片') };

    const taken = new Set();
    const need = [];      // 要补编号的
    for (const w of M.works) {
      if (w.no && !taken.has(w.no)) taken.add(w.no);
      else need.push(w);
    }
    // 空的号：1 到 max(总数, 已有最大编号) 之间还没人占的
    const maxNo = Math.max(M.works.length, M.works.reduce((a, w) => Math.max(a, w.no || 0), 0));
    const freePool = [];
    for (let i = 1; i <= Math.min(999, Math.max(maxNo, M.works.length)); i++) {
      if (!taken.has(i)) freePool.push(i);
    }
    for (let i = freePool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [freePool[i], freePool[j]] = [freePool[j], freePool[i]];
    }

    let renamed = 0;
    const failed = [];
    for (const w of need) {
      const no = freePool.pop();
      if (!no) { failed.push(w.name); continue; }
      const ext = path.extname(w.file);
      const want = this._matchPad(no) + '-' + (w.name || '未命名') + ext;
      let target = want;
      // 目标名被别的东西占了就往后面挂个 -2，别把已有文件覆盖掉
      let k = 2;
      while (fs.existsSync(path.join(dir, target)) && target !== w.file) {
        target = want.replace(new RegExp(ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'), '-' + k + ext);
        k += 1;
      }
      try {
        if (target !== w.file) {
          fs.renameSync(path.join(dir, w.file), path.join(dir, target));
          renamed += 1;
          w.file = target;
        }
        w.no = no;
        w.name = parseWorkName(w.file).name;
      } catch (e) {
        failed.push(w.name);
      }
    }

    this._matchSync(true);
    const covers = M.works.filter((w) => M.kind === 'video' && !w.cover).map((w) => ({ no: w.no, name: w.name, file: w.file }));
    this._matchCoverAsked = covers;
    M.phase = 'prep';
    M.round = -1;
    M.result = [];
    M.history = [];
    M.note = '整备完成：' + M.works.length + ' 个作品'
      + (renamed ? '，改了 ' + renamed + ' 个文件名' : '')
      + (covers.length ? '，' + covers.length + ' 个视频要截封面' : '');
    this._save();
    this.touch();
    return { ok: true, total: M.works.length, renamed, failed, needCovers: covers, match: this.matchView() };
  }

  /** 覆盖封面（控制台截好一帧传上来，走 server 的 /api/match/cover 落到这里） */
  _matchSetCover(file, cover) {
    const M = this.state.match;
    const w = M.works.find((x) => x.file === file);
    if (!w) return { ok: false, error: '没有这个作品' };
    w.cover = cover;
    // 一张一张传上来，每传一张就把进度写回 note，主持人不用猜还剩几个
    if (M.kind === 'video') {
      const got = M.works.filter((x) => x.cover).length;
      M.note = '封面 ' + got + ' / ' + M.works.length + ' 个视频';
    }
    this._save();
    this.touch();
    return { ok: true };
  }

  /** 本轮还有资格的作品，展示和投票都按这个走 */
  _matchAlive() {
    return this.state.match.works.filter((w) => w.alive);
  }

  /** 按票数排序：票多的在前，同票按编号小的在前，看着不乱跳 */
  _matchSorted(list) {
    return list.slice().sort((a, b) => (b.votes - a.votes) || (a.no - b.no));
  }

  _matchResetVotes() {
    const M = this.state.match;
    for (const w of M.works) w.votes = 0;
    this.matchBallots = Object.create(null);
    M.vote = { open: false, closesAt: 0, remain: 0, total: 0, ballots: 0, dm: { accepted: 0, dup: 0, outsider: 0, invalid: 0, over: 0, cheat: 0 } };
    M.result = [];
  }

  // ---------- 搭配赛投票存档 ----------
  /** 存档目录：data/match-archive/<文件夹名>.json。一份比赛一个文件，按场次和轮次排好 */
  _matchArchiveDir() { return path.join(this.root, 'data', 'match-archive'); }

  _matchArchiveName(folder) {
    // 文件夹名来自 media/match 下真实目录，这里只防一手路径符号，别把文件写到外面去
    const safe = String(folder || 'match').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^\.+/, '').slice(0, 60) || 'match';
    return path.join(this._matchArchiveDir(), safe + '.json');
  }

  _matchNewRunId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  _matchArchiveRead(folder) {
    try {
      const raw = JSON.parse(fs.readFileSync(this._matchArchiveName(folder), 'utf8'));
      const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.rounds) ? raw.rounds : []);
      return list.filter((x) => x && typeof x === 'object');
    } catch (e) { return []; }
  }

  /**
   * 把这一轮投票落盘。收票后自动调一次，不用主持人操心。
   * 同一场同一轮重复收票（点了两次「结束并统计」）就替换上一条，别存两份打架的数据。
   */
  _matchArchiveRound() {
    const M = this.state.match;
    if (!M.folder || M.round < 0) return null;
    const at = Date.now();
    if (!M.runId) M.runId = this._matchNewRunId();
    const ballots = this.matchBallots || Object.create(null);
    const entry = {
      id: at.toString(36) + '-' + Math.random().toString(36).slice(2, 6),
      runId: M.runId,
      folder: M.folder,
      kind: M.kind,
      round: M.round,
      at,
      quota: M.rounds[M.round] || 1,
      perVote: M.perVote,
      onlyWl: !!M.onlyWl,
      allowRepeat: !!M.allowRepeat,
      total: M.vote.total,
      ballots: M.vote.ballots,
      dm: Object.assign({}, M.vote.dm),
      items: (M.result || []).map((r, i) => ({ no: r.no, name: r.name, votes: r.votes, rank: i + 1, next: !!r.next })),
      // 明细：谁投了哪几个编号。弹幕里只有昵称，作弊票单独标出来，公示时一眼能认
      detail: Object.keys(ballots).slice(0, 2000).map((k) => {
        const b = ballots[k] || {};
        return { name: String(b.name || '').slice(0, 16), cheat: !!b.cheat, picks: (b.picks || []).slice(0, 40), at: b.at || 0 };
      }),
    };
    const list = this._matchArchiveRead(M.folder);
    const same = list.findIndex((x) => x.runId === entry.runId && x.round === entry.round);
    if (same >= 0) list[same] = entry; else list.push(entry);
    try {
      fs.mkdirSync(this._matchArchiveDir(), { recursive: true });
      fs.writeFileSync(this._matchArchiveName(M.folder), JSON.stringify({ folder: M.folder, updatedAt: at, rounds: list }, null, 2), 'utf8');
    } catch (e) {
      console.log('[match] 投票存档写不进去：' + e.message);
    }
    // 控制台那一栏只需要索引，明细留在磁盘上。索引从磁盘整份重算，
    // 重启过之后「导出本轮」也还指得到最近那一轮
    M.roundLogs = this._matchLogIndex(M.folder);
    return entry;
  }

  /** 存档索引：控制台只显示轮次和票数，明细不往快照里塞 */
  _matchLogIndex(folder) {
    return this._matchArchiveRead(folder).slice(-20).map((x) => ({
      id: x.id, runId: x.runId, round: x.round, at: x.at,
      total: Number(x.total) || 0, ballots: Number(x.ballots) || 0,
      inCount: (x.items || []).length,
      outCount: (x.items || []).filter((y) => y && y.next).length,
    }));
  }

  /** 本地时间，CSV 里看着顺眼（不用 ISO 那个 T/Z） */
  _fmtTime(ms) {
    const d = new Date(Number(ms) || Date.now());
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
      + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  /**
   * 导出投票存档成 CSV（带 BOM，Excel 双击不乱码）。
   * opt.id 给某一条就只导这一轮，不给就整份导。
   * 上半张是各轮名次，下半张是投票明细，两段中间空一行。
   */
  matchArchiveCsv(folder, opt) {
    opt = opt || {};
    const f = String(folder || '').trim();
    if (!f) return { ok: false, error: '没说是哪一项比赛' };
    let list = this._matchArchiveRead(f);
    if (opt.id) list = list.filter((x) => x.id === opt.id);
    if (!list.length) return { ok: false, error: '这一项比赛还没有投票存档，先收一次票' };
    list = list.slice().sort((a, b) => (a.at - b.at) || (a.round - b.round));

    const q = (v) => {
      const s = String(v == null ? '' : v);
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const line = (arr) => arr.map(q).join(',') + '\r\n';
    const kindText = (k) => (k === 'video' ? '视频赛' : '照片赛');
    let csvText = '';
    csvText += line(['搭配赛投票存档']);
    csvText += line(['比赛文件夹', f]);
    csvText += line(['类型', kindText(list[0].kind)]);
    csvText += line(['导出时间', this._fmtTime(Date.now())]);
    csvText += '\r\n';
    csvText += line(['轮次', '收票时间', '晋级名额', '每人票数', '白名单筛选', '可重复投', '编号', '作品', '票数', '名次', '结果']);
    for (const r of list) {
      const items = Array.isArray(r.items) ? r.items : [];
      for (const it of items) {
        csvText += line([
          '第 ' + (r.round + 1) + ' 轮', this._fmtTime(r.at), r.quota, r.perVote,
          r.onlyWl ? '开' : '关', r.allowRepeat ? '开' : '关',
          this._matchPad(it.no), it.name, it.votes || 0, it.rank || '',
          it.next ? '晋级' : (it.votes > 0 ? '淘汰' : '0 票淘汰'),
        ]);
      }
      if (!items.length) csvText += line(['第 ' + (r.round + 1) + ' 轮', this._fmtTime(r.at), r.quota, r.perVote, '', '', '', '（这轮没有作品）', 0, '', '']);
    }
    csvText += '\r\n';
    csvText += line(['投票明细']);
    csvText += line(['轮次', '投票人', '彩排票', '投的编号', '投票时间']);
    for (const r of list) {
      const ds = Array.isArray(r.detail) ? r.detail : [];
      for (const d of ds) {
        csvText += line([
          '第 ' + (r.round + 1) + ' 轮', d.name || '（没留昵称）', d.cheat ? '是' : '',
          (d.picks || []).map((n) => this._matchPad(n)).join(' '), this._fmtTime(d.at),
        ]);
      }
      if (!ds.length) csvText += line(['第 ' + (r.round + 1) + ' 轮', '（这轮没人投）', '', '', '']);
    }
    const stamp = this._fmtTime(Date.now()).replace(/[-: ]/g, '').slice(0, 12);
    return { ok: true, csv: '\uFEFF' + csvText, name: '搭配赛-' + f + '-' + stamp + '.csv' };
  }

  /** 开始（或重开）第一轮展示 */
  _matchStart() {
    const M = this.state.match;
    if (!this._matchDir()) return { ok: false, error: '先选一个比赛文件夹' };
    if (!M.works.length) return { ok: false, error: '这个文件夹里还没有作品' };
    if (M.works.some((w) => !w.no)) return { ok: false, error: '还有作品没编号，先点「参赛整备」' };
    if (!M.rounds.length) return { ok: false, error: '先设赛程，比如 50、30、10、3、1' };
    const alive = this._matchAlive();
    if (!alive.length) {
      // 一轮都没走过就全都在场上
      for (const w of M.works) w.alive = true;
    }
    if (M.round < 0) M.round = 0;
    // 从第一轮起就是新的一场：换一个场次号，存档里跟上一场分得开
    if (!M.runId || M.round === 0) M.runId = this._matchNewRunId();
    this._matchResetVotes();
    M.finished = false;
    M.podium = [];
    M.phase = 'showing';
    M.showAt = 0;
    M.showNo = this._matchAlive()[0].no;
    this._matchTickAt = Date.now();
    M.note = '第 ' + (M.round + 1) + ' 轮展示开始，' + this._matchAlive().length + ' 个作品上场';
    this.state.scene = 'match';
    this._save();
    this.touch();
    return { ok: true, match: this.matchView() };
  }

  /** 展示往前走一格；走到头就自动落到瀑布墙 */
  _matchAdvance(dir) {
    const M = this.state.match;
    const alive = this._matchAlive();
    if (!alive.length) return { ok: false, error: '本轮没有作品' };
    let at = (M.showAt | 0) + (dir | 0 || 1);
    if (at >= alive.length) {
      M.phase = 'wall';
      M.showAt = -1;
      M.note = '展示完毕，瀑布墙走起';
      this._matchTickAt = Date.now();
      this.touch();
      return { ok: true, atWall: true };
    }
    if (at < 0) at = 0;
    M.showAt = at;
    M.showNo = alive[at].no;
    this._matchTickAt = Date.now();
    this.touch();
    return { ok: true, at, no: M.showNo };
  }

  _matchWall() {
    const M = this.state.match;
    if (M.phase === 'idle') return { ok: false, error: '还没开始，先点「开始展示」' };
    M.phase = 'wall';
    M.showAt = -1;
    M.note = '切到瀑布墙';
    this.touch();
    return { ok: true };
  }

  /**
   * 开票。票数是按轮独立的：每开一次就把本轮的票清零重来。
   * secs 给了就到点自动收，没给就等主持人手动结束。
   */
  _matchVoteOpen(secs) {
    const M = this.state.match;
    if (M.phase !== 'wall' && M.phase !== 'result' && M.phase !== 'award') return { ok: false, error: '还没到投票这一步，先让大家看完作品' };
    this._matchResetVotes();
    const n = Math.max(1, Math.min(20, Number(M.perVote) || 1));
    M.perVote = n;
    M.vote.open = true;
    M.vote.closesAt = secs ? Date.now() + secs * 1000 : 0;
    M.phase = 'voting';
    M.note = '第 ' + (M.round + 1) + ' 轮投票开始，每人 ' + n + ' 票';
    this.touch();
    return { ok: true, match: this.matchView() };
  }

  /** 收票：按票数排好放上得分墙。谁晋级不在这里定，点「下一轮」才落定 */
  _matchVoteClose() {
    const M = this.state.match;
    if (!M.vote.open && M.phase !== 'voting') return { ok: false, error: '现在没在投票' };
    M.vote.open = false;
    M.vote.closesAt = 0;
    const alive = this._matchAlive();
    const sorted = this._matchSorted(alive);
    const quota = M.rounds[M.round] || 1;
    // 0 票的一律不晋级：名额空着就空着，不拿 0 票的往上顶
    M.result = sorted.map((w, i) => ({
      no: w.no, name: w.name, votes: w.votes, cover: w.cover, next: w.votes > 0 && i < quota,
    }));
    M.sortDesc = true;
    M.phase = 'result';
    const nNext = M.result.filter((r) => r.next).length;
    M.note = '投票结束，' + M.vote.total + ' 票，' + M.vote.ballots + ' 人投了；'
      + nNext + ' 个作品晋级' + (nNext < quota ? '（0 票不补位，名额空 ' + (quota - nNext) + ' 个）' : '');
    // 每轮投票都存一份，赛后要公示、要复盘都从这里导
    this._matchArchiveRound();
    this.touch();
    return { ok: true, match: this.matchView() };
  }

  /** 落定晋级，开下一轮 */
  _matchNextRound() {
    const M = this.state.match;
    if (M.phase !== 'result') return { ok: false, error: '这一轮还没结束' };
    if (M.finished) return { ok: false, error: '赛程已经走完了' };
    const alive = this._matchSorted(this._matchAlive());
    const quota = M.rounds[M.round] || 1;
    // 0 票的淘汰，晋级只从有票的里面按名次取，不够就少晋几个
    const winners = alive.filter((w) => w.votes > 0).slice(0, quota);
    if (!winners.length) {
      return {
        ok: false,
        error: '本轮一个作品都没得票，按规则 0 票不晋级。先看看投票开没开、有没有人发编号；实在没人投就重开这一轮',
      };
    }
    const keep = new Set(winners.map((w) => w.no));
    for (const w of M.works) w.alive = keep.has(w.no);
    M.history.push({
      round: M.round,
      in: alive.length,
      out: winners.length,
      winners: winners.map((w) => ({ no: w.no, name: w.name, votes: w.votes })),
      at: Date.now(),
    });
    const last = M.round >= M.rounds.length - 1 || winners.length <= 1;
    if (last) {
      M.finished = true;
      // 收尾这一轮的名次得整份留着：冠军、亚军、季军都在里头，
      // 以前只留晋级的那个，得分墙最后一屏就剩一张卡，颁奖画面也没数据可用
      M.result = alive.map((w, i) => ({
        no: w.no, name: w.name, votes: w.votes, cover: w.cover,
        next: w.votes > 0 && i < 3,
      }));
      // 前三甲只从有票的里面取：0 票的不上台，这是跟晋级规则同一套
      M.podium = M.result.filter((w) => w.votes > 0).slice(0, 3)
        .map((w, i) => ({ no: w.no, name: w.name, votes: w.votes, cover: w.cover, rank: i + 1 }));
      // 冠军出来这一刻就是颁奖那一刻：直接切成颁奖画面，主持人再点「得分墙」才回去看名次
      M.phase = M.podium.length ? 'award' : 'result';
      M.note = winners.length === 1
        ? '冠军：' + this._matchPad(winners[0].no) + ' ' + winners[0].name + '，颁奖画面已经上屏'
        : '赛程走完了，前三甲：' + M.podium.map((w) => this._matchPad(w.no) + ' ' + w.name).join('、');
      this._save();
      this.touch();
      return { ok: true, finished: true, match: this.matchView() };
    }
    M.round += 1;
    this._matchResetVotes();
    M.phase = 'showing';
    M.showAt = 0;
    M.showNo = this._matchAlive()[0].no;
    this._matchTickAt = Date.now();
    M.note = '第 ' + (M.round + 1) + ' 轮开始，' + winners.length + ' 个作品晋级'
      + (winners.length < quota ? '（0 票不补位，名额空 ' + (quota - winners.length) + ' 个）' : '');
    this._save();
    this.touch();
    return { ok: true, match: this.matchView() };
  }

  /**
   * 颁奖画面：赛程走完后把冠军和前三甲单独放到大屏上。
   * 只切展示，不动票数，来回切多少次都行——主持人现场常常是「先看得分墙，再颁奖」。
   */
  _matchAward(on) {
    const M = this.state.match;
    if (on === false) {
      if (M.phase !== 'award') return { ok: false, error: '现在没在颁奖画面上' };
      M.phase = 'result';
      M.note = '回到得分墙';
      this.touch();
      return { ok: true, match: this.matchView() };
    }
    if (!M.finished) return { ok: false, error: '赛程还没走完，先落定最后一轮' };
    if (!M.podium || !M.podium.length) return { ok: false, error: '没有名次数据，先点一次「落定晋级」再颁奖' };
    M.phase = 'award';
    M.showAt = -1;
    M.awardAt = Date.now();
    const top = M.podium[0];
    M.note = '颁奖画面 · 冠军 ' + this._matchPad(top.no) + ' ' + top.name;
    this.touch();
    return { ok: true, match: this.matchView() };
  }

  _matchStop() {
    const M = this.state.match;
    M.phase = 'idle';
    M.vote.open = false;
    M.showAt = -1;
    M.note = '已停下';
    this.touch();
    return { ok: true };
  }

  /**
   * 弹幕投搭配赛的票。
   * 一条弹幕里可以写好几个编号：「001」「001 005」「1、3」都认。
   * 每人每轮有配额，超了就丢掉后面的——但控制台发的那条（作弊）不设上限，
   * 彩排时一个人也能把整轮流程跑通。
   * allowRepeat 开着时，同一个作品能收同一个人的多票（想堆票、投票不限制作品时用）。
   */
  castMatchBallot(text, name, uid, meta) {
    meta = meta || {};
    const M = this.state.match;
    if (!M.vote.open || M.phase !== 'voting') return { took: false, why: 'closed' };
    const aliveNos = new Set(this._matchAlive().map((w) => w.no));
    const repeat = !!M.allowRepeat;
    const picks = [];
    const re = /\d{1,3}/g;
    let m;
    const s = String(text || '');
    while ((m = re.exec(s))) {
      const n = parseInt(m[0], 10);
      if (!aliveNos.has(n)) continue;
      // 不允许重复投时，一条里写两遍也只算一次；允许时两遍就是两票
      if (!repeat && picks.includes(n)) continue;
      picks.push(n);
    }
    if (!picks.length) {
      M.vote.dm.invalid += 1;
      return { took: false, why: 'invalid' };
    }
    const cheat = !!meta.cheat;
    // 白名单筛选：开了之后名单外的人发编号不算票，但也不当无效票，
    // 单独记一笔「名单外」，主持人复盘时看得见挡了多少
    if (M.onlyWl && !cheat && !this._rosterOk(uid, name)) {
      M.vote.dm.outsider += 1;
      this._voteTouch();
      return { took: false, why: 'outsider' };
    }
    const key = cheat
      ? 'cheat:' + Math.random().toString(36).slice(2, 8)
      : (String(uid || '').trim() || ('n:' + String(name || '').trim().toLowerCase()));
    const quota = Math.max(1, Math.min(20, Number(M.perVote) || 1));
    let slot = this.matchBallots[key];
    if (!slot) {
      slot = this.matchBallots[key] = { picks: [], at: Date.now(), name: String(name || '').slice(0, 12), cheat };
    }
    const room = cheat ? Infinity : quota - slot.picks.length;
    // 不允许重复投时，已经投过的作品不再收；允许时只卡剩余票数
    const take = (repeat ? picks : picks.filter((n) => !slot.picks.includes(n)))
      .slice(0, room === Infinity ? picks.length : Math.max(0, room));
    if (!take.length) {
      M.vote.dm.over += 1;
      return { took: false, why: 'over' };
    }
    for (const n of take) {
      slot.picks.push(n);
      const w = M.works.find((x) => x.no === n);
      if (w) w.votes += 1;
    }
    slot.at = Date.now();
    M.vote.total += take.length;
    M.vote.ballots = Object.keys(this.matchBallots).length;
    if (cheat) M.vote.dm.cheat += 1;
    else M.vote.dm.accepted += 1;
    this._save();
    this._voteTouch();
    return { took: true, why: 'ok', picks: take };
  }

  /** 给控制台和大屏看的搭配赛视图：作品别一条条全推给大屏以外的场景 */
  matchView() {
    const M = this.state.match;
    const alive = this._matchAlive();
    return {
      kind: M.kind, folder: M.folder, folders: M.folders, rounds: M.rounds, round: M.round,
      perVote: M.perVote, hold: M.hold, anim: M.anim, phase: M.phase, total: M.total,
      onlyWl: !!M.onlyWl, allowRepeat: !!M.allowRepeat,
      showAt: M.showAt, showNo: M.showNo, finished: !!M.finished, note: M.note,
      sortDesc: M.sortDesc, result: M.result, history: M.history, roundLogs: M.roundLogs,
      podium: M.podium, awardAt: M.awardAt || 0,
      aliveCount: alive.length,
      vote: Object.assign({}, M.vote, { remain: M.vote.closesAt ? Math.max(0, M.vote.closesAt - Date.now()) : 0 }),
      works: M.works.map((w) => ({ no: w.no, name: w.name, file: w.file, cover: w.cover, alive: w.alive, votes: w.votes })),
    };
  }

  // ---------- PPT 预转 ----------
  // 开场前把 media/ppt 里的 pptx 在后台先转成图，主持人点开就不用干等。
  // 一次只转一个（PowerPoint 的 COM 经不起并发），失败的这场活动内不重试。
  _preconvertPpt() {
    if (!this._pptPreQueue) { this._pptPreQueue = []; this._pptPreRunning = false; this._pptPreFailed = {}; }
    const decks = this.state.media.ppt.filter((d) => !d.endsWith('/') && PPT_EXT.includes(path.extname(d).toLowerCase()));
    for (const deck of decks) {
      const srcFile = path.join(this.mediaRoot, 'ppt', deck);
      // 失败过的这场不再反复试；但文件改过（大小或时间变了）就再给一次机会
      if (this._pptPreFailed[deck] && this._pptPreFailed[deck] === pptconv.stampOf(srcFile)) continue;
      const dir = pptconv.cacheDirOf(this.mediaRoot, deck);
      if (pptconv.readManifest(dir, srcFile, deck)) continue;  // 缓存还好好的
      if (!this._pptPreQueue.includes(deck)) this._pptPreQueue.push(deck);
    }
    this._pptPreNext();
  }

  _pptPreNext() {
    if (this._pptPreRunning) return;
    const deck = this._pptPreQueue.shift();
    if (!deck) return;
    this._pptPreRunning = true;
    console.log('[ppt] 预转 ' + deck);
    this._convertDeck(deck)
      .then((r) => {
        console.log('[ppt] 预转' + (r && r.ok ? '完成（' + r.slides.length + ' 页）' : '失败：' + ((r && r.error) || '不知道为啥')));
        if (!r || !r.ok) this._pptPreFailed[deck] = pptconv.stampOf(path.join(this.mediaRoot, 'ppt', deck));
      })
      .catch(() => { this._pptPreFailed[deck] = pptconv.stampOf(path.join(this.mediaRoot, 'ppt', deck)); })
      .then(() => {
        this._pptPreRunning = false;
        this._pptPreNext();
      });
  }

  /**
   * 转一个 deck，返回 Promise<结果>。同一个 deck 同一时间只转一份：
   * 后台预转和主持人点开放大可能撞上同一个文件，PowerPoint 那个接口经不起两个一起跑，
   * 后开的还会把先开的导出图清掉。谁先来谁转，后来的等同一份结果。
   */
  _convertDeck(deck) {
    if (!this._pptJobs) this._pptJobs = new Map();
    const running = this._pptJobs.get(deck);
    if (running) return running;
    const srcFile = path.join(this.mediaRoot, 'ppt', deck);
    const dir = pptconv.cacheDirOf(this.mediaRoot, deck);
    const job = pptconv.convert(srcFile, dir, deck).then((r) => {
      this._pptJobs.delete(deck);
      return r;
    }, (e) => {
      this._pptJobs.delete(deck);
      return { ok: false, error: (e && e.message) || '转图失败', slides: [] };
    });
    this._pptJobs.set(deck, job);
    return job;
  }

  // ---------- PPT ----------
  /** 打开一个 PPT：有缓存直接用，没有就后台转，转完自己推一次状态 */
  _openDeck(deck, slide) {
    const S = this.state;
    if (!deck) return { ok: false, error: '先选一个 PPT' };
    if (!S.media.ppt.includes(deck)) return { ok: false, error: 'media/ppt 里没有这个文件' };
    const at = Math.max(0, Number(slide) || 0);

    if (deck.endsWith('/')) {
      // 图片文件夹那种，不用转，直接列
      const base = deck.slice(0, -1);
      const files = scanDir(path.join(this.mediaRoot, 'ppt', base), IMG_EXT);
      if (!files.length) return { ok: false, error: '这个文件夹里没有图片' };
      S.ppt = {
        deck, index: Math.min(at, files.length - 1), total: files.length, status: 'idle', error: '',
        slides: files.map((f) => 'ppt/' + base + '/' + f),
      };
      return { ok: true, deck, total: files.length, index: S.ppt.index };
    }

    const srcFile = path.join(this.mediaRoot, 'ppt', deck);
    const dir = pptconv.cacheDirOf(this.mediaRoot, deck);
    const man = pptconv.readManifest(dir, srcFile, deck);
    if (man) {
      S.ppt = {
        deck, index: Math.min(at, man.slides.length - 1), total: man.slides.length, status: 'idle', error: '',
        slides: man.slides.map((n) => 'ppt/.slides/' + pptconv.hashOf(deck) + '/' + n),
      };
      return { ok: true, deck, total: S.ppt.total, index: S.ppt.index, cached: true };
    }

    // 没缓存：先占位，免得主持人盯着黑屏不知道在干嘛
    // 正在转的就别再起一份了，点第二下只是想知道「好了没」
    if (S.ppt.deck === deck && S.ppt.status === 'converting') return { ok: true, deck, converting: true };
    S.ppt = { deck, index: 0, total: 0, slides: [], status: 'converting', error: '' };
    this._convertDeck(deck).then((r) => {
      // 转的过程中主持人可能已经换另一个 PPT 了，那就别把结果盖回去
      if (this.state.ppt.deck !== deck) return;
      if (!r.ok) {
        this.state.ppt.status = 'error';
        this.state.ppt.error = r.error || '转图失败';
        this.state.ppt.slides = [];
        this.state.ppt.total = 0;
        this.touch();
        return;
      }
      this.state.ppt.slides = r.slides.map((n) => 'ppt/.slides/' + pptconv.hashOf(deck) + '/' + n);
      this.state.ppt.total = r.slides.length;
      this.state.ppt.index = Math.min(at, r.slides.length - 1);
      this.state.ppt.status = 'idle';
      this.state.ppt.error = '';
      this._save();
      this.touch();
    });
    return { ok: true, deck, converting: true };
  }

  _pptStep(step) {
    const P = this.state.ppt;
    if (!P.deck) return { ok: false, error: '先在上面的清单里点一个 PPT' };
    if (!P.total) return { ok: false, error: P.status === 'converting' ? '还在转图，等两秒' : '这个 PPT 还没有页面' };
    P.index = Math.max(0, Math.min(P.total - 1, P.index + step));
    this.state.scene = 'ppt';
    this._save();
    this.touch();
    return { ok: true, index: P.index, total: P.total };
  }

  // ---------- 边框皮肤 ----------
  /**
   * 扫 media/skins。文件名就是名字；想改名/设默认透明度，就放一个同名 .json：
   *   {"title": "描金·暖金", "opacity": 0.95}
   * 一张图 = 一套皮肤，中间必须透明，这样底下内容能透出来。
   */
  refreshSkins() {
    const S = this.state.skin;
    const files = scanDir(this.skinRoot, SKIN_EXT);
    S.list = files.map((f) => {
      let title = f.replace(/\.[^.]+$/, '').replace(/^\d+[_\-.\s]*/, '');
      let opacity;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(this.skinRoot, f.replace(/\.[^.]+$/, '') + '.json'), 'utf8'));
        if (meta && meta.title) title = String(meta.title).slice(0, 20);
        if (meta && typeof meta.opacity === 'number') opacity = Math.max(0, Math.min(1, meta.opacity));
      } catch (e) { /* 没有同名 json 就按文件名来 */ }
      return { file: f, title, opacity };
    });
    if (!S.list.some((x) => x.file === S.current)) {
      // 皮肤文件被删了，或者第一次跑：没手动关过就默认挂第一张
      S.current = this._skinOff || !S.list.length ? '' : S.list[0].file;
    }
    console.log('[store] 边框皮肤 ' + S.list.length + ' 个，当前 ' + (S.current || '不用'));
    return S.list;
  }

  // ---------- 节目单 ----------
  _loadPlaylist() {
    try {
      const f = path.join(this.root, 'config', 'playlist.json');
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.items) ? raw.items : []);
      // 老节目单里那些备注、图名、抽奖人数一概不带了：
      // 现在一项就是「名字 + 模块」，参数各回各的页面调，读进来顺手把旧字段丢掉
      this.playlist = list
        .filter((it) => it && typeof it === 'object')
        .slice(0, 80)
        .map((it) => ({
          title: String(it.title || '').slice(0, 30),
          kind: String(it.kind || 'standby').toLowerCase(),
        }));
    } catch (e) {
      this.playlist = [];
    }
    if (this.state.program.index >= this.playlist.length) this.state.program.index = this.playlist.length - 1;
    this._syncProgramView();
    return this.playlist;
  }

  /**
   * 把内存里的节目单写回 config/playlist.json。
   * 只在控制台增删改节目单时调，读取还是走 _loadPlaylist。
   */
  _writePlaylist() {
    try {
      const f = path.join(this.root, 'config', 'playlist.json');
      const out = {
        _readme: '节目单。一项只有 title（名字）和 kind（用哪个模块），控制台按「下一项」就按这个顺序走。kind 可选：standby / danmaku / live / image / mv / music / ppt / draw / vote / quiz / board / black。',
        items: this.playlist,
      };
      fs.writeFileSync(f, JSON.stringify(out, null, 2) + '\n', 'utf8');
      return true;
    } catch (e) {
      console.error('[store] 节目单写不进去', e.message);
      return false;
    }
  }

  /**
   * 节目单的一项只有两个东西：叫什么、用哪个模块。
   * 具体放几张图、抽几个人、出什么题，都归那个模块自己的页面管，
   * 节目单只排顺序，排起来才快。
   */
  _newProgramItem(kind) {
    return { title: KIND_DEFAULT_TITLE[kind] || '新的一项', kind };
  }

  _syncProgramView() {
    const P = this.state.program;
    P.total = this.playlist.length;
    P.items = this.playlist.map((it, i) => ({
      i,
      title: it.title || '第 ' + (i + 1) + ' 项',
      kind: it.kind || 'standby',
    }));
    // 正在播的节目名单独存，节目单被改后历史项不会突然改标题
    if (P.index >= 0 && this.playlist[P.index]) {
      P.title = this.playlist[P.index].title || '';
      P.kind = this.playlist[P.index].kind || '';
    } else {
      P.title = ''; P.kind = '';
    }
    return P;
  }

  /** 在媒体列表里按名字找，先精确、再不区分扩展名的包含匹配 */
  _findFile(list, name) {
    if (!name) return null;
    const n = String(name).trim();
    if (list.includes(n)) return n;
    const bare = n.replace(/\.[^.]+$/, '').toLowerCase();
    return list.find((f) => f.toLowerCase() === bare || f.toLowerCase().includes(bare)) || null;
  }

  /** 播某个文件：四个模块各走各的，返回 {ok, error} */
  _playFile(kind, file) {
    const S = this.state;
    if (kind === 'image') {
      const i = (S.media.images || []).indexOf(file);
      if (i < 0) return { ok: false, error: '图片清单里没有这张' };
      S.image.index = i;
      S.scene = 'image';
      this._imgTickAt = Date.now();
      return { ok: true };
    }
    if (kind === 'mv') {
      if (!(S.media.mv || []).includes(file)) return { ok: false, error: '视频清单里没有这个' };
      S.mv.file = file; S.mv.playing = true; S.mv.seekTo = 0; S.scene = 'mv';
      return { ok: true };
    }
    if (kind === 'music') {
      if (!(S.media.music || []).includes(file)) return { ok: false, error: '音乐清单里没有这首' };
      S.music.file = file; S.music.playing = true;
      // 只有屏上没画面时才把唱片推上去：现场很常见的是背景音乐配着图片 / PPT 走
      if (!['image', 'mv', 'ppt'].includes(S.scene)) S.scene = 'music';
      return { ok: true };
    }
    if (kind === 'ppt') {
      const r = this._openDeck(file, 0);
      if (r && r.ok) S.scene = 'ppt';
      return r;
    }
    return { ok: false, error: '不认识的模块 ' + kind };
  }

  /** 预排列表走一格。到头停住不循环：按不动了，主持人就知道排的放完了 */
  _queueStep(kind, step) {
    const S = this.state;
    const q = S.queues[kind] || [];
    if (!q.length) return { ok: false, error: '预排列表还是空的，先用下拉框往里加几项' };
    let at = S.qat[kind];
    if (at < 0) at = step > 0 ? -1 : 0;
    let n = at + step;
    if (n < 0) n = 0;
    if (n > q.length - 1) n = q.length - 1;
    const r = this._playFile(kind, q[n]);
    if (!r || r.ok === false) return r || { ok: false, error: '这一项播不了' };
    const moved = n !== at;
    S.qat[kind] = n;
    this._save();
    this.touch();
    return { ok: true, index: n, total: q.length, file: q[n], atEnd: !moved };
  }

  /** 执行一个节目条目 */
  _applyProgram(item) {
    const kind = item.kind || 'standby';
    const S = this.state;
    const note = [];
    switch (kind) {
      case 'standby':
      case 'danmaku':
      case 'board':
        this.command('set_scene', { scene: kind });
        break;
      case 'live': {
        // 直播流连线。B 站没房间号、链接没填，都等于没东西可投，别把大屏切成黑的
        const st = this.state.streams;
        if (st.source === 'bili' && !this.bili.roomId) { note.push('直播流选的 B 站直播间还没填房间号'); break; }
        if (st.source === 'url' && !st.url) { note.push('直播流选的自定义链接还没填地址'); break; }
        this.command('set_scene', { scene: 'live' });
        break;
      }
      case 'black':
        this.command('panic', { mode: 'black' });
        break;
      case 'image': {
        // 就算目录是空的，画面也得切过去：按了「下一项」屏上没反应，主持人只会以为卡了
        this.command('set_scene', { scene: 'image' });
        if (!S.media.images.length) { note.push('图片目录是空的，往 media/images 里放图'); break; }
        // 排过预排列表就按排的走，没排就按目录顺序
        if ((S.queues.image || []).length) this._queueStep('image', 1);
        else this.command('image', { action: 'next' });
        this.command('image', { action: 'autoplay', on: true });
        break;
      }
      case 'mv': {
        this.command('set_scene', { scene: 'mv' });
        if (!S.media.mv.length) { note.push('视频目录是空的，往 media/mv 里放片子'); break; }
        if ((S.queues.mv || []).length) this._queueStep('mv', 1);
        else {
          this.command('mv', { action: 'next' });
          this.command('mv', { action: 'play' });
        }
        break;
      }
      case 'music': {
        this.command('set_scene', { scene: 'music' });
        if (!S.media.music.length) { note.push('音乐目录是空的，往 media/music 里放曲子'); break; }
        if ((S.queues.music || []).length) this._queueStep('music', 1);
        else {
          this.command('music', { action: 'next' });
          this.command('music', { action: 'play' });
        }
        break;
      }
      case 'ppt': {
        this.command('set_scene', { scene: 'ppt' });
        if (!S.media.ppt.length) { note.push('PPT 目录是空的，把 pptx 放进 media/ppt'); break; }
        if ((S.queues.ppt || []).length) {
          this._queueStep('ppt', 1);
        } else {
          const cur = S.ppt.deck;
          const i = (S.media.ppt || []).indexOf(cur);
          const next = S.media.ppt[(i + 1 + S.media.ppt.length) % S.media.ppt.length];
          const r = this._openDeck(next, 0);
          if (!r.ok) note.push(r.error || '打不开这个 PPT');
        }
        break;
      }
      case 'draw': {
        // 抽几个人、排了几轮，在抽奖页管；节目单只负责把画面切过去
        this.command('set_scene', { scene: 'draw' });
        break;
      }
      case 'vote': {
        // 题库里排了套题就按顺序取下一套直接开票；没排题库就照旧，投票页设过题才开
        const V = S.vote;
        if (V.bank && V.bank.length) {
          this.command('vote', { action: 'bank_next' });
          this.command('vote', { action: 'open' });
          break;
        }
        if ((S.vote.options || []).length) this.command('vote', { action: 'open' });
        else { this.command('set_scene', { scene: 'vote' }); note.push('投票还没设题，先去投票页填题目和选项，或先存几套进题库'); }
        break;
      }
      case 'quiz': {
        // 题库有下一题就往下一题走，否则重亮当前这题；答题和判分都在竞猜页
        const bank = S.quiz.bank || [];
        let r = { ok: false };
        if (bank.length) r = this.command('quiz', { action: 'next' });
        if (!r.ok) r = this.command('quiz', { action: 'start' });
        if (!r.ok) {
          this.command('set_scene', { scene: 'quiz' });
          note.push(r.error || '竞猜还没有题，先去竞猜页录题');
          break;
        }
        if (!S.quiz.a) note.push('这题没填答案，弹幕判不出来，只能手动公布');
        break;
      }
      default:
        note.push('不认识的类型 ' + kind);
    }
    return note;
  }

  goProgram(step) {
    const N = this.playlist.length;
    if (!N) return { ok: false, error: '节目单是空的，先在 config/playlist.json 里排好' };
    const P = this.state.program;
    let next = P.index < 0 ? 0 : P.index + step;
    if (next < 0) next = 0;
    if (next > N - 1) next = N - 1;
    return this.gotoProgram(next, next === P.index && P.index >= 0);
  }

  gotoProgram(index, same) {
    const N = this.playlist.length;
    if (!N) return { ok: false, error: '节目单是空的，先在 config/playlist.json 里排好' };
    const P = this.state.program;
    const i = Math.max(0, Math.min(N - 1, index | 0));
    if (same && i === P.index && P.index >= 0) {
      // 已经到头了没动。往前按到头是「最后一项」，往回到头是「第一项」，别混着报
      return { ok: true, atEnd: P.index >= N - 1, atStart: P.index <= 0, index: i, title: P.title, kind: '' };
    }
    P.index = i;
    this._syncProgramView();
    const item = this.playlist[i];
    const note = this._applyProgram(item);
    this._imgTickAt = Date.now();
    this._save();
    this.touch();
    return {
      ok: true,
      index: i,
      total: N,
      title: item.title || '',
      kind: item.kind || '',
      note: note.join('；'),
      atEnd: i >= N - 1,
      atStart: i <= 0,
    };
  }

  /**
   * 彩排：把节目单从头到尾干跑一遍，只看不演。
   * 不切场景、不播视频、不改任何状态 —— 检查一下就动了画面，现场最怕这个。
   * 返回每项的问题和汇总，控制台照着一条条修。
   */
  rehearse() {
    const S = this.state;
    const items = [];
    const counts = { ok: 0, warn: 0, bad: 0 };
    let drawUsed = 0;  // 前面几项已经用掉多少人，按顺序累计算才准
    let drawRoundsUsed = 0;  // 节目单里第几个抽奖项，用来对轮次编排

    this.playlist.forEach((it, i) => {
      const kind = String(it.kind || 'standby').toLowerCase();
      const issues = [];
      let level = 'ok';
      const flag = (msg, lv) => {
        issues.push({ text: msg, level: lv || 'bad' });
        if (lv === 'warn') { if (level === 'ok') level = 'warn'; }
        else level = 'bad';
      };

      switch (kind) {
        case 'standby':
        case 'danmaku':
        case 'board':
        case 'black':
          break;  // 这四个不依赖素材，永远能演
        case 'live': {
          const st = S.streams || { source: 'bili' };
          if (st.source === 'device') flag('直播流走摄像头/采集卡，开场前先投一次确认画面和角度', 'warn');
          else if (st.source === 'url') flag('直播流走自定义拉流地址，开场前先投一次确认链接还活着', 'warn');
          else if (!this.bili.roomId) flag('直播流选的 B 站直播间还没填房间号');
          else flag('会走会场这条网线连 B 站，开场前先在这台机器上打开一次直播间确认', 'warn');
          break;
        }
        case 'image': {
          if (!S.media.images.length) flag('图片目录是空的');
          break;
        }
        case 'mv': {
          if (!S.media.mv.length) flag('视频目录是空的');
          break;
        }
        case 'music': {
          if (!S.media.music.length) flag('音乐目录是空的');
          break;
        }
        case 'ppt': {
          // 只查不动：转图是「打开时」的事，彩排不碰 PowerPoint
          if (!S.media.ppt.length) flag('PPT 目录是空的，把 pptx 放进 media/ppt');
          else if (S.ppt.status === 'error' && S.ppt.error) {
            flag('PPT 转图失败：' + S.ppt.error + '。没装 PowerPoint 就把 PPT 另存成图片，放个同名文件夹进来', 'warn');
          }
          break;
        }
        case 'draw': {
          if (!this.participants.length) { flag('抽奖名单是空的'); break; }
          // 人数以抽奖页为准：排了轮次就按这一轮，没排就按「每轮抽几个」
          const plan = (S.draw.rounds && S.draw.rounds[S.draw.round + drawRoundsUsed]) || null;
          drawRoundsUsed += 1;
          const need = Math.max(1, Math.min(20, Number(plan && plan.people) || S.draw.count || 1));
          const exclude = !(plan && plan.dedupe === false) && S.draw.excludeWinners !== false;
          const pool = exclude ? Math.max(0, this.participants.length - this.winners.length - drawUsed) : this.participants.length;
          drawUsed += need;
          if (pool < need) flag('到这一项只剩 ' + pool + ' 个人，要抽 ' + need + ' 个');
          else if (pool - need < 3) flag('抽完只剩 ' + (pool - need) + ' 个，后面再抽可能不够', 'warn');
          break;
        }
        case 'vote': {
          if (!S.vote.options.length) {
            if (S.vote.bank && S.vote.bank.length) flag('投票还没选题，题库里有 ' + S.vote.bank.length + ' 套，播到这项会自动按顺序出一套', 'warn');
            else flag('投票页还没设题目和选项，题库也是空的');
          }
          else if (!S.vote.open && S.vote.closed) flag('上一轮投票已经收了，进这一项会自动重开', 'warn');
          break;
        }
        case 'quiz': {
          if (!S.quiz.bank.length && !S.quiz.q) flag('题库是空的，这一项没题可出');
          else if (!S.quiz.bank.length && !S.quiz.a) flag('当前这题没写答案，弹幕答对了也判不出来', 'warn');
          else if (S.quiz.index >= S.quiz.bank.length - 1 && S.quiz.bank.length) flag('题库到最后一题了，后面再排竞猜会没题', 'warn');
          if (S.quiz.strict && !this.whitelist.people.length && !this.participants.length) {
            flag('竞猜只认名单，但名单是空的，没人答得上', 'warn');
          }
          break;
        }
        default:
          flag('不认识的类型「' + kind + '」');
      }

      if (!it.title) flag('没写标题，控制台上会显示「第 ' + (i + 1) + ' 项」', 'warn');

      if (level === 'bad') counts.bad += 1;
      else if (level === 'warn') counts.warn += 1;
      else counts.ok += 1;

      items.push({
        i, title: it.title || '第 ' + (i + 1) + ' 项', kind, level, issues,
      });
    });

    // 全局几条：这几样不对，节目单再完美也演不成
    const checks = [];
    // 注意大屏连接数长在 this.metrics 上，state 里没有这个字段，别拿 S.metrics
    const clients = (this.metrics && this.metrics.clients) || 0;
    checks.push({
      name: '大屏窗口',
      level: clients > 0 ? 'ok' : 'bad',
      text: clients > 0
        ? '已连上 ' + clients + ' 个窗口'
        : '没有大屏连过来，先在大屏那台机器上打开画面',
    });
    const wlTotal = this.whitelist.people.length;
    checks.push({
      name: '弹幕名单',
      level: this.whitelist.mode === 'open' ? 'warn' : (wlTotal ? 'ok' : 'warn'),
      text: this.whitelist.mode === 'open'
        ? '现在是「全放行」，谁发都能上墙'
        : (wlTotal ? wlTotal + ' 人' : '名单是空的，严格模式下一条弹幕都上不了墙'),
    });
    const br = this.bridge ? this.bridge.status() : null;
    if (br && this.bili.roomId) {
      const live = br.state === 'live';
      checks.push({
        name: 'B 站弹幕',
        level: live ? 'ok' : (br.state === 'connecting' ? 'warn' : 'bad'),
        text: live ? ('正在收，已收到 ' + br.recv + ' 条')
          : (br.state === 'idle' ? '没开接收' : ('没连上：' + (br.err || br.state))),
      });
    } else if (this.bili.roomId) {
      checks.push({ name: 'B 站弹幕', level: 'bad', text: '弹幕桥没加载，重启一下服务' });
    }

    // 投票走弹幕收票的话，桥不在收就是一张票都进不来
    if (S.vote.options.length && (S.vote.channel === 'danmaku' || S.vote.channel === 'both')) {
      const liveDm = !!(br && br.state === 'live');
      checks.push({
        name: '投票收票',
        level: liveDm ? 'ok' : 'bad',
        text: liveDm
          ? ('靠线上分会场的弹幕收票' + (S.vote.strict ? '，只认名单里的 ' + wlTotal + ' 人' : '，现在谁都能投'))
          : '投票走弹幕，但弹幕桥没在收，一张票都进不来',
      });
      if (S.vote.strict && !wlTotal) {
        checks.push({ name: '投票名单', level: 'bad', text: '只认白名单但名单是空的，没人投得上票' });
      }
    }

    return {
      ok: true,
      total: this.playlist.length,
      counts,
      items,
      checks,
      at: Date.now(),
    };
  }

  // ---------- 图片轮播计时（只在图片场景里推进，切走就停表） ----------
  _startTicker() {
    const t = setInterval(() => {
      const S = this.state;

      // 投票到点自动收票。现场有人会忘了按结束，让人一直能投下去，结果就没意义了
      const V = S.vote;
      if (V && V.open && V.endsAt && Date.now() >= V.endsAt) {
        V.open = false;
        V.closed = true;
        V.endsAt = 0;
        V.remain = 0;
        this._broadcast('vote_closed', { total: V.total || 0 });
        this.touch();
      }

      // 搭配赛：投票到点自动收，展示到点自动翻页。
      // 视频不靠时长推——大屏播完会回报「ended」，这里的 5 分钟只是兜底，防解码失败卡死
      const M = S.match;
      if (M) {
        if (M.vote.open && M.vote.closesAt && Date.now() >= M.vote.closesAt) this._matchVoteClose();
        if (M.phase === 'showing' && S.scene === 'match') {
          const gap = M.kind === 'video' ? 300000 : Math.max(2, M.hold || 8) * 1000;
          if (Date.now() - (this._matchTickAt || 0) >= gap) {
            this._matchTickAt = Date.now();
            this._matchAdvance(1);
          }
        }
      }

      if (!S.image.autoplay || S.scene !== 'image') return;
      const q = (S.queues && S.queues.image) || [];
      const n = q.length || S.media.images.length;
      if (n < 2) return;
      const gap = Math.max(2, S.image.interval || 8) * 1000;
      const now = Date.now();
      if (now - this._imgTickAt < gap) return;
      this._imgTickAt = now;
      if (q.length) {
        // 排过预排列表就按列表轮，放到最后一张绕回第一张（轮播本来就是要转圈的）
        const at = S.qat.image;
        const next = at < 0 ? 0 : (at + 1) % q.length;
        S.qat.image = next;
        const i = S.media.images.indexOf(q[next]);
        if (i >= 0) S.image.index = i;
      } else {
        S.image.index = (S.image.index + 1) % n;
      }
      this.touch();
    }, 500);
    if (t.unref) t.unref();
    this._ticker = t;
  }

  // ---------- 持久化 ----------
  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        // 存档是给人看、也给人改的，里面混进一条空的或格式不对的，不能让服务起不来
        if (Array.isArray(raw.participants)) {
          this.participants = raw.participants
            .filter((p) => p && typeof p === 'object' && typeof p.name === 'string' && p.name.trim())
            .slice(0, 5000)
            .map((p) => ({ id: String(p.id || crypto.randomUUID()), name: p.name.trim().slice(0, 12), seat: cleanSeat(p.seat), at: Number(p.at) || Date.now() }));
        }
        if (Array.isArray(raw.winners)) {
          this.winners = raw.winners
            .filter((w) => w && typeof w === 'object' && typeof w.name === 'string' && w.name.trim())
            .slice(-2000)
            .map((w) => ({ name: w.name.slice(0, 12), seat: cleanSeat(w.seat), round: Math.max(1, Number(w.round) || 1), at: Number(w.at) || Date.now(), prize: String(w.prize || '').slice(0, 20) }));
        }
        if (Array.isArray(raw.messages)) this.messages = raw.messages.slice(-300);
        if (typeof raw.msgTotal === 'number') this.msgTotal = Math.max(0, raw.msgTotal | 0);
        if (raw.settings) {
          if (typeof raw.settings.musicVolume === 'number') this.state.music.volume = raw.settings.musicVolume;
          if (typeof raw.settings.danmakuSpeed === 'number') this.state.danmaku.speed = raw.settings.danmakuSpeed;
          if (typeof raw.settings.overlayDanmaku === 'boolean') this.state.overlay.danmaku = raw.settings.overlayDanmaku;
          const hl = raw.settings.danmakuHl;
          if (hl && typeof hl === 'object') {
            if (typeof hl.on === 'boolean') this.state.danmaku.hl.on = hl.on;
            if (Array.isArray(hl.words)) this.state.danmaku.hl.words = this._cleanHlWords(hl.words);
          }
        }
        if (raw.vote && typeof raw.vote === 'object') {
          const keep = this.state.vote;
          Object.assign(keep, raw.vote);
          // 老存档里没有这几个字段，Object.assign 不会动它们；有的话也得挑一挑
          if (keep.channel !== 'danmaku' && keep.channel !== 'web' && keep.channel !== 'both') keep.channel = 'danmaku';
          keep.strict = keep.strict !== false;
          if (typeof keep.openedAt !== 'number') keep.openedAt = 0;
          if (!keep.dm || typeof keep.dm !== 'object') keep.dm = { accepted: 0, dup: 0, outsider: 0, invalid: 0 };
          if (!Array.isArray(keep.options)) keep.options = [];
          // 选项得是一个个对象，计数得是数字：存档里混进一个空的，计票和大屏就跟着报错
          keep.options = keep.options.filter((o) => o && typeof o === 'object' && typeof o.label === 'string');
          for (const o of keep.options) {
            if (!o.id) o.id = 'o' + (keep.options.indexOf(o) + 1);
            if (typeof o.dCount !== 'number') o.dCount = 0;
            if (typeof o.wCount !== 'number') o.wCount = 0;
          }
          if (!Array.isArray(keep.bank)) keep.bank = [];
          if (typeof keep.bankAt !== 'number') keep.bankAt = -1;
          this.voteTokens = this._cleanBallots(raw.voteTokens);
          this.voteUids = this._cleanBallots(raw.voteUids);
        }
        if (Array.isArray(raw.pinned)) {
          this.state.danmaku.pinned = raw.pinned.slice(-3)
            .filter((x) => x && typeof x === 'object' && typeof x.text === 'string')
            .map((x) => ({ id: String(x.id || crypto.randomUUID()), name: String(x.name || '').slice(0, 12), text: x.text.slice(0, 60), at: Number(x.at) || Date.now() }));
        }
        if (raw.draw && Array.isArray(raw.draw.lastResults)) {
          this.state.draw.lastResults = raw.draw.lastResults.slice(-20)
            .filter((x) => x && typeof x === 'object' && typeof x.name === 'string')
            .map((x) => ({ name: x.name.slice(0, 12), seat: cleanSeat(x.seat), prize: String(x.prize || '').slice(0, 20) }));
        }
        if (raw.draw && typeof raw.draw === 'object') {
          // 回看轮次和落盘位置：重启后大屏还得放同一轮
          const vr = Number(raw.draw.viewRound) || 0;
          this.state.draw.viewRound = vr > 0 ? vr : 0;
          if (typeof raw.draw.saveDir === 'string' && raw.draw.saveDir.trim()) {
            // 只认相对路径，别让存档把人指到 C:\Windows 去
            const sd = raw.draw.saveDir.trim().replace(/\\/g, '/');
            if (!/^([a-zA-Z]:|\/)/.test(sd) && !sd.includes('..')) this.state.draw.saveDir = sd;
          }
          if (raw.draw.lastSaved && typeof raw.draw.lastSaved === 'object') {
            this.state.draw.lastSaved = {
              ok: raw.draw.lastSaved.ok !== false,
              file: String(raw.draw.lastSaved.file || '').slice(0, 200),
              dir: String(raw.draw.lastSaved.dir || '').slice(0, 200),
              at: Number(raw.draw.lastSaved.at) || 0,
            };
          }
        }
        // 大屏上该放的那一轮：state.json 里没留（上次是被强制结束、没来得及落盘）
        // 或者留的不对，就从 data/draw-results 的存档里补回来。
        // 这是「崩溃之后画面别变空」的最后一层保险，比 state.json 更耐操
        this._restoreDrawView();
        // 存档里的场景名得是认识的，不然大屏一个场景都不亮
        if (typeof raw.scene === 'string' && SCENES.includes(raw.scene)) this.state.scene = raw.scene;
        if (raw.streams && typeof raw.streams === 'object') {
          const t = this.state.streams;
          if (['bili', 'device', 'url'].includes(raw.streams.source)) t.source = raw.streams.source;
          t.url = String(raw.streams.url || '').slice(0, 2000);
          t.deviceId = String(raw.streams.deviceId || '').slice(0, 200);
          t.deviceLabel = String(raw.streams.deviceLabel || '').slice(0, 120);
        }
        if (raw.match && typeof raw.match === 'object') {
          const M = this.state.match;
          if (MATCH_KINDS.includes(raw.match.kind)) M.kind = raw.match.kind;
          if (typeof raw.match.folder === 'string' && !raw.match.folder.includes('..') && !/[\\/]/.test(raw.match.folder)) {
            M.folder = raw.match.folder.slice(0, 120);
          }
          if (Array.isArray(raw.match.rounds)) {
            M.rounds = raw.match.rounds
              .map((n) => Math.round(Number(n)))
              .filter((n) => Number.isFinite(n) && n >= 1 && n <= 999)
              .slice(0, 5);
          }
          if (raw.match.perVote) M.perVote = Math.max(1, Math.min(20, Math.round(Number(raw.match.perVote)) || 1));
          if (typeof raw.match.onlyWl === 'boolean') M.onlyWl = raw.match.onlyWl;
          if (typeof raw.match.allowRepeat === 'boolean') M.allowRepeat = raw.match.allowRepeat;
          if (raw.match.hold) M.hold = Math.max(2, Math.min(120, Math.round(Number(raw.match.hold)) || 8));
          // 老存档里可能还是 lr / zoom 这类已经砍掉的动画名，按别名换成现存的三种，
          // 换不出来就退回淡入，别让大屏没动画可放
          if (raw.match.anim) M.anim = MATCH_ANIM_ALIAS[raw.match.anim] || (MATCH_ANIMS.includes(raw.match.anim) ? raw.match.anim : 'fade');
        }
        if (raw.quiz && typeof raw.quiz === 'object') {
          const Q = this.state.quiz;
          if (Array.isArray(raw.quiz.bank)) {
            Q.bank = raw.quiz.bank.slice(0, 60).map((x) => ({
              q: String((x && x.q) || '').slice(0, 80),
              a: String((x && x.a) || '').slice(0, 60),
            })).filter((x) => x.q);
          }
          if (typeof raw.quiz.index === 'number') Q.index = raw.quiz.index | 0;
          if (typeof raw.quiz.q === 'string') Q.q = raw.quiz.q.slice(0, 80);
          if (typeof raw.quiz.a === 'string') Q.a = raw.quiz.a.slice(0, 60);
          Q.strict = raw.quiz.strict !== false;
          if (Array.isArray(raw.quiz.answers)) {
            Q.answers = raw.quiz.answers.slice(-60).map((x) => ({
              q: String((x && x.q) || ''), a: String((x && x.a) || ''),
              name: String((x && x.name) || ''), seat: String((x && x.seat) || ''),
              at: Number((x && x.at) || 0),
            }));
          }
          // 重开服务时抢答一律收口：台上正开着题，服务一重启就自己接着抢，
          // 会把主持人吓一跳，也会让一进来的人抢到半路
          Q.open = false;
          Q.winner = null;
          Q.showAnswer = false;
          if (!Q.dm || typeof Q.dm !== 'object') Q.dm = { accepted: 0, late: 0, outsider: 0, invalid: 0 };
        }
        if (raw.skin && typeof raw.skin === 'object') {
          if (typeof raw.skin.opacity === 'number') {
            this.state.skin.opacity = Math.max(0, Math.min(1, raw.skin.opacity));
          }
          this._skinOff = raw.skin.off === true;
          if (typeof raw.skin.current === 'string') this.state.skin.current = raw.skin.current;
          if (raw.skin.anim === 'breath' || raw.skin.anim === 'petals') this.state.skin.anim = raw.skin.anim;
          if (raw.skin.view && typeof raw.skin.view === 'object') {
            const v = raw.skin.view;
            if (typeof v.scale === 'number') this.state.skin.view.scale = Math.max(0.5, Math.min(1, v.scale));
            if (typeof v.x === 'number') this.state.skin.view.x = Math.max(-30, Math.min(30, v.x));
            if (typeof v.y === 'number') this.state.skin.view.y = Math.max(-30, Math.min(30, v.y));
          }
        }
        if (raw.standby && typeof raw.standby === 'object') {
          const T = this.state.standby;
          if (typeof raw.standby.label === 'string') T.label = raw.standby.label.trim().slice(0, 16) || this._default().standby.label;
          if (typeof raw.standby.kicker === 'string') T.kicker = raw.standby.kicker.slice(0, 30);
          if (typeof raw.standby.title === 'string') T.title = raw.standby.title.slice(0, 24);
          if (typeof raw.standby.sub === 'string') T.sub = raw.standby.sub.slice(0, 60);
        }
        if (raw.draw && typeof raw.draw.excludeWinners === 'boolean') {
          this.state.draw.excludeWinners = raw.draw.excludeWinners;
        }
        if (raw.draw && typeof raw.draw.count === 'number') {
          this.state.draw.count = Math.max(1, Math.min(20, raw.draw.count));
        }
        if (raw.draw && Array.isArray(raw.draw.rounds)) {
          this.state.draw.rounds = raw.draw.rounds.slice(0, 40).map((r) => ({
            people: Math.max(1, Math.min(20, Number(r && r.people) || 1)),
            prize: String((r && r.prize) || '').slice(0, 20),
            dedupe: !(r && r.dedupe === false),
          }));
        }
        // 公证抽奖：重启后接着显示上一轮，别让大屏回到空白
        if (raw.draw && raw.draw.fair && typeof raw.draw.fair === 'object') {
          const F = this.state.draw.fair;
          const R = raw.draw.fair;
          if (typeof R.on === 'boolean') F.on = R.on;
          if (typeof R.phase === 'string') F.phase = R.phase;
          if (typeof R.runId === 'string') F.runId = R.runId;
          if (typeof R.round === 'number') F.round = R.round | 0;
          if (typeof R.rosterHash === 'string') F.rosterHash = R.rosterHash;
          if (typeof R.rosterTotal === 'number') F.rosterTotal = R.rosterTotal | 0;
          if (Array.isArray(R.rosterPreview)) {
            F.rosterPreview = R.rosterPreview.slice(0, 5000)
              .filter((r) => r && typeof r === 'object' && typeof r.name === 'string')
              .map((r) => ({ i: Number(r.i) || 0, name: r.name.slice(0, 12), seat: String(r.seat || '').slice(0, 20) }));
          }
          if (R.param && typeof R.param === 'object') F.param = R.param;
          if (typeof R.seed === 'string') F.seed = R.seed;
          if (typeof R.seedText === 'string') F.seedText = R.seedText;
          if (typeof R.resultHash === 'string') F.resultHash = R.resultHash;
          if (Array.isArray(R.picked)) F.picked = R.picked.slice(0, 20);
          // 上一轮用掉的信标轮次也得恢复，不然重启后会拿同一轮再抽一次
          if (typeof R.beaconRound === 'number') F.beaconRound = R.beaconRound | 0;
          else if (R.param && R.param.beacon && typeof R.param.beacon.round === 'number') {
            F.beaconRound = R.param.beacon.round | 0;
          }
        }
        if (raw.program && typeof raw.program.index === 'number') {
          this.state.program.index = raw.program.index | 0;
        }
        if (raw.image && typeof raw.image === 'object') {
          if (typeof raw.image.autoplay === 'boolean') this.state.image.autoplay = raw.image.autoplay;
          if (typeof raw.image.interval === 'number') {
            this.state.image.interval = Math.max(2, Math.min(120, raw.image.interval | 0));
          }
        }
        if (raw.layers) this._restoreLayers(raw.layers);
        // 预排列表和 PPT 进度：现场排好的顺序，重启得接着用
        if (raw.queues && typeof raw.queues === 'object') {
          for (const k of QUEUE_KINDS) {
            if (Array.isArray(raw.queues[k])) {
              this.state.queues[k] = raw.queues[k].map((f) => String(f)).slice(0, 200);
            }
          }
        }
        if (raw.qat && typeof raw.qat === 'object') {
          for (const k of QUEUE_KINDS) {
            const v = Number(raw.qat[k]);
            if (Number.isFinite(v)) this.state.qat[k] = v | 0;
          }
        }
        if (raw.ppt && typeof raw.ppt === 'object') {
          if (typeof raw.ppt.deck === 'string' && raw.ppt.deck) this._restorePpt = { deck: raw.ppt.deck, index: raw.ppt.index | 0 };
        }
      }
    } catch (e) { /* 首次运行没有存档，正常 */ }
    this.recent = this.messages.slice(-60);
    if (!this.participants.length) this._importRoster();
    this.state.draw.candidates = this.participants.map((p) => p.name);
    this.state.draw.last = this.winners.length ? this.winners[this.winners.length - 1].name : null;
    this.state.draw.round = this.winners.reduce((m, w) => Math.max(m, w.round || 0), 0);
    this.state.stats.participants = this.participants.length;
    if (!this.msgTotal) this.msgTotal = this.messages.length;
    this.state.stats.messages = this.msgTotal;
    this.state.stats.votes = this.state.vote.options.reduce((s, o) => s + (o.count || 0), 0);
    this.state.vote.total = this.state.stats.votes;
  }

  /** 空名单时，从 config/roster.json 导入座次名单 */
  _importRoster() {
    try {
      const f = path.join(this.root, 'config', 'roster.json');
      const list = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (!Array.isArray(list)) return 0;
      this.participants = list
        .filter((x) => x && x.name)
        .map((x) => ({
          id: crypto.randomUUID(),
          name: String(x.name).trim().slice(0, 12),
          seat: cleanSeat(x.seat),
          at: Date.now(),
        }));
      console.log('[store] 已导入座次名单 ' + this.participants.length + ' 人');
      return this.participants.length;
    } catch (e) { return 0; /* 没有名单文件就跳过 */ }
  }

  // ---------- 弹幕准入策略 ----------
  _policyFile() { return path.join(this.root, 'config', 'whitelist.json'); }
  _bannedFile() { return path.join(this.root, 'config', 'banned.txt'); }
  _emoteFile() { return path.join(this.root, 'config', 'emotes.json'); }

  _loadPolicy() {
    try {
      const raw = JSON.parse(fs.readFileSync(this._policyFile(), 'utf8'));
      this.whitelist.mode = raw && raw.mode === 'open' ? 'open' : 'strict';
      const list = raw && Array.isArray(raw.people) ? raw.people : [];
      this.whitelist.people = list
        .filter((x) => x && (x.name || x.uid))
        .slice(0, 800)
        .map((x) => ({
          name: String(x.name || '').trim().slice(0, 16),
          uid: String(x.uid || '').trim().slice(0, 20),
          note: String(x.note || '').slice(0, 20),
        }));
    } catch (e) {
      this.whitelist.mode = 'strict';
      this.whitelist.people = [];
    }
    try {
      this.banned = fs.readFileSync(this._bannedFile(), 'utf8')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith('#'));
    } catch (e) {
      this.banned = [];
    }
    this._reindexWhitelist();
    console.log('[store] 白名单 ' + this.whitelist.people.length + ' 人（' + this.whitelist.mode + '），敏感词 ' + this.banned.length + ' 个');
  }

  /** 票表从存档读回来时过一遍：值不是对象的条目丢掉，键太长的截短 */
  _cleanBallots(raw) {
    const out = Object.create(null);
    if (!raw || typeof raw !== 'object') return out;
    for (const k of Object.keys(raw).slice(0, 20000)) {
      const v = raw[k];
      if (!v || typeof v !== 'object' || typeof v.opt !== 'string') continue;
      out[String(k).slice(0, 64)] = { opt: v.opt.slice(0, 20), at: Number(v.at) || 0, name: String(v.name || '').slice(0, 12) };
    }
    return out;
  }

  _reindexWhitelist() {
    this.wlUids = new Set();
    this.wlNames = new Set();
    // 弹幕里的昵称进门口就被截到 12 个字，名单这边按同样的长度比，长昵称才对得上
    for (const p of this.whitelist.people) {
      if (p.uid) this.wlUids.add(p.uid);
      if (p.name) this.wlNames.add(String(p.name).trim().slice(0, 12).toLowerCase());
    }
  }

  _savePolicy() {
    try {
      fs.mkdirSync(path.dirname(this._policyFile()), { recursive: true });
      const payload = {
        _readme: 'mode: strict = 名单外一律拦住；open = 全放。uid 优先，name 兜底。',
        mode: this.whitelist.mode,
        people: this.whitelist.people,
      };
      fs.writeFileSync(this._policyFile(), JSON.stringify(payload, null, 2), 'utf8');
    } catch (e) { /* 写不进去也不影响运行 */ }
  }

  _loadEmotes() {
    this.emotes = {};
    try {
      const raw = JSON.parse(fs.readFileSync(this._emoteFile(), 'utf8'));
      const src = raw && raw.items ? raw.items : raw;
      if (src && typeof src === 'object') {
        for (const k in src) {
          const v = src[k];
          const file = typeof v === 'string' ? v : (v && v.file);
          if (!file) continue;
          const key = String(k).replace(/^\[|\]$/g, '').trim();
          if (!key) continue;
          this.emotes[key] = { file: path.basename(file) };
        }
      }
    } catch (e) { this.emotes = {}; }
    this._emoteKeys = Object.keys(this.emotes).sort((a, b) => b.length - a.length || a.localeCompare(b));
    console.log('[store] 表情 ' + this._emoteKeys.length + ' 个');
  }

  /** 给前端用的 key -> url 表 */
  emoteMap() {
    const out = Object.create(null);
    for (const k of this._emoteKeys) {
      out[k] = '/media/emote/' + encodeURIComponent(this.emotes[k].file);
    }
    return out;
  }

  // ---------- B 站直连配置 ----------
  /**
   * 存在 data/bili.json。不放 state.json、不进版本快照，原因有两个：
   * 一是 cookie 是凭证，二是 state 会推给所有连上 SSE 的客户端（手机墙上的人也能看到）。
   */
  _loadBili() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.biliFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        this.bili.roomId = String(raw.roomId || '').slice(0, 12);
        this.bili.cookie = String(raw.cookie || '').slice(0, 4000);
        this.bili.cookieAt = Number(raw.cookieAt) || 0;
        this.bili.hostUid = String(raw.hostUid || '').slice(0, 20);
        this.bili.uname = String(raw.uname || '').slice(0, 30);
        this.bili.permAck = raw.permAck === true;
        this.bili.lastTest = (raw.lastTest && typeof raw.lastTest === 'object') ? raw.lastTest : null;
      }
    } catch (e) { /* 第一次跑没有这个文件，正常 */ }
    if (this.bili.hostUid) this._ensureHost();
  }

  /**
   * 把用户粘进来的东西收拾成一行 cookie。
   * 三种粘法都认：整段 Cookie 头 / 只有 SESSDATA=xxx 这一对 / 光秃秃一段 SESSDATA 值。
   * 最后一种最常见——从开发者工具「值」那一列双击复制出来的就是它。
   */
  _normalizeCookie(raw) {
    let c = String(raw || '').trim();
    c = c.replace(/^cookie\s*:\s*/i, '').replace(/[\r\n]+/g, ' ').trim();
    c = c.replace(/^["']|["']$/g, '').trim();
    if (!c) return '';
    if (/SESSDATA\s*=/.test(c)) return c;
    // 只有一段值：B 站 SESSDATA 长这样「xxxx%2Cxxxx%2Cxxxx*xx」，带 %2C 和逗号，没有等号
    if (!c.includes('=') && c.length >= 20) return 'SESSDATA=' + c;
    return c;
  }

  _saveBili() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.biliFile, JSON.stringify(this.bili, null, 2), 'utf8');
      try { fs.chmodSync(this.biliFile, 0o600); } catch (e) { /* Windows 上没效果，无害 */ }
    } catch (e) { console.error('[store] B站配置保存失败', e.message); }
  }

  /** 主播自己的 uid 直接进白名单，标成 host，一眼能认出来 */
  _ensureHost() {
    const uid = this.bili.hostUid;
    if (!uid) return;
    if (this.whitelist.people.some((p) => p.uid === uid && p.note === 'host')) return;
    this.whitelist.people = this.whitelist.people.filter((p) => !(p.uid === uid && p.note === 'host'));
    this.whitelist.people.unshift({ name: '主播', uid, note: 'host' });
    this._reindexWhitelist();
    this._savePolicy();
  }

  /** 常驻弹幕桥由 server 注入，store 只负责把状态并进快照、把指令转给它 */
  attachBridge(bridge) {
    this.bridge = bridge;
  }

  /** B 站 cookie 一般能撑一个月，超过 25 天就在现场检查里提醒重登 */
  _cookieAgeDays() {
    if (!this.bili.cookie || !this.bili.cookieAt) return 0;
    return Math.floor((Date.now() - this.bili.cookieAt) / 86400000);
  }

  /** 给前端看的摘要，cookie 只报长度不报内容 */
  biliView() {
    const b = this.bili;
    const days = this._cookieAgeDays();
    return {
      roomId: b.roomId,
      hasCookie: !!b.cookie,
      cookieLen: b.cookie.length,
      cookieAt: b.cookieAt,
      cookieDays: days,
      cookieStale: !!(b.cookie && days >= 25),
      hostUid: b.hostUid,
      uname: b.uname,
      guest: biliIdentity.status(),
      permAck: b.permAck,
      lastTest: b.lastTest,
      applied: this.whitelist.people.filter((p) => p.note === '报名').length,
      step: this._biliStep(),
      bridge: this.bridge ? this.bridge.status() : null,
    };
  }

  /** 向导走到第几步：返回第一个还没做完的步骤（0 房间 1 cookie 2 权限 3 报名 4 全齐） */
  _biliStep() {
    const b = this.bili;
    if (!b.roomId) return 0;
    if (!b.cookie) return 1;
    if (!b.permAck) return 2;
    if (!this.whitelist.people.some((p) => p.note === '报名')) return 3;
    return 4;
  }

  /**
   * 批量导入报名 uid。CSV 或者直接粘贴都行，一行一个。
   * 带表头（B站uid / 昵称 / 座号）能认，没表头的 "uid,昵称" 和 "昵称,uid" 也认，
   * 只填 uid、只填昵称都行。分隔符逗号、制表、分号自动嗅探，引号包着的逗号不会拆错。
   */
  importUids(text, opt) {
    const W = this.whitelist;
    const rows = csv.parse(text);
    if (!rows.length) return { ok: false, error: '一行都没读到，看看是不是复制漏了' };

    let start = 0;
    let map = csv.mapColumns(rows[0]);
    if (map && (map.uid >= 0 || map.name >= 0)) start = 1;
    else map = null;

    // 统一表带「白名单」列时，一格都没打勾就别动现有名单——先清空再报错最坑人
    if (map && map.wl >= 0 && !rows.slice(start).some((r) => csv.isYes(r[map.wl]))) {
      return { ok: false, error: '这份表有「白名单」列，但一行都没打勾——把要进名单的人那一格填「是」再导' };
    }

    // 整份覆盖时把主播那条留着：没有它，主播自己的弹幕也上不了墙
    if (opt && opt.replace === true) W.people = W.people.filter((p) => p.note === 'host');

    let added = 0; let dup = 0; let bad = 0; let off = 0;
    const skipped = [];
    const sample = [];

    for (let i = start; i < rows.length; i++) {
      const r = rows[i];
      let uid = ''; let name = '';
      // 统一表里有「白名单」这一列时，只收打了勾的行。整列没有就是老格式，全收
      if (map && map.wl >= 0 && !csv.isYes(r[map.wl])) { off += 1; continue; }
      if (map) {
        uid = map.uid >= 0 ? String(r[map.uid] || '').trim() : '';
        name = map.name >= 0 ? String(r[map.name] || '').trim() : '';
      } else {
        const cells = r.filter(Boolean);
        if (cells.length === 1) {
          // 只有一列：纯数字就是 uid，否则就是昵称，别丢人
          if (csv.isUid(cells[0])) uid = cells[0]; else name = cells[0];
        } else {
          for (const c of cells) {
            if (!uid && csv.isUid(c)) uid = c;
            else if (!name && !/^\d+$/.test(c)) name = c;
          }
          // 一列都没认成 uid：可能这表压根没有 uid 列，那第一个非数字就当昵称
          if (!uid && !name) name = cells[0];
        }
      }
      if (uid && !csv.isUid(uid)) {
        // 表头说是 uid 列，格子里却填了昵称 —— 多半是这一行两列写反了，换回来
        if (csv.isUid(name)) { const t = name; name = uid; uid = t; }
        else { if (!name) name = uid; uid = ''; }
      }
      if (!uid && !name) {
        bad += 1;
        if (skipped.length < 3) skipped.push(r.filter(Boolean).join(' | ').slice(0, 40));
        continue;
      }

      const hit = W.people.find((p) => (uid ? p.uid === uid : p.name === name));
      if (hit) {
        // 之前手动加过这个人（没有 uid 或者没标报名），这次补上，
        // 不然向导第 3 步永远点不亮，看着像没导进去
        if (uid && !hit.uid) hit.uid = uid;
        if (hit.note !== '报名') hit.note = '报名';
        dup += 1;
        continue;
      }
      if (sample.length < 3) sample.push(name || uid);
      W.people.push({ name: name.slice(0, 16), uid, note: '报名' });
      added += 1;
    }
    // 人太多只留后面的。主播那条永远排在最前面，直接从头截会把它截掉，所以先摘出来再放回去
    if (W.people.length > 800) {
      const hosts = W.people.filter((p) => p.note === 'host');
      W.people = hosts.concat(W.people.filter((p) => p.note !== 'host').slice(-(800 - hosts.length)));
    }
    if (added || dup || (opt && opt.replace === true)) {
      this._reindexWhitelist();
      this._savePolicy();
      this.touch();
    }
    return { ok: true, added, dup, bad, off, skipped, sample, total: W.people.length };
  }

  /** 恢复图层顺序，只认已知的 key，缺的补默认（升版本时顺序不会乱） */
  _restoreLayers(raw) {
    if (!Array.isArray(raw)) return;
    const def = this._default().layers;
    const known = new Set(def.map((d) => d.key));
    const out = [];
    for (const item of raw) {
      const key = item && item.key;
      if (!key || !known.has(key) || out.some((o) => o.key === key)) continue;
      const d = def.find((x) => x.key === key);
      out.push({
        key,
        name: d.name,
        on: item.on !== false,
        opacity: typeof item.opacity === 'number' ? Math.max(0, Math.min(1, item.opacity)) : 1,
      });
    }
    for (const d of def) if (!out.some((o) => o.key === d.key)) out.push(d);
    this.state.layers = out;
  }

  /** 这条弹幕准不准进墙 */
  _admit(name, uid, admin, via) {
    if (admin) return { ok: true, reason: 'admin' };
    if (via === 'wall') return { ok: true, reason: 'wall' };  // 自家手机页
    if (this.whitelist.mode === 'open') return { ok: true, reason: 'open' };
    const u = String(uid || '').trim();
    if (u && this.wlUids.has(u)) return { ok: true, reason: 'uid' };
    const n = String(name || '').trim().slice(0, 12).toLowerCase();
    if (n && this.wlNames.has(n)) return { ok: true, reason: 'name' };
    return { ok: false, reason: 'whitelist' };
  }

  /** 单人每秒最多两条 */
  _rateOk(key) {
    const now = Date.now();
    const arr = (this._rate.get(key) || []).filter((t) => now - t < 1000);
    if (arr.length >= 2) {
      this._rate.set(key, arr);
      return false;
    }
    arr.push(now);
    this._rate.set(key, arr);
    if (this._rate.size > 800) this._rate.clear();
    return true;
  }

  _block(reason, name, text) {
    // 顺手记下这次为什么被拦，服务端拿它回一句能看懂的话
    this.dropReason = reason;
    this.blocked.count += 1;
    this.blocked.reasons[reason] = (this.blocked.reasons[reason] || 0) + 1;
    this.blocked.recent.push({
      name: String(name || '').slice(0, 12),
      text: String(text || '').slice(0, 24),
      reason,
      at: Date.now(),
    });
    if (this.blocked.recent.length > 20) this.blocked.recent = this.blocked.recent.slice(-20);
    // 拦住的时候也要让控制台看到计数，但别每条都推一次
    if (Date.now() - this._lastBlockTouch > 800) {
      this._lastBlockTouch = Date.now();
      this.touch();
    }
  }

  _save() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._saveNow();
    }, 800);
  }

  _saveNow() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const payload = {
        scene: this.state.scene,
        participants: this.participants,
        winners: this.winners,
        messages: this.messages.slice(-300),
        msgTotal: this.msgTotal,
        vote: this.state.vote,
        voteTokens: this.voteTokens,
        voteUids: this.voteUids,
        // 钉在大屏上的弹幕和上一轮抽奖结果：重启后大屏和控制台还得接着显示
        pinned: this.state.danmaku.pinned.slice(-3),
        lastResults: (this.state.draw.lastResults || []).slice(-20),
        settings: {
          musicVolume: this.state.music.volume,
          danmakuSpeed: this.state.danmaku.speed,
          overlayDanmaku: this.state.overlay.danmaku,
          danmakuHl: { on: this.state.danmaku.hl.on, words: this.state.danmaku.hl.words },
        },
        draw: {
          excludeWinners: this.state.draw.excludeWinners,
          count: this.state.draw.count,
          round: this.state.draw.round,
          // 回看的是哪一轮要跟着存：重启后大屏还得放同一轮，不能自己跳回最新
          viewRound: this.state.draw.viewRound || 0,
          rounds: this.state.draw.rounds,
          // 大屏现在放的是哪一轮、最近一次落盘存到哪儿了
          saveDir: this.state.draw.saveDir,
          lastSaved: this.state.draw.lastSaved || null,
          // 公证模式存下来：重启后大屏还得接着显示上一轮的结果和参数，
          // 名单指纹和种子也不能丢，那是事后核对的凭据
          fair: {
            on: this.state.draw.fair.on,
            phase: this.state.draw.fair.phase,
            runId: this.state.draw.fair.runId,
            round: this.state.draw.fair.round,
            beaconRound: this.state.draw.fair.beaconRound,
            rosterHash: this.state.draw.fair.rosterHash,
            rosterTotal: this.state.draw.fair.rosterTotal,
            // 名单预览也存下来：重启后正停在「名单公示」屏，大屏还得有一整份名单可滚
            rosterPreview: this.state.draw.fair.rosterPreview || [],
            param: this.state.draw.fair.param,
            seed: this.state.draw.fair.seed,
            seedText: this.state.draw.fair.seedText,
            resultHash: this.state.draw.fair.resultHash,
            picked: this.state.draw.fair.picked,
          },
        },
        program: { index: this.state.program.index },
        quiz: {
          bank: this.state.quiz.bank,
          index: this.state.quiz.index,
          q: this.state.quiz.q,
          a: this.state.quiz.a,
          strict: this.state.quiz.strict,
          answers: this.state.quiz.answers.slice(-60),
        },
        image: { autoplay: this.state.image.autoplay, interval: this.state.image.interval },
        // 排好的顺序是现场现排的，重启不能被清掉
        queues: this.state.queues,
        qat: this.state.qat,
        // 直播流选的源和地址，重启接着用
        streams: {
          source: this.state.streams.source,
          url: this.state.streams.url,
          deviceId: this.state.streams.deviceId,
          deviceLabel: this.state.streams.deviceLabel,
        },
        ppt: { deck: this.state.ppt.deck, index: this.state.ppt.index },
        skin: {
          current: this.state.skin.current,
          opacity: this.state.skin.opacity,
          anim: this.state.skin.anim,
          view: this.state.skin.view,
          off: this._skinOff,
        },
        standby: this.state.standby,
        // 搭配赛只存设定：作品、票、轮次都是现场状态，重启重新扫文件夹就好，
        // 把一百个作品的票数写进存档反而容易跟磁盘对不上
        match: {
          kind: this.state.match.kind,
          folder: this.state.match.folder,
          rounds: this.state.match.rounds,
          perVote: this.state.match.perVote,
          hold: this.state.match.hold,
          anim: this.state.match.anim,
          // 两个投票开关是主持人开场前设好的，重启得接着用，别让人重新点一遍
          onlyWl: this.state.match.onlyWl,
          allowRepeat: this.state.match.allowRepeat,
        },
        layers: this.state.layers,
        savedAt: nowIso(),
      };
      fs.writeFileSync(this.stateFile + '.tmp', JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(this.stateFile + '.tmp', this.stateFile);
    } catch (e) {
      console.error('[store] 保存失败', e.message);
    }
  }

  // ---------- 压测口径 ----------
  /** 每秒进出的弹幕条数，滚动算，给控制台和压测脚本看 */
  _tickMetrics(inDelta, outDelta) {
    const m = this.metrics;
    const now = Date.now();
    m.in += inDelta; m.out += outDelta;
    m._nIn += inDelta; m._nOut += outDelta;
    const dt = now - m._t;
    if (dt >= 1000) {
      m.secIn = Math.round((m._nIn * 1000) / dt);
      m.secOut = Math.round((m._nOut * 1000) / dt);
      if (m.secIn > m.peakIn) m.peakIn = m.secIn;
      if (m.secOut > m.peakOut) m.peakOut = m.secOut;
      m._nIn = 0; m._nOut = 0; m._t = now;
    }
  }

  metricsView() {
    this._tickMetrics(0, 0);
    const m = this.metrics;
    return {
      in: m.in, out: m.out,
      secIn: m.secIn, secOut: m.secOut,
      peakIn: m.peakIn, peakOut: m.peakOut,
      clients: m.clients,
    };
  }

  // ---------- 事件 ----------
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _broadcast(type, payload) {
    for (const fn of this.listeners) {
      try { fn(type, payload); } catch (e) { /* 单个客户端出错不影响别人 */ }
    }
  }

  /** 合并同一轮内的多次改动，只推一次完整状态 */
  touch() {
    if (this._emitPending) return;
    this._emitPending = true;
    setImmediate(() => {
      this._emitPending = false;
      this.seq += 1;
      this._broadcast('state', this.snapshot());
    });
    this._save();
  }

  /**
   * 弹幕很密的时候别每条都推全量状态：半秒合并一次。
   * 现场一两秒一条，基本每次都立刻刷新；压测时也不会把 SSE 打满。
   */
  _touchRateLimited() {
    const now = Date.now();
    if (now - (this._lastRateTouch || 0) >= 500) {
      this._lastRateTouch = now;
      this.touch();
      return;
    }
    if (this._rateTouchTimer) return;
    this._rateTouchTimer = setTimeout(() => {
      this._rateTouchTimer = null;
      this._lastRateTouch = Date.now();
      this.touch();
    }, 500);
  }

  /** 大屏报上来的摄像头/采集卡清单，控制台拿去列表挑设备 */
  setStreamDevices(list) {
    const seen = new Set();
    this.streamDevices = (Array.isArray(list) ? list : [])
      .map((d) => ({
        id: String((d && d.id) || '').slice(0, 200),
        label: String((d && d.label) || '未命名设备').slice(0, 120),
      }))
      .filter((d) => d.id && !seen.has(d.id) && seen.add(d.id))
      .slice(0, 20);
  }

  streamDevicesView() { return this.streamDevices.slice(); }

  snapshot() {
    const s = JSON.parse(JSON.stringify(this.state));
    s.seq = this.seq;
    s.winners = this.winners.slice(-40);
    s.participantNames = this.participants.map((p) => p.name);
    s.participantList = this.participants.map((p) => ({ name: p.name, seat: p.seat || '' }));
    s.playback = this.playback;
    s.metrics = this.metricsView();
    if (this.perf && Date.now() - this.perf.at < 12000) s.perf = this.perf;
    s.recent = this.recent.slice(-40);
    s.policy = {
      mode: this.whitelist.mode,
      total: this.whitelist.people.length,
      bannedCount: this.banned.length,
      blocked: this.blocked.count,
      reasons: this.blocked.reasons,
      blockedRecent: this.blocked.recent.slice(-8),
      emotes: this._emoteKeys.length,
    };
    s.bili = this.biliView();
    // 搭配赛：控制台要看作品编号、大屏要按编号找图，两边都从这一份拿
    s.match = this.matchView();
    // 抽奖结果落到本地的情况：控制台上要能看见「上一轮存到哪了」，
    // 存失败（磁盘满、权限不对）得当场说出来，不能让人以为存上了
    s.drawSaved = this.drawResultsSaved();
    s.serverTime = Date.now();
    // 剩余毫秒由服务端算好，大屏拿它直接倒，不用去猜两边时钟差
    if (s.vote) s.vote.remain = s.vote.endsAt ? Math.max(0, s.vote.endsAt - s.serverTime) : 0;
    // 谁投了哪项，控制台看明细用。uid 不给出去
    s.voteBallots = Object.keys(this.voteUids)
      .map((k) => ({ name: this.voteUids[k].name || '', opt: this.voteUids[k].opt, at: this.voteUids[k].at }))
      .sort((a, b) => b.at - a.at)
      .slice(0, 40);
    return s;
  }

  recentDanmaku(limit = 40) {
    return this.recent.slice(-limit);
  }

  // ---------- 弹幕 ----------
  /**
   * 关键词词表清洗：去空、去重、限长。
   * 现场是拿逗号空格随手敲的，敲重复了不该算两个词。
   */
  _cleanHlWords(list) {
    const out = [];
    const seen = new Set();
    (Array.isArray(list) ? list : []).forEach((w) => {
      const s = String(w == null ? '' : w).trim().slice(0, 16);
      if (!s) return;
      const k = s.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      out.push(s);
    });
    return out.slice(0, 60);
  }

  /** 一条弹幕命中了哪些高亮词，最多记四个，够大屏标了 */
  _hitWords(text) {
    const h = this.state.danmaku.hl;
    if (!h || !h.on || !h.words.length) return [];
    const low = String(text || '').toLowerCase();
    if (!low) return [];
    const hit = [];
    for (const w of h.words) {
      if (low.includes(w.toLowerCase())) {
        hit.push(w);
        if (hit.length >= 4) break;
      }
    }
    return hit;
  }
  /**
   * 弹幕入口。四条线都要过这一关：白名单 → 敏感词 → 限流 → 重复。
   * @param {string} text 内容
   * @param {string} name 昵称
   * @param {string} via  来源：wall(手机页) / ext(外部桥) / local(控制台手动)
   * @param {object} meta {uid, admin}
   */
  pushDanmaku(text, name, via, meta) {
    meta = meta || {};
    const source = via || 'wall';
    const who = String(name || '匿名').replace(/[\r\n\t]/g, ' ').trim().slice(0, 12) || '匿名';
    const uid = String(meta.uid || '').trim().slice(0, 20);
    let clean = String(text || '').replace(/[\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim();
    // 被拦下的原因记在这里，服务端好照实回一句人话，别再一律说「内容为空」
    this.dropReason = '';
    if (!clean) { this.dropReason = 'empty'; return null; }
    this._tickMetrics(1, 0);

    // 投票要在准入之前判：解除名单限制以后，名单外的人弹幕上不了墙，
    // 但票得算进去。放到准入后面判，那个开关就等于没开
    if (this.state.vote.open && (source === 'bili' || meta.ballot)) {
      this.castBallot(clean, who, uid || (meta.ballot ? 'rehearsal:' + who : ''));
    }
    // 搭配赛投票也一样要在准入之前：名单外的人弹幕上不了墙，但票得算进去
    if (this.state.match && this.state.match.vote.open) {
      this.castMatchBallot(clean, who, uid, { cheat: !!meta.cheat, via: source });
    }
    // 抢答同理，也要在准入之前判。三个来源都认：直播间、手机页、主持人本机试的
    if (this.state.quiz.open || this.state.quiz.winner) {
      this.castQuiz(clean, who, uid, { admin: !!meta.admin, via: source });
    }

    const adm = this._admit(who, uid, !!meta.admin, source);
    if (!adm.ok) { this._block(adm.reason, who, clean); return null; }

    if (this.banned.length) {
      const low = clean.toLowerCase();
      if (this.banned.some((w) => low.includes(w.toLowerCase()))) {
        this._block('banned', who, clean);
        return null;
      }
    }

    const key = uid || ('n:' + who);
    // 作弊弹幕（彩排）和主持人本机发的那条不受「一人一秒两条」的速度限制：
    // 一个人拿作弊把一百个作品投一遍，按限速得等五十秒，彩排根本没法走。
    // 这两个标记只有本机控制台能设，外面的人关不掉
    const speedy = !!meta.cheat || !!meta.admin;
    if (!speedy && !this._rateOk(key)) { this._block('rate', who, clean); return null; }

    const last = this._lastText.get(key);
    const now = Date.now();
    if (!speedy && last && last.text === clean && now - last.at < 3000) {
      this._block('dup', who, clean);
      return null;
    }
    this._lastText.set(key, { text: clean, at: now });
    if (this._lastText.size > 800) this._lastText.clear();

    if (clean.length > 40) clean = clean.slice(0, 40) + '…';

    const msg = {
      id: crypto.randomUUID(),
      text: clean,
      name: who,
      via: source,
      uid,
      at: Date.now(),
    };
    // 高亮词只做标记，不影响准入：挡不挡在 _admit 那关早就定了
    const hit = this._hitWords(clean);
    if (hit.length) { msg.hot = true; msg.hit = hit; }
    this.messages.push(msg);
    if (this.messages.length > 300) this.messages = this.messages.slice(-300);
    this.recent.push(msg);
    if (this.recent.length > 60) this.recent = this.recent.slice(-60);
    this.msgTotal += 1;
    this.state.stats.messages = this.msgTotal;
    // 暂停上墙：照常记录，只是不推给大屏；恢复后不补发，免得一次涌出来
    if (!this.state.danmaku.paused) { this._broadcast('danmaku', msg); this._tickMetrics(0, 1); }
    this._save();
    // 计数器变了要让控制台知道，不然发完弹幕数字不动，看着像断了
    this._touchRateLimited();
    return msg;
  }

  // ---------- 抽奖 ----------
  _pool(exclude) {
    return this.participants.filter((p) => !exclude.includes(p.name));
  }

  /** 从池子里不放回地抽 n 个人，用系统随机数 */
  // ---------- 公证抽奖 ----------

  /** 控制台要的那点东西（大屏走快照，不用这个） */
  _fairView() {
    const F = this.state.draw.fair;
    return {
      on: F.on, phase: F.phase, ruleVersion: F.ruleVersion, runId: F.runId,
      rosterHash: F.rosterHash, rosterTotal: F.rosterTotal,
      param: F.param, seed: F.seed, seedText: F.seedText,
      resultHash: F.resultHash, picked: F.picked, round: F.round,
      record: F.record || null,
      busy: F.busy, lastError: F.lastError, hint: F.hint,
    };
  }

  /**
   * 锁定名单：算指纹、留预览。**只在取数之前做**，做完这一轮名单就不再接受改动了。
   * 指纹进种子，等于把"名单当时长什么样"钉死在结果里。
   */
  _fairLockRoster() {
    const F = this.state.draw.fair;
    const roster = fair.rosterOf(this.participants);
    F.rosterHash = roster.hash;
    F.rosterTotal = roster.rows.length;
    // 名单全量给大屏：超过 120 人时大屏那边会改成向上循环滚动的字幕，
    // 不再只放前 120 个。存档体积不大（350 人约十几 KB），换来谁都能被公示到
    F.rosterPreview = roster.rows;
    return roster;
  }

  /**
   * 开一轮公证抽奖。
   *
   * 顺序不能乱：先锁名单拿指纹，再去取已经签名完成的信标轮次，最后算种子洗牌。
   * 取数失败就退回名单屏、把原因写在控制台上 —— 绝不能悄悄退回系统随机数，
   * 那样等于毁掉整场公证的意义。
   */
  async _fairStart() {
    const S = this.state;
    const D = S.draw;
    const F = D.fair;
    if (F.busy) return { ok: false, error: '上一轮还在取数，稍等一下' };
    if (!F.on) return { ok: false, error: '先打开公证模式' };
    if (D.rounds.length && !D.rounds[D.round]) return { ok: false, error: '排好的轮次都走完了' };
    const plan = D.rounds.length ? D.rounds[D.round] : null;
    const count = Math.max(1, Math.min(20, plan ? plan.people : (D.count || 1)));
    const dedupe = plan ? plan.dedupe : D.excludeWinners;
    const prize = plan ? plan.prize : '';

    const roster = this._fairLockRoster();
    if (!roster.rows.length) return { ok: false, error: '名单是空的，先导入名单' };

    F.busy = true;
    F.lastError = '';
    F.phase = 'param';
    F.param = null;
    F.seed = '';
    F.seedText = '';
    F.resultHash = '';
    F.picked = [];
    if (!F.runId) F.runId = 'rk' + Date.now().toString(36);
    S.scene = 'draw';
    this.touch();

    let p;
    try {
      // afterRound 传上一轮用掉的信标轮次：保证这轮拿到的是更新的那一轮，
      // 同一轮里连抽两次不会共用同一个随机值
      p = await fair.pickParam({ afterRound: F.beaconRound || 0 });
    } catch (e) {
      p = { ok: false, failures: [{ why: String((e && e.message) || e) }] };
    }
    if (!p.ok) {
      F.busy = false;
      F.phase = 'roster';
      F.lastError = '取不到随机信标：' + (p.failures || []).map((f) => f.key + ' ' + f.why).join('；')
        + '。公证模式不会退回本地随机数，' + F.hint;
      this._save();
      this.touch();
      return { ok: false, error: F.lastError };
    }

    // 只有取到数才动轮次号：失败的那次不能占掉一轮
    const round = (D.round || 0) + 1;
    const src = p.source;
    const paramView = {
      sourceKey: src.key,
      sourceName: src.name,
      sourceBrief: src.brief,
      api: src.api,
      note: src.note,
      d: p.bar.d,
      fieldNames: src.fieldNames,
      fields: p.bar.fields,
      fetchedAt: p.fetchedAt,
      lagS: Math.round(p.lagMs / 1000),
      rawSha256: fair.sha256(p.raw || ''),
      rawLen: String(p.raw || '').length,
      // 信标凭据单独拎出来，大屏侧边栏和导出图都要逐字印上
      beacon: p.beacon ? {
        round: p.beacon.round,
        period: p.beacon.period,
        randomness: p.beacon.randomness,
        signature: p.beacon.signature,
        publicKey: p.beacon.publicKey,
        chainHash: p.beacon.chainHash,
        producedAt: p.bar.d,
        crossChecked: p.crossChecked || 1,
        sources: p.sources || [src.key],
      } : null,
    };

    const at = Date.now();
    const r = fair.runFairDraw({
      participants: this.participants,
      winners: this.winners,
      count,
      exclude: dedupe,
      round,
      param: p,
      roster,
      runId: F.runId,
      at,
      root: this.root,
    });
    if (!r.ok) {
      F.busy = false;
      F.phase = 'roster';
      F.lastError = r.error || '抽不出来';
      this.touch();
      return { ok: false, error: F.lastError };
    }

    F.busy = false;
    F.phase = 'result';
    F.round = round;
    // 记下这轮用掉的信标轮次，下一轮必须比它大
    if (p.beacon) F.beaconRound = p.beacon.round;
    F.param = paramView;
    F.seed = r.rec.seed.hash;
    F.seedText = r.rec.seed.text;
    F.resultHash = r.rec.resultHash;
    F.picked = r.rec.picked;
    F.record = { runId: r.rec.runId, round: r.rec.round };

    D.round = round;
    D.prize = prize;
    const list = r.rec.picked.map((w) => ({ name: w.name, seat: w.seat || '', prize, at, round }));
    list.forEach((w) => this.winners.push({ name: w.name, seat: w.seat, prize, at, round }));
    D.lastResults = list;
    // 手动回看某一轮时，新抽出来的这一轮不抢画面；否则跟着最新一轮走
    D.viewRound = 0;
    D.last = list.map((w) => w.name).join('、');
    D.candidates = this.participants.map((x) => x.name);

    // 先落盘再推送：万一推送后进程就没了，磁盘上这份才是能拿来对账的
    const saved = this._saveDrawResults(round, list, {
      fair: true,
      param: paramView,
      seed: F.seed,
      resultHash: F.resultHash,
    });
    D.lastSaved = saved;

    this._save();
    this.touch();
    this._broadcast('draw_result', { winners: list, round, prize, fair: true });
    return {
      ok: true,
      round,
      picked: r.rec.picked,
      seed: F.seed,
      resultHash: F.resultHash,
      param: paramView,
      saved,
    };
  }

  _pickWinners(n, exclude) {
    const pool = this._pool(exclude).slice();
    const out = [];
    const take = Math.min(n, pool.length);
    for (let i = 0; i < take; i++) {
      const idx = crypto.randomInt(0, pool.length);
      out.push(pool.splice(idx, 1)[0]);
    }
    return out;
  }

  _seatOf(name) {
    const p = this.participants.find((x) => x.name === name);
    return p ? (p.seat || '') : '';
  }

  // ---------- 抽奖结果自动落盘 ----------
  /**
   * 每抽完一轮就把结果写一份到 data/draw-results/。
   *
   * 为什么不能只靠 data/state.json：那个文件是整份覆盖写的，一旦写到一半断电、
   * 或者现场误触「清空名单」，中奖记录就跟着没了。这里按轮次单独存，
   * 一次一轮、只增不改，清空名单也删不掉已经开出来的轮次。
   *
   * 写三样：
   *   draw-results.json   全量轮次（机器读，重启时能拿来对账）
   *   <日期>-第NN轮.csv   当轮名单（Excel 直接打开，赛后公示就用它）
   *   每次追加一行到 draw-results.log，哪怕 json 被覆盖了，日志里还留着原始记录
   */
  _saveDrawResults(round, list, extra) {
    const D = this.state.draw;
    const rel = D.saveDir || 'data/draw-results';
    const dir = path.join(this.root, rel);
    try {
      fs.mkdirSync(dir, { recursive: true });
      const at = (list[0] && list[0].at) || Date.now();
      const d = new Date(at);
      const pad = (n) => String(n).padStart(2, '0');
      const day = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
      const hms = pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
      // 文件名用「日期-时分秒」，不用第几轮：撤销后重抽还是同一个轮次号，
      // 按轮次号起名的话第二次会把第一次的文件覆盖掉，旧的那次就对不了账了
      const stamp = day + '-' + hms;
      const prize = (list.find((w) => w.prize) || {}).prize || '';

      // 1. 当轮 CSV：Excel 双击不乱码（带 BOM），一行一个人
      const csvRows = ['轮次,座号,昵称,奖项,时间'];
      list.forEach((w) => {
        csvRows.push([round, w.seat || '', w.name || '', w.prize || '',
          new Date(w.at || at).toLocaleString('zh-CN')]
          .map((v) => '"' + String(v).replace(/"/g, '""') + '"').join(','));
      });
      const csvBody = '\ufeff' + csvRows.join('\r\n');
      // 同一秒里撞名（手动补存、或两次开奖贴得很近）：内容一样就沿用原文件，
      // 内容不同就加 -2、-3 往后排，绝不覆盖掉另一份结果
      let csvFile = stamp + '.csv';
      let seq = 2;
      while (fs.existsSync(path.join(dir, csvFile))) {
        let old = '';
        try { old = fs.readFileSync(path.join(dir, csvFile), 'utf8'); } catch (e) {}
        if (old === csvBody) break;
        csvFile = stamp + '-' + (seq++) + '.csv';
      }
      fs.writeFileSync(path.join(dir, csvFile), csvBody, 'utf8');
      const recId = csvFile.replace(/\.csv$/i, '');

      // 2. 全量记录：一次落盘一条，按 id（日期时间）区分，不按轮次号去重。
      //    撤销重抽会有两条同轮次的记录，各自留着，回看时取最近那条
      const allFile = path.join(dir, 'draw-results.json');
      let all = { rounds: [], updatedAt: 0 };
      try {
        if (fs.existsSync(allFile)) {
          const j = JSON.parse(fs.readFileSync(allFile, 'utf8'));
          if (j && Array.isArray(j.rounds)) all = j;
        }
      } catch (e) { /* 旧文件坏了就重开一份，别让开奖因为读档失败而中断 */ }
      all.rounds = (all.rounds || []).filter((r) => r && r.id !== recId);
      all.rounds.push({
        id: recId,
        file: csvFile,
        round,
        at,
        prize,
        fair: !!(extra && extra.fair),
        param: (extra && extra.param) || null,
        seed: (extra && extra.seed) || '',
        resultHash: (extra && extra.resultHash) || '',
        winners: list.map((w) => ({ name: w.name, seat: w.seat || '', prize: w.prize || '' })),
      });
      all.rounds.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
      all.updatedAt = Date.now();
      fs.writeFileSync(allFile, JSON.stringify(all, null, 2), 'utf8');

      // 3. 追加日志：一行一轮，纯文本，误删 json 也还能照着这行找回
      const line = day + ' ' + hms + ' 第' + round + '轮'
        + (prize ? ' [' + prize + ']' : '') + ' '
        + list.map((w) => (w.seat ? w.seat + ' ' : '') + w.name).join('、')
        + ' → ' + csvFile + '\r\n';
      fs.appendFileSync(path.join(dir, 'draw-results.log'), line, 'utf8');

      return { ok: true, file: path.join(rel, csvFile), csv: csvFile, dir: rel, at, id: recId };
    } catch (e) {
      // 落盘失败不能把开奖本身弄挂：结果已经在内存和 state.json 里了，
      // 但要在控制台上说清楚，别让人以为存上了
      return { ok: false, error: String((e && e.message) || e), dir: rel };
    }
  }

  /** 读回本地已存的所有轮次（控制台「回看」下拉框和重启对账都用它） */
  drawResultsSaved() {
    const D = this.state.draw;
    const rel = D.saveDir || 'data/draw-results';
    const allFile = path.join(this.root, rel, 'draw-results.json');
    try {
      if (!fs.existsSync(allFile)) return { ok: true, rounds: [], dir: rel };
      const j = JSON.parse(fs.readFileSync(allFile, 'utf8'));
      return { ok: true, rounds: (j && j.rounds) || [], dir: rel, updatedAt: j && j.updatedAt };
    } catch (e) {
      return { ok: false, rounds: [], dir: rel, error: String((e && e.message) || e) };
    }
  }

  /**
   * 启动时把「大屏该放哪一轮」补回来。
   *
   * 为什么需要这一步：state.json 是延迟写（_save 攒一下再落），进程被强杀、
   * 断电、任务管理器结束任务的时候，最后一次改动根本没进磁盘。
   * 结果就是：中奖记录还在（早几秒写进去了），但 lastResults 空了，
   * 大屏上显示「准备开始」——现场看着像抽奖结果丢了。
   * data/draw-results 是每轮单独写的，比 state.json 新鲜，从这里补最可靠。
   */
  _restoreDrawView() {
    const D = this.state.draw;
    // 已经有内容就不动：正常退出重启时 state.json 是完整的，别拿存档去覆盖它
    if (Array.isArray(D.lastResults) && D.lastResults.length) return;
    const saved = this.drawResultsSaved();
    if (!saved.ok || !saved.rounds.length) return;

    // 撤销过的那次开奖不能拿来恢复：文件还在（留着对账），但记录上标了 undone
    const usable = saved.rounds.filter((r) => r && r.undone !== true && Array.isArray(r.winners) && r.winners.length);
    if (!usable.length) return;

    // 同轮次可能有多次尝试（撤销重抽），取时间最新的那条
    let rec;
    if (D.viewRound > 0) {
      const same = usable.filter((r) => Number(r.round) === D.viewRound)
        .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
      rec = same.length ? same[same.length - 1] : null;
    } else {
      const byTime = usable.slice().sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
      rec = byTime[byTime.length - 1];
    }
    if (!rec) return;

    const at = Number(rec.at) || Date.now();
    const round = Number(rec.round) || 1;
    D.lastResults = rec.winners.map((w) => ({
      name: String(w.name || '').slice(0, 12),
      seat: cleanSeat(w.seat),
      prize: String(w.prize || '').slice(0, 20),
      at,
      round,
    }));
    D.last = D.lastResults.map((w) => w.name).join('、');
    if (rec.prize) D.prize = String(rec.prize).slice(0, 20);
    // 轮次号也别比存档小：不然控制台显示「已开 3 轮」但存档里有第 4 轮
    const maxSaved = Math.max(...usable.map((r) => Number(r.round) || 0));
    if (maxSaved > (D.round || 0)) D.round = maxSaved;
    // 从存档补回来的，说明上次是异常结束：把这件事记在 hint 里，别悄悄糊过去
    if (D.fair) D.fair.lastError = '';
    D.restoredFrom = { round, at: Date.now(), dir: saved.dir };
  }

  /** 撤销一轮时，把它那条存档标成 undone（文件不删，留着对账；重启恢复会跳过它） */
  _markDrawAttemptUndone(round) {
    const rel = this.state.draw.saveDir || 'data/draw-results';
    const allFile = path.join(this.root, rel, 'draw-results.json');
    try {
      if (!fs.existsSync(allFile)) return;
      const j = JSON.parse(fs.readFileSync(allFile, 'utf8'));
      if (!j || !Array.isArray(j.rounds)) return;
      for (let i = j.rounds.length - 1; i >= 0; i--) {
        const r = j.rounds[i];
        if (r && Number(r.round) === Number(round) && !r.undone) {
          r.undone = true;
          r.undoneAt = Date.now();
          break;
        }
      }
      fs.writeFileSync(allFile, JSON.stringify(j, null, 2), 'utf8');
    } catch (e) { /* 标不了不影响撤销本身 */ }
  }

  // ---------- 投票 ----------
  _voteCounts() {
    const counts = Object.create(null);
    const bump = (id, kind) => {
      if (!id) return;
      const c = counts[id] || (counts[id] = { d: 0, w: 0 });
      c[kind] += 1;
    };
    for (const k in this.voteTokens) bump(this.voteTokens[k], 'w');
    for (const u in this.voteUids) {
      const e = this.voteUids[u];
      if (e) bump(e.opt, 'd');
    }
    return counts;
  }

  _recountVote() {
    const counts = this._voteCounts();
    let total = 0;
    let totalD = 0;
    let totalW = 0;
    for (const o of this.state.vote.options) {
      const c = counts[o.id] || { d: 0, w: 0 };
      o.dCount = c.d;
      o.wCount = c.w;
      o.count = c.d + c.w;
      total += o.count;
      totalD += c.d;
      totalW += c.w;
    }
    this.state.vote.total = total;
    this.state.vote.totalD = totalD;
    this.state.vote.totalW = totalW;
    this.state.stats.votes = total;
  }

  // ---------- 弹幕投票 ----------
  /** 在不在白名单里。uid 优先，昵称兜底 */
  _rosterOk(uid, name) {
    const u = String(uid || '').trim();
    if (u && this.wlUids.has(u)) return true;
    const n = String(name || '').trim().slice(0, 12).toLowerCase();
    return !!(n && this.wlNames.has(n));
  }

  /**
   * 这条弹幕是在投哪一项？认不出返回 null。
   * 认三种写法：单数字（1..N）、单字母（A..H）、选项原文。
   */
  _parseBallot(text) {
    const opts = this.state.vote.options || [];
    if (!opts.length) return null;
    let s = String(text || '').trim();
    if (!s) return null;
    // 去掉常扔在前面的记号：「#1」「第1」「1、」「1.」「1!」
    s = s.replace(/^[#＃\s]+/, '').replace(/^第\s*/, '');
    s = s.replace(/[、.。,，!！~～\s]+$/, '');
    if (!s) return null;

    let m = /^(\d{1,2})$/.exec(s);
    if (m) {
      const i = parseInt(m[1], 10) - 1;
      return i >= 0 && i < opts.length ? opts[i].id : null;
    }
    m = /^([A-Za-z])$/.exec(s);
    if (m) {
      const i = m[1].toUpperCase().charCodeAt(0) - 65;
      return i >= 0 && i < opts.length ? opts[i].id : null;
    }
    // 选项原文。允许带点前后缀（「投起风了」「起风了！」），但别长太多，
    // 不然「我刚才想起风了这句话真好听」也会被算成一票
    const flat = s.replace(/\s+/g, '').toLowerCase();
    let best = null;
    let bestLen = 0;
    for (const o of opts) {
      const lab = String(o.label || '').replace(/\s+/g, '').toLowerCase();
      if (!lab || lab.length < 2) continue;
      if (flat.length > lab.length + 6) continue;
      if (flat.includes(lab) && lab.length > bestLen) { best = o.id; bestLen = lab.length; }
    }
    return best;
  }

  /**
   * 弹幕投一票。这条要在准入之前判：
   * 解除名单限制以后，名单外的人弹幕上不了墙，但票得算进去，
   * 放在准入后面判就等于开关失效。
   */
  castBallot(text, name, uid) {
    const V = this.state.vote;
    if (!V.open) return { took: false, why: 'closed' };
    if (V.channel !== 'danmaku' && V.channel !== 'both') return { took: false, why: 'off' };
    const opt = this._parseBallot(text);
    if (!opt) {
      V.dm.invalid += 1;
      return { took: false, why: 'invalid' };
    }
    if (V.strict && !this._rosterOk(uid, name)) {
      V.dm.outsider += 1;
      this._voteTouch();
      return { took: false, why: 'outsider' };
    }
    const u = String(uid || '').trim();
    const key = u || ('n:' + String(name || '').trim().toLowerCase());
    // 一人一票，认第一条。后面改票的不算——不然最后十秒有人刷屏改票
    if (this.voteUids[key]) {
      V.dm.dup += 1;
      return { took: false, why: 'dup' };
    }
    this.voteUids[key] = { opt, at: Date.now(), name: String(name || '').slice(0, 12) };
    V.dm.accepted += 1;
    this._recountVote();
    this._save();
    this._voteTouch();
    return { took: true, why: 'ok', opt };
  }

  /** 投票这边动作频繁，别每条都推一次快照，半秒一次够了 */
  _voteTouch() {
    if (Date.now() - (this._lastVoteTouch || 0) < 500) return;
    this._lastVoteTouch = Date.now();
    this.touch();
  }

  // ---------- 弹幕竞猜 ----------
  /**
   * 答案归一化：全角转半角、去空白、去标点、转小写。
   * 现场发弹幕什么花样都有，「答案是风起时！」「风起时。」都得认。
   */
  _normQuiz(s) {
    return String(s == null ? '' : s)
      .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/[\s\u3000]+/g, '')
      .replace(/[，。！？、,.!?~～…:：;；'"“”‘’（）()\[\]【】<>《》「」『』\-—_\/\\|·*#@]/g, '')
      .toLowerCase();
  }

  /** 一题可以写几个都算对的答案，用 | / 、 逗号隔开 */
  _quizKeys(a) {
    return String(a || '').split(/[|｜\/、,，;；]+/)
      .map((x) => this._normQuiz(x))
      .filter(Boolean);
  }

  /** 这条弹幕答对了吗？返回命中的那个答案，没有就 null */
  _quizHit(text) {
    const keys = this._quizKeys(this.state.quiz.a);
    if (!keys.length) return null;
    const t = this._normQuiz(text);
    if (!t) return null;
    let best = null;
    for (const k of keys) {
      // 一两个字太容易撞上日常聊天，要求整条就是它
      if (k.length <= 2) {
        if (t === k && (!best || k.length > best.length)) best = k;
        continue;
      }
      // 长答案允许带前后缀（「是不是风起时」「风起时！！」），但别整句套娃
      if (t.length <= k.length + 6 && t.includes(k) && (!best || k.length > best.length)) best = k;
    }
    return best;
  }

  /** 现场名单里有没有这个人。手机页扫码进来的人就在这儿 */
  _wallRosterOk(name) {
    const n = String(name || '').trim();
    return !!n && this.participants.some((p) => p.name === n);
  }

  /**
   * 一条弹幕来抢答。跟投票一样要在准入之前判：
   * 名单外的人弹幕上不了墙，但答对没答对得先算清楚，主持人那边才看得出账。
   * 第一个人答对就锁题，后面再喊的记 late，不改结果。
   * meta: { admin 主持人本机发的, via 来源 }
   */
  castQuiz(text, name, uid, meta) {
    meta = meta || {};
    const Q = this.state.quiz;
    // 锁题之后还要接着判：不是要改结果，是想知道还有几个人也答对了，
    // 主持人复盘时看得见「这题不难，三个人同时喊」
    if (!Q.open && !Q.winner) return { took: false, why: 'closed' };
    if (!this._quizHit(text)) {
      if (Q.open) Q.dm.invalid += 1;
      return { took: false, why: 'invalid' };
    }
    // 主持人自己发的永远算。手机页扫码进来的人按现场名单认，
    // 直播间的人按 uid / 昵称对白名单 —— 两条路都认，才不会出现「怎么喊都不对」
    if (Q.strict && !meta.admin) {
      const ok = meta.via === 'wall'
        ? (this._wallRosterOk(name) || this._rosterOk(uid, name))
        : this._rosterOk(uid, name);
      if (!ok) {
        if (Q.open) Q.dm.outsider += 1;
        return { took: false, why: 'outsider' };
      }
    }
    if (Q.winner) {
      Q.dm.late += 1;
      return { took: false, why: 'late' };
    }
    const who = String(name || '匿名').slice(0, 12) || '匿名';
    const seat = this._seatOf(who);
    Q.winner = { name: who, seat, text: String(text || '').slice(0, 40), at: Date.now() };
    Q.answers.push({ q: Q.q, a: Q.a, name: who, seat, at: Q.winner.at });
    if (Q.answers.length > 60) Q.answers = Q.answers.slice(-60);
    Q.open = false;      // 第一人答对就收口，第二个再喊也不算
    Q.dm.accepted += 1;
    Q.total += 1;
    this._save();
    this.touch();
    return { took: true, why: 'ok', winner: Q.winner };
  }

  /** 出题：把第 i 题亮到屏上，同时开始收弹幕。i 传 null 就是重开当前这题 */
  _quizStart(i) {
    const Q = this.state.quiz;
    const n = Q.bank.length;
    if (i != null) {
      if (i < 0 || i >= n) return { ok: false, error: n ? '题库没有第 ' + (i + 1) + ' 题' : '题库是空的，先在竞猜页录题' };
      Q.index = i;
      Q.q = Q.bank[i].q;
      Q.a = Q.bank[i].a;
    }
    if (!Q.q) return { ok: false, error: '还没有题目，先填一题' };
    Q.open = true;
    Q.showAnswer = false;
    Q.startedAt = Date.now();
    Q.winner = null;
    Q.dm = { accepted: 0, late: 0, outsider: 0, invalid: 0 };
    this.state.scene = 'quiz';
    this._save();
    this.touch();
    return { ok: true, index: Q.index, q: Q.q };
  }

  // ---------- 指令入口 ----------
  /** 返回 {ok:true} 或 {ok:false, error:'...'} */
  command(cmd, args) {
    args = args || {};
    const S = this.state;
    // 媒体目录随时可能被拖进新文件：这个指令要用到的那个目录还是空的，就先扫一眼
    const MEDIA_OF_CMD = { image: 'images', mv: 'mv', music: 'music', ppt: 'ppt' };
    if (MEDIA_OF_CMD[cmd] && !(S.media[MEDIA_OF_CMD[cmd]] || []).length) this.refreshMedia();
    switch (cmd) {
      // 场景
      case 'set_scene': {
        const allowed = ['standby', 'danmaku', 'image', 'mv', 'music', 'ppt', 'draw', 'vote', 'quiz', 'board', 'live', 'match'];
        if (!allowed.includes(args.scene)) return { ok: false, error: '未知场景' };
        // 没东西可播就没得投，与其切过去一片黑，不如直接说清楚
        if (args.scene === 'live') {
          const st = this.state.streams;
          if (st.source === 'bili' && !this.bili.roomId) return { ok: false, error: '直播流选的是 B 站直播间，先在弹幕页填房间号' };
          if (st.source === 'url' && !st.url) return { ok: false, error: '直播流选的是自定义链接，先填拉流地址' };
        }
        S.scene = args.scene;
        this._imgTickAt = Date.now();
        if (args.scene === 'music') {
          if (!S.music.file) this.refreshMedia();
          S.music.playing = !!S.music.file;
        }
        if (args.scene !== 'mv') S.mv.playing = false;
        this.touch();
        return { ok: true };
      }
      // 搭配赛：一个文件夹一项比赛，整备 → 展示 → 瀑布墙 → 投票 → 得分墙 → 下一轮
      case 'match': {
        const M = this.state.match;
        const a = args.action || 'view';
        if (a === 'view') return { ok: true, match: this.matchView() };
        if (a === 'scan') {
          const folders = this._scanMatchFolders();
          this.touch();
          return { ok: true, folders };
        }
        if (a === 'open') {
          const folder = String(args.folder || '');
          if (!this._matchDir(folder)) return { ok: false, error: '找不到这个文件夹，点「重扫媒体」再看一眼' };
          if (MATCH_KINDS.includes(args.kind)) M.kind = args.kind;
          M.folder = folder;
          M.round = -1;
          M.phase = 'idle';
          M.finished = false;
          M.showAt = -1;
          M.history = [];
          M.roundLogs = this._matchLogIndex(folder);
          M.runId = '';
          this._matchResetVotes();
          this._matchSync(true, true);
          M.note = '选了「' + folder + '」，' + M.total + ' 个' + (M.kind === 'video' ? '视频' : '照片') + '，还没整备';
          this._save();
          this.touch();
          return { ok: true, match: this.matchView() };
        }
        if (a === 'config') {
          if (MATCH_KINDS.includes(args.kind)) {
            M.kind = args.kind;
            this._matchSync(true, true);
            M.round = -1;
            M.phase = 'idle';
            M.finished = false;
            M.showAt = -1;
            M.podium = [];
            M.awardAt = 0;
            M.roundLogs = this._matchLogIndex(M.folder);
            M.runId = '';
          }
          if (args.rounds !== undefined) {
            const raw = Array.isArray(args.rounds) ? args.rounds : String(args.rounds || '').split(/[,，\s]+/);
            const list = raw.map((x) => Math.round(Number(x))).filter((n) => Number.isFinite(n) && n >= 1 && n <= 999).slice(0, 5);
            M.rounds = list;
          }
          if (args.perVote !== undefined) M.perVote = Math.max(1, Math.min(20, Math.round(Number(args.perVote)) || 1));
          if (args.onlyWl !== undefined) M.onlyWl = !!args.onlyWl;
          if (args.allowRepeat !== undefined) M.allowRepeat = !!args.allowRepeat;
          if (args.hold !== undefined) M.hold = Math.max(2, Math.min(120, Math.round(Number(args.hold)) || 8));
          if (args.anim !== undefined) {
            if (MATCH_ANIMS.includes(args.anim)) M.anim = args.anim;
            else if (MATCH_ANIM_ALIAS[args.anim]) M.anim = MATCH_ANIM_ALIAS[args.anim];
          }
          // 只点「白名单筛选」这类单个开关时别把赛况提示盖掉，那是主持人正看着的
          if (args.rounds !== undefined || args.perVote !== undefined || args.hold !== undefined || args.anim !== undefined) {
            M.note = '赛程 ' + (M.rounds.length ? M.rounds.join(' → ') : '还没设')
              + '，每人 ' + M.perVote + ' 票，每张 ' + M.hold + ' 秒';
          }
          this._save();
          this.touch();
          return { ok: true, match: this.matchView() };
        }
        if (a === 'prep') return this._matchPrep();
        if (a === 'start') return this._matchStart();
        if (a === 'next') return this._matchAdvance(1);
        if (a === 'prev') return this._matchAdvance(-1);
        if (a === 'wall') return this._matchWall();
        if (a === 'vote_open') return this._matchVoteOpen(args.secs);
        if (a === 'vote_close') return this._matchVoteClose();
        if (a === 'next_round') return this._matchNextRound();
        if (a === 'award') return this._matchAward(args.on !== false);
        if (a === 'stop') return this._matchStop();
        if (a === 'sort') {
          const desc = args.desc !== false;
          M.sortDesc = desc;
          const list = (M.result && M.result.length ? M.result : this._matchSorted(this._matchAlive())
            .map((w, i) => ({ no: w.no, name: w.name, votes: w.votes, cover: w.cover, next: w.votes > 0 && i < (M.rounds[M.round] || 1) })));
          M.result = list.sort((x, y) => (desc ? (y.votes - x.votes) : (x.votes - y.votes)) || (x.no - y.no));
          this.touch();
          return { ok: true, match: this.matchView() };
        }
        if (a === 'reset') {
          this._matchResetVotes();
          M.round = -1;
          M.phase = 'idle';
          M.finished = false;
          M.showAt = -1;
          M.showNo = 0;
          M.podium = [];
          M.awardAt = 0;
          M.history = [];
          M.roundLogs = [];
          M.runId = '';
          M.note = '整场清空了：票和轮次清零，作品文件不动，磁盘上的投票存档还留着（还能导出公示）';
          this._save();
          this.touch();
          return { ok: true, match: this.matchView() };
        }
        // 存了哪些轮：控制台「导出」旁边显示存档条数，也能点开看
        if (a === 'archive') {
          const list = this._matchArchiveRead(M.folder).map((x) => ({
            id: x.id, runId: x.runId, round: x.round, at: x.at, total: x.total,
            ballots: x.ballots, quota: x.quota, items: (x.items || []).length,
          }));
          return { ok: true, archive: list };
        }
        // 大屏报「这个视频播完了」：按播完算，比等固定时长准
        if (a === 'ended') {
          if (M.phase === 'showing' && M.kind === 'video') return this._matchAdvance(1);
          return { ok: true };
        }
        return { ok: false, error: '未知的搭配赛操作：' + a };
      }
      case 'panic': {
        S.scene = args.mode === 'black' ? 'black' : 'standby';
        S.mv.playing = false;
        S.music.playing = false;
        this.touch();
        return { ok: true };
      }
      case 'toggle_danmaku': {
        S.overlay.danmaku = !!args.on;
        this._save();
        this.touch();
        return { ok: true };
      }
      // 图片
      case 'image': {
        const list = S.media.images;
        if (!list.length) return { ok: false, error: '图片目录还是空的' };
        if (args.action === 'next') { S.image.index = (S.image.index + 1) % list.length; S.scene = 'image'; }
        else if (args.action === 'prev') { S.image.index = (S.image.index - 1 + list.length) % list.length; S.scene = 'image'; }
        else if (args.action === 'index') {
          S.image.index = Math.max(0, Math.min(list.length - 1, args.index | 0));
          S.scene = 'image';
        }
        else if (args.action === 'autoplay') { S.image.autoplay = !!args.on; this._imgTickAt = Date.now(); }
        else if (args.action === 'interval') S.image.interval = Math.max(2, Math.min(120, args.value | 0));
        this.touch();
        return { ok: true };
      }
      // 视频
      case 'mv': {
        const list = S.media.mv;
        if (args.action === 'load') {
          if (!list.includes(args.file)) return { ok: false, error: '没有这个视频' };
          S.mv.file = args.file; S.mv.playing = false; S.mv.seekTo = 0;
          S.scene = 'mv';
        } else if (args.action === 'play') {
          if (!S.mv.file) return { ok: false, error: '先选一个视频' };
          S.mv.playing = true; S.scene = 'mv';
        } else if (args.action === 'pause') {
          S.mv.playing = false;
        } else if (args.action === 'stop') {
          S.mv.playing = false; S.mv.seekTo = 0;
        } else if (args.action === 'seek') {
          S.mv.seekTo = Math.max(0, Number(args.position) || 0);
        } else if (args.action === 'next') {
          if (!list.length) return { ok: false, error: '视频目录还是空的' };
          const i = list.indexOf(S.mv.file);
          S.mv.file = list[(i + 1 + list.length) % list.length];
          S.mv.playing = true; S.mv.seekTo = 0; S.scene = 'mv';
        } else return { ok: false, error: '未知视频指令' };
        this.touch();
        return { ok: true };
      }
      // 音乐
      case 'music': {
        const list = S.media.music;
        if (args.action === 'load') {
          if (!list.includes(args.file)) return { ok: false, error: '没有这首曲子' };
          S.music.file = args.file; S.music.playing = true; S.scene = 'music';
        } else if (args.action === 'play') {
          if (!S.music.file && list.length) S.music.file = list[0];
          if (!S.music.file) return { ok: false, error: '音乐目录还是空的' };
          S.music.playing = true;
        } else if (args.action === 'pause') {
          S.music.playing = false;
        } else if (args.action === 'next' || args.action === 'prev') {
          if (!list.length) return { ok: false, error: '音乐目录还是空的' };
          const d = args.action === 'next' ? 1 : -1;
          // 当前这首不在清单里（刚被删了）：下一首从头放，上一首从尾放。直接拿 -1 去算会跳到倒数第二首
          const found = list.indexOf(S.music.file);
          const i = found >= 0 ? found : (d > 0 ? -1 : 0);
          S.music.file = list[(i + d + list.length) % list.length];
          S.music.playing = true;
        } else if (args.action === 'seek') {
          // 拖进度条。位置不是数字就当没拖
          const pos = Number(args.position);
          if (Number.isFinite(pos) && pos >= 0) S.music.seekTo = pos;
        } else if (args.action === 'volume') {
          S.music.volume = clamp01(args.value, S.music.volume);
        } else return { ok: false, error: '未知音乐指令' };
        this._save();
        this.touch();
        return { ok: true };
      }
      // PPT：打开 / 翻页
      case 'ppt': {
        const P = S.ppt;
        if (args.action === 'load') {
          const r = this._openDeck(args.file, 0);
          if (!r.ok) return r;
          S.scene = 'ppt';
          this.touch();
          return r;
        } else if (args.action === 'next') {
          return this._pptStep(1);
        } else if (args.action === 'prev') {
          return this._pptStep(-1);
        } else if (args.action === 'index') {
          if (!P.total) return { ok: false, error: '还没打开 PPT' };
          P.index = Math.max(0, Math.min(P.total - 1, Number(args.index) || 0));
          S.scene = 'ppt';
        } else if (args.action === 'rebuild') {
          // 手改过 PPT 但时间戳没变、或者上次导出是坏的，用这个强制重导
          if (!P.deck) return { ok: false, error: '先选一个 PPT' };
          if (P.deck.endsWith('/')) return { ok: false, error: '图片文件夹不用转，直接换张图就行' };
          const at = P.index;
          try { fs.rmSync(pptconv.cacheDirOf(this.mediaRoot, P.deck), { recursive: true, force: true }); } catch (e) {}
          const r = this._openDeck(P.deck, at);
          if (!r.ok) return r;
          S.scene = 'ppt';
          this.touch();
          return r;
        } else return { ok: false, error: '未知 PPT 指令' };
        this._save();
        this.touch();
        return { ok: true };
      }
      // 预排播放列表
      case 'queue': {
        const kind = String(args.kind || '');
        if (!QUEUE_KINDS.includes(kind)) return { ok: false, error: '这个模块没有预排列表' };
        const q = S.queues[kind] || (S.queues[kind] = []);
        const list = S.media[MEDIA_OF_QUEUE[kind]] || [];
        if (args.action === 'add') {
          const f = this._findFile(list, args.file);
          if (!f) return { ok: false, error: '清单里没有这个文件' };
          if (q.includes(f)) return { ok: false, error: '这一项已经在列表里了' };
          q.push(f);
        } else if (args.action === 'del') {
          const i = Number(args.index);
          if (!(i >= 0 && i < q.length)) return { ok: false, error: '没有这一项' };
          q.splice(i, 1);
          if (S.qat[kind] >= i) S.qat[kind] = Math.max(-1, S.qat[kind] - 1);
        } else if (args.action === 'clear') {
          S.queues[kind] = [];
          S.qat[kind] = -1;
        } else if (args.action === 'move') {
          const i = Number(args.index);
          const j = args.dir === 'up' ? i - 1 : i + 1;
          if (!(i >= 0 && i < q.length) || !(j >= 0 && j < q.length)) return { ok: false, error: '到头了' };
          const t = q[i]; q[i] = q[j]; q[j] = t;
          const at = S.qat[kind];
          if (at === i) S.qat[kind] = j;
          else if (at === j) S.qat[kind] = i;
        } else if (args.action === 'next') {
          return this._queueStep(kind, 1);
        } else if (args.action === 'prev') {
          return this._queueStep(kind, -1);
        } else if (args.action === 'jump') {
          const i = Number(args.index);
          if (!(i >= 0 && i < q.length)) return { ok: false, error: '没有这一项' };
          const r = this._playFile(kind, q[i]);
          if (!r || r.ok === false) return r || { ok: false, error: '这一项播不了' };
          S.qat[kind] = i;
        } else if (args.action === 'set') {
          const seen = new Set();
          S.queues[kind] = (Array.isArray(args.list) ? args.list : [])
            .map((f) => this._findFile(list, f))
            .filter((f) => f && !seen.has(f) && seen.add(f));
          S.qat[kind] = -1;
        } else return { ok: false, error: '未知预排指令' };
        this._save();
        this.touch();
        return { ok: true, total: S.queues[kind].length, at: S.qat[kind] };
      }
      case 'danmaku_ctl': {
        if (args.action === 'pause') S.danmaku.paused = !!args.on;
        else if (args.action === 'speed') S.danmaku.speed = Math.max(4, Math.min(20, args.value | 0));
        else if (args.action === 'clear') {
          // 清屏不只是把屏上飞的擦掉：累计条数也一起归零。
          // 否则面板上还挂着上一段的数字，现场看着像没清干净。
          this.recent = [];
          this.messages = [];
          this.msgTotal = 0;
          S.stats.messages = 0;
          this.metrics = {
            in: 0, out: 0, secIn: 0, secOut: 0, peakIn: 0, peakOut: 0,
            _t: Date.now(), _nIn: 0, _nOut: 0, clients: this.metrics.clients,
          };
          this._broadcast('clear', {});
        } else if (args.action === 'reload') {
          this._loadPolicy();
          this._loadEmotes();
        } else if (args.action === 'clear_blocked') {
          this.blocked = { count: 0, reasons: Object.create(null), recent: [] };
        } else if (args.action === 'hl') {
          // 不传 words 就只动开关；传了就是整份替换（前端每次都把整行发过来）
          const H = S.danmaku.hl;
          if (args.words !== undefined) H.words = this._cleanHlWords(args.words);
          if (args.on !== undefined) H.on = !!args.on;
        } else if (args.action === 'pin') {
          // 精选是开关式的：再点同一条就摘下来，主持人不用专门找取消按钮
          const id = String(args.id || '');
          const P = S.danmaku.pinned;
          const at = P.findIndex((x) => x.id === id);
          if (at >= 0) {
            P.splice(at, 1);
            this._save();
            this.touch();
            return { ok: true, pinned: P.length, removed: true };
          }
          const m = this.messages.find((x) => x.id === id) || this.recent.find((x) => x.id === id);
          if (!m) return { ok: false, error: '这条翻过去了，从最近弹幕里挑一条' };
          P.push({ id: m.id, name: m.name, text: m.text, at: m.at });
          while (P.length > 3) P.shift();
          this._save();
          this.touch();
          return { ok: true, pinned: P.length, text: m.text };
        } else if (args.action === 'unpin') {
          S.danmaku.pinned = [];
        } else if (args.action === 'reset_metrics') {
          // 压测/实测前把计数器归零，省得跟上一轮的累计值混在一起
          this.metrics = {
            in: 0, out: 0, secIn: 0, secOut: 0, peakIn: 0, peakOut: 0,
            _t: Date.now(), _nIn: 0, _nOut: 0, clients: this.metrics.clients,
          };
        } else return { ok: false, error: '未知弹幕指令' };
        this._save();
        this.touch();
        return { ok: true };
      }
      // 弹幕白名单
      case 'whitelist': {
        const W = this.whitelist;
        if (args.action === 'add') {
          const name = String(args.name || '').trim().slice(0, 16);
          const uid = String(args.uid || '').trim().slice(0, 20);
          if (!name && !uid) return { ok: false, error: '名字和 uid 至少填一个' };
          const dup = W.people.find((p) => (uid && p.uid === uid) || (!uid && name && p.name === name));
          if (dup) return { ok: false, error: '名单里已经有了' };
          W.people.push({ name, uid, note: String(args.note || '').slice(0, 20) });
          // 人太多只留后面的。主播那条永远排在最前面，直接从头截会把它截掉，所以先摘出来再放回去
    if (W.people.length > 800) {
      const hosts = W.people.filter((p) => p.note === 'host');
      W.people = hosts.concat(W.people.filter((p) => p.note !== 'host').slice(-(800 - hosts.length)));
    }
        } else if (args.action === 'remove') {
          const uid = String(args.uid || '').trim();
          const name = String(args.name || '').trim();
          if (!uid && !name) return { ok: false, error: '要删谁？' };
          const before = W.people.length;
          W.people = W.people.filter((p) => (uid ? p.uid !== uid : p.name !== name));
          if (W.people.length === before) return { ok: false, error: '名单里没这个人' };
        } else if (args.action === 'clear') {
          W.people = [];
        } else if (args.action === 'mode') {
          W.mode = args.mode === 'open' ? 'open' : 'strict';
        } else if (args.action === 'reload') {
          this._loadPolicy();
        } else if (args.action === 'import_text') {
          // 「谁能上墙」这张卡也能整份 CSV 导进来，和报名向导走同一套解析
          const r = this.importUids(args.text, { replace: args.replace === true });
          if (!r.ok) return r;
          return { ...r, mode: W.mode };
        } else return { ok: false, error: '未知白名单指令' };
        this._reindexWhitelist();
        this._savePolicy();
        this.touch();
        return { ok: true, mode: W.mode, total: W.people.length };
      }
      // 公证抽奖：四步走。规则和名单必须在取数之前公示完，这是整个公证的前提。
      // 名单一旦锁定，这一轮就不再接受增删 —— 指纹就是承诺，改一个人就变
      case 'fair': {
        const F = this.state.draw.fair;
        const a = args.action || 'view';
        if (a === 'view') return { ok: true, fair: this._fairView() };
        if (a === 'mode') {
          F.on = args.on !== false;
          F.lastError = '';
          if (F.on) {
            F.phase = 'rules';
            if (!F.runId) F.runId = 'rk' + Date.now().toString(36);
            this._fairLockRoster();
          } else {
            F.phase = 'idle';
          }
          this._save();
          this.touch();
          return { ok: true, on: F.on, phase: F.phase };
        }
        if (a === 'phase') {
          const ph = String(args.phase || '');
          if (!['idle', 'rules', 'roster', 'param', 'result'].includes(ph)) {
            return { ok: false, error: '未知阶段' };
          }
          if (ph === 'roster') this._fairLockRoster();
          F.phase = ph;
          F.lastError = '';
          this._save();
          this.touch();
          return { ok: true, phase: ph, rosterTotal: F.rosterTotal, rosterHash: F.rosterHash };
        }
        if (a === 'start') return this._fairStart();
        if (a === 'reset') {
          F.param = null; F.seed = ''; F.seedText = ''; F.resultHash = ''; F.picked = [];
          F.phase = F.on ? 'roster' : 'idle';
          F.lastError = '';
          this._save();
          this.touch();
          return { ok: true };
        }
        return { ok: false, error: '未知公证指令' };
      }
      // 抽奖
      case 'draw': {
        const D = S.draw;
        if (args.action === 'add') {
          const name = String(args.name || '').trim().slice(0, 12);
          const seat = cleanSeat(args.seat);
          if (!name) return { ok: false, error: '名字是空的' };
          const exist = this.participants.find((p) => p.name === name);
          if (exist) {
            if (seat) exist.seat = seat;
          } else {
            this.participants.push({ id: crypto.randomUUID(), name, seat, at: Date.now() });
          }
          S.stats.participants = this.participants.length;
        } else if (args.action === 'remove') {
          this.participants = this.participants.filter((p) => p.name !== args.name);
          S.stats.participants = this.participants.length;
        } else if (args.action === 'update') {
          // 现场改人名和座号：写完座位表发现打错字，不用去动 JSON
          const p = this.participants.find((x) => x.name === args.name);
          if (!p) return { ok: false, error: '名单里没这个人，可能刚被移掉了' };
          const nn = String(args.newName == null ? p.name : args.newName).trim().slice(0, 12);
          if (!nn) return { ok: false, error: '名字不能空着' };
          if (nn !== p.name && this.participants.some((x) => x !== p && x.name === nn)) {
            return { ok: false, error: '名单里已经有一个「' + nn + '」了' };
          }
          if (nn !== p.name) {
            // 已经中过奖的记录跟着改名，不然同一个人在两处叫不同名字
            this.winners.forEach((w) => { if (w.name === p.name) w.name = nn; });
            p.name = nn;
          }
          if (args.seat != null) p.seat = cleanSeat(args.seat);
          D.candidates = this.participants.map((x) => x.name);
          this._save();
          this.touch();
          return { ok: true, name: p.name, seat: p.seat };
        } else if (args.action === 'import_text') {
          // 批量导入一份名单（粘贴或 CSV 文件）；replace=true 时整份覆盖，否则合并
          const rows = csv.parse(args.text);
          if (!rows.length) return { ok: false, error: '一行都没读到，看看是不是复制漏了' };

          let start = 0;
          let map = csv.mapColumns(rows[0]);
          if (map && (map.name >= 0 || map.seat >= 0)) start = 1;
          else map = null;

          const parsed = [];
          const skipped = [];
          let bad = 0;
          for (let i = start; i < rows.length; i++) {
            const r = rows[i];
            let name = ''; let seat = '';
            if (map) {
              name = map.name >= 0 ? String(r[map.name] || '').trim() : '';
              seat = map.seat >= 0 ? String(r[map.seat] || '').trim() : '';
              // 表头认了列但内容是空的，比如有人把座号那列留白，就当没有
              if (!name && map.name < 0) name = r.find((c) => c && !csv.isSeat(c)) || '';
            } else {
              const cells = r.filter(Boolean);
              if (cells.length === 1) {
                // 只有一列一律当名字：宁可名字怪一点，也不要把人漏掉
                name = cells[0];
              } else {
                for (const c of cells) {
                  // 纯数字或者"12桌"这种当座号，其余第一个当名字
                  if (!seat && csv.isSeat(c)) seat = c;
                  else if (!name) name = c;
                }
              }
            }
            if (!name) {
              bad += 1;
              if (skipped.length < 3) skipped.push(r.filter(Boolean).join(' | ').slice(0, 40));
              continue;
            }
            parsed.push({ name: name.slice(0, 12), seat: cleanSeat(seat) });
          }
          if (!parsed.length) return { ok: false, error: '没认出任何一行' };
          if (args.replace === true) this.participants = [];
          let added = 0; let dup = 0;
          for (const item of parsed) {
            const exist = this.participants.find((x) => x.name === item.name);
            if (exist) { if (item.seat) exist.seat = item.seat; dup += 1; continue; }
            this.participants.push({ id: crypto.randomUUID(), name: item.name, seat: item.seat, at: Date.now() });
            added += 1;
          }
          S.stats.participants = this.participants.length;
          D.candidates = this.participants.map((x) => x.name);
          this._save();
          this.touch();
          return {
            ok: true, added, dup, bad, skipped, total: this.participants.length,
            sample: parsed.slice(0, 3).map((p) => p.name + (p.seat ? ' · ' + p.seat : '')),
          };
        } else if (args.action === 'clear') {
          this.participants = [];
          this.winners = [];
          D.last = null;
          D.lastResults = [];
          D.round = 0;
          // 正在滚动的那一轮作废：不然名单都清空了，两秒后它还把人写回中奖名单
          this._drawSeq = (this._drawSeq || 0) + 1;
          D.rolling = false;
          S.stats.participants = 0;
        } else if (args.action === 'exclude') {
          D.excludeWinners = !!args.on;
        } else if (args.action === 'import') {
          const n = this._importRoster();
          S.stats.participants = this.participants.length;
          if (!n) return { ok: false, error: 'config/roster.json 里没有名单，发布版自带大喵家族范例，被清空了就填回去' };
          return { ok: true, count: n };
        } else if (args.action === 'count') {
          D.count = Math.max(1, Math.min(20, args.value | 0));
        } else if (args.action === 'start') {
          // 上一轮还没落定就别开新的：否则连点两下会把同一个人抽中两次。
          // 十万毫秒是兜底，万一定时器没回来，别把抽奖永久锁死。
          if (D.rolling && Date.now() - (D.rollStart || 0) < 10000) {
            return { ok: false, error: '正在抽，等这一轮落定' };
          }
          D.rollStart = Date.now();
          // 排了轮次就按轮次走，没排就还用上面那两个手动的开关
          const plan = D.rounds.length ? D.rounds[D.round] : null;
          if (D.rounds.length && !plan) {
            return { ok: false, error: '排好的 ' + D.rounds.length + ' 轮都走完了' };
          }
          const dedupe = plan ? plan.dedupe : D.excludeWinners;
          const exclude = dedupe ? this.winners.map((w) => w.name) : [];
          const n = Math.max(1, Math.min(20, plan ? plan.people : (D.count || 1)));
          const prize = plan ? plan.prize : '';
          const picked = this._pickWinners(n, exclude);
          if (!picked.length) return { ok: false, error: '名单是空的，或者已经全中过奖了' };
          D.rolling = true;
          D.round = (D.round || 0) + 1;
          D.prize = prize;
          const round = D.round;
          const seq = (this._drawSeq = (this._drawSeq || 0) + 1);
          S.scene = 'draw';
          this.touch();
          // 动画时长由前端控制，这里到点把结果一次性发出去。
          // 中途名单被清空的话序号就对不上，这一轮直接作废
          setTimeout(() => {
            if (seq !== this._drawSeq) return;
            D.rolling = false;
            const at = Date.now();
            const list = picked.map((p) => ({ name: p.name, seat: p.seat || '', prize, at, round }));
            list.forEach((w) => this.winners.push({ name: w.name, seat: w.seat, prize, at, round }));
            D.lastResults = list;
            // 手动回看某一轮时，新抽出来的这一轮不抢画面；否则跟着最新一轮走
            D.viewRound = 0;
            D.last = list.map((w) => w.name).join('、');
            // 落盘放在推送之前：先保证磁盘上有，再让大屏放礼花
            D.lastSaved = this._saveDrawResults(round, list, { fair: false });
            this._save();
            this._broadcast('draw_result', { winners: list, round, prize });
            this.touch();
          }, D.rollMs || 2600);
        } else if (args.action === 'rounds') {
          // 整份替换轮次编排：控制台改完一次发过来，不走增删单条留着错位
          if (!Array.isArray(args.list)) return { ok: false, error: '轮次要给成数组' };
          const rows = args.list.slice(0, 40).map((r) => ({
            people: Math.max(1, Math.min(20, Number(r && r.people) || 1)),
            prize: String((r && r.prize) || '').slice(0, 20),
            dedupe: !(r && r.dedupe === false),
          }));
          D.rounds = rows;
          this._save();
          this.touch();
          return { ok: true, total: rows.length };
        } else if (args.action === 'viewRound') {
          // 让大屏改放某一轮的结果，不抽新的。
          // 0 / 不传 = 回到「跟着最新一轮走」，之后抽奖会自动接管画面
          const want = args.round == null ? 0 : Number(args.round) || 0;
          if (!want) {
            D.viewRound = 0;
            const last = this.winners.length ? this.winners[this.winners.length - 1].round : 0;
            D.lastResults = this.winners.filter((w) => w.round === last)
              .map((w) => ({ name: w.name, seat: w.seat || '', prize: w.prize || '', at: w.at, round: w.round }));
            this._save();
            this.touch();
            return { ok: true, round: last, shown: D.lastResults.length, follow: true };
          }
          const rows = this.winners.filter((w) => w.round === want);
          if (!rows.length) return { ok: false, error: '第 ' + want + ' 轮没有记录' };
          D.viewRound = want;
          D.lastResults = rows.map((w) => ({ name: w.name, seat: w.seat || '', prize: w.prize || '', at: w.at, round: w.round }));
          D.last = rows.map((w) => w.name).join('、');
          D.prize = (rows.find((w) => w.prize) || {}).prize || '';
          this._save();
          this.touch();
          return { ok: true, round: want, shown: rows.length, follow: false };
        } else if (args.action === 'saved') {
          // 本地已存的轮次清单：控制台「回看」下拉框用它，也能当场核对存没存上
          return Object.assign({ ok: true }, this.drawResultsSaved());
        } else if (args.action === 'resetRecords') {
          // 清空开奖记录并重置轮次：名单和轮次编排不动。
          // 本地自动存档也一起清，不然重启时 _restoreDrawView 会把刚清掉的记录又捞回来
          if (D.rolling) return { ok: false, error: '正在抽，等这一轮落定再清' };
          this.winners = [];
          D.round = 0;
          D.last = null;
          D.lastResults = [];
          D.viewRound = 0;
          D.prize = '';
          D.rolling = false;
          this._drawSeq = (this._drawSeq || 0) + 1;
          D.lastSaved = null;
          D.restoredFrom = null;
          const F = D.fair;
          if (F) {
            F.round = 0;
            F.picked = [];
            F.param = null;
            F.seed = '';
            F.seedText = '';
            F.resultHash = '';
            F.record = null;
            F.lastError = '';
            F.phase = 'idle';
          }
          try { fs.rmSync(path.join(this.root, D.saveDir || 'data/draw-results'), { recursive: true, force: true }); } catch (e) {}
          try { fs.rmSync(path.join(this.root, 'data', 'draw-archive'), { recursive: true, force: true }); } catch (e) {}
          this._save();
          this.touch();
          return { ok: true };
        } else if (args.action === 'saveNow') {
          // 手动补存一次当前这一轮（比如刚才落盘失败，想再试一遍）
          const r = D.round ? this.winners.filter((w) => w.round === D.round) : [];
          if (!r.length) return { ok: false, error: '还没有可存的轮次' };
          const saved = this._saveDrawResults(D.round, r, { fair: false });
          D.lastSaved = saved;
          this._save();
          return Object.assign({ ok: saved.ok !== false, round: D.round, saved }, saved.error ? { error: saved.error } : {});
        } else if (args.action === 'undo') {
          const last = this.winners.length ? this.winners[this.winners.length - 1].round : 0;
          if (!last) return { ok: false, error: '没有可撤销的' };
          const removed = this.winners.filter((w) => w.round === last);
          this.winners = this.winners.filter((w) => w.round !== last);
          D.round = Math.max(0, (D.round || 0) - 1);
          D.lastResults = [];
          D.viewRound = 0;
          D.last = this.winners.length ? this.winners[this.winners.length - 1].name : null;
          // 存档文件不删（留着对账），把它标成已撤销，免得重启时又被当成有效结果恢复
          this._markDrawAttemptUndone(last);
          this._save();
          this.touch();
          return { ok: true, undone: removed.map((w) => w.name).join('、'), round: last };
        } else if (args.action === 'removeWinner') {
          // 单独摘掉一个中奖的人（比如他已经走了），轮次号不动，免得后面重号
          const name = String(args.name || '').trim();
          if (!name) return { ok: false, error: '要删谁？' };
          const round = args.round == null ? null : Number(args.round);
          let idx = -1;
          for (let i = this.winners.length - 1; i >= 0; i--) {
            if (this.winners[i].name !== name) continue;
            if (round != null && this.winners[i].round !== round) continue;
            idx = i;
            break;
          }
          if (idx < 0) return { ok: false, error: '中奖名单里没有这个人' };
          const removed = this.winners.splice(idx, 1)[0];
          // 上一屏结果里只有最近一轮的人；摘的要是更早几轮的，那一屏本来就没有他，不用动
          if (round == null || round === D.round) {
            D.lastResults = (D.lastResults || []).filter((w) => w.name !== removed.name);
          }
          const left = this.winners.filter((w) => w.name === name);
          D.last = left.length ? left[left.length - 1].name : null;
          this._save();
          this.touch();
          return { ok: true, removed: removed.name, round: removed.round };
        } else return { ok: false, error: '未知抽奖指令' };
        D.candidates = this.participants.map((p) => p.name);
        this._save();
        this.touch();
        return { ok: true };
      }
      // 投票
      case 'vote': {
        const V = S.vote;
        if (args.action === 'set') {
          const opts = (args.options || [])
            .map((o) => String(o || '').trim())
            .filter(Boolean)
            .slice(0, 8);
          V.question = String(args.question || '').trim().slice(0, 40);
          V.options = opts.map((label, i) => ({
            id: 'o' + (i + 1),
            label: label.slice(0, 30),
            count: 0, dCount: 0, wCount: 0,
          }));
          this.voteTokens = Object.create(null);
          this.voteUids = Object.create(null);
          V.open = false; V.closed = false; V.total = 0;
          V.totalD = 0; V.totalW = 0; V.openedAt = 0;
          // 上一轮要是开着倒计时就换题，尾巴上的倒计时也得一起清，不然新题头顶还挂着旧钟
          V.endsAt = 0; V.remain = 0;
          V.dm = { accepted: 0, dup: 0, outsider: 0, invalid: 0 };
          S.stats.votes = 0;
        } else if (args.action === 'channel') {
          // 票从哪来。改通道不清票，主持人临场换路子不该把已经投掉的作废
          const c = String(args.value || '');
          if (c !== 'danmaku' && c !== 'web' && c !== 'both') return { ok: false, error: '途径只有线上分会场、现场扫码、两边都收' };
          V.channel = c;
        } else if (args.action === 'strict') {
          // 默认只认名单。关掉就是谁都能投
          if (args.on !== undefined) V.strict = !!args.on;
          else V.strict = !V.strict;
        } else if (args.action === 'open') {
          if (!V.options.length) return { ok: false, error: '先设好题目和选项' };
          V.open = true; V.closed = false;
          V.openedAt = Date.now();
          S.scene = 'vote';
        } else if (args.action === 'timer') {
          // 计时投票：直接开，到点由 _startTicker 自动收票，主持人不用盯着
          if (!V.options.length) return { ok: false, error: '先设好题目和选项' };
          const sec = Math.max(0, Math.min(3600, Number(args.seconds) || 0));
          if (!sec) {
            V.endsAt = 0; V.remain = 0;
          } else {
            V.endsAt = Date.now() + sec * 1000;
            V.open = true; V.closed = false;
            V.openedAt = Date.now();
            S.scene = 'vote';
          }
        } else if (args.action === 'close') {
          V.open = false; V.closed = true;
          V.endsAt = 0; V.remain = 0;   // 手动结束就把计时一起停了，别留个鬼表在屏上
        } else if (args.action === 'reset') {
          this.voteTokens = Object.create(null);
          this.voteUids = Object.create(null);
          V.dm = { accepted: 0, dup: 0, outsider: 0, invalid: 0 };
          this._recountVote();
          V.open = false; V.closed = false;
          V.endsAt = 0; V.remain = 0; V.openedAt = 0;
        } else if (args.action === 'reveal') {
          V.open = false; V.closed = true;
          V.endsAt = 0; V.remain = 0;
        } else if (args.action === 'bank_set') {
          // 题库：提前存好的几套题。一套 = 题目 + 两到八个选项
          const list = Array.isArray(args.bank) ? args.bank.slice(0, 20) : [];
          V.bank = list
            .map((x) => ({
              q: String((x && x.q) || '').trim().slice(0, 40),
              options: (Array.isArray(x && x.options) ? x.options : [])
                .map((o) => String(o || '').trim())
                .filter(Boolean)
                .slice(0, 8)
                .map((o) => o.slice(0, 30)),
            }))
            .filter((x) => x.q && x.options.length >= 2);
          if (V.bankAt >= V.bank.length) V.bankAt = -1;
        } else if (args.action === 'bank_apply') {
          const item = V.bank[args.index | 0];
          if (!item) return { ok: false, error: '题库里没有这一套' };
          V.bankAt = args.index | 0;
          V.question = item.q;
          V.options = item.options.map((label, i) => ({
            id: 'o' + (i + 1), label,
            count: 0, dCount: 0, wCount: 0,
          }));
          this.voteTokens = Object.create(null);
          this.voteUids = Object.create(null);
          V.open = false; V.closed = false; V.total = 0;
          V.totalD = 0; V.totalW = 0; V.openedAt = 0;
          // 上一轮要是开着倒计时就换题，尾巴上的倒计时也得一起清，不然新题头顶还挂着旧钟
          V.endsAt = 0; V.remain = 0;
          V.dm = { accepted: 0, dup: 0, outsider: 0, invalid: 0 };
          S.stats.votes = 0;
        } else if (args.action === 'bank_next') {
          if (!V.bank.length) return { ok: false, error: '题库是空的，先在投票页存几套题' };
          const r = this.command('vote', { action: 'bank_apply', index: (V.bankAt + 1) % V.bank.length });
          if (r.ok) r.index = V.bankAt;
          return r;
        } else return { ok: false, error: '未知投票指令' };
        this._save();
        this.touch();
        return { ok: true };
      }
      // 竞猜：预设题目答案，开抢答，盯弹幕
      case 'quiz': {
        const Q = S.quiz;
        if (args.action === 'bank') {
          const list = Array.isArray(args.list) ? args.list : [];
          Q.bank = list.slice(0, 60).map((x) => ({
            q: String((x && x.q) || '').trim().slice(0, 80),
            a: String((x && x.a) || '').trim().slice(0, 60),
          })).filter((x) => x.q);
          if (Q.index >= Q.bank.length) Q.index = Q.bank.length - 1;
        } else if (args.action === 'set') {
          Q.q = String(args.question || '').trim().slice(0, 80);
          Q.a = String(args.answer || '').trim().slice(0, 60);
          // 手写的一题不跟题库排队，题号清掉，大屏就不会写「第几题」写错
          Q.index = -1;
          Q.winner = null;
          Q.open = false;
          Q.showAnswer = false;
          Q.startedAt = 0;
          Q.dm = { accepted: 0, late: 0, outsider: 0, invalid: 0 };
        } else if (args.action === 'start') {
          return this._quizStart(args.index == null ? null : args.index | 0);
        } else if (args.action === 'again') {
          return this._quizStart(null);
        } else if (args.action === 'next') {
          if (!Q.bank.length) return { ok: false, error: '题库是空的，先在下面录题' };
          const target = Q.index + 1;
          if (target >= Q.bank.length) return { ok: false, error: '题库到最后一题了' };
          return this._quizStart(target);
        } else if (args.action === 'prev') {
          if (!Q.bank.length) return { ok: false, error: '题库是空的' };
          const target = Math.max(0, Q.index - 1);
          return this._quizStart(target);
        } else if (args.action === 'close') {
          Q.open = false;
        } else if (args.action === 'reveal') {
          Q.open = false;
          Q.showAnswer = true;
        } else if (args.action === 'strict') {
          if (args.on !== undefined) Q.strict = !!args.on;
          else Q.strict = !Q.strict;
        } else if (args.action === 'reset') {
          Q.winner = null;
          Q.showAnswer = false;
          Q.open = false;
          Q.dm = { accepted: 0, late: 0, outsider: 0, invalid: 0 };
        } else if (args.action === 'clear') {
          Q.answers = [];
        } else return { ok: false, error: '未知竞猜指令' };
        this._save();
        this.touch();
        return { ok: true, quiz: { index: Q.index, open: Q.open, winner: Q.winner } };
      }
      // 待机屏文字（大屏开场前挂着的那份请柬）
      case 'standby_text': {
        const T = S.standby || (S.standby = this._default().standby);
        if (args.action === 'reset') {
          S.standby = this._default().standby;
        } else if (args.action === 'set') {
          const clean = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
          if (typeof args.label === 'string') {
            const lab = clean(args.label, 16);
            T.label = lab || this._default().standby.label;
          }
          if (typeof args.kicker === 'string') T.kicker = clean(args.kicker, 30);
          if (typeof args.title === 'string') T.title = clean(args.title, 24);
          if (typeof args.sub === 'string') T.sub = clean(args.sub, 60);
        } else return { ok: false, error: '未知待机屏文字指令' };
        this._save();
        this.touch();
        return { ok: true, standby: S.standby };
      }
      // 边框皮肤
      case 'skin': {
        const K = S.skin;
        if (args.action === 'reload') {
          this.refreshSkins();
        } else if (args.action === 'set') {
          if (!K.list.some((x) => x.file === args.file)) return { ok: false, error: '皮肤文件夹里没有这张' };
          K.current = args.file;
          this._skinOff = false;
          const meta = K.list.find((x) => x.file === args.file);
          if (meta && typeof meta.opacity === 'number') K.opacity = meta.opacity;
        } else if (args.action === 'next' || args.action === 'prev') {
          if (!K.list.length) return { ok: false, error: '皮肤文件夹是空的' };
          const i = K.list.findIndex((x) => x.file === K.current);
          const d = args.action === 'next' ? 1 : -1;
          const next = K.list[((i < 0 ? 0 : i) + d + K.list.length) % K.list.length];
          K.current = next.file;
          this._skinOff = false;
        } else if (args.action === 'off') {
          K.current = '';
          this._skinOff = true;
        } else if (args.action === 'opacity') {
          K.opacity = clamp01(args.value, K.opacity);
        } else if (args.action === 'anim') {
          // 动效只影响大屏那层 CSS，不碰皮肤图本身
          const v = String(args.value || 'none');
          if (!['none', 'breath', 'petals'].includes(v)) return { ok: false, error: '未知动效' };
          K.anim = v;
        } else if (args.action === 'view') {
          // 画面自己缩放和挪位。边框图不透明会压住四边，把画面缩进去让开
          const V = K.view;
          if (args.reset) {
            V.scale = 1; V.x = 0; V.y = 0;
          } else {
            if (typeof args.scale === 'number') V.scale = Math.max(0.5, Math.min(1, Number(args.scale)));
            if (typeof args.x === 'number') V.x = Math.max(-30, Math.min(30, Number(args.x)));
            if (typeof args.y === 'number') V.y = Math.max(-30, Math.min(30, Number(args.y)));
          }
        } else return { ok: false, error: '未知边框指令' };
        this._save();
        this.touch();
        return { ok: true, current: K.current, total: K.list.length };
      }
      // 大屏图层：数组顺序就是叠放顺序，越靠后越在前面
      case 'layers': {
        const L = S.layers;
        if (args.action === 'reset') {
          S.layers = this._default().layers;
          this._save();
          this.touch();
          return { ok: true, layers: S.layers };
        }
        const i = L.findIndex((x) => x.key === args.key);
        if (i < 0) return { ok: false, error: '没有这一层' };
        if (args.action === 'up' || args.action === 'down') {
          // up = 往前提 = 在数组里往后挪，和列表的视觉顺序一致
          const to = i + (args.action === 'up' ? 1 : -1);
          if (to < 0 || to >= L.length) return { ok: false, error: args.action === 'up' ? '已经在最前面了' : '已经压到最底了' };
          const t = L[i]; L[i] = L[to]; L[to] = t;
        } else if (args.action === 'toggle') {
          L[i].on = args.on !== false;
        } else if (args.action === 'opacity') {
          L[i].opacity = clamp01(args.value, L[i].opacity);
        } else return { ok: false, error: '未知图层指令' };
        this._save();
        this.touch();
        return { ok: true, layers: S.layers };
      }
      // B 站直连：向导里存的房间号、cookie、权限确认、报名导入
      case 'bili': {
        const B = this.bili;
        if (args.action === 'set') {
          if (args.roomId != null) {
            const r = String(args.roomId).trim();
            if (r && !/^\d{2,12}$/.test(r)) return { ok: false, error: '直播间号是纯数字，填房间地址最后那串' };
            B.roomId = r;
          }
          if (args.cookie != null) {
            const c = this._normalizeCookie(args.cookie);
            if (c && !/SESSDATA=/.test(c)) return { ok: false, error: '这段里没有 SESSDATA，确认一下粘的是不是 cookie' };
            B.cookie = c.slice(0, 4000);
            B.cookieAt = c ? Date.now() : 0;
            const m = c.match(/DedeUserID=(\d+)/);
            if (m) B.hostUid = m[1];
            if (!c) B.uname = '';
          }
          if (args.uname != null) B.uname = String(args.uname).slice(0, 30);
          if (args.hostUid != null) B.hostUid = String(args.hostUid).replace(/\D/g, '').slice(0, 20);
          this._saveBili();
          if (B.hostUid) this._ensureHost();
          // 常驻接收正开着的话，换了登录态得拿新的重连一次，
          // 否则光存了 cookie，桥上跑的仍是旧的游客身份，主持人会以为没生效
          let restarted = false;
          if (this.bridge && B.roomId && this.bridge.state !== 'idle') {
            this.bridge.start({ roomId: B.roomId, cookie: B.cookie });
            restarted = true;
          }
          this.touch();
          return { ok: true, bili: this.biliView(), restarted };
        }
        if (args.action === 'ack') {
          B.permAck = args.on !== false;
          this._saveBili();
          this.touch();
          return { ok: true, bili: this.biliView() };
        }
        if (args.action === 'clear_cookie') {
          // 连主播身份一起撤掉：没有 cookie 就没有"主播"，留着反而让人以为还认得出来
          B.cookie = '';
          if (B.hostUid) {
            this.whitelist.people = this.whitelist.people.filter((p) => !(p.note === 'host'));
            this._reindexWhitelist();
            this._savePolicy();
          }
          B.hostUid = '';
          B.uname = '';
          this._saveBili();
          this.touch();
          return { ok: true, bili: this.biliView() };
        }
        if (args.action === 'import_uids') return this.importUids(args.text, { replace: args.replace === true });
        if (args.action === 'start') {
          if (!this.bridge) return { ok: false, error: '弹幕桥没加载，重启一下服务' };
          if (!B.roomId) return { ok: false, error: '先填直播间号' };
          const st = this.bridge.start({ roomId: B.roomId, cookie: B.cookie });
          this.touch();
          return {
            ok: true,
            bridge: st,
            note: B.cookie ? '' : '没存 cookie，现在是游客身份，人一多容易被踢',
          };
        }
        if (args.action === 'stop') {
          if (!this.bridge) return { ok: false, error: '弹幕桥没加载，重启一下服务' };
          const st = this.bridge.stop();
          this.touch();
          return { ok: true, bridge: st };
        }
        if (args.action === 'tested') {
          // 详情一起存下来：不然控制台一收到状态推送，刚测出来的房间和条数就没了
          B.lastTest = {
            ok: args.ok === true,
            at: Date.now(),
            message: String(args.message || '').slice(0, 200),
            detail: (args.detail && typeof args.detail === 'object') ? args.detail : null,
          };
          this._saveBili();
          this.touch();
          return { ok: true, bili: this.biliView() };
        }
        return { ok: false, error: '未知 B 站指令' };
      }
      case 'play': {
        // ---- 控制台直接改节目单：增、删、改、挪 ----
        if (args.action === 'add' || args.action === 'remove'
          || args.action === 'update' || args.action === 'move') {
          const N = this.playlist.length;
          const P = this.state.program;

          if (args.action === 'add') {
            const kind = String(args.kind || 'standby').toLowerCase();
            if (!PROGRAM_KINDS.includes(kind)) return { ok: false, error: '没有这种类型' };
            const at = args.index == null ? N : Math.max(0, Math.min(N, args.index | 0));
            this.playlist.splice(at, 0, this._newProgramItem(kind));
            // 插在正在播的那项前面，当前位置要跟着往后挪一格，不然会指错人
            if (P.index >= at && P.index >= 0) P.index += 1;
          } else if (args.action === 'remove') {
            const i = args.index | 0;
            if (i < 0 || i >= N) return { ok: false, error: '没有这一项' };
            this.playlist.splice(i, 1);
            if (P.index > i) P.index -= 1;
            else if (P.index === i) P.index = i - 1;   // 删掉的正是正在播的，退回上一项
          } else if (args.action === 'update') {
            const i = args.index | 0;
            const it = this.playlist[i];
            if (!it) return { ok: false, error: '没有这一项' };
            if (args.title != null) it.title = String(args.title).slice(0, 30) || '第 ' + (i + 1) + ' 项';
            if (args.kind != null) {
              const k = String(args.kind).toLowerCase();
              if (!PROGRAM_KINDS.includes(k)) return { ok: false, error: '没有这种类型' };
              it.kind = k;
            }
          } else {
            const i = args.index | 0;
            const j = i + (args.dir === 'up' ? -1 : 1);
            if (i < 0 || i >= N || j < 0 || j >= N) return { ok: false, error: '到头了，挪不动' };
            const moved = this.playlist.splice(i, 1)[0];
            this.playlist.splice(j, 0, moved);
            if (P.index === i) P.index = j;
            else if (P.index === j) P.index = i;
          }

          if (!this._writePlaylist()) return { ok: false, error: '节目单文件写不进去，可能是只读' };
          this._syncProgramView();
          this._save();
          this.touch();
          // 把挪完的顺序一起带回去：控制台拿这份直接重画，不用等状态推送，
          // 也不用自己猜着挪（猜错一次，后面的高亮和进度就全错位）
          return { ok: true, total: this.playlist.length, index: P.index, items: this.state.program.items };
        }

        if (args.action === 'reload') {
          this._loadPlaylist();
          this.touch();
          return { ok: true, total: this.playlist.length };
        }
        if (args.action === 'goto') return this.gotoProgram(args.index | 0);
        if (args.action === 'next') return this.goProgram(1);
        if (args.action === 'prev') return this.goProgram(-1);
        if (args.action === 'rehearse') return this.rehearse();
        if (args.action === 'reset') {
          this.state.program.index = -1;
          this._syncProgramView();
          this.touch();
          return { ok: true };
        }
        return { ok: false, error: '未知节目单指令' };
      }
      // 直播流模块：切源、填拉流地址、选设备
      case 'streams': {
        const st = this.state.streams;
        if (args.action !== 'set') return { ok: false, error: '未知直播流指令' };
        if (args.source !== undefined) {
          if (!['bili', 'device', 'url'].includes(args.source)) return { ok: false, error: '不认识这种直播流源' };
          st.source = args.source;
        }
        if (args.url !== undefined) st.url = String(args.url || '').trim().slice(0, 2000);
        if (args.deviceId !== undefined) st.deviceId = String(args.deviceId || '').slice(0, 200);
        if (args.deviceLabel !== undefined) st.deviceLabel = String(args.deviceLabel || '').slice(0, 120);
        this.touch();
        return { ok: true, streams: Object.assign({}, st) };
      }
      case 'refresh_media': {
        this.refreshMedia();
        this.refreshSkins();
        this.touch();
        return { ok: true, media: S.media };
      }
      default:
        return { ok: false, error: '未知指令 ' + cmd };
    }
  }

  // ---------- 手机端（公网入口，不需要令牌） ----------
  wallJoin(name) {
    const n = String(name || '').trim().slice(0, 12);
    if (!n) return { ok: false, error: '先起个名字' };
    // 这个口子谁都能调，名单得有个顶：不设上限的话有人写个脚本刷一晚上，名单和中奖池全废
    if (this.participants.length >= 5000) return { ok: false, error: '名单已经满了（5000 人），找主持人加' };
    if (!this.participants.some((p) => p.name === n)) {
      this.participants.push({ id: crypto.randomUUID(), name: n, at: Date.now() });
      this.state.stats.participants = this.participants.length;
      this.state.draw.candidates = this.participants.map((p) => p.name);
      this._save();
      this.touch();
    }
    return { ok: true, name: n };
  }

  wallVote(optionId, token) {
    const V = this.state.vote;
    if (!V.open) return { ok: false, error: '投票还没开始' };
    if (V.channel !== 'web' && V.channel !== 'both') return { ok: false, error: '这回只收线上分会场的弹幕票' };
    // 设备标识只认不长的字符串：传个对象或者几千字的串进来，票表会被塞成什么样不好说
    if (typeof token !== 'string' || !token) return { ok: false, error: '缺少设备标识' };
    token = token.slice(0, 64);
    if (!V.options.some((o) => o.id === optionId)) return { ok: false, error: '没有这个选项' };
    if (this.voteTokens[token]) {
      if (this.voteTokens[token] === optionId) return { ok: true, same: true };
      return { ok: false, error: '你已经投过了' };
    }
    this.voteTokens[token] = optionId;
    this._recountVote();
    this._save();
    this.touch();
    return { ok: true };
  }

  wallVoted(token) {
    return this.voteTokens[token] || null;
  }

  reportPlayback(data) {
    if (!data) return;
    // 搭配赛的视频播完了：按播完翻页，比掐固定秒数准。
    // 同一个编号两秒内只认一次，免得 ended 连发两遍直接跳掉一个作品
    if (data.matchEnded) {
      const M = this.state.match;
      const no = Number(data.matchEnded) || 0;
      if (M && M.phase === 'showing' && M.kind === 'video' && (!no || no === M.showNo)) {
        const g = this._matchEndGuard;
        if (!g || g.no !== M.showNo || Date.now() - g.at > 2000) {
          this._matchEndGuard = { no: M.showNo, at: Date.now() };
          this._matchAdvance(1);
        }
      }
    }
    if (data.perf) {
      // 大屏自己报的帧率和 DOM 数，只在 ?perf=1 时上报
      this.perf = {
        fps: Number(data.perf.fps) || 0,
        lag: Number(data.perf.lag) || 0,
        nodes: Number(data.perf.nodes) || 0,
        at: Date.now(),
      };
    }
    for (const k of ['mv', 'music']) {
      if (data[k]) {
        this.playback[k] = {
          playing: !!data[k].playing,
          time: Number(data[k].time) || 0,
          duration: Number(data[k].duration) || 0,
        };
      }
    }
    this._broadcast('playback', this.playback);
  }
}

module.exports = { Store, IMG_EXT, AUD_EXT, VID_EXT };
