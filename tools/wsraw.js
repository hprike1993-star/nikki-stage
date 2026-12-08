'use strict';
/**
 * 一个够用就好的 WebSocket 客户端（零依赖，只用 tls / crypto）。
 *
 * 为什么要自己写：Node 自带的 WebSocket（undici）连 B 站弹幕服务器会被
 * 1006 踢掉，抓不到原因；手搓这条链路能自己控制握手头，也方便打日志。
 *
 * 只实现弹幕场景用得到的部分：文本/二进制帧、分片、ping/pong、close。
 */
const tls = require('tls');
const crypto = require('crypto');
const { EventEmitter } = require('events');

function buildFrame(payload, opcode) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = 0x80 | len;
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[1] = 0x80 | 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = 0x80 | opcode;      // FIN + opcode
  const mask = crypto.randomBytes(4);
  const body = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) body[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([head, mask, body]);
}

/**
 * @param {string} host
 * @param {number} port
 * @param {string} pathname
 * @param {{origin?:string, ua?:string, timeout?:number}} opts
 */
function connectWS(host, port, pathname, opts) {
  opts = opts || {};
  const em = new EventEmitter();
  const key = crypto.randomBytes(16).toString('base64');
  const socket = tls.connect({ host, port, servername: host }, () => {
    const head = [
      'GET ' + pathname + ' HTTP/1.1',
      'Host: ' + host + (port === 443 ? '' : ':' + port),
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Key: ' + key,
      'Sec-WebSocket-Version: 13',
      'Origin: ' + (opts.origin || 'https://live.bilibili.com'),
      'User-Agent: ' + (opts.ua || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36'),
      '', '',
    ].join('\r\n');
    socket.write(head);
  });

  let handshaked = false;
  let rest = Buffer.alloc(0);
  let frag = [];
  let fragOp = 0;

  socket.on('data', (chunk) => {
    let data = chunk;
    if (!handshaked) {
      // 先等 101，握手响应之后剩下的字节才是帧
      if (rest.length) data = Buffer.concat([rest, chunk]);
      const end = data.indexOf('\r\n\r\n');
      if (end < 0) { rest = data; return; }
      const head = data.slice(0, end).toString('utf8');
      if (!/^HTTP\/1\.1 101/.test(head)) {
        em.emit('error', new Error('握手失败：' + head.split('\r\n')[0]));
        socket.destroy();
        return;
      }
      handshaked = true;
      rest = Buffer.alloc(0);
      data = data.slice(end + 4);
      em.emit('open');
    }
    let buf = Buffer.concat([Buffer.isBuffer(data) ? data : Buffer.alloc(0), rest]);
    for (;;) {
      if (buf.length < 2) break;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < off + 2) break;
        len = buf.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (buf.length < off + 8) break;
        len = Number(buf.readBigUInt64BE(off));
        off += 8;
      }
      let mask = null;
      if (masked) {
        if (buf.length < off + 4) break;
        mask = buf.slice(off, off + 4);
        off += 4;
      }
      if (buf.length < off + len) break;
      let payload = buf.slice(off, off + len);
      if (mask) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      buf = buf.slice(off + len);

      if (opcode === 0x8) { socket.end(); em.emit('close', { code: 1000 }); return; }
      if (opcode === 0x9) { socket.write(buildFrame(payload, 0xA)); continue; }
      if (opcode === 0xA) { em.emit('pong'); continue; }
      if (opcode === 0x0) {
        frag.push(payload);
      } else {
        frag = [payload];
        fragOp = opcode;
      }
      if (fin) {
        em.emit('message', Buffer.concat(frag), fragOp);
        frag = [];
      }
    }
    rest = buf;
  });

  socket.on('error', (e) => em.emit('error', e));
  socket.on('close', () => em.emit('close', { code: 1006 }));

  em.send = (payload, isText) => {
    if (socket.destroyed) return false;
    socket.write(buildFrame(Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8'), isText ? 0x1 : 0x2));
    return true;
  };
  em.close = () => { try { socket.destroy(); } catch (e) {} };
  em.readyState = () => (handshaked && !socket.destroyed ? 1 : (socket.destroyed ? 3 : 0));
  return em;
}

module.exports = { connectWS, buildFrame };
