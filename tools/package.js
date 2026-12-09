'use strict';
/**
 * 打一个可以直接拷给别人用的压缩包：NikkiStage-v<版本>.zip
 * 用法：node tools/package.js
 *
 * 装进去的：程序本体、工具、配置模板、文档、边框皮肤、绿色 node.exe、两个 bat。
 * 不装进去的：data（控制令牌和 B 站 cookie 在里面）、媒体素材、版本快照、开发日志。
 * 打完之后把根目录里旧的 NikkiStage-v*.zip 清掉，只留最新这一版。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ver = require(path.join(ROOT, 'version.json')).version;
const META = require(path.join(ROOT, 'version.json'));
const NAME = 'NikkiStage-v' + ver;
const ZIP = path.join(ROOT, NAME + '.zip');

// 分发用：这几个原样带走
const KEEP = [
  'app', 'tools', 'docs', 'config',
  path.join('media', 'skins'),
  path.join('media', 'images'),
  path.join('media', 'music'),
  path.join('media', 'mv'),
  path.join('media', 'ppt'),
  path.join('media', 'emote'),
  path.join('media', 'match'),
  'start.bat', 'open_screen.bat',
  'README.md', 'CHANGELOG.md', 'version.json', 'names-sample.csv',
];
// 白名单可能带真人 uid，空着让他自己导。roster.json 不清——大喵家族范例要留在
// 发布版里当预置名单，「导入预置名单」靠它才有东西可导
const CONFIG_EMPTY = {
  'whitelist.json': { mode: 'strict', people: [] },
};

// 空目录 tar 不会打进 zip，music/ppt 这类等待用户填素材的目录里放个说明文件占位
for (const dir of ['media/music', 'media/ppt']) {
  const d = path.join(ROOT, dir);
  fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, 'PUT-FILES-HERE.txt');
  if (!fs.existsSync(f)) {
    fs.writeFileSync(f, '\ufeff' + (dir === 'media/music'
      ? '把音乐文件（mp3 / flac / wav 等）放进这个文件夹，控制台点「重扫媒体」就会列出来。\r\n'
      : '把 .pptx 放进这个文件夹（没装 PowerPoint 的机器，把 PPT 另存成图片丢个同名文件夹进来也能播）。\r\n'), 'utf8');
  }
}

function copyTree(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const f of fs.readdirSync(src)) copyTree(path.join(src, f), path.join(dest, f));
  } else {
    fs.copyFileSync(src, dest);
  }
}

const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'nikki-pack-'));
const stage = path.join(staging, NAME);
fs.mkdirSync(stage, { recursive: true });

// 有些目录里是用户自己的大素材（一个视频几百兆很正常），发布包只带小示例，
// 免得打出来的包比硬盘还大
const SMALL_ONLY = { [path.join('media', 'mv')]: 20 * 1024 * 1024 };

for (const item of KEEP) {
  const src = path.join(ROOT, item);
  if (!fs.existsSync(src)) { console.warn('跳过（没有这个文件）：' + item); continue; }
  if (SMALL_ONLY[item]) {
    const cap = SMALL_ONLY[item];
    fs.mkdirSync(path.join(stage, item), { recursive: true });
    for (const f of fs.readdirSync(src)) {
      const one = path.join(src, f);
      if (!fs.statSync(one).isFile()) continue;
      if (fs.statSync(one).size > cap) { console.log('跳过（素材太大，不进发布包）：' + f); continue; }
      fs.copyFileSync(one, path.join(stage, item, f));
    }
    continue;
  }
  // 搭配赛素材是每场活动自己的，几千张图、几百兆都是常事，包里只留目录和说明。
  // 要带素材的活动，自己把文件夹拷过去就行
  if (item === path.join('media', 'match')) {
    fs.mkdirSync(path.join(stage, item), { recursive: true });
    for (const f of fs.readdirSync(src)) {
      const one = path.join(src, f);
      if (fs.statSync(one).isFile()) fs.copyFileSync(one, path.join(stage, item, f));
    }
    continue;
  }
  copyTree(src, path.join(stage, item));
}

for (const [name, value] of Object.entries(CONFIG_EMPTY)) {
  fs.writeFileSync(path.join(stage, 'config', name), JSON.stringify(value, null, 2) + '\n', 'utf8');
}

// 绿色的 node.exe：不带它，别人解压出来双击 start.bat 会报「找不到 Node」
const nodeExe = path.join(ROOT, 'runtime', 'node.exe');
if (fs.existsSync(nodeExe)) {
  fs.mkdirSync(path.join(stage, 'runtime'), { recursive: true });
  fs.copyFileSync(nodeExe, path.join(stage, 'runtime', 'node.exe'));
} else {
  console.warn('runtime/node.exe 不在，包里就没有绿色 node，对方得装 Node');
}

// 文件名用纯 ASCII，中文名在某些解压工具里会变成一堆怪符号；内容还是中文，带 BOM 记事本才不乱码
fs.writeFileSync(path.join(stage, 'START-HERE.txt'), '\ufeff' + [
  'NikkiStage v' + ver + (META.date ? ' · ' + META.date : '') + ' · 暖暖生贺大屏总控' + (META.author ? ' · 作者 ' + META.author : ''),
  '',
  '解压后双击 start.bat 就能用，不用装 Node（runtime 里带了一个）。',
  '控制台 http://127.0.0.1:18920/    大屏 /screen    手机 /wall',
  '',
  'media/images、media/mv 带了两个示例文件可以先试手；media/music、media/ppt',
  '是空的（里面有说明），把自己的素材放进去，在控制台左下角点「重扫媒体」。',
  '搭配赛的素材放 media/match 下，一个文件夹一项比赛（里面写着约定）。',
  '名单页点「导入预置名单」能导入自带的大喵家族范例；白名单留空了，',
  '到控制台的「名单」页导入。根目录的 names-sample.csv 是名单范例：',
  'uid、昵称、座次、白名单四列，一份表能同时导白名单和座次。',
  '',
  '更细的说明看 README.md。',
].join('\r\n'), 'utf8');

if (fs.existsSync(ZIP)) fs.rmSync(ZIP, { force: true });

// Windows 自带 tar（bsdtar）能直接出 zip，不用额外装东西。
// 注意别用 Git Bash 里那个 GNU tar，它把 C: 当成远程主机；这里固定走 System32 的 tar.exe
const winTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const tarBin = fs.existsSync(winTar) ? winTar : 'tar';
execFileSync(tarBin, ['-a', '-c', '-f', ZIP, '-C', staging, NAME], { stdio: 'inherit' });

// 同一个程序只留最新的一个包，旧的删掉，免得现场拿错
for (const f of fs.readdirSync(ROOT)) {
  if (!/^NikkiStage-v.*\.zip$/i.test(f)) continue;
  if (f === path.basename(ZIP)) continue;
  fs.rmSync(path.join(ROOT, f), { force: true });
  console.log('清掉旧包：' + f);
}

fs.rmSync(staging, { recursive: true, force: true });

const mb = (fs.statSync(ZIP).size / 1024 / 1024).toFixed(1);
console.log('打包完成：' + path.basename(ZIP) + '（' + mb + ' MB）');
