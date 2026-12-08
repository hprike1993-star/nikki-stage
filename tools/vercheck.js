'use strict';
/**
 * 看一眼 18920 端口上跑着的那个服务，是不是和本机 version.json 一个版本。
 * start.bat 用它决定「直接复用」还是「杀掉重起」——不然改完代码双击启动，
 * 拿到的是昨晚那个旧进程，界面还是老的，查半天查不出原因。
 *
 * 退出码：0 = 端口没人（可以直接起）  1 = 版本一致（复用）  2 = 跑着旧版（要重启）
 *         3 = 端口被别的程序占着（不能杀，得换人让路）
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.NIKKI_STAGE_PORT || process.env.NIKKI_PORT || 18920);

let mine = '';
try {
  mine = String(JSON.parse(fs.readFileSync(path.join(ROOT, 'version.json'), 'utf8')).version || '');
} catch (e) { mine = ''; }

const req = http.request({
  hostname: '127.0.0.1', port: PORT, path: '/api/ping', method: 'GET', timeout: 2500,
}, (res) => {
  let t = '';
  res.on('data', (c) => t += c);
  res.on('end', () => {
    let j = null;
    try { j = JSON.parse(t); } catch (e) { j = null; }
    // 应答不是 NikkiStage 自己的 /api/ping：端口上是别的程序，绝不能当成旧版去杀
    if (!j || j.app !== 'NikkiStage' || typeof j.pid !== 'number') {
      console.log('[vercheck] port ' + PORT + ' is used by another program, leave it alone');
      process.exit(3);
    }
    const run = String(j.version || '');
    if (run && mine && run === mine) {
      console.log('[vercheck] running ' + run + ' = local ' + mine + ', reuse');
      process.exit(1);
    }
    console.log('[vercheck] running ' + (run || '?') + ' != local ' + (mine || '?') + ', need restart');
    process.exit(2);
  });
});
req.on('timeout', () => { console.log('[vercheck] no answer, treat as free port'); req.destroy(); process.exit(0); });
req.on('error', () => { console.log('[vercheck] port ' + PORT + ' has no server'); process.exit(0); });
req.end();
