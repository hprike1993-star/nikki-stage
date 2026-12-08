#!/usr/bin/env node
'use strict';
/**
 * 假 Socket.IO 服务端 —— 只给弹幕桥自测用，现场不需要它。
 * 手写最小 engine.io (EIO=4) over WebSocket，定时推 42 事件。
 *
 *   node tools/mock_socketio.js 8000
 *   node tools/danmaku_bridge.js --socketio http://127.0.0.1:8000 --probe
 */
const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.argv[2] || 8000);
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(str) {
  const payload = Buffer.from(str, 'utf8');
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x81; head[1] = 126; head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

/** 读客户端发来的帧，只处理文本帧，返回 {text, rest} */
function decode(buf) {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) { if (buf.length < 4) return null; len = buf.readUInt16BE(2); off = 4; }
  else if (len === 127) { if (buf.length < 10) return null; len = Number(buf.readBigUInt64BE(2)); off = 10; }
  let mask = null;
  if (masked) { if (buf.length < off + 4) return null; mask = buf.slice(off, off + 4); off += 4; }
  if (buf.length < off + len) return null;
  const data = Buffer.from(buf.slice(off, off + len));
  if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
  return { opcode, text: data.toString('utf8'), size: off + len };
}

const server = http.createServer((req, res) => {
  res.writeHead(404);
  res.end('mock');
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  console.log('[mock] 有客户端连上来', req.url);

  socket.write(frame('0' + JSON.stringify({ sid: 'mock-' + Date.now(), upgrades: [], pingInterval: 25000, pingTimeout: 20000 })));

  let buf = Buffer.alloc(0);
  let timer = null;
  let n = 0;

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const d = decode(buf);
      if (!d) break;
      buf = buf.slice(d.size);
      if (d.opcode === 0x8) { socket.end(); return; }
      if (d.opcode !== 0x1) continue;
      console.log('[mock] 收到:', d.text);
      if (d.text === '40' || d.text.startsWith('40')) {
        socket.write(frame('40' + JSON.stringify({ sid: 'mock' })));
        if (!timer) {
          timer = setInterval(() => {
            n += 1;
            const payload = { id: 'm' + n, name: '测试观众' + n, content: 'mock 弹幕 #' + n };
            socket.write(frame('42' + JSON.stringify(['danmaku', payload])));
          }, 1500);
        }
      }
      if (d.text === '3') console.log('[mock] 收到 pong，正常');
    }
  });

  socket.on('close', () => { if (timer) clearInterval(timer); console.log('[mock] 客户端断开'); });
  socket.on('error', () => { if (timer) clearInterval(timer); });
});

server.listen(PORT, () => console.log('[mock] 假 Socket.IO 在 http://127.0.0.1:' + PORT + '/socket.io/'));
