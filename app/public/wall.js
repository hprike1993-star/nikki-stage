'use strict';
/* 手机端：签到、发弹幕、投票 */

const $ = (id) => document.getElementById(id);

// 手机浏览器的本地存储不一定能用（无痕模式、某些内置浏览器会直接报错）。
// 用不了就退回内存里记着，页面照常能用，只是刷新后要重新起名
const memStore = {};
function lsGet(k) {
  try { return localStorage.getItem(k); } catch (e) { return memStore[k] || null; }
}
function lsSet(k, v) {
  try { localStorage.setItem(k, v); } catch (e) { memStore[k] = v; }
}
function lsDel(k) {
  try { localStorage.removeItem(k); } catch (e) { delete memStore[k]; }
}

// 设备标识，用来防同一个人重复投票
function deviceToken() {
  let t = lsGet('nikki.token');
  if (!t) {
    t = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()).replace(/-/g, '');
    lsSet('nikki.token', t);
  }
  return t;
}
const TOKEN = deviceToken();

let myName = lsGet('nikki.name') || '';
let vote = null;
let myVote = null;

init();

function init() {
  if (myName) enterApp();
  bind();
  pollVote();
  setInterval(pollVote, 3000);
}

function bind() {
  $('joinBtn').addEventListener('click', join);
  $('nameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });
  $('sendBtn').addEventListener('click', sendMsg);
  $('msgInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendMsg(); });
  $('changeName').addEventListener('click', () => {
    lsDel('nikki.name');
    myName = '';
    $('joinCard').classList.remove('hid');
    $('sendCard').classList.add('hid');
  });
  document.querySelectorAll('.tag').forEach((t) => {
    t.addEventListener('click', () => {
      $('msgInput').value = t.textContent;
      $('msgInput').focus();
    });
  });
}

async function join() {
  const name = $('nameInput').value.trim();
  if (!name) { tip('joinTip', '先起个名字', true); return; }
  try {
    const r = await fetch('/api/wall/join', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    const j = await r.json();
    if (!j.ok) { tip('joinTip', j.error || '没进去', true); return; }
    myName = j.name;
    lsSet('nikki.name', myName);
    enterApp();
  } catch (e) {
    tip('joinTip', '网络不通，检查一下是不是连上了网', true);
  }
}

function enterApp() {
  $('joinCard').classList.add('hid');
  $('sendCard').classList.remove('hid');
  $('meName').textContent = myName;
  setTimeout(() => $('msgInput').focus(), 200);
}

async function sendMsg() {
  const text = $('msgInput').value.trim();
  if (!text) return;
  if (!myName) { tip('sendTip', '先在上面填个名字', true); return; }
  try {
    const r = await fetch('/api/wall/send', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, name: myName }),
    });
    const j = await r.json();
    if (!j.ok) { tip('sendTip', j.error || '没发出去', true); return; }
    $('msgInput').value = '';
    tip('sendTip', '已上墙 ✓', false, true);
    if (navigator.vibrate) navigator.vibrate(18);
  } catch (e) {
    tip('sendTip', '网络不通，先确认手机有网', true);
  }
}

async function pollVote() {
  try {
    const r = await fetch('/api/wall/info?t=' + encodeURIComponent(TOKEN));
    const j = await r.json();
    vote = j.vote;
    myVote = j.voted;
    renderVote();
    renderWinners(j.winners || []);
  } catch (e) { /* 静默 */ }
}

function renderVote() {
  const card = $('voteCard');
  if (!vote || !vote.options || !vote.options.length) { card.classList.add('hid'); return; }
  card.classList.remove('hid');
  $('voteQ').textContent = vote.question || '投票';
  const total = vote.total || 0;
  const open = vote.open;
  // 只收弹幕的场次，手机页不摆选项，免得有人在这儿点半天投不上
  const dmOnly = (vote.channel || 'danmaku') === 'danmaku';
  $('voteOpts').classList.toggle('hid', dmOnly);
  if (dmOnly) {
    const nums = vote.options.map((o, i) => String(i + 1)).join(' / ');
    tip('voteTip', open ? `这轮在线上分会场的直播间发弹幕 ${nums} 投票` : '线上投票还没开始', false);
    return;
  }
  $('voteOpts').innerHTML = vote.options.map((o) => {
    const pct = total ? Math.round(((o.count || 0) / total) * 100) : 0;
    const on = myVote === o.id ? ' on' : '';
    // 票数和百分比一起给，手机上看得到实时战况
    const num = total ? `${o.count || 0} 票 · ${pct}%` : '';
    return `<div class="opt${on}" data-id="${o.id}">
      <span>${esc(o.label)}</span>
      <span class="num">${num}</span>
    </div>`;
  }).join('');
  $('voteOpts').querySelectorAll('.opt').forEach((el) => {
    el.addEventListener('click', () => castVote(el.dataset.id));
  });
  tip('voteTip', myVote ? '已投票，不能改了' : (open ? '点一下选项就是投票' : '投票还没开始 / 已经结束了'), false);
}

/** 中奖名单：按轮倒序，最近一轮在最上面；自己那一轮标出来 */
function renderWinners(list) {
  const card = $('resultCard');
  if (!list.length) { card.classList.add('hid'); return; }
  card.classList.remove('hid');

  const byRound = new Map();
  for (const w of list) {
    const r = w.round || 1;
    if (!byRound.has(r)) byRound.set(r, []);
    byRound.get(r).push(w);
  }
  const rounds = [...byRound.keys()].sort((a, b) => b - a);

  $('winList').innerHTML = rounds.map((r) => {
    const people = byRound.get(r);
    const mine = myName && people.some((w) => w.name === myName);
    const txt = people.map((w) => esc(w.name) + (w.seat ? ` <em>${esc(w.seat)}</em>` : '')).join('、');
    return `<div class="wrow${mine ? ' me' : ''}"><b>${mine ? '你 · ' : ''}第 ${r} 轮</b><span>${txt}</span></div>`;
  }).join('');

  $('winMeta').textContent = `共 ${list.length} 人 · ${rounds.length} 轮`;
}

async function castVote(option) {
  if (!vote || !vote.open) { tip('voteTip', '投票还没开始', true); return; }
  if (myVote) { tip('voteTip', '你已经投过了', true); return; }
  try {
    const r = await fetch('/api/wall/vote', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ option, token: TOKEN }),
    });
    const j = await r.json();
    if (!j.ok) { tip('voteTip', j.error || '没投上', true); return; }
    myVote = j.voted || option;
    if (navigator.vibrate) navigator.vibrate(25);
    pollVote();
  } catch (e) {
    tip('voteTip', '网络不通', true);
  }
}

function tip(id, msg, isErr, isOk) {
  const el = $(id);
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'tip' + (isErr ? ' err' : (isOk ? ' ok' : ''));
  if (isOk) setTimeout(() => { if (el.textContent === msg) el.textContent = ''; }, 1500);
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
