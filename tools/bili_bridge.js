'use strict';
/**
 * B 站弹幕 · 常驻桥
 *
 * 和 bili_test.js 的分工：那个是"体检"，连几秒数一数就断；这个是"上班"，
 * 一条长连接挂着，收到的每条 DANMU_MSG 都交给上层送进大屏，断了自己接回来。
 *
 * 几个必须记住的坑（都踩过）：
 *   1. 重连必须重新拿 token —— 旧 token 复用会被直接踢掉
 *   2. 认证包 8 秒内没收到 op=8 回执，就是被限流了，得退避重试
 *   3. 心跳 30 秒一次，不发会被服务器在 60 秒左右剪断
 *   4. 拿凭证要 wbi 签名，请求头别太"完整"（UA 太像脚本反而 -352）
 */
const { signedQuery, get, parseFrame, encode } = require('./bili_test');
const { connectWS } = require('./wsraw');
const identity = require('./bili_identity');

const HEARTBEAT_MS = 30 * 1000;
const AUTH_TIMEOUT_MS = 8000;
const RETRY_BASE_MS = 3000;
const RETRY_MAX_MS = 20000;

class DanmakuBridge {
  /**
   * @param {{onDanmaku?:Function, onStatus?:Function}} opts
   *   onDanmaku({text,name,uid,admin}) 返回 false 表示被下游拦下（白名单/敏感词）
   */
  constructor(opts) {
    opts = opts || {};
    this.onDanmaku = opts.onDanmaku || (() => true);
    this.onStatus = opts.onStatus || (() => {});
    this.roomId = '';
    this.cookie = '';
    this.state = 'idle';        // idle / connecting / live / retry
    this.ws = null;
    this.timer = null;
    this.heart = null;
    this.authTimer = null;
    this.fails = 0;
    this.stats = {
      recv: 0, pass: 0, blocked: 0, connects: 0,
      lastAt: 0, lastName: '', lastText: '',
      roomReal: '', live: false, err: '',
    };
  }

  status() {
    return {
      state: this.state,
      roomId: this.roomId,
      roomReal: this.stats.roomReal,
      live: this.stats.live,
      recv: this.stats.recv,
      pass: this.stats.pass,
      blocked: this.stats.blocked,
      connects: this.stats.connects,
      lastAt: this.stats.lastAt,
      lastName: this.stats.lastName,
      lastText: this.stats.lastText,
      err: this.stats.err,
    };
  }

  _emit() {
    try { this.onStatus(this.status()); } catch (e) { /* 上层出错不该弄崩桥 */ }
  }

  _set(state, err) {
    const changed = this.state !== state;
    this.state = state;
    if (err != null) this.stats.err = err;
    if (changed || err != null) this._emit();
  }

  start({ roomId, cookie }) {
    this.stop(true);
    this.roomId = String(roomId || '').trim();
    this.cookie = String(cookie || '').trim();
    this.fails = 0;
    // 每次开始接收都从零算，别把上一次的条数混进来
    this.stats = {
      recv: 0, pass: 0, blocked: 0, connects: 0,
      lastAt: 0, lastName: '', lastText: '',
      roomReal: '', live: false, err: '',
    };
    if (!/^\d{2,12}$/.test(this.roomId)) {
      this._set('idle', '房间号看着不对，应该是纯数字');
      return this.status();
    }
    this._set('connecting');
    this._connect();
    return this.status();
  }

