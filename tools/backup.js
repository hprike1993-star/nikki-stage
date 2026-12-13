'use strict';
/**
 * 一键备份：把「能把这台机器搬到另一台机器」的东西打成一个 zip。
 *
 * 零依赖，所以 zip 是自己拼的。只用 stored + deflate 两种方式（deflate 是 Node
 * 自带的 zlib），Windows 资源管理器双击就能打开，不用装解压软件。
 *
 * 打包的东西：config（节目单、座次、白名单、屏蔽词、表情表）、media/skins（边框皮肤）、
 * version.json、data/state.json（名单和中奖记录），外加一份 manifest.json 告诉人
 * 还差哪些媒体文件。
 *
 * 故意不打包：media/ 下的图片视频音乐（几个 G，打包就失去意义）、data/bili.json
 * （里面是登录 cookie，不该跟着备份到处跑）、data/control.token（换机器要重新生成）。
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// ---------- CRC32（zip 每个文件都要） ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** zip 里时间戳是 DOS 格式，1980 年起的，秒只有 2 秒精度 */
function dosTime(d) {
  return {
    time: ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff,
    date: (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff,
  };
}

/**
 * 拼一个 zip。
 * @param {{name:string, data:Buffer|string, mtime?:Date}[]} entries
 * @returns {Buffer}
 */
function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8');
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    // 压不小就别压，有些小 JSON 压完反而更大
    const useDeflate = deflated.length < raw.length - 8;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);
    const { time, date } = dosTime(e.mtime || new Date());

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);          // version needed
    lh.writeUInt16LE(0x0800, 6);      // flag: 文件名是 UTF-8
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    chunks.push(lh, nameBuf, body);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);          // version made by
    cd.writeUInt16LE(20, 6);          // version needed
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);          // extra len
    cd.writeUInt16LE(0, 32);          // comment len
    cd.writeUInt16LE(0, 34);          // disk start
    cd.writeUInt16LE(0, 36);          // internal attr
    cd.writeUInt32LE(0, 38);          // external attr
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += lh.length + nameBuf.length + body.length;
  }

  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);           // 这个盘号
  eocd.writeUInt16LE(0, 6);           // 中央目录所在盘
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);          // 注释长度

  return Buffer.concat([...chunks, cdBuf, eocd]);
}

/** 列目录下所有文件（相对路径），不递归子目录以外的坑 */
function listFiles(absDir, relBase, out) {
  let names = [];
  try { names = fs.readdirSync(absDir); } catch (e) { return out; }
  for (const n of names) {
    if (n.startsWith('.')) continue;
    const abs = path.join(absDir, n);
    const rel = relBase ? relBase + '/' + n : n;
    let st;
    try { st = fs.statSync(abs); } catch (e) { continue; }
    if (st.isDirectory()) listFiles(abs, rel, out);
    else if (st.isFile()) out.push({ abs, rel, size: st.size, mtime: st.mtime });
  }
  return out;
}

function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
}

/**
 * 组装备份包。
 * @param {string} root 项目根目录
 * @param {object} store store 实例（取版本、媒体清单、统计）
 */
function buildBackup(root, store) {
  const now = new Date();
  const snap = store.snapshot();

  const wanted = [];
  listFiles(path.join(root, 'config'), 'config', wanted);
  listFiles(path.join(root, 'media', 'skins'), 'media/skins', wanted);
  // 抽奖结果和公证存档：这两个目录是「结果丢了就找不回来」的东西，
  // 一键备份必须带上，不然换个机器就只剩 state.json 里那点最近记录
  listFiles(path.join(root, 'data', 'draw-results'), 'data/draw-results', wanted);
  listFiles(path.join(root, 'data', 'draw-archive'), 'data/draw-archive', wanted);

  const entries = [];
  const included = [];
  for (const f of wanted) {
    // 皮肤只带图片和配置，别把导出时留下的杂物也塞进去
    let buf;
    try { buf = fs.readFileSync(f.abs); } catch (e) { continue; }
    entries.push({ name: f.rel, data: buf, mtime: f.mtime });
    included.push(f.rel);
  }

  const extras = ['version.json', 'data/state.json'];
  for (const rel of extras) {
    const abs = path.join(root, rel.split('/').join(path.sep));
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) continue;
      entries.push({ name: rel, data: fs.readFileSync(abs), mtime: st.mtime });
      included.push(rel);
    } catch (e) { /* 没有就算了，state.json 第一次跑的时候本来就没有 */ }
  }

  const media = snap.media || { images: [], mv: [], music: [] };
  const manifest = {
    app: 'NikkiStage',
    title: '暖暖生贺大屏总控',
    version: snap.version,
    label: snap.versionLabel || '',
    backupAt: now.toISOString(),
    counts: {
      program: (snap.program && snap.program.items || []).length,
      participants: (snap.participantList || []).length,
      winners: (snap.winners || []).length,
      whitelist: (snap.policy && snap.policy.total) || 0,
    },
    files: included,
    media: {
      images: media.images || [],
      mv: media.mv || [],
      music: media.music || [],
      skins: ((snap.skin && snap.skin.list) || []).map((s) => s.file || s),
    },
    howto: [
      '这个包里是配置和名单，不含图片、视频、音乐（太大）和 B 站登录 cookie。',
      '换机器：把包解压到新的 NikkiStage 目录覆盖，再把 media/ 下的文件按下面清单拷过去。',
      'B 站的 cookie 要在新机器的控制台里重新粘贴一次。',
    ],
  };

  entries.push({
    name: 'manifest.json',
    data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
  });

  const zip = buildZip(entries);
  const totalMedia = (media.images || []).length + (media.mv || []).length + (media.music || []).length;

  return {
    ok: true,
    name: 'NikkiStage-backup-' + stamp(now) + '.zip',
    size: zip.length,
    fileCount: entries.length,
    mediaCount: totalMedia,
    buffer: zip,
  };
}

module.exports = { buildBackup, buildZip, crc32 };
