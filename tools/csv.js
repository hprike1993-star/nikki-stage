'use strict';
/**
 * 零依赖 CSV 解析。
 *
 * 现场真正会遇到的表格不是 RFC 4180 教科书版：Excel 存 UTF-8 带 BOM、
 * 从网页复制出来是制表符、腾讯文档默认分号、昵称里带逗号还被引号包起来、
 * 单元格里干脆有个换行。这些都得认，不然一导入就是"没认出任何一行"。
 *
 * 规矩：逗号分隔（自动嗅探逗号/制表/分号），双引号包裹，
 * 引号里的逗号和换行都算内容，两个双引号表示一个双引号。
 */

/** 首行里哪个分隔符出现得最多就用哪个，引号内的不算 */
function sniffDelimiter(text) {
  const line = String(text).split(/\r?\n/).find((l) => l.trim() !== '') || '';
  const counts = { ',': 0, '\t': 0, ';': 0 };
  let inQuote = false;
  for (const c of line) {
    if (c === '"') inQuote = !inQuote;
    else if (!inQuote && counts[c] != null) counts[c] += 1;
  }
  let best = ',';
  let max = 0;
  for (const d of [',', '\t', ';']) {
    if (counts[d] > max) { max = counts[d]; best = d; }
  }
  return best;
}

/**
 * 解析成二维数组。全空的行丢掉，每个格子去首尾空白。
 * @returns {string[][]}
 */
function parse(text, opt) {
  let s = String(text == null ? '' : text);
  s = s.replace(/^\uFEFF/, '');  // Excel 的 BOM 不去掉，第一列表头就带个看不见的字符，认不出来
  const delim = (opt && opt.delimiter) || sniffDelimiter(s);
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i += 1; }  // 转义的双引号
        else quoted = false;
      } else {
        field += c;
      }
      continue;
    }
    if (c === '"' && field === '') { quoted = true; continue; }
    if (c === delim) { row.push(field); field = ''; continue; }
    if (c === '\r' || c === '\n') {
      if (c === '\r' && s[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      rows.push(row); row = [];
      continue;
    }
    field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }

  return rows
    .map((r) => r.map((v) => v.trim()))
    .filter((r) => r.some((v) => v !== ''));
}

/** 表头里常见的列名。认不出来就当没表头，按内容猜。 */
const HEAD_UID = /^(uid|uuid|b站\s*uid|bilibili\s*uid|b站号|用户\s*id|账号\s*id|id|数字\s*id)$/i;
const HEAD_NAME = /^(昵称|昵称名|姓名|名字|称呼|用户名|玩家|选手|name|nick|nickname|user)$/i;
const HEAD_SEAT = /^(座号|座次|座位|座位号|桌号|席|桌|位置|区号|seat|table|no\.?)$/i;
/** 名单归不归这一列管：打勾/是 才算在这份名单里 */
const HEAD_WL = /^(白名单|名单|是否白名单|可投票|投票资格|whitelist|wl)$/i;

/** 这一行像不像表头（不带数字的那种），像就返回列映射，不像返回 null */
function mapColumns(row) {
  if (!Array.isArray(row) || !row.length) return null;
  const map = { uid: -1, name: -1, seat: -1, wl: -1 };
  let hits = 0;
  row.forEach((cell, i) => {
    const v = String(cell || '').trim();
    if (!v) return;
    if (map.uid < 0 && HEAD_UID.test(v)) { map.uid = i; hits += 1; return; }
    if (map.name < 0 && HEAD_NAME.test(v)) { map.name = i; hits += 1; return; }
    if (map.seat < 0 && HEAD_SEAT.test(v)) { map.seat = i; hits += 1; return; }
    if (map.wl < 0 && HEAD_WL.test(v)) { map.wl = i; hits += 1; }
  });
  return hits >= 1 ? map : null;
}

/** 勾选类格子：是/有/1/√/y 之类算「在名单里」，其余（含空白）算不在 */
function isYes(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return false;
  if (/^(是|有|要|对|在|进|可|能|勾|√|✓|✔|☑)$/.test(s)) return true;
  return /^(y|yes|true|t|1|ok)$/i.test(s);
}

/** 纯数字且位数像 B 站 uid（B 站现在都是 4 到 10 位，放宽到 3-12） */
function isUid(v) {
  return /^\d{3,12}$/.test(String(v || '').trim());
}

/** 像座号：12、12桌、A3、3号桌、7排2座 */
function isSeat(v) {
  const s = String(v || '').trim();
  if (!s) return false;
  return /^\d{1,3}$/.test(s)
    || /^\d{1,3}\s*[桌号排席位]$/.test(s)
    || /^[A-Za-z]?\d{1,3}$/.test(s)
    || /^\d{1,2}\s*[排桌].*\d{1,3}\s*[座号席位]?$/.test(s);
}

module.exports = { parse, sniffDelimiter, mapColumns, isUid, isSeat, isYes };