  stop(silent) {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.heart) { clearInterval(this.heart); this.heart = null; }
    if (this.authTimer) { clearTimeout(this.authTimer); this.authTimer = null; }
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try { ws.close(); } catch (e) {}
    }
    if (!silent) {
      this.state = 'idle';
      this.stats.roomReal = '';
      this.stats.err = '';
      this._emit();
    }
    return this.status();
  }

  /** 拿房间、签名、凭 token 连上去 */
  async _connect() {
    if (this.state !== 'connecting' && this.state !== 'retry') return;
    let real = this.roomId;
    let token = '';
    let host = 'broadcastlv.chat.bilibili.com';
    let port = 443;
    let uid = 0;
    let cookie = this.cookie;
    try {
      // 用户 cookie 缺的 buvid / bili_ticket 用游客身份补上，身份稳定了才不容易被 -352 和踢
      cookie = await identity.effective(this.cookie);
    } catch (e) { /* 拿不到就按原样连 */ }
    try {
      const init = await get('https://api.live.bilibili.com/room/v1/Room/room_init?id=' + this.roomId, cookie);
      if (!init || init.code !== 0) {
        throw new Error('房间号查不到：' + ((init && init.message) || '可能填错了'));
      }
      real = init.data.room_id;
      this.stats.roomReal = String(real);
      this.stats.live = init.data.live_status === 1;

      const q = await signedQuery({ id: real, type: 0 }, cookie);
      const dm = await get('https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?' + q, cookie);
      if (!dm || dm.code !== 0) {
        const code = dm && dm.code;
        throw new Error((code === -352 || code === -101)
          ? 'cookie 失效或者签名没过（' + code + '），重新登录一次'
          : '拿不到弹幕凭证：' + ((dm && dm.message) || '返回码 ' + code));
      }
      token = dm.data.token || '';
      // getDanmuInfo 返回里已经不带 uid 了（2026-12-08 实测是 undefined）。
      // 登录态必须从 cookie 的 DedeUserID 补，否则 uid=0 跟 token 绑定的账号对不上，
      // 认证包一发出去服务端就把连接剪了——表现就是「游客能连，登录反而连不上」。
      uid = dm.data.uid || identity.uidOf(cookie);
      const h = (dm.data.host_list || []).find((x) => x.wss_port) || (dm.data.host_list || [])[0];
      if (h) { host = h.host; port = h.wss_port || 443; }
    } catch (e) {
      this._retry(e.message);
      return;
    }
    if (!this.roomId) return;   // 拿凭证期间被 stop 了
    this._open(real, host, port, token, uid, identity.buvidOf(cookie));
  }

  _open(real, host, port, token, uid, buvid) {
    let ws;
    try {
      ws = connectWS(host, port, '/sub');
    } catch (e) {
      this._retry('连不上弹幕服务器：' + e.message);
      return;
    }
    this.ws = ws;

    ws.on('open', () => {
      if (this.ws !== ws) return;
      ws.send(encode(7, JSON.stringify({
        uid: uid || 0, roomid: real, protover: 3, platform: 'web', type: 2, key: token,
        buvid: buvid || '',
      })));
      ws.send(encode(2, ''));
      // 8 秒没回执 = 被限流，别再干等
      this.authTimer = setTimeout(() => {
        if (this.ws === ws) this._retry('连上了但没收到认证回执，多半被限流了，等一会儿再试');
      }, AUTH_TIMEOUT_MS);
      // 心跳：不发会被服务器剪断
      this.heart = setInterval(() => {
        try { ws.send(encode(2, '')); } catch (e) {}
      }, HEARTBEAT_MS);
    });

    ws.on('message', (buf) => {
      if (this.ws !== ws) return;
      for (const p of parseFrame(buf)) {
        if (p.op === 8) {
          // 认证回执
          if (this.authTimer) { clearTimeout(this.authTimer); this.authTimer = null; }
          this.fails = 0;
          this.stats.connects += 1;
          this._set('live', '');
          continue;
        }
        if (p.op !== 5 || !p.json || !p.json.cmd) continue;
        if (!String(p.json.cmd).startsWith('DANMU_MSG')) continue;
        const info = p.json.info || [];
        const text = String(info[1] || '');
        if (!text) continue;
        const user = info[2] || [];
        const name = String(user[1] || '观众');
        const uid = user[0] != null ? String(user[0]) : '';
        const admin = !!(user[2] || user[3]);   // 房管 / 主播
        this.stats.recv += 1;
        this.stats.lastAt = Date.now();
        this.stats.lastName = name.slice(0, 12);
        this.stats.lastText = text.slice(0, 30);
        let keep = true;
        try { keep = this.onDanmaku({ text, name, uid, admin }) !== false; } catch (e) { keep = false; }
        if (keep) this.stats.pass += 1; else this.stats.blocked += 1;
        this._emit();
      }
    });

    ws.on('error', (e) => {
      if (this.ws !== ws) return;
      this._retry('连接出错：' + ((e && e.message) || '未知原因'));
    });
    ws.on('close', () => {
      if (this.ws !== ws) return;
      this._retry(this.state === 'live'
        ? ''
        : '连接被服务器关掉了（多半是登录态和 token 对不上，重新登录一次试试）');
    });
  }

  _retry(reason) {
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try { ws.close(); } catch (e) {}
    }
    if (this.heart) { clearInterval(this.heart); this.heart = null; }
    if (this.authTimer) { clearTimeout(this.authTimer); this.authTimer = null; }
    if (!this.roomId) { this.stop(); return; }
    this.fails += 1;
    const wait = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * this.fails);
    this._set('retry', reason || ('断了，' + Math.round(wait / 1000) + ' 秒后重连'));
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.roomId) return;
      this.state = 'connecting';
      this._connect();
    }, wait);
  }
}

module.exports = { DanmakuBridge };
