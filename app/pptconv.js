'use strict';
/**
 * PPT 转图片。
 *
 * 浏览器放不了 .pptx，大屏只能用图片。这里借本机装的 PowerPoint（COM）
 * 把每一页导成 PNG，缓存在 media/ppt/.slides/<hash>/ 下面，之后直接当图片用。
 *
 * 为什么要缓存：一个 30 页的 PPT 导一次大概三五秒，现场每次点都导会卡住主持人。
 * 缓存靠「文件大小 + 修改时间」判断，PPT 改过就自动重导。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const PS_CANDIDATES = [
  process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '',
  'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  'powershell.exe',
];

/** 输出高度。1080 够 4K 屏放（会被浏览器放大，但投影一般也是 1080） */
const OUT_H = 1080;

function hashOf(deck) {
  return crypto.createHash('md5').update(String(deck)).digest('hex').slice(0, 10);
}

/** 同名 PPT 换成同名不同内容的文件，靠这个戳判断要不要重导 */
function stampOf(file) {
  try {
    const st = fs.statSync(file);
    return st.size + ':' + Math.round(st.mtimeMs);
  } catch (e) {
    return '';
  }
}

function cacheDirOf(mediaRoot, deck) {
  return path.join(mediaRoot, 'ppt', '.slides', hashOf(deck));
}

/** 缓存还算数就返回 manifest，不算数返回 null */
function readManifest(dir, srcFile, deck) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    if (!m || m.deck !== deck || m.stamp !== stampOf(srcFile)) return null;
    if (!Array.isArray(m.slides) || !m.slides.length) return null;
    const ok = m.slides.every((n) => fs.existsSync(path.join(dir, n)));
    return ok ? m : null;
  } catch (e) {
    return null;
  }
}

function psExe() {
  for (const p of PS_CANDIDATES) {
    if (!p) continue;
    if (p === 'powershell.exe') continue;          // 先试绝对路径，最后再靠 PATH
    try { if (fs.existsSync(p)) return p; } catch (e) {}
  }
  return 'powershell.exe';
}

/** PowerShell 的 -EncodedCommand 走 UTF-16LE base64，中文文件名不会被命令行编码搞坏 */
function encoded(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function psStr(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

function buildScript(src, out) {
  return [
    "$ErrorActionPreference = 'Stop'",
    '$src = ' + psStr(src),
    '$out = ' + psStr(out),
    '$app = $null',
    '$pres = $null',
    'try {',
    '  $app = New-Object -ComObject PowerPoint.Application',
    '  $pres = $app.Presentations.Open($src, $true, $false, $false)',
    '  $w = [double]$pres.PageSetup.SlideWidth',
    '  $h = [double]$pres.PageSetup.SlideHeight',
    '  $pxH = ' + OUT_H,
    '  $pxW = [int][Math]::Round($pxH * $w / $h)',
    '  New-Item -ItemType Directory -Force -Path $out | Out-Null',
    '  $n = $pres.Slides.Count',
    '  for ($i = 1; $i -le $n; $i++) {',
    '    $pres.Slides.Item($i).Export((Join-Path $out ("{0}.png" -f $i)), "PNG", $pxW, $pxH)',
    '  }',
    '  $pres.Close()',
    '  Write-Output ("NIKKI-OK " + $n)',
    '} catch {',
    '  Write-Output ("NIKKI-ERR " + $_.Exception.Message)',
    '} finally {',
    '  if ($pres) { try { $pres.Close() } catch {} }',
    '  if ($app) { try { $app.Quit() } catch {} }',
    '}',
  ].join('\n');
}

/**
 * 把一个 PPT 导成 PNG。返回 Promise<{ok, slides:[文件名], error}>。
 * slides 只给文件名（1.png, 2.png...），路径由调用方拼。
 */
function convert(srcFile, outDir, deck) {
  return new Promise((resolve) => {
    // 重导前把旧图清掉，不然页数变少时后面几页会留在那儿
    try {
      for (const f of fs.readdirSync(outDir)) {
        if (/^\d+\.png$/i.test(f)) { try { fs.unlinkSync(path.join(outDir, f)); } catch (e) {} }
      }
    } catch (e) {}
    try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) {}

    const exe = psExe();
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded(buildScript(srcFile, outDir))];
    execFile(exe, args, { windowsHide: true, timeout: 180000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = String(stdout || '') + String(stderr || '');
      const mOk = out.match(/NIKKI-OK\s+(\d+)/);
      const mErr = out.match(/NIKKI-ERR\s+([^\r\n]*)/);
      if (mOk) {
        const n = Number(mOk[1]) || 0;
        const slides = [];
        for (let i = 1; i <= n; i++) {
          if (fs.existsSync(path.join(outDir, i + '.png'))) slides.push(i + '.png');
        }
        if (!slides.length) return resolve({ ok: false, error: '导出跑完了，但一张图都没有', slides: [] });
        try {
          fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify({
            deck, stamp: stampOf(srcFile), slides, at: new Date().toISOString(),
          }, null, 2), 'utf8');
        } catch (e) {}
        return resolve({ ok: true, slides, error: '' });
      }
      let msg = mErr ? mErr[1].trim() : (err ? (err.killed ? '导出超时，PPT 可能卡在弹窗上' : err.message) : '没拿到导出结果');
      if (/ProgID|ComObject|CLSID|800401F3|80080005/i.test(msg)) {
        msg = '这台机器上没有 PowerPoint，没法自动转图。把这个 PPT 另存成图片（文件 → 导出），把图片放进 media/ppt/<名字>/ 文件夹也行';
      }
      resolve({ ok: false, error: msg.slice(0, 300), slides: [] });
    });
  });
}

module.exports = { convert, readManifest, cacheDirOf, hashOf, stampOf, OUT_H };
