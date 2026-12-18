/* 公证抽奖 · 大屏渲染（2026-12-10）
 *
 * 一屏只讲一件事：规则 → 名单 → 取数 → 结果。
 * 大屏每 800ms 收一次快照，这里靠签名比对决定要不要重建 DOM，
 * 不然名单那屏会一直闪。
 *
 * 注意：这里**只管显示**。抽什么、怎么算，全在服务端的 fair.js 里，
 * 大屏一个随机数都不碰——大屏能改的东西，就不是能自证的东西。
 */
(function () {
  'use strict';

  var elFair = document.getElementById('dwFair');
  var elKicker = document.getElementById('dwfKicker');
  var elTitle = document.getElementById('dwfTitle');
  var elBody = document.getElementById('dwfBody');
  var elFoot = document.getElementById('dwfFoot');
  var elParam = document.getElementById('dwParam');
  var elScene = document.querySelector('.scene[data-scene="draw"]');
  if (!elFair || !elParam || !elScene) return;

  var sig = '';       // 上一次画的内容签名
  var lastPhase = '';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function hhmmss(ms) {
    if (!ms) return '—';
    var d = new Date(ms);
    function p(n) { return n < 10 ? '0' + n : '' + n; }
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function rulesHtml(F) {
    var rosterHint = F.rosterTotal
      ? '（当前名单 ' + F.rosterTotal + ' 人，指纹已锁定）'
      : '（名单还没导入）';
    var items = [
      '抽奖开始前先锁定名单，算出一份 <code>SHA-256</code> 指纹当众公示' + rosterHint + '。',
      '随机参数取自 <em>drand 公共随机信标</em>——全球多家独立机构共同维护，每 30 秒产生一轮随机数，全年不停。',
      '只取<em>按下开始之前就已经产出并签名完毕</em>的那一轮，正在生成的轮次绝不使用。',
      '两个独立节点同时查询，<em>轮次号与随机值必须完全一致</em>才采信，一家造假另一家当场戳穿。',
      '种子 = <code>SHA-256(规则版本 | 数据源 | 轮次产出时刻 | 信标轮次 | 随机值 | 名单指纹 | 抽奖轮次)</code>。',
      '用种子做拒绝采样的 Fisher–Yates 洗牌，取前 N 位即为中奖者；按这六条任何人都能复算出同一结果。',
    ];
    return items.map(function (t, i) {
      return '<div class="dwf-rule"><i>' + (i + 1) + '</i><span>' + t + '</span></div>';
    }).join('');
  }

  function rosterHtml(F) {
    var rows = F.rosterPreview || [];
    if (!rows.length) {
      return '<div class="dwf-scan">名单还没导入，等主持人把名单准备好</div>';
    }
    var names = rows.map(function (r) {
      return '<div class="dwf-name"><em>' + r.i + '</em>' + esc(r.name)
        + (r.seat ? ' · ' + esc(r.seat) : '') + '</div>';
    }).join('');
    var many = rows.length > 48 ? ' many' : ' fit';
    // 超过 120 人静态网格一屏装不下（以前只给前 120 个，后面的根本看不见）。
    // 改成向上循环滚动的字幕：两份同样的名单首尾相接，走完一份无缝接回开头
    if (rows.length > 120) {
      var sec = Math.max(20, Math.round(rows.length / 8 * 1.6));
      var copy = '<div class="dwf-names" data-n="many">' + names + '</div>';
      return '<div class="dwf-marquee">'
        + '<div class="dwf-marquee-track" style="animation-duration:' + sec + 's">'
        + '<div class="dwf-marquee-copy">' + copy + '</div>'
        + '<div class="dwf-marquee-copy" aria-hidden="true">' + copy + '</div>'
        + '</div></div>'
        + '<div class="dwf-more">共 ' + (F.rosterTotal || rows.length) + ' 人 · 名单自动向上循环滚动 · 完整名单见导出图</div>';
    }
    var more = F.rosterTotal > rows.length
      ? '<div class="dwf-more">屏幕只放得下前 ' + rows.length + ' 个，完整名单见导出图</div>'
      : '';
    return '<div class="dwf-names" data-n="' + many + '">' + names + '</div>' + more;
  }

  function paint(F) {
    var phase = F.phase || 'idle';
    var on = !!F.on;
    if (!on || (phase !== 'rules' && phase !== 'roster' && phase !== 'param')) {
      elFair.classList.add('dwf-off');
      lastPhase = phase;
      return;
    }
    elFair.classList.remove('dwf-off');

    if (phase === 'rules') {
      elKicker.textContent = '公证抽奖';
      elTitle.textContent = '抽奖规则公示';
      elBody.innerHTML = rulesHtml(F);
      elFoot.innerHTML = '规则版本 ' + esc(F.ruleVersion || '—')
        + ' · 任何人都能按这六条自己复算，算出来的结果应与大屏完全一致';
    } else if (phase === 'roster') {
      elKicker.textContent = '名单公示';
      elTitle.textContent = '抽奖名单公示 · 共 ' + (F.rosterTotal || 0) + ' 人';
      elBody.innerHTML = rosterHtml(F);
      elFoot.innerHTML = '名单指纹 SHA-256：<span style="font-family:Consolas,monospace;color:var(--gold)">'
        + esc(F.rosterHash || '—') + '</span><br>名单已锁定，抽奖期间不再增删';
    } else {
      elKicker.textContent = '取数';
      elTitle.textContent = '正在获取公开随机参数';
      elBody.innerHTML = '<div class="dwf-scan">正在读取<span class="dwf-dots"></span><br>'
        + '<em>最新一轮</em>已经签名完成的随机信标</div>';
      elFoot.innerHTML = '这一轮在主持人按下开始之前就已经产出并签名，谁都改不了';
    }
    lastPhase = phase;
  }

  function paramHtml(F) {
    var P = F.param;
    if (!P) return '';
    var B = P.beacon;
    var rows;
    if (B) {
      // 信标模式：轮次号、产出时刻、随机值、交叉核对，四样摆出来就够了。
      // 签名和公钥太长，放导出图里
      rows = ''
        + '<div class="dwp-row"><span>信标轮次</span><b class="big">#' + esc(B.round) + '</b></div>'
        + '<div class="dwp-row"><span>产出时刻</span><b>' + esc(B.producedAt || '') + '</b></div>'
        + '<div class="dwp-row"><span>随机值</span><b style="font-family:Consolas,monospace;font-size:13px;word-break:break-all">'
          + esc((B.randomness || '').slice(0, 28)) + '…</b></div>'
        + '<div class="dwp-row"><span>交叉核对</span><b>' + (B.crossChecked > 1 ? '两节点一致' : '单节点') + '</b></div>';
    } else {
      rows = (P.fieldNames || []).map(function (n, i) {
        var v = (P.fields || [])[i];
        return '<div class="dwp-row"><span>' + esc(n) + '</span><b class="big">' + esc(v) + '</b></div>';
      }).join('');
    }
    return ''
      + '<div class="dwp-h">本轮随机参数</div>'
      + '<div class="dwp-src">' + esc(P.sourceName || '') + '</div>'
      + (B ? '' : '<div class="dwp-row"><span>取值分钟</span><b>' + esc(P.d || '') + '</b></div>')
      + rows
      + '<div class="dwp-sep"></div>'
      + '<div class="dwp-row"><span>抓取时间</span><b>' + esc(hhmmss(P.fetchedAt)) + '</b></div>'
      + '<div class="dwp-row"><span>本轮轮次</span><b>第 ' + esc(F.round || 0) + ' 轮</b></div>'
      + '<div class="dwp-sep"></div>'
      + '<div class="dwp-hash"><b>种子 </b>' + esc((F.seed || '').slice(0, 32)) + '…</div>'
      + '<div class="dwp-hash"><b>结果 </b>' + esc((F.resultHash || '').slice(0, 32)) + '…</div>'
      + '<div class="dwp-hash" style="margin-top:8px"><b>完整哈希与复算步骤见导出图</b></div>';
  }

  // 屏幕主循环每帧都会调；只在内容变了才动 DOM
  window.renderFairScene = function (s) {
    var F = (s && s.draw && s.draw.fair) || null;
    if (!F) {
      elFair.classList.add('dwf-off');
      elParam.classList.add('dwf-off');
      elScene.classList.remove('dwp-on');
      return;
    }
    var phase = F.phase || 'idle';
    // 参数卡只属于「最新那一轮公证开奖」。主持人回看更早的轮次时，
    // 屏幕上放的是旧轮次的名字，旁边却挂着最新一轮的信标参数——两样对不上，
    // 懂行的人一眼就会以为参数造假，所以回看旧轮次时把参数卡收起来
    var viewRound = Number((s && s.draw && s.draw.viewRound) || 0);
    var staleParam = viewRound > 0 && viewRound !== F.round;
    var showParam = !!F.on && phase === 'result' && F.param && !staleParam;
    var key = [phase, F.on ? 1 : 0, F.rosterHash, F.rosterTotal, F.round,
      F.param && F.param.d, F.param && (F.param.fields || []).join(','), F.seed,
      staleParam ? 'old' : 'new'].join('|');

    if (key !== sig) {
      sig = key;
      paint(F);
      if (showParam) {
        elParam.innerHTML = paramHtml(F);
        elParam.classList.remove('dwf-off');
        elScene.classList.add('dwp-on');
      } else {
        elParam.classList.add('dwf-off');
        elScene.classList.remove('dwp-on');
      }
    } else if (phase !== lastPhase) {
      paint(F);
    }
  };
})();
