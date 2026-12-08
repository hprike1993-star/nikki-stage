'use strict';
/**
 * 打一个版本快照到 versions/v<版本号>/
 * 用法：node tools/snapshot.js [--force]
 * 只复制代码与文档，不复制 media / data / versions，
 * 所以一个快照只有几十 KB，随便存多少份。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ver = require(path.join(ROOT, 'version.json')).version;
const force = process.argv.includes('--force');

const target = path.join(ROOT, 'versions', 'v' + ver);
const KEEP = ['app', 'config', 'tools', 'docs', 'README.md', 'CHANGELOG.md', 'version.json', 'start.bat', 'open_screen.bat'];
const SKIP = ['data', 'media', 'versions', 'node_modules', 'devlog', 'assets'];

if (fs.existsSync(target)) {
  if (!force) {
    console.error(`快照 v${ver} 已经存在。要覆盖请加 --force，或者先把 version.json 里的版本号往上加。`);
    process.exit(1);
  }
  fs.rmSync(target, { recursive: true, force: true });
}

fs.mkdirSync(target, { recursive: true });

let files = 0;
function copyTree(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    const name = path.basename(src);
    if (SKIP.includes(name)) return;
    fs.mkdirSync(dest, { recursive: true });
    for (const f of fs.readdirSync(src)) copyTree(path.join(src, f), path.join(dest, f));
  } else {
    fs.copyFileSync(src, dest);
    files++;
  }
}

for (const item of KEEP) {
  const src = path.join(ROOT, item);
  if (!fs.existsSync(src)) continue;
  copyTree(src, path.join(target, item));
}

// 边框皮肤是用户素材，但一共才两兆，跟版本一起存了回滚才完整
const skinsSrc = path.join(ROOT, 'media', 'skins');
if (fs.existsSync(skinsSrc)) {
  fs.mkdirSync(path.join(target, 'media', 'skins'), { recursive: true });
  for (const f of fs.readdirSync(skinsSrc)) {
    const s = path.join(skinsSrc, f);
    if (!fs.statSync(s).isFile()) continue;
    fs.copyFileSync(s, path.join(target, 'media', 'skins', f));
    files++;
  }
}

const meta = {
  version: ver,
  createdAt: new Date().toISOString(),
  files,
  note: process.argv.slice(2).filter((a) => !a.startsWith('--')).join(' ') || '',
};
fs.writeFileSync(path.join(target, 'SNAPSHOT.json'), JSON.stringify(meta, null, 2), 'utf8');

console.log(`已打快照：versions/v${ver}（${files} 个文件）`);
