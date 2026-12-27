// 渲染进程「闲置回收」：窗口长时间不可见且没有任何进行中的工作 → 重载页面，把渲染进程
// 里已经提交但用不上的内存页（PartitionAlloc / V8 已提交页 / 代码缓存）还给系统。
//
// 背景（2026-12-25 实测）：主聊天页渲染进程私有内存约 283MB，其中 JS 堆只有约 27MB、
// DOM 约 7.7 万节点、已解码位图约 16MB；把页面导航到 about:blank 后私有内存仍是 285MB，
// 说明这部分内存不是活对象，而是进程历史上提交过、之后不再归还的页。普通刷新可以回收
// （实测重载后 229MB），所以对「长时间挂在后台」的应用做一次安全重载是唯一有效的手段。
//
// 重载会丢掉一切只存在于内存里的界面态，所以安全边界按「会丢什么」逐条列全（任一命中就不回收）：
//   1. 页面可见（document.hidden === false）——用户在看就绝不动；
//   2. 任一会话有进行中的 run：流式输出 / 挂起等作答或审批（_runSuspended）/ 网关缓冲中。
//      【不能只看活动会话】：全局 isStreaming 只是「当前会话」的镜像（setActiveSession 里
//      `isStreaming = sess.isStreaming`），后台会话在跑或挂起时它可能是 false；
//   3. 任一会话有未发送草稿或草稿附件（含欢迎页暂存槽 welcomeDraftFiles）——草稿只在内存里，
//      既不落 localStorage 也不落服务端；
//   4. code 模式有未保存的文件（Monaco model 只在内存里，window.codeHasUnsavedFiles）；
//   5. 设置浮层开着（面板内填写未保存，且规约明确「点外部不关闭」就是为了防丢）；
//   6. 任何可见的输入框 / 文本域 / 富文本里有内容（通用兜底：漏掉的表单一律按「有活」处理）；
//   7. 开着终端标签（.code-terminal-tab），重载会丢掉终端界面；
//   8. 有打开的弹层（layui layer 或无 layer 时的兜底确认框 .kd-fallback-overlay）；
//   9. 有正在播放的音视频。
// 已知不受影响：消息队列在服务端（/web/chat/queue），重载后照常拉回。
// 总开关：localStorage['gourd.rendererRecycle'] = '0' 关闭；写成数字（秒）则覆盖闲置阈值。
(function (root) {
  'use strict';
  var LS_KEY = 'gourd.rendererRecycle';
  var DEFAULT_IDLE_MS = 15 * 60 * 1000;
  var CHECK_MS = 60 * 1000;
  var MIN_IDLE_MS = 60 * 1000;
  /* 草稿宿主：这些输入框的内容只在 DOM 里（hide/show 不丢值），页面隐藏时也必须算草稿。
     用 id 而非类名精确命中，避免把「预填的配置值」误当成草稿（那会永久阻塞回收）。 */
  var DRAFT_IDS = ['chatInput', 'welcomeInput', 'autoPrompt', 'gitCommitMsg'];
  var SKIP_INPUT_TYPES = {
    checkbox: 1, radio: 1, file: 1, button: 1, submit: 1, reset: 1, range: 1, color: 1, image: 1
  };

  function readPref() {
    try { return String(root.localStorage.getItem(LS_KEY) || ''); } catch (e) { return ''; }
  }

  function idleMs() {
    if (root.__GOURD_RENDERER_RECYCLE_IDLE_MS > 0) return Number(root.__GOURD_RENDERER_RECYCLE_IDLE_MS);
    var pref = readPref();
    if (/^\d+$/.test(pref)) {
      var sec = Number(pref);
      if (sec === 0) return 0;
      return Math.max(MIN_IDLE_MS, sec * 1000);
    }
    return DEFAULT_IDLE_MS;
  }

  function enabled() {
    if (root.__GOURD_RENDERER_RECYCLE === false) return false;
    var pref = readPref();
    return pref !== '0';
  }

  var hiddenSince = (root.document && root.document.hidden) ? Date.now() : 0;

  function hiddenForMs() {
    if (!root.document || !root.document.hidden) return 0;
    if (!hiddenSince) hiddenSince = Date.now();
    return Date.now() - hiddenSince;
  }

  /* 元素是否真的可见。
     不能用 offsetParent（position:fixed 的浮层恒为 null，会把开着的设置面板判成不可见），
     也不依赖 jQuery 的 :visible（回收脚本刻意早于 $ 可用、且不引入依赖）。
     拿不到任何判据时一律按「可见」处理——保守方向是宁可少回收一次。 */
  function isVisible(el) {
    if (!el) return false;
    if (el.hidden === true) return false;
    var view = null;
    try {
      view = root.getComputedStyle ? root.getComputedStyle(el) : (el.currentStyle || null);
    } catch (e) { view = null; }
    if (view && (view.display === 'none' || view.visibility === 'hidden' || view.opacity === '0')) return false;
    if (typeof el.getClientRects === 'function') return el.getClientRects().length > 0;
    if (typeof el.offsetWidth === 'number' || typeof el.offsetHeight === 'number') {
      return !!(el.offsetWidth || el.offsetHeight);
    }
    return true;
  }

  function textOf(el) {
    var tag = String(el.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return String(el.value == null ? '' : el.value);
    return String(el.textContent == null ? '' : el.textContent);
  }

  /* 草稿宿主（按 id，不看可见性）：欢迎页输入框在会话视图下是隐藏的，但文本仍在里面。 */
  function draftText() {
    var doc = root.document;
    if (!doc || !doc.getElementById) return false;
    for (var i = 0; i < DRAFT_IDS.length; i++) {
      var el = doc.getElementById(DRAFT_IDS[i]);
      if (el && textOf(el).trim()) return true;
    }
    var editables = doc.querySelectorAll ? doc.querySelectorAll('.composer [contenteditable="true"]') : [];
    for (var j = 0; j < editables.length; j++) {
      if (textOf(editables[j]).trim()) return true;
    }
    return false;
  }

  /* 任一会话有未发送草稿（文本或附件）。切会话时 saveSessionDraft 把输入框内容存进
     sess.draft / sess.draftFiles，这两个字段只在内存里，重载即丢。 */
  function sessionDrafts() {
    var map = root.sessionMap;
    if (map && typeof map === 'object') {
      for (var sid in map) {
        if (!Object.prototype.hasOwnProperty.call(map, sid)) continue;
        var s = map[sid];
        if (!s) continue;
        if (s.draft != null && String(s.draft).trim()) return true;
        if (Array.isArray(s.draftFiles) && s.draftFiles.length > 0) return true;
      }
    }
    if (Array.isArray(root.welcomeDraftFiles) && root.welcomeDraftFiles.length > 0) return true;
    return false;
  }

  /* 任一会话有进行中的 run。_runSuspended = 挂起等用户作答/审批（此时 isStreaming 已置
     false，但引擎随时会带同一 runId 继续跑）；_gateBuffering = 网关缓冲中。 */
  function sessionsBusy() {
    var map = root.sessionMap;
    if (map && typeof map === 'object') {
      for (var sid in map) {
        if (!Object.prototype.hasOwnProperty.call(map, sid)) continue;
        var s = map[sid];
        if (!s) continue;
        if (s.isStreaming || s._runSuspended || s._gateBuffering) return true;
      }
    }
    return root.isStreaming === true;
  }

  /* 通用兜底：任何可见的输入框 / 文本域 / 富文本里有内容就算「有活」。 */
  function filledInputs() {
    var doc = root.document;
    if (!doc || !doc.querySelectorAll) return false;
    var nodes = doc.querySelectorAll('input, textarea, [contenteditable="true"], [contenteditable=""]');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (!el) continue;
      if (String(el.tagName || '').toLowerCase() === 'input'
              && SKIP_INPUT_TYPES[String(el.type || 'text').toLowerCase()]) continue;
      if (!textOf(el).trim()) continue;
      if (!isVisible(el)) continue;
      return true;
    }
    return false;
  }

  function codeUnsaved() {
    try { return root.codeHasUnsavedFiles === true; } catch (e) { return false; }
  }

  function settingsOpen() {
    var doc = root.document;
    if (!doc || !doc.querySelector) return false;
    return isVisible(doc.querySelector('#settingsOverlay'));
  }

  function modalOpen() {
    var doc = root.document;
    if (!doc || !doc.querySelector) return false;
    return !!(doc.querySelector('.layui-layer') || doc.querySelector('.kd-fallback-overlay'));
  }

  function mediaPlaying() {
    var doc = root.document;
    if (!doc || !doc.querySelectorAll) return false;
    var media = doc.querySelectorAll('audio,video');
    for (var i = 0; i < media.length; i++) {
      if (media[i].paused === false) return true;
    }
    return false;
  }

  function blockers() {
    var out = [];
    var doc = root.document;
    if (!doc) return ['no-document'];
    if (!doc.hidden) out.push('visible');
    if (sessionsBusy()) out.push('streaming');
    if (Array.isArray(root.pendingFiles) && root.pendingFiles.length > 0) out.push('pending-files');
    if (sessionDrafts() || draftText()) out.push('draft');
    if (codeUnsaved()) out.push('unsaved-code');
    if (settingsOpen()) out.push('settings');
    if (filledInputs()) out.push('filled-input');
    if (doc.querySelector && doc.querySelector('.code-terminal-tab')) out.push('terminal');
    if (modalOpen()) out.push('modal');
    if (mediaPlaying()) out.push('media-playing');
    return out;
  }

  function canRecycle() {
    if (!enabled()) return false;
    var need = idleMs();
    if (!(need > 0)) return false;
    if (hiddenForMs() < need) return false;
    return blockers().length === 0;
  }

  function reload() {
    if (typeof root.__GOURD_RENDERER_RECYCLE_RELOAD === 'function') {
      root.__GOURD_RENDERER_RECYCLE_RELOAD();
      return true;
    }
    if (root.location && typeof root.location.reload === 'function') {
      root.location.reload();
      return true;
    }
    return false;
  }

  function tick() {
    if (canRecycle()) return reload();
    return false;
  }

  function setEnabled(on) {
    try { root.localStorage.setItem(LS_KEY, on ? '' : '0'); } catch (e) { /* ignore */ }
  }

  var api = {
    LS_KEY: LS_KEY,
    DEFAULT_IDLE_MS: DEFAULT_IDLE_MS,
    CHECK_MS: CHECK_MS,
    DRAFT_IDS: DRAFT_IDS,
    idleMs: idleMs,
    enabled: enabled,
    setEnabled: setEnabled,
    hiddenForMs: hiddenForMs,
    isVisible: isVisible,
    blockers: blockers,
    canRecycle: canRecycle,
    tick: tick,
    reload: reload,
    _resetHiddenSince: function (ts) { hiddenSince = ts || 0; },
  };
  root.GourdRendererRecycle = api;

  if (root.document) {
    root.document.addEventListener('visibilitychange', function () {
      if (root.document.hidden) { if (!hiddenSince) hiddenSince = Date.now(); }
      else { hiddenSince = 0; }
    });
    if (root.document.hidden && !hiddenSince) hiddenSince = Date.now();
    if (typeof root.setInterval === 'function') root.setInterval(tick, CHECK_MS);
  }
})(typeof window !== 'undefined' ? window : globalThis);
