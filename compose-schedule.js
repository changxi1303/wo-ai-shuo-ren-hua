// 我爱说人话 — 发帖框增强：一键排期 + 串贴编辑
//
// 交互和视觉照 BlueV v0.15.82 的 native-menu.js + compose-schedule.js 复刻，
// 只去掉它的服务器额度检查（那个 takeQuota() 就是「免费每月 10 次」的来源）。
//
// ---------------------------------------------------------------------------
// 排期原理（不是我们自己发）：
//   1. 调 X 自己的 FetchScheduledTweets，读出排期表里最晚一条的 execute_at
//   2. 下一条时间 = max(现在, 最后一条时间) + 随机(min~max) 分钟，秒和毫秒归零
//   3. 自动把时间填进 X 原生的「安排表」弹窗并点确认
//   4. 用户再点 X 自己的「安排表」发布 —— 到点由 X 官方服务器发出，电脑关机也照发
//
//   第 1 步就是「随机顺延」：起点取排期表最后一条，连排几条会自动一条条往后错开，
//   每条间隔还都不一样。
//
// 交互原则（和 BlueV 一致）：不拦截、不改动 X 原生按钮的点击。
//   X 自己的「安排表」照旧能用，我们的功能从它旁边那个小 ▾ 进入。
//   找不到「安排表」按钮时（账号没有排期功能）才退回独立的时钟图标。
// ---------------------------------------------------------------------------
(function (g) {
  "use strict";

  if (g.__XRH_SCHED__) return;
  g.__XRH_SCHED__ = true;

  var X = g.XRH || {};
  var DEF = X.DEFAULTS || {};
  var CFG_KEY = X.CFG_KEY || "xrh_cfg";
  var THREAD_KEY = "xrh_thread";

  var CARET = "xrh-nm-caret";
  var MENU = "xrh-nm-menu";
  var BTN = "xrh-sch-btn";
  var CARET_KEY = "sch";
  // 时钟图标，线宽/圆角对齐 X 那排图标的视觉重量
  var ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" ' +
    'stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' +
    '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';
  var CHEVRON = '<svg viewBox="0 0 10 10" aria-hidden="true" fill="none" stroke="currentColor" ' +
    'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3.5 5 6.5 8 3.5"/></svg>';

  // X 网页版自己用的公共 bearer（X 前端硬编码在每个页面脚本里，不是用户凭据）。
  // 没有它读不了排期表，也就没法算「排在最后一条之后」。
  var SCHED_BEARER = "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";
  // queryId 会随 X 改版变化，请求失败时从页面脚本里重新查找
  var schedQueryId = "ITtjAzvlZni2wWXwf295Qg";

  var enabled = DEF.showComposerTools !== false;
  var prefs = { min: DEF.schedMin || 30, max: DEF.schedMax || 45 };
  var threadItems = [];
  var timer = 0;
  var observer = null;
  var busy = false;

  // ==================== 小工具 ====================
  function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // 轮询等一个条件成立。X 的弹窗和按钮都是 React 异步渲染的，点完立刻查一定还没有。
  function waitFor(fn, ms) {
    var end = Date.now() + ms;
    var tick = function () {
      var v = null;
      try { v = fn(); } catch (e) { v = null; }
      if (v) return Promise.resolve(v);
      if (Date.now() > end) return Promise.resolve(null);
      return sleep(80).then(tick);
    };
    return tick();
  }

  function clampPrefs(p) {
    var dMin = DEF.schedMin || 30;
    var dMax = DEF.schedMax || 45;
    var min = clamp(Math.round(Number(p && p.min) || dMin), 1, 1440);
    var max = clamp(Math.round(Number(p && p.max) || dMax), min, 1440);
    return { min: min, max: max };
  }

  function fmt(d) {
    return new Date(d).toLocaleString(undefined, {
      month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"
    });
  }

  // X 有明暗两套主题，菜单和弹窗的配色必须跟着走。判据用 body 背景亮度。
  function isDark() {
    var m = (getComputedStyle(document.body).backgroundColor || "").match(/\d+/g) || [255, 255, 255];
    return (m[0] * 299 + m[1] * 587 + m[2] * 114) / 1000 < 128;
  }

  function toast(text, bad) {
    var old = document.querySelector(".xrh-sch-toast");
    if (old) old.remove();
    var t = document.createElement("div");
    t.className = "xrh-sch-toast" + (bad ? " bad" : "");
    t.textContent = text;
    document.documentElement.appendChild(t);
    setTimeout(function () { if (t.isConnected) t.remove(); }, bad ? 6000 : 3800);
  }

  // ==================== 样式 ====================
  // 菜单、弹窗、提示条全部仿 X 自己的组件：TwitterChirp 字体、12/16px 圆角、
  // X 的阴影 rgba(101,119,134,.2) 0 0 15px。明暗两套值挂在 CSS 变量上。
  function injectStyle() {
    if (document.getElementById("xrh-sch-style")) return;
    var st = document.createElement("style");
    st.id = "xrh-sch-style";
    st.textContent = [
      // —— 挂在 X 原生「安排表」按钮旁的 ▾ ——
      "." + CARET + "{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;",
      "flex:none;width:16px;height:34.75px;margin:0 2px 0 -6px;padding:0;border:0;border-radius:9999px;",
      "background:transparent;color:var(--xrh-nm-c,#536471);cursor:pointer;transition:background-color .2s}",
      "." + CARET + " svg{width:10px;height:10px;pointer-events:none}",
      "." + CARET + ":hover,." + CARET + ":focus-visible,." + CARET + '[aria-expanded="true"]',
      "{background:color-mix(in srgb,var(--xrh-nm-c,#536471) 18%,transparent);outline:none}",

      // —— ▾ 点开的小菜单 ——
      "." + MENU + "{position:fixed;z-index:2147483647;box-sizing:border-box;min-width:240px;max-width:320px;",
      "padding:4px 0;border-radius:12px;background:var(--nm-bg);color:var(--nm-fg);",
      "box-shadow:rgba(101,119,134,.2) 0 0 15px,rgba(101,119,134,.15) 0 0 3px 1px;",
      "font-family:TwitterChirp,-apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans SC',Roboto,Helvetica,Arial,sans-serif}",
      "." + MENU + "-item{display:flex;flex-direction:column;gap:2px;width:100%;box-sizing:border-box;",
      "padding:10px 16px;border:0;background:transparent;color:inherit;text-align:left;cursor:pointer;font:inherit}",
      "." + MENU + "-item:hover,." + MENU + "-item:focus-visible{background:var(--nm-hover);outline:none}",
      "." + MENU + "-item[disabled]{opacity:.5;cursor:default;background:transparent}",
      "." + MENU + "-t{font-size:15px;font-weight:700;line-height:20px}",
      "." + MENU + "-s{font-size:13px;line-height:16px;color:var(--nm-muted)}",
      "." + MENU + "-sep{height:1px;margin:4px 0;background:var(--nm-border)}",

      // —— 退回方案：独立时钟图标（账号没有排期功能时）——
      "." + BTN + "{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;",
      "flex:none;width:34.75px;height:34.75px;margin:0;padding:0;border:0;border-radius:9999px;",
      "background:transparent;color:var(--xrh-sch-c,#536471);cursor:pointer;transition:background-color .2s}",
      "." + BTN + " svg{width:var(--xrh-sch-icon,18.75px);height:var(--xrh-sch-icon,18.75px)}",
      "." + BTN + ":hover,." + BTN + ":focus-visible{background:color-mix(in srgb,var(--xrh-sch-c,#536471) 18%,transparent);outline:none}",
      "." + BTN + '[data-busy="1"]{opacity:.45;cursor:progress}',

      // —— 弹窗（排期间隔设置 / 串贴编辑共用一套壳）——
      ".xrh-sch-mask{position:fixed;inset:0;z-index:2147483646;display:flex;align-items:center;",
      "justify-content:center;background:rgba(91,112,131,.4);",
      "font-family:TwitterChirp,-apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans SC',Roboto,Helvetica,Arial,sans-serif}",
      ".xrh-sch-dlg{box-sizing:border-box;width:min(400px,calc(100vw - 24px));max-height:calc(100vh - 48px);",
      "display:flex;flex-direction:column;border-radius:16px;background:var(--sc-bg);color:var(--sc-fg);",
      "box-shadow:rgba(101,119,134,.2) 0 0 15px,rgba(101,119,134,.15) 0 0 3px 1px;overflow:hidden}",
      ".xrh-sch-dlg.wide{width:min(460px,calc(100vw - 24px))}",
      ".xrh-sch-head{display:flex;align-items:center;gap:20px;height:53px;padding:0 16px;flex:none}",
      ".xrh-sch-x{width:34px;height:34px;border:0;border-radius:9999px;background:transparent;",
      "color:var(--sc-fg);font-size:20px;line-height:1;cursor:pointer;flex:none}",
      ".xrh-sch-x:hover{background:var(--sc-hover)}",
      ".xrh-sch-title{font-size:20px;font-weight:800}",
      ".xrh-sch-body{padding:4px 16px 16px;font-size:15px;line-height:20px;overflow-y:auto;flex:1}",
      ".xrh-sch-row{display:flex;align-items:center;gap:8px;margin-top:12px}",
      ".xrh-sch-row label{color:var(--sc-muted)}",
      ".xrh-sch-in{width:64px;height:32px;box-sizing:border-box;padding:0 8px;border:1px solid var(--sc-border);",
      "border-radius:4px;background:transparent;color:var(--sc-fg);font:400 15px/20px inherit;text-align:center}",
      ".xrh-sch-in:focus{outline:none;border-color:#1d9bf0;box-shadow:0 0 0 1px #1d9bf0}",
      ".xrh-sch-when{margin-top:14px;padding:10px 12px;border-radius:12px;border:1px solid var(--sc-border)}",
      ".xrh-sch-when b{font-weight:800}",
      ".xrh-sch-sub{margin-top:4px;font-size:13px;color:var(--sc-muted)}",
      ".xrh-sch-foot{display:flex;justify-content:flex-end;gap:12px;padding:12px 16px;",
      "border-top:1px solid var(--sc-border);flex:none}",
      ".xrh-sch-pill{height:36px;padding:0 16px;border:1px solid var(--sc-border);border-radius:9999px;",
      "background:transparent;color:var(--sc-fg);font:700 15px/20px inherit;cursor:pointer}",
      ".xrh-sch-pill:hover{background:var(--sc-hover)}",
      ".xrh-sch-pill.primary{border-color:transparent;background:#1d9bf0;color:#fff}",
      ".xrh-sch-pill.primary:hover{background:#1a8cd8}",
      ".xrh-sch-pill[disabled]{opacity:.5;cursor:default}",

      // —— 串贴条目（弹窗内）——
      ".xrh-th{display:flex;flex-direction:column;gap:8px;margin-top:10px}",
      ".xrh-th-it{display:grid;grid-template-columns:18px 1fr auto;gap:8px;align-items:start;",
      "padding:8px 10px;border:1px solid var(--sc-border);border-radius:12px}",
      ".xrh-th-i{font-size:13px;font-weight:800;color:var(--sc-muted);text-align:center;padding-top:7px}",
      ".xrh-th-ta{width:100%;min-height:56px;resize:vertical;box-sizing:border-box;padding:6px 8px;",
      "border:1px solid var(--sc-border);border-radius:8px;background:transparent;color:var(--sc-fg);",
      "font:400 15px/20px inherit}",
      ".xrh-th-ta:focus{outline:none;border-color:#1d9bf0;box-shadow:0 0 0 1px #1d9bf0}",
      ".xrh-th-b{display:flex;flex-direction:column;gap:4px}",
      ".xrh-th-mb{width:26px;height:22px;border:1px solid var(--sc-border);border-radius:6px;",
      "background:transparent;color:var(--sc-fg);font-size:12px;line-height:1;cursor:pointer}",
      ".xrh-th-mb:hover{background:var(--sc-hover)}",
      ".xrh-th-mb.del:hover{color:#f4212e;border-color:#f4212e}",
      ".xrh-th-n{grid-column:3;font-size:12px;color:var(--sc-muted);text-align:right}",
      ".xrh-th-add{margin-top:10px;height:32px;padding:0 14px;border:1px solid var(--sc-border);",
      "border-radius:9999px;background:transparent;color:var(--sc-fg);font:700 14px/1 inherit;cursor:pointer}",
      ".xrh-th-add:hover{background:var(--sc-hover)}",

      ".xrh-sch-toast{position:fixed;left:50%;bottom:48px;transform:translateX(-50%);z-index:2147483647;",
      "max-width:90vw;padding:12px 16px;border-radius:4px;background:#1d9bf0;color:#fff;",
      "font:400 15px/20px TwitterChirp,-apple-system,'Segoe UI','Noto Sans SC',sans-serif;",
      "box-shadow:rgba(101,119,134,.2) 0 0 15px,rgba(101,119,134,.15) 0 0 3px 1px}",
      ".xrh-sch-toast.bad{background:#f4212e}"
    ].join("");
    document.documentElement.appendChild(st);
  }

  // 明暗两套变量，菜单和弹窗都用这一份
  function themeVars(prefix) {
    return isDark()
      ? prefix + "-bg:#000;" + prefix + "-fg:#e7e9ea;" + prefix + "-muted:#71767b;" +
        prefix + "-border:#2f3336;" + prefix + "-hover:rgba(231,233,234,.1)"
      : prefix + "-bg:#fff;" + prefix + "-fg:#0f1419;" + prefix + "-muted:#536471;" +
        prefix + "-border:" + (prefix === "--nm" ? "#eff3f4" : "#cfd9de") + ";" +
        prefix + "-hover:rgba(15,20,25,.1)";
  }

  // ==================== ▾ 小菜单 ====================
  var menuCleanup = null;

  function closeMenu() {
    if (menuCleanup) { menuCleanup(); menuCleanup = null; }
    var m = document.querySelector("." + MENU);
    if (m) m.remove();
    var open = document.querySelectorAll('[aria-haspopup="menu"][aria-expanded="true"]');
    for (var i = 0; i < open.length; i++) open[i].setAttribute("aria-expanded", "false");
  }

  // items: [{title, sub?, disabled?, onClick}] 或 {sep:true}
  function openMenu(caret, items) {
    closeMenu();
    injectStyle();
    var menu = document.createElement("div");
    menu.className = MENU;
    menu.setAttribute("role", "menu");
    menu.style.cssText = themeVars("--nm");

    items.forEach(function (it) {
      if (it.sep) {
        var s = document.createElement("div");
        s.className = MENU + "-sep";
        menu.appendChild(s);
        return;
      }
      var b = document.createElement("button");
      b.type = "button";
      b.className = MENU + "-item";
      b.setAttribute("role", "menuitem");
      var t = document.createElement("span");
      t.className = MENU + "-t";
      t.textContent = it.title;
      b.appendChild(t);
      if (it.sub) {
        var sub = document.createElement("span");
        sub.className = MENU + "-s";
        sub.textContent = it.sub;
        b.appendChild(sub);
      }
      if (it.disabled) b.disabled = true;
      b.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        try {
          Promise.resolve(it.onClick && it.onClick()).catch(function (err) {
            console.warn("[我爱说人话] 菜单项执行异常", err);
          });
        } catch (err) { console.warn("[我爱说人话] 菜单项执行异常", err); }
      });
      menu.appendChild(b);
    });

    document.documentElement.appendChild(menu);
    var r = caret.getBoundingClientRect();
    var mw = menu.offsetWidth;
    var mh = menu.offsetHeight;
    // 默认在按钮下方；下方放不下就放上方（发帖框常在页面底部）
    var top = r.bottom + 4;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 4);
    var left = Math.max(8, Math.min(r.left, window.innerWidth - mw - 8));
    menu.style.top = top + "px";
    menu.style.left = left + "px";
    caret.setAttribute("aria-expanded", "true");

    var r0 = caret.getBoundingClientRect();
    var off = function (e) {
      if (e.type === "keydown" && e.key !== "Escape") return;
      // 滚动只在按钮真的移走时才关菜单：X 输入框自己的滚动/聚焦也会触发 scroll，
      // 不能因此把刚打开的菜单关掉（否则要点两次才打得开）
      if (e.type === "scroll") {
        if (menu.contains(e.target)) return;
        var r1 = caret.getBoundingClientRect();
        if (Math.abs(r1.top - r0.top) < 3 && Math.abs(r1.left - r0.left) < 3) return;
      }
      if (e.type === "mousedown" && (menu.contains(e.target) || caret.contains(e.target))) return;
      closeMenu();
    };
    // 关闭时统一摘监听，避免旧菜单的监听误关新菜单
    menuCleanup = function () {
      document.removeEventListener("mousedown", off, true);
      document.removeEventListener("keydown", off, true);
      window.removeEventListener("scroll", off, true);
    };
    document.addEventListener("mousedown", off, true);
    document.addEventListener("keydown", off, true);
    window.addEventListener("scroll", off, true);
    var first = menu.querySelector("." + MENU + "-item:not([disabled])");
    if (first) first.focus({ preventScroll: true });
  }

  // ==================== 找发帖框 ====================
  // 从工具条往上最多找 14 层，直到某个祖先里含 tweetTextarea —— 那就是发帖框整体。
  // 推文下面的工具栏（点赞/转发那排）也叫 toolBar，但它往上找不到 textarea，返回 null，
  // 靠这个区分「发帖框的工具条」和「推文的工具条」，不需要额外选择器。
  function composerRootFor(bar) {
    var node = bar.parentElement;
    for (var d = 0; node && d < 14; d += 1, node = node.parentElement) {
      if (node.querySelector && node.querySelector('[data-testid^="tweetTextarea_"]')) return node;
    }
    return null;
  }

  function editorVisible(n) {
    if (!n || !n.getClientRects) return false;
    if (!n.getClientRects().length) return false;
    var st = window.getComputedStyle(n);
    return st.visibility !== "hidden" && st.display !== "none";
  }

  // X 原生「安排表」按钮。找不到就说明这个账号没有排期功能，退回独立时钟图标。
  function findNativeSchedule(bar) {
    var el = bar.querySelector('[data-testid="scheduleOption"]');
    if (el && el.closest && el.closest("." + CARET)) return null;
    return el && el.getBoundingClientRect().width > 8 ? el : null;
  }

  // 读当前发帖框的草稿。只为判断「是不是空的」和有没有图/视频，不改内容。
  // 2026-12 改版后发帖框是 <textarea aria-label="有什么新鲜事？">，不再是 contenteditable；
  // 也没有 data-testid="attachments"，图片/视频直接在 dialog 里找（排除头像 profile_images）。
  function draftOf(root) {
    var box = root.querySelector('[data-testid^="tweetTextarea_"][contenteditable="true"],[role="textbox"][contenteditable="true"]');
    var text = ((box && box.innerText) || "").replace(/\u00a0/g, " ").replace(/\n{3,}/g, "\n\n").trim();
    if (!box) {
      var ta = root.querySelector("textarea");
      text = String((ta && ta.value) || "").replace(/\u00a0/g, " ").replace(/\n{3,}/g, "\n\n").trim();
    }
    var att = root.querySelector('[data-testid="attachments"]');
    var scope = att || root;
    var hasVideo = !!(scope && scope.querySelector && scope.querySelector('video,[data-testid="videoPlayer"],[data-testid="previewInterstitial"]'));
    var imgs = [];
    if (scope && scope.querySelectorAll) {
      var list = scope.querySelectorAll("img");
      for (var i = 0; i < list.length; i++) {
        var s = list[i].currentSrc || list[i].src || "";
        if (/profile_images/.test(s)) continue;                       // 头像不是附件
        if (!att && !(/^blob:|^data:/.test(s) || /pbs\.twimg\.com\/media\//.test(s))) continue;
        if (/^blob:|^data:|^https?:/.test(s)) imgs.push(list[i]);
      }
    }
    return { text: text, imgs: imgs, hasVideo: hasVideo };
  }

  // 发帖框里已有的所有条（用户可能已经用 X 自己的「+」加过几条）
  function composerItems(root) {
    var out = [];
    var eds = root.querySelectorAll('[data-testid^="tweetTextarea_"]');
    if (eds.length) {
      for (var i = 0; i < eds.length; i++) {
        if (!editorVisible(eds[i])) continue;
        out.push((eds[i].innerText || "").replace(/\u00a0/g, " ").trim());
      }
      return out;
    }
    // 新版：一个 dialog 里可能有一个或多个 textarea（串贴模式）
    var tas = root.querySelectorAll("textarea");
    for (var j = 0; j < tas.length; j++) {
      if (!editorVisible(tas[j])) continue;
      out.push(String(tas[j].value || "").replace(/\u00a0/g, " ").trim());
    }
    return out;
  }

  // ==================== 写入发帖框 ====================
  function normTxt(s) { return String(s == null ? "" : s).replace(/[\u200b-\u200f\u2060\ufeff\s]/g, ""); }
  function countOcc(hay, needle) {
    if (!needle) return 0;
    var n = 0, i = 0;
    while ((i = hay.indexOf(needle, i)) >= 0) { n++; i += needle.length; }
    return n;
  }
  function editorHas(ed, text) {
    var want = normTxt(text);
    if (!(want.length > 0)) return false;
    var isTA = String((ed && ed.tagName) || "").toLowerCase() === "textarea";
    var cur = isTA ? String(ed.value || "") : String((ed && (ed.textContent || ed.value)) || "");
    return normTxt(cur).indexOf(want) >= 0;
  }
  function clearEditor(ed) {
    try {
      ed.focus();
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
    } catch (e) {}
  }
  function caretToEnd(ed) {
    try {
      var sel = window.getSelection();
      var r = document.createRange();
      r.selectNodeContents(ed);
      r.collapse(false);
      sel.removeAllRanges();
      sel.addRange(r);
    } catch (e) {}
  }
  // React 组件常常只认完整指针序列，单发 click 会被忽略
  function realClick(node) {
    if (!node) return false;
    try {
      ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach(function (t) {
        var Ev = t.indexOf("pointer") === 0 && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
        node.dispatchEvent(new Ev(t, { bubbles: true, cancelable: true, view: window }));
      });
      return true;
    } catch (e) {
      try { node.click(); return true; } catch (e2) { return false; }
    }
  }
  function tryPaste(ed, text) {
    try {
      var dt = new DataTransfer();
      dt.setData("text/plain", text);
      var ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
      try { Object.defineProperty(ev, "clipboardData", { value: dt }); } catch (e) {}
      ed.dispatchEvent(ev);
      return true;
    } catch (e) { return false; }
  }
  function tryInputEvents(ed, text) {
    try {
      ed.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: text }));
      ed.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      return true;
    } catch (e) { return false; }
  }

  // 往指定编辑框写字。三条通道依次试，事后查重防止插两遍。
  function fillEditorAt(ed, text) {
    if (!ed) return false;
    var isTA = String(ed.tagName || "").toLowerCase() === "textarea";
    try { ed.focus(); } catch (e) {}
    var want = normTxt(text);
    if (isTA) {
      if (want && countOcc(normTxt(String(ed.value || "")), want) === 1) return true;
      try {
        var desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
        if (desc && desc.set) desc.set.call(ed, text); else ed.value = text;
      } catch (e) { try { ed.value = text; } catch (e2) {} }
      try { ed.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) {}
      try { ed.dispatchEvent(new Event("change", { bubbles: true })); } catch (e) {}
      return editorHas(ed, text);
    }
    if (want && countOcc(normTxt(ed.textContent), want) === 1) { caretToEnd(ed); return true; }
    clearEditor(ed);
    try { document.execCommand("insertText", false, text); } catch (e) {}
    if (!editorHas(ed, text)) { clearEditor(ed); tryPaste(ed, text); }
    if (!editorHas(ed, text)) { clearEditor(ed); tryInputEvents(ed, text); }
    if (want && countOcc(normTxt(ed.textContent), want) > 1) {
      clearEditor(ed);
      try { document.execCommand("insertText", false, text); } catch (e) {}
    }
    caretToEnd(ed);
    return editorHas(ed, text);
  }

  function editorAt(root, idx) {
    var list = Array.prototype.slice.call(root.querySelectorAll('[data-testid="tweetTextarea_' + idx + '"]'))
      .filter(editorVisible);
    if (list.length) return list[list.length - 1];
    // 新版：textarea
    var tas = Array.prototype.slice.call(root.querySelectorAll("textarea")).filter(editorVisible);
    return tas[idx] || null;
  }

  // 把一串内容填进 X 自己的串贴编辑框：填第一条 → 点「+」加下一条 → …
  // 全部填完就停，不点发送 —— 发送（或排期）由调用方决定。
  function fillThread(root, items) {
    if (!items.length) return Promise.resolve(true);   // 只有图/视频没文字，不用填

    // 发帖框里已有的输入框比要发的条数多，说明用户之前手动加过、或在弹窗里删掉了某条，
    // 多出来的框里还留着旧内容。X 的串贴没有可靠的「删掉第 N 条」入口能程序化点击，
    // 硬发就会把旧内容一起发出去 —— 宁可停下来说清楚。
    var existing = composerItems(root).length;
    if (existing > items.length) {
      return Promise.reject(new Error(
        "发帖框里已经有 " + existing + " 条，比要发的 " + items.length + " 条多。" +
        "请先在发帖框里点掉多余的那几条，再回来发。"
      ));
    }

    var i = 0;
    var step = function () {
      if (i >= items.length) return Promise.resolve(true);
      var ed = editorAt(root, i);
      if (!ed) return Promise.reject(new Error("第 " + (i + 1) + " 条的输入框没出现"));
      if (!fillEditorAt(ed, items[i])) return Promise.reject(new Error("第 " + (i + 1) + " 条：X 没接收自动填入"));
      i += 1;
      if (i >= items.length) return sleep(300).then(function () { return true; });
      var add = root.querySelector('[data-testid="addButton"]');
      if (!add) return Promise.reject(new Error("找不到「添加帖子」按钮（X 可能改版了），已填 " + i + " 条"));
      realClick(add);
      return waitFor(function () { return editorAt(root, i); }, 4000).then(function (ed2) {
        if (!ed2) return Promise.reject(new Error("第 " + (i + 1) + " 条的输入框等超时了"));
        return sleep(260).then(step);
      });
    };
    return step();
  }

  function sendButtonOf(root) {
    var b = root.querySelector('[data-testid="tweetButton"]');
    if (b) return b;
    // 新版：没有 testid，按钮文字是「发帖」（英文 Post）
    var btns = root.querySelectorAll("button");
    for (var i = 0; i < btns.length; i++) {
      var t = (btns[i].textContent || "").trim();
      if (/^(发帖|发推|Post|ポスト|投稿)$/.test(t)) return btns[i];
    }
    return null;
  }

  // ==================== 读 X 的排期表 ====================
  // queryId 会随 X 改版失效。失效时从页面已加载的脚本里正则搜出来，
  // 这样不用等插件更新就能继续用。
  function findSchedQueryId() {
    var scripts = Array.prototype.slice.call(document.querySelectorAll('script[src*="abs.twimg.com"]'));
    var i = 0;
    var next = function () {
      if (i >= scripts.length) return Promise.resolve("");
      var sc = scripts[i++];
      return fetch(sc.src).then(function (r) { return r.text(); }, function () { return ""; }).then(function (txt) {
        var m = txt.match(/queryId:"([\w-]+)",operationName:"FetchScheduledTweets"/);
        return m ? m[1] : next();
      });
    };
    return next();
  }

  // 递归找所有 execute_at（秒或毫秒都可能），返回毫秒时间戳数组
  function collectExecuteAt(node, out) {
    if (!node || typeof node !== "object") return out;
    for (var k in node) {
      if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
      var v = node[k];
      if (k === "execute_at") {
        var n = Number(v);
        if (n > 0) out.push(n > 1e12 ? n : n * 1000);
      } else if (v && typeof v === "object") {
        collectExecuteAt(v, out);
      }
    }
    return out;
  }

  // 成功返回最晚一条的毫秒时间戳（排期表为空返回 0）；读取失败返回 null。
  // 区分 0 和 null 很重要：0 = 确认没有排期，从现在起算；null = 没读到，
  // 只能退回从现在起算，而且要告诉用户，否则「顺延」会静默失效。
  function lastXScheduled() {
    var m = document.cookie.match(/(?:^|;\s*)ct0=([^;]+)/);
    var ct0 = m && m[1];
    if (!ct0) return Promise.resolve(null);
    // 2026-12 改版后接口换到了 api.x.com/graphql/；老路径 x.com/i/api/graphql/ 先留着兜底
    var BASES = ["https://api.x.com/graphql/", "https://x.com/i/api/graphql/"];
    var call = function (base) {
      var url = base + schedQueryId + "/FetchScheduledTweets?variables=" +
        encodeURIComponent(JSON.stringify({ ascending: true }));
      return fetch(url, {
        credentials: "include",
        headers: {
          authorization: "Bearer " + SCHED_BEARER,
          "x-csrf-token": ct0,
          "x-twitter-auth-type": "OAuth2Session",
          "x-twitter-active-user": "yes"
        }
      });
    };
    var pick = function (i) {
      if (i >= BASES.length) return Promise.resolve(null);
      return call(BASES[i]).then(function (res) {
        if (res && res.ok) return res;
        return pick(i + 1);
      }, function () { return pick(i + 1); });
    };
    return pick(0).then(function (res) {
      if (res && (res.status === 400 || res.status === 404)) {
        return findSchedQueryId().then(function (id) {
          if (!id) return null;
          schedQueryId = id;
          return pick(0);
        });
      }
      return res;
    }).then(function (res) {
      if (!res) return null;
      if (!res.ok) { console.warn("[我爱说人话] 读取 X 排期表失败", res.status); return null; }
      return res.json().then(function (j) {
        var times = collectExecuteAt(j, []);
        return times.length ? Math.max.apply(null, times) : 0;
      }, function () { return null; });
    }).catch(function (e) {
      console.warn("[我爱说人话] 读取 X 排期表异常", e);
      return null;
    });
  }

  // 下一条发布时间 = max(现在, X 排期表里最后一条的时间) + 随机间隔（分钟），取整到分钟。
  // 「随机顺延」就在 base 这一行：取的是排期表最后一条，所以连排几条会一条条往后错开。
  function nextTime() {
    return lastXScheduled().then(function (last) {
      var base = Math.max(Date.now(), last || 0);
      var span = Math.max(0, prefs.max - prefs.min);
      var interval = prefs.min + Math.floor(Math.random() * (span + 1));
      var t = new Date(base + interval * 60000);
      t.setSeconds(0, 0);
      return {
        date: t,
        interval: interval,
        hadLast: (last || 0) > Date.now(),
        readFailed: last === null
      };
    });
  }

  // ==================== 填 X 原生「安排表」弹窗 ====================
  // React 受控的 <select> 不能直接赋 value，必须走原型上的 setter 再派发 input+change，
  // 否则 React 的 state 不更新，点确认时它拿到的还是旧值。
  function setSelect(sel, value) {
    var setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    setter.call(sel, String(value));
    sel.dispatchEvent(new Event("input", { bubbles: true }));
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return sel.value === String(value);
  }

  // 新版（2026-12 改版）排期弹窗：role=dialog 里有日历格 [role="gridcell"] + 时间输入框。
  function findSchedDialog() {
    var dlgs = Array.prototype.slice.call(document.querySelectorAll('[role="dialog"]')).reverse();
    for (var i = 0; i < dlgs.length; i++) {
      if (dlgs[i].querySelector('[data-testid="scheduledConfirmationPrimaryAction"]')) return dlgs[i];
    }
    for (var j = 0; j < dlgs.length; j++) {
      var d = dlgs[j];
      if (d.closest && d.closest(".xrh-sch-mask")) continue;
      if (d.querySelector('[role="gridcell"]') &&
          (d.querySelector('input[aria-label="输入时间"]') || d.querySelector('[role="listbox"]'))) return d;
    }
    return null;
  }

  // 新版排期弹窗：点日期 → 点时间列表 → 点「安排表」。
  // 旧版的 5 个 <select> 已经没了。新版的时间是列表 [role=option]（15 分钟刻度：
  // 0:00 / 0:15 / … / 23:45）——不是自由输入框，硬填任意分钟 X 不认。
  // 所以先把目标时间四舍五入到最近的 15 分钟，再点对应的 option。
  function fillScheduleNew(dlg, when) {
    var snap = Math.round(when.getMinutes() / 15) * 15;
    when.setMinutes(snap, 0, 0);            // Date 会自己进位（60 分 → 下一小时/天）
    var y = when.getFullYear(), mo = when.getMonth() + 1, d = when.getDate();
    var prefix = y + "年" + mo + "月" + d + "日";
    var EN_MONTHS = ["january", "february", "march", "april", "may", "june",
      "july", "august", "september", "october", "november", "december"];
    // 日期 aria-label 是本地化字符串：中文「2026年12月16日星期三」、英文「December 16, 2026」等
    var dayMatches = function (label) {
      if (!label) return false;
      if (label.indexOf(prefix) === 0) return true;
      var t = Date.parse(label);
      if (!isNaN(t)) {
        var dt = new Date(t);
        if (dt.getFullYear() === y && dt.getMonth() + 1 === mo && dt.getDate() === d) return true;
      }
      var low = label.toLowerCase();
      if (low.indexOf(EN_MONTHS[mo - 1]) >= 0 && label.indexOf(String(y)) >= 0 &&
          new RegExp("(^|\\D)" + d + "(\\D|$)").test(label)) return true;
      return false;
    };
    var findDay = function () {
      var cells = dlg.querySelectorAll('[role="gridcell"] button[aria-label]');
      for (var i = 0; i < cells.length; i++) {
        if (dayMatches(cells[i].getAttribute("aria-label") || "")) return cells[i];
      }
      return null;
    };
    var tries = 0;
    var pickDay = function () {
      return waitFor(findDay, 2000).then(function (btn) {
        if (btn) { realClick(btn); return true; }
        if (tries >= 2) throw new Error("日历里找不到 " + prefix + " 这一天");
        tries += 1;
        var next = dlg.querySelector('button[aria-label="下个月"], button[aria-label*="Next month" i], button[aria-label*="下月"]');
        if (!next) throw new Error("日历里找不到目标日期，也找不到「下个月」按钮");
        realClick(next);
        return sleep(150).then(pickDay);
      });
    };
    return pickDay().then(function () {
      return sleep(200);
    }).then(function () {
      var h = when.getHours(), m = when.getMinutes();
      var want = h + ":" + (m < 10 ? "0" + m : String(m));
      var parseOpt = function (txt) {
        var s = String(txt || "").replace(/\s+/g, " ").trim();
        var mm = /(\d{1,2}):(\d{2})/.exec(s);
        if (!mm) return null;
        var hh = parseInt(mm[1], 10), mi = parseInt(mm[2], 10);
        if (/下午|午後|晚上|\bpm\b/i.test(s)) { if (hh < 12) hh += 12; }
        else if (/上午|午前|凌晨|\bam\b/i.test(s)) { if (hh === 12) hh = 0; }
        return { h: hh, m: mi };
      };
      // 1) 优先：点时间列表里对应的 option（UI 自己的提交方式）。
      // 文案是本地化的（zh 24 小时 "21:15"，en 12 小时 "9:15 PM"），按解析后的时分比对。
      var opts = dlg.querySelectorAll('[role="listbox"] [role="option"]');
      if (!opts.length) opts = dlg.querySelectorAll('[role="option"]');
      for (var oi = 0; oi < opts.length; oi++) {
        var pt = parseOpt(opts[oi].textContent);
        if (pt && pt.h === h && pt.m === m) { realClick(opts[oi]); return sleep(200); }
      }
      // 2) 列表里没有 → 退回输入框（可能是无 15 分钟限制的版本）
      var inp = dlg.querySelector('input[aria-label="输入时间"]') ||
        dlg.querySelector('input[aria-label*="时间"]') ||
        dlg.querySelector('input[aria-label*="time" i]');
      if (!inp) return null;
      try { inp.focus(); } catch (e) {}
      try {
        var desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        if (desc && desc.set) desc.set.call(inp, want); else inp.value = want;
      } catch (e) { try { inp.value = want; } catch (e2) {} }
      try { inp.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) {}
      try { inp.dispatchEvent(new Event("change", { bubbles: true })); } catch (e) {}
      try { inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true })); } catch (e) {}
      try { inp.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true })); } catch (e) {}
      try { if (inp.blur) inp.blur(); } catch (e) {}
      return sleep(200);
    }).then(function () {
      var btns = Array.prototype.slice.call(dlg.querySelectorAll("button"));
      var confirm = null;
      for (var i = 0; i < btns.length; i++) {
        var t = (btns[i].textContent || "").trim();
        if (t === "安排表" || /^schedule\b/i.test(t)) { confirm = btns[i]; break; }
      }
      if (!confirm) throw new Error("没有找到「安排表」确认按钮");
      if (confirm.disabled || confirm.getAttribute("aria-disabled") === "true") {
        throw new Error("「安排表」按钮是灰的，时间可能不合法");
      }
      realClick(confirm);
      return waitFor(function () { return !findSchedDialog(); }, 3000).then(function (closed) {
        if (!closed) throw new Error("点了「安排表」但弹窗没有关闭");
        return true;
      });
    }).then(function () { return true; }, function (e) {
      try { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); } catch (e2) {}
      throw e;
    });
  }

  // 打开 X 的安排表弹窗 → 填年月日时分 → 确认。
  // 失败时把弹窗关掉（草稿不动）再抛错，不能把用户卡在半开的弹窗里。
  function fillNativeSchedule(root, when) {
    var bar = root.querySelector('[data-testid="toolBar"]') || document;
    var nat = bar.querySelector('[data-testid="scheduleOption"]') ||
      root.querySelector('button[aria-label*="预排期"]') ||
      root.querySelector('button[aria-label*="Schedule" i]') ||
      document.querySelector('[data-testid="scheduleOption"]') ||
      document.querySelector('button[aria-label*="预排期"]') ||
      document.querySelector('button[aria-label*="Schedule" i]');
    if (!nat) return Promise.reject(new Error("没有找到 X 的「安排表」按钮（这个账号可能没有排期功能）"));
    nat.click();
    return waitFor(findSchedDialog, 4000).then(function (dlg) {
      if (!dlg) throw new Error("X 的安排表弹窗没有出现");

      // 2026-12 改版：不再有 <select>，换成日历网格 + 时间输入框
      var sels = Array.prototype.slice.call(dlg.querySelectorAll("select"));
      if (sels.length < 5) return fillScheduleNew(dlg, when);

      var h = when.getHours();
      // select 顺序是 月 日 年 时 分 [上午/下午]，但年要先设 ——
      // 闰年的 2/29 在平年不存在，先设日再设年会失败。
      var plan = [[0, when.getMonth() + 1], [2, when.getFullYear()], [1, when.getDate()]];
      var i = 0;
      var setDates = function () {
        if (i >= plan.length) return Promise.resolve(true);
        var pair = plan[i++];
        sels = Array.prototype.slice.call(dlg.querySelectorAll("select"));
        if (!setSelect(sels[pair[0]], pair[1])) return Promise.reject(new Error("无法设置日期"));
        return sleep(60).then(setDates);
      };

      return setDates().then(function () {
        sels = Array.prototype.slice.call(dlg.querySelectorAll("select"));
        var hourSel = sels[3];
        var ampm = sels[5];
        var hv = h;
        if (ampm) {
          var pm = h >= 12;
          var opts = Array.prototype.slice.call(ampm.options);
          var opt = null;
          for (var k = 0; k < opts.length; k++) {
            if ((pm ? /pm|下午|午後/i : /am|上午|午前/i).test(opts[k].textContent + opts[k].value)) { opt = opts[k]; break; }
          }
          if (!opt || !setSelect(ampm, opt.value)) throw new Error("无法设置上午/下午");
          var vals = Array.prototype.slice.call(hourSel.options).map(function (o) { return o.value; }).filter(Boolean);
          var h12 = h % 12;
          hv = vals.indexOf(String(h12)) >= 0 && !(h12 === 0 && vals.indexOf("12") >= 0) ? h12 : (h12 === 0 ? 12 : h12);
        }
        sels = Array.prototype.slice.call(dlg.querySelectorAll("select"));
        if (!setSelect(sels[3], hv)) throw new Error("无法设置小时");
        sels = Array.prototype.slice.call(dlg.querySelectorAll("select"));
        if (!setSelect(sels[4], when.getMinutes())) throw new Error("无法设置分钟");
        return sleep(150);
      }).then(function () {
        dlg.querySelector('[data-testid="scheduledConfirmationPrimaryAction"]').click();
        return waitFor(function () { return !findSchedDialog(); }, 3000);
      }).then(function () { return true; }, function (e) {
        var close = dlg.querySelector('[data-testid="app-bar-close"]');
        if (close) close.click();
        throw e;
      });
    });
  }

  // ==================== 两个动作 ====================
  // 一键排期：不动发帖框里的内容，只算时间 + 填 X 的安排表。
  // 用户已经用 X 自己的「+」拼好的串贴，会跟着一起被排期（那是 X 的行为）。
  function quickSchedule(root, preset) {
    if (busy || !root) return Promise.resolve(false);
    var d = draftOf(root);
    if (!d.text && !d.imgs.length && !d.hasVideo) {
      toast("发推框是空的，请先写点内容", true);
      return Promise.resolve(false);
    }
    busy = true;
    var when = null;
    var readFailed = false;
    return (preset ? Promise.resolve({ date: preset, readFailed: false }) : nextTime())
      .then(function (n) {
        when = n.date;
        readFailed = !!n.readFailed;
        return fillNativeSchedule(root, when);
      })
      .then(function () {
        toast("已设置发布时间 " + fmt(when) + "，请点 X 的「安排表」按钮完成" +
          (readFailed ? "（未能读取 X 排期表，已按当前时间计算）" : ""));
        return true;
      }, function (e) {
        toast((e && e.message) || "排期失败", true);
        return false;
      })
      .then(function (r) { busy = false; return r; });
  }

  function doSendNow(root, items) {
    return fillThread(root, items).then(function () {
      var btn = sendButtonOf(root);
      if (!btn) throw new Error("找不到发送按钮");
      if (btn.disabled || btn.getAttribute("aria-disabled") === "true") {
        throw new Error("发送按钮是灰的，X 认为内容不合法（可能超字数）");
      }
      realClick(btn);
      toast(items.length ? "已发出 " + items.length + " 条" : "已发出");
      return true;
    });
  }

  // 串贴 + 排期：先把整串填进发帖框，再走 X 的安排表
  function doThreadSchedule(root, items, preset) {
    var when, readFailed = false;
    return fillThread(root, items).then(function () {
      return preset ? { date: preset, readFailed: false } : nextTime();
    }).then(function (n) {
      when = n.date;
      readFailed = !!n.readFailed;
      return fillNativeSchedule(root, when);
    }).then(function () {
      toast("已设置发布时间 " + fmt(when) + (items.length ? "，" + items.length + " 条" : "") +
        "，请点 X 的「安排表」按钮完成" + (readFailed ? "（未能读取排期表，按当前时间算）" : ""));
      threadItems = [];
      saveThread();
      return true;
    });
  }

  // ==================== 弹窗外壳 ====================
  var dlgState = null;

  function closeDialog() {
    if (dlgState && dlgState.mask && dlgState.mask.isConnected) dlgState.mask.remove();
    if (dlgState) document.removeEventListener("keydown", dlgState.onKey, true);
    dlgState = null;
  }

  // 造一个 X 风格的弹窗壳子。wide = 串贴编辑用（要宽一点放 textarea）
  function makeDialog(title, wide) {
    if (document.querySelector(".xrh-sch-mask")) return null;
    injectStyle();
    var mask = document.createElement("div");
    mask.className = "xrh-sch-mask";
    var dlg = document.createElement("div");
    dlg.className = "xrh-sch-dlg" + (wide ? " wide" : "");
    dlg.style.cssText = themeVars("--sc");
    // × 在标题左边，这是 X 自己弹窗的排布
    dlg.innerHTML =
      '<div class="xrh-sch-head">' +
        '<button class="xrh-sch-x" type="button" data-a="close" aria-label="关闭">×</button>' +
        '<div class="xrh-sch-title"></div>' +
      '</div>' +
      '<div class="xrh-sch-body"></div>' +
      '<div class="xrh-sch-foot"></div>';
    dlg.querySelector(".xrh-sch-title").textContent = title;
    mask.appendChild(dlg);
    document.documentElement.appendChild(mask);

    var onKey = function (e) { if (e.key === "Escape") { e.stopPropagation(); closeDialog(); } };
    document.addEventListener("keydown", onKey, true);
    mask.addEventListener("mousedown", function (e) { if (e.target === mask) closeDialog(); });
    dlg.querySelector('[data-a="close"]').addEventListener("click", closeDialog);

    dlgState = { mask: mask, dlg: dlg, onKey: onKey, preview: null };
    return dlg;
  }

  function addFootButton(dlg, label, primary, onClick) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "xrh-sch-pill" + (primary ? " primary" : "");
    b.textContent = label;
    b.addEventListener("click", onClick);
    dlg.querySelector(".xrh-sch-foot").appendChild(b);
    return b;
  }

  // ---------- 排期间隔设置（和 BlueV 那个弹窗一致）----------
  function openIntervalDialog(root) {
    var dlg = makeDialog("排期间隔设置", false);
    if (!dlg) return;
    var body = dlg.querySelector(".xrh-sch-body");
    body.innerHTML =
      '<div class="xrh-sch-row"><label>每条间隔</label>' +
        '<input class="xrh-sch-in" data-f="min" type="number" min="1" max="1440"><span>~</span>' +
        '<input class="xrh-sch-in" data-f="max" type="number" min="1" max="1440"><span>分钟</span>' +
      '</div>' +
      '<div class="xrh-sch-when"><div data-f="when">正在读取 X 排期表…</div><div class="xrh-sch-sub" data-f="sub"></div></div>' +
      '<div class="xrh-sch-sub" style="margin-top:10px">使用 X 自带的安排表发布，到点由 X 官方发出，电脑关机也照发。间隔只保存在本机。</div>';

    var q = function (x) { return dlg.querySelector(x); };
    var minEl = q('[data-f="min"]');
    var maxEl = q('[data-f="max"]');
    minEl.value = prefs.min;
    maxEl.value = prefs.max;

    function refresh() {
      prefs = clampPrefs({ min: minEl.value, max: maxEl.value });
      minEl.value = prefs.min;
      maxEl.value = prefs.max;
      savePrefs();
      return nextTime().then(function (n) {
        if (!dlgState) return;
        dlgState.preview = n.date;
        q('[data-f="when"]').innerHTML = "将发布于 <b>" + fmt(n.date) + "</b>";
        q('[data-f="sub"]').textContent = n.hadLast
          ? "排在 X 排期表最后一条之后，随机间隔 " + n.interval + " 分钟"
          : (n.readFailed
            ? "未能读取 X 排期表，已按当前时间起算，随机间隔 " + n.interval + " 分钟"
            : "从现在起随机推后 " + n.interval + " 分钟");
      });
    }
    minEl.addEventListener("change", refresh);
    maxEl.addEventListener("change", refresh);
    refresh();

    addFootButton(dlg, "取消", false, closeDialog);
    addFootButton(dlg, "按此间隔排期", true, function () {
      var when = dlgState && dlgState.preview;
      closeDialog();
      quickSchedule(root, when);
    });
  }

  // ---------- 串贴编辑（BlueV 没有这个，是我们加的）----------
  function openThreadDialog(root) {
    var dlg = makeDialog("串贴", true);
    if (!dlg) return;
    var body = dlg.querySelector(".xrh-sch-body");
    body.innerHTML =
      '<div class="xrh-sch-sub">每条一段，按顺序发成一串。发送走 X 自己的串贴编辑框，不经过第三方接口。</div>' +
      '<div class="xrh-th" data-f="list"></div>' +
      '<button class="xrh-th-add" type="button" data-a="add">+ 加一条</button>' +
      '<div class="xrh-sch-when" style="margin-top:14px"><div data-f="when">正在读取 X 排期表…</div>' +
      '<div class="xrh-sch-sub" data-f="sub"></div></div>';

    var q = function (x) { return dlg.querySelector(x); };
    var listEl = q('[data-f="list"]');

    // 初始内容：发帖框里已经有的 > 上次存的草稿 > 一条空的
    var fromComposer = composerItems(root).filter(function (s) { return s; });
    if (fromComposer.length) threadItems = fromComposer.slice();
    else if (!threadItems.length) threadItems = [""];

    function items() {
      return threadItems.map(function (s) { return String(s || "").trim(); }).filter(function (s) { return s; });
    }
    function hasContent() {
      var d = draftOf(root);
      return items().length > 0 || d.imgs.length > 0 || d.hasVideo;
    }

    var nowBtn = addFootButton(dlg, "立刻发", false, function () {
      var c = items();
      if (!hasContent()) { toast("发推框是空的，请先写点内容或加张图", true); return; }
      if (c.length > 1 && !confirm("现在就把这 " + c.length + " 条作为一串发出去？发出后没法批量撤回。")) return;
      busy = true; syncBtns();
      doSendNow(root, c).then(function () {
        busy = false;
        threadItems = [];
        saveThread();
        closeDialog();
      }, function (e) {
        busy = false; syncBtns();
        toast((e && e.message) || "发送失败", true);
      });
    });
    var okBtn = addFootButton(dlg, "排期这一串", true, function () {
      var c = items();
      if (!hasContent()) { toast("发推框是空的，请先写点内容或加张图", true); return; }
      busy = true; syncBtns();
      doThreadSchedule(root, c, null).then(function () {
        busy = false;
        closeDialog();
      }, function (e) {
        busy = false; syncBtns();
        toast((e && e.message) || "排期失败", true);
      });
    });

    function syncBtns() {
      var n = items().length;
      nowBtn.textContent = n > 1 ? "立刻发（" + n + " 条）" : "立刻发";
      nowBtn.disabled = busy || !hasContent();
      okBtn.disabled = busy || !hasContent();
    }

    function drawList() {
      listEl.textContent = "";
      if (!threadItems.length) threadItems = [""];
      threadItems.forEach(function (txt, i) {
        var ta = document.createElement("textarea");
        ta.className = "xrh-th-ta";
        ta.rows = 2;
        ta.placeholder = "第 " + (i + 1) + " 条";
        ta.value = txt;
        ta.addEventListener("input", function () {
          threadItems[i] = ta.value;
          cnt.textContent = String(ta.value.length);
          saveThread();
          syncBtns();
        });
        var cnt = document.createElement("div");
        cnt.className = "xrh-th-n";
        cnt.textContent = String(txt.length);

        var mb = document.createElement("div");
        mb.className = "xrh-th-b";
        [["↑", "上移", function () { move(i, -1); }],
         ["↓", "下移", function () { move(i, 1); }],
         ["×", "删掉这条", function () { del(i); }]].forEach(function (spec) {
          var b = document.createElement("button");
          b.type = "button";
          b.className = "xrh-th-mb" + (spec[0] === "×" ? " del" : "");
          b.textContent = spec[0];
          b.title = spec[1];
          b.addEventListener("click", spec[2]);
          mb.appendChild(b);
        });

        var it = document.createElement("div");
        it.className = "xrh-th-it";
        var idx = document.createElement("div");
        idx.className = "xrh-th-i";
        idx.textContent = String(i + 1);
        it.appendChild(idx);
        it.appendChild(ta);
        it.appendChild(mb);
        it.appendChild(cnt);
        listEl.appendChild(it);
      });
      syncBtns();
    }

    function move(i, d) {
      var j = i + d;
      if (j < 0 || j >= threadItems.length) return;
      var t = threadItems[i];
      threadItems[i] = threadItems[j];
      threadItems[j] = t;
      saveThread();
      drawList();
    }
    function del(i) {
      threadItems.splice(i, 1);
      if (!threadItems.length) threadItems = [""];
      saveThread();
      drawList();
    }

    q('[data-a="add"]').addEventListener("click", function () {
      if (threadItems.length >= (X.LIMITS && X.LIMITS.threadItemsMax || 25)) {
        toast("一次最多 " + (X.LIMITS && X.LIMITS.threadItemsMax || 25) + " 条", true);
        return;
      }
      threadItems.push("");
      saveThread();
      drawList();
    });

    // 排期时间预览，和间隔设置弹窗共用同一套 nextTime()
    function refreshWhen() {
      return nextTime().then(function (n) {
        if (!dlgState) return;
        q('[data-f="when"]').innerHTML = "将发布于 <b>" + fmt(n.date) + "</b>";
        q('[data-f="sub"]').textContent = n.hadLast
          ? "排在 X 排期表最后一条之后，随机间隔 " + n.interval + " 分钟"
          : (n.readFailed
            ? "未能读取 X 排期表，已按当前时间起算，随机间隔 " + n.interval + " 分钟"
            : "从现在起随机推后 " + n.interval + " 分钟");
      });
    }
    refreshWhen();
    drawList();
  }

  // ==================== 按钮挂载 ====================
  // 优先：在 X 原生「安排表」按钮旁挂一个 ▾，点开是小菜单。
  // 挂不上（账号没有排期功能 / X 改版）才退回独立的时钟图标。
  function ensureButtons() {
    if (!enabled) return;
    var bars = document.querySelectorAll('[data-testid="toolBar"]');
    for (var bi = 0; bi < bars.length; bi++) {
      var bar = bars[bi];
      var root = composerRootFor(bar);
      var btn = bar.querySelector("." + BTN);
      var caret = bar.querySelector("." + CARET + '[data-xrh-key="' + CARET_KEY + '"]');
      // 回复框里不显示：推文详情页上（非弹窗）的输入框是回复框，
      // 回复是即时的，排期没意义，挂上去只会让人误以为能排。
      var isReply = /\/status\//.test(location.pathname) && !bar.closest('[role="dialog"]');
      if (!root || isReply) {
        if (btn) btn.remove();
        if (caret) caret.remove();
        continue;
      }

      var native = findNativeSchedule(bar);
      if (native) {
        if (btn) btn.remove();          // 之前挂过的独立图标要撤掉，不然两个都在
        ensureCaret(bar, native, root);
        continue;
      }
      if (caret) caret.remove();
      ensureStandalone(bar, root);
    }

    // 2026-12 改版：发帖框是 role=dialog + <textarea aria-label="有什么新鲜事？">，
    // 没有 toolBar / tweetTextarea / scheduleOption。原生排期按钮的 aria-label 是「预排期帖子」，
    // 把 ▾ 挂到它旁边（ensureCaret 会自己往上找到按钮的包裹格，插在它后面）。
    var dlgs = document.querySelectorAll('[role="dialog"]');
    for (var di = 0; di < dlgs.length; di++) {
      var dlg = dlgs[di];
      if (dlg.closest && dlg.closest(".xrh-sch-mask")) continue;    // 我们自己的弹窗
      if (!dlg.querySelector) continue;
      var ta = dlg.querySelector("textarea");
      if (!ta) continue;
      var al = String(ta.getAttribute("aria-label") || "");
      if (/回复|Reply/i.test(al)) continue;                          // 回复框不挂
      var nat2 = dlg.querySelector('button[aria-label*="预排期"]') ||
        dlg.querySelector('button[aria-label*="Schedule" i]');
      if (!nat2) continue;
      ensureCaret(dlg, nat2, dlg);
    }
  }

  function menuItems(root) {
    var d = draftOf(root);
    var hasDraft = !!(d.text || d.imgs.length || d.hasVideo);
    var saved = threadItems.map(function (s) { return String(s || "").trim(); }).filter(function (s) { return s; }).length;
    return [
      {
        title: "按间隔一键排期",
        sub: prefs.min + "~" + prefs.max + " 分钟 · 自动填入 X 安排表",
        disabled: !hasDraft,
        onClick: function () { return quickSchedule(root, null); }
      },
      {
        title: "串贴编辑…",
        sub: saved ? "草稿 " + saved + " 条" : "一次写多条，排成一串发",
        onClick: function () { openThreadDialog(root); }
      },
      { sep: true },
      {
        title: "排期间隔设置",
        sub: "当前 " + prefs.min + "~" + prefs.max + " 分钟",
        onClick: function () { openIntervalDialog(root); }
      }
    ];
  }

  function ensureCaret(bar, native, root) {
    injectStyle();
    var list = bar.querySelector('[data-testid="ScrollSnap-List"]') || bar.firstElementChild || bar;
    // 只往外爬到「仍然只包含这一个原生按钮」的容器。再往外会包含 GIF、表情等相邻按钮，
    // ▾ 就会跑到它们后面去，不在安排表按钮旁边。
    var anchor = native;
    var ownBtns = function (el) {
      return Array.prototype.slice.call(el.querySelectorAll('button,[role="button"]')).filter(function (b) {
        return !b.classList.contains(CARET) && !b.classList.contains(BTN);
      });
    };
    while (anchor.parentElement && anchor.parentElement !== list && anchor.parentElement !== bar &&
           ownBtns(anchor.parentElement).length <= 1) {
      anchor = anchor.parentElement;
    }

    var caret = bar.querySelector("." + CARET + '[data-xrh-key="' + CARET_KEY + '"]');
    if (!caret) {
      caret = document.createElement("button");
      caret.type = "button";
      caret.className = CARET;
      caret.dataset.xrhKey = CARET_KEY;
      caret.setAttribute("aria-haspopup", "menu");
      caret.setAttribute("aria-expanded", "false");
      caret.innerHTML = CHEVRON;
      caret.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (caret.getAttribute("aria-expanded") === "true") { closeMenu(); return; }
        openMenu(caret, caret.__getItems());
      });
    }
    // 每次点击现取，保证间隔改了、草稿变了菜单里显示的都是最新的
    caret.__getItems = function () { return menuItems(caret.__root); };
    caret.__root = root;
    var label = "串贴与排期";
    if (caret.getAttribute("aria-label") !== label) caret.setAttribute("aria-label", label);
    if (caret.title !== label) caret.title = label;
    // 位置：紧跟在安排表按钮（或它的外层容器）后面
    if (anchor.nextElementSibling !== caret) anchor.parentElement.insertBefore(caret, anchor.nextSibling);
    // 高度和颜色跟随旁边的原生按钮
    var nb = native.getBoundingClientRect();
    if (nb.height > 10 && caret.style.height !== nb.height + "px") caret.style.height = nb.height + "px";
    var col = isDark() ? "rgb(113,118,123)" : "rgb(83,100,113)";
    if (caret.style.getPropertyValue("--xrh-nm-c") !== col) caret.style.setProperty("--xrh-nm-c", col);
  }

  // 退回方案：独立时钟图标。尺寸量 X 原生按钮的实际值再套上去 ——
  // 写死像素在不同缩放/改版下会差一两像素，一眼就看得出是外挂的。
  function ensureStandalone(bar, root) {
    injectStyle();
    var btn = bar.querySelector("." + BTN);
    if (!btn) {
      var list = bar.querySelector('[data-testid="ScrollSnap-List"]') || bar.firstElementChild || bar;
      btn = document.createElement("button");
      btn.type = "button";
      btn.className = BTN;
      btn.innerHTML = ICON;
      btn.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        openMenu(btn, menuItems(btn.__root));
      });
      list.appendChild(btn);
    }
    btn.__root = root;
    btn.title = "串贴与排期";
    btn.setAttribute("aria-label", "串贴与排期");

    var nats = bar.querySelectorAll("button:not(." + BTN + "):not(." + CARET + ")");
    var nat = null;
    for (var ni = 0; ni < nats.length; ni++) {
      if (nats[ni].getBoundingClientRect().width > 20) { nat = nats[ni]; break; }
    }
    if (nat) {
      var r = nat.getBoundingClientRect();
      btn.style.width = r.width + "px";
      btn.style.height = r.height + "px";
      var svg = nat.querySelector("svg");
      if (svg) {
        var sr = svg.getBoundingClientRect();
        if (sr.width > 8) btn.style.setProperty("--xrh-sch-icon", sr.width + "px");
      }
    }
    btn.style.setProperty("--xrh-sch-c", isDark() ? "rgb(113,118,123)" : "rgb(83,100,113)");
  }

  // 节流：X 的 DOM 变动非常密集，每次 mutation 都重扫会拖慢页面
  function scheduleScan() {
    if (timer) return;
    timer = setTimeout(function () {
      timer = 0;
      try { ensureButtons(); } catch (e) { console.warn("[我爱说人话] 排期按钮挂载异常", e); }
    }, 300);
  }

  function startWatch() {
    if (observer || !document.body) return;
    observer = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var t = records[i].target;
        var node = t.nodeType === 1 ? t : t.parentElement;
        // 自己造出来的节点不要触发重扫，否则会自我激励成死循环
        if (node && node.closest && node.closest("." + BTN + ",." + CARET + ",." + MENU + ",.xrh-sch-mask")) continue;
        scheduleScan();
        return;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    scheduleScan();
  }

  function stopWatch() {
    if (observer) { observer.disconnect(); observer = null; }
    closeMenu();
    closeDialog();
    var nodes = document.querySelectorAll("." + BTN + ",." + CARET + '[data-xrh-key="' + CARET_KEY + '"]');
    for (var i = 0; i < nodes.length; i++) nodes[i].remove();
  }

  // ==================== 配置读写 ====================
  // 间隔只存一份，就在 xrh_cfg 的 schedMin / schedMax 里（和 defaults.js 对齐）。
  // 不另开一个 key：两处存同一个值，迟早会出现「弹窗里改了、别处看到的还是旧的」。
  function savePrefs() {
    try {
      chrome.storage.local.get([CFG_KEY], function (r) {
        var c = Object.assign({}, (r && r[CFG_KEY]) || {});
        c.schedMin = prefs.min;
        c.schedMax = prefs.max;
        var o = {}; o[CFG_KEY] = c;
        chrome.storage.local.set(o);
      });
    } catch (e) {}
  }

  var saveThreadT = 0;
  function saveThread() {
    if (saveThreadT) clearTimeout(saveThreadT);
    saveThreadT = setTimeout(function () {
      saveThreadT = 0;
      try {
        var o = {}; o[THREAD_KEY] = threadItems.slice(0, 25);
        chrome.storage.local.set(o);
      } catch (e) {}
    }, 400);
  }

  function apply() {
    if (enabled) { injectStyle(); startWatch(); } else { stopWatch(); }
  }

  function load() {
    try {
      chrome.storage.local.get([CFG_KEY, THREAD_KEY], function (r) {
        r = r || {};
        var cfg = r[CFG_KEY] || {};
        enabled = cfg.showComposerTools === undefined ? DEF.showComposerTools !== false : cfg.showComposerTools !== false;
        // 旧默认 30–90 在这里迁到 30–45。不能只改 defaults.js —— 这个文件是直接读
        // chrome.storage.local 的，存量配置里存着的 90 会一直盖住新默认。
        var mp = X.migrateSchedPrefs ? X.migrateSchedPrefs(cfg) : { min: DEF.schedMin, max: DEF.schedMax, migrated: false };
        prefs = clampPrefs(mp);
        threadItems = Array.isArray(r[THREAD_KEY]) ? r[THREAD_KEY].map(String) : [];
        apply();
        if (mp.migrated) savePrefs();   // 立刻回写，否则下次打开弹窗还是 90
      });
    } catch (e) { apply(); }
  }

  // popup 里改开关要立刻生效，不能等刷新页面。
  // 注意 savePrefs 自己也会写 CFG_KEY 从而触发这个监听器，所以更新前先比对新值，
  // 一样就不动 —— 否则弹窗里正在编辑的数字会被自己的写入回灌覆盖掉。
  chrome.storage.onChanged.addListener(function (ch, area) {
    if (area !== "local" || !ch[CFG_KEY]) return;
    var c = ch[CFG_KEY].newValue || {};
    var next = c.showComposerTools === undefined ? DEF.showComposerTools !== false : c.showComposerTools !== false;
    if (next !== enabled) { enabled = next; apply(); }
    var np = clampPrefs(X.migrateSchedPrefs ? X.migrateSchedPrefs(c) : c);
    if (np.min !== prefs.min || np.max !== prefs.max) prefs = np;
  });

  // 诊断：发帖框排期按钮的挂载状态，写进诊断报告用（新版 DOM 下按钮没显示时看这行）
  X.schedDiag = function () {
    var dlgs = document.querySelectorAll('[role="dialog"]');
    var taN = 0, natN = 0, mine = 0;
    for (var i = 0; i < dlgs.length; i++) {
      if (dlgs[i].closest && dlgs[i].closest(".xrh-sch-mask")) continue;
      mine++;
      if (dlgs[i].querySelector("textarea")) taN++;
      if (dlgs[i].querySelector('button[aria-label*="预排期"]')) natN++;
    }
    return "enabled=" + (enabled !== false) +
      " / dialog=" + mine + " 有textarea=" + taN + " 有预排期按钮=" + natN +
      " / caret=" + document.querySelectorAll("." + CARET).length +
      " btn=" + document.querySelectorAll("." + BTN).length;
  };

  if (document.body) load();
  else document.addEventListener("DOMContentLoaded", load, { once: true });
})(typeof globalThis !== "undefined" ? globalThis : self);
