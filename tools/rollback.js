'use strict';
/**
 * 回滚到某个历史版本
 * 用法：node tools/rollback.js v0.0.9
 * 会先把当前代码另存到 versions/_bk_<时间戳>，再覆盖回来，误操作也能退回去。
 * media 和 data（节目素材、名单、投票记录）不会被碰。
 * config（白名单、节目单）也不覆盖：那是现场配好的东西，退回旧代码不该把它一起退回去。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const arg = process.argv[2];

if (!arg) {
  console.log('用法：node tools/rollback.js v0.1.0');
  const dir = path.join(ROOT, 'versions');
  if (fs.existsSync(dir)) {
    const list = fs.readdirSync(dir).filter((d) => d.startsWith('v'));
    console.log('现有快照：' + (list.length ? list.join(', ') : '（还没有）'));
  }
  process.exit(1);
}

const src = path.join(ROOT, 'versions', arg);
if (!fs.existsSync(src)) {
  console.error('找不到快照 ' + arg);
  process.exit(1);
}

// 先把当前状态备份一份（config 也备，万一要翻回去看）
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const backup = path.join(ROOT, 'versions', '_bk_' + stamp);
fs.mkdirSync(backup, { recursive: true });
const KEEP = ['app', 'config', 'tools', 'README.md', 'CHANGELOG.md', 'version.json', 'start.bat', 'open_screen.bat'];
for (const item of KEEP) {
  const p = path.join(ROOT, item);
  if (!fs.existsSync(p)) continue;
  fs.cpSync(p, path.join(backup, item), { recursive: true });
}
console.log('当前版本已备份到 versions/_bk_' + stamp);

// 覆盖回来。只换代码，config 留着现在的
const CODE = KEEP.filter((x) => x !== 'config');
for (const item of CODE) {
  const from = path.join(src, item);
  if (!fs.existsSync(from)) continue;
  const to = path.join(ROOT, item);
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true });
}

const back = JSON.parse(fs.readFileSync(path.join(ROOT, 'version.json'), 'utf8')).version;
console.log('已回滚到 v' + back + '，重启服务生效。');
