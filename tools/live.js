'use strict';
/**
 * 线上分会场 —— 取 B 站直播间的流地址
 *
 * 只做一件事：给个房间号，回一条能直接喂给 hls.js 的 m3u8 地址。
 * 不去嵌 B 站那个播放页 —— 试过，现在 blanc 页会跳回完整直播间，
 * 还带滑块验证，嵌进大屏就是一屏导航栏加一个验证码，没法看。
 *
 * 地址带签名，B 站那边一般给一小时左右，所以缓存二十分钟就重取，
 * 过期之前换掉，别等播到一半断流再找原因。
 */
const { signedQuery, get } = require('./bili_test');

const CACHE_MS = 20 * 60 * 1000;
const cache = Object.create(null);

/** 从 B 站那堆流里挑一条最稳的：优先 HLS + avc，hls.js 吃得下，兼容性也最好 */
function pickStream(playurl) {
  const streams = (playurl && playurl.stream) || [];
  const out = [];
  for (const st of streams) {
    for (const f of st.format || []) {
      for (const c of f.codec || []) {
        const info = (c.url_info && c.url_info[0]) || null;
        if (!info || !c.base_url) continue;
        out.push({
          protocol: st.protocol_name,
          format: f.format_name,
          codec: c.codec_name,
          qn: c.current_qn || 0,
          url: info.host + c.base_url + (info.extra || ''),
        });
      }
    }
  }
  const hls = out.filter((x) => x.protocol === 'http_hls');
  const avc = hls.filter((x) => x.codec === 'avc');
  return avc[0] || hls[0] || out[0] || null;
}

/**
 * 拿流地址。命中缓存就直接给，force 就重取。
 * 失败一律抛错，让上层把原话传给控制台 —— 现场出问题时那句原话最有用。
 */
async function streamInfo(roomId, cookie, force) {
  const room = String(roomId || '').replace(/\D/g, '').slice(0, 12);
  if (!room) throw new Error('没有房间号');
  const hit = cache[room];
  if (!force && hit && Date.now() - hit.at < CACHE_MS) return hit.info;

  const q = await signedQuery({
    room_id: room, protocol: '0,1', format: '0,1,2', codec: '0,1',
    qn: 10000, platform: 'web', ptype: 8,
  }, cookie || '');
  const r = await get('https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo?' + q, cookie || '');
  if (r.code !== 0) throw new Error('B 站回了 ' + r.code + (r.message ? '（' + r.message + '）' : ''));

  const d = r.data || {};
  const pick = pickStream(d.playurl_info && d.playurl_info.playurl);
  const info = {
    room,
    live: Number(d.live_status) === 1,
    status: Number(d.live_status) || 0,
    title: (d.room_info && d.room_info.title) || '',
    url: pick ? pick.url : '',
    protocol: pick ? pick.protocol : '',
    format: pick ? pick.format : '',
    codec: pick ? pick.codec : '',
    qn: pick ? pick.qn : 0,
    at: Date.now(),
  };
  cache[room] = { at: Date.now(), info };
  return info;
}

module.exports = { streamInfo };
