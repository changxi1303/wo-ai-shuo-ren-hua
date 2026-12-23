// 我爱说人话 — MAIN world 拦截器
//
// 为什么需要它：X 在 /with_replies 上渲染你的回复时，DOM 里既没有「回复 @xxx」那一行，
// 也没有指向被回复者的链接（v2.10.1 诊断报告实测：5 个链接全指向自己，cellInnerDiv 每格只有
// 1 条 article）。渲染层根本没给出回复关系，任何选择器都挖不出来。
//
// 但 X 自己的 GraphQL 响应里每条推文都带 in_reply_to_status_id_str / in_reply_to_user_id_str，
// 这是权威数据，且不随界面改版变化。这里只是被动观察页面自己发出的请求：
//   · 不额外发任何请求
//   · 不读取、不存储、不转发任何凭据
//   · 只提取「谁回复了哪条推文」这一组关系，postMessage 给隔离世界的 content script
//
// v2.11.0 实测教训：不要假设 core.user_results.result.legacy.screen_name 这条嵌套路径。
// 那一版收到了 19 批 / 330 条推文，in_reply_to_* 全对，但 userId→用户名映射学到 0 个，
// 因为嵌套路径猜错了。现在改成：
//   · 推文作者 ID 直接取 legacy.user_id_str（推文对象上就有，不用钻 core）
//   · 用户名映射靠全量深扫，凡是「同时有 id 和 screen_name」的对象都收，不认路径
//   · 顺带把 data.user.result / data.viewer 当成「可能是我」上报
//   · 附带结构抽样，方便下次直接从诊断报告看出真实字段名
//
// 运行在 MAIN world（manifest 里声明），必须在 document_start 就包住 fetch/XHR，
// 否则 X 已经拿到原始引用了。
//
// ---------------------------------------------------------------------------
// 关注/取关事件的识别、撞限判定、以及「你关注的人有没有回关你」的关系扫描，
// 移植自 mikuairai/follow-counter（MIT License，Copyright (c) 2026 mikuairai）
//   https://github.com/mikuairai/follow-counter
// 完整许可文本见随仓库的 LICENSE.follow-counter。
// 合并进本文件而不是单独注入一个脚本：两边都要包 fetch/XHR，分成两个脚本会双重包装。
// 同时采纳了原作的两项机制：
//   · __xrhOrig 保存浏览器原始 fetch/XHR —— 扩展热更新时新版从原函数重新包一层并替换旧版，
//     不会越叠越多（旧版没有保存原函数，无法替换，只能等页面刷新）。
//   · 同意门控 —— 关注追踪相关的读取默认完全关闭，只有 content.js 发来开启信号才读，
//     并用 generation 计数让在途读取立即失效。
// ---------------------------------------------------------------------------
(function () {
  "use strict";

  // v2：新增浏览量（views）采集，用于「每小时曝光」徽章。
  // 版本号必须往上走，否则已注入的旧版会因为 __xrhVersion >= VERSION 直接 return，
  // 新代码不会生效（要等页面刷新）。
  var VERSION = 6;
  // 已被更新版接管就不重复注入；旧版没存原函数的话只能等页面刷新
  if (window.__XRH_INTERCEPT__ && !window.__xrhOrig) return;
  if (window.__xrhVersion >= VERSION) return;
  window.__XRH_INTERCEPT__ = true;
  window.__xrhVersion = VERSION;

  var XHRp = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  window.__xrhOrig = window.__xrhOrig || {
    fetch: window.fetch,
    open: XHRp && XHRp.open,
    send: XHRp && XHRp.send
  };
  var ORIG = window.__xrhOrig;

  var MARK = "__xrh_api__";
  var CTL = "__xrh_ctl__";
  var MAX_TWEETS = 400;      // 单次响应上限，防止异常大的 payload 拖慢页面
  var MAX_USERS = 600;
  var MAX_NODES = 30000;     // 深扫节点预算，防止病态 payload 卡住页面
  var MAX_REL = 400;         // 单次关系扫描上报上限

  // ---------- 关注追踪的同意门控 ----------
  // 只认插件自己的开关信号；页面脚本即使伪造，数据到了 content.js 那边仍会因未同意被丢弃
  var followOn = false;
  var followGen = 0;
  // content.js 跑在 document_idle，首屏接口响应常常比它早到 —— 直接 postMessage 会丢。
  // 先缓冲，等 content.js boot 完发来第一帧 CTL（pushFollowCtl）再补发。
  // BlueV 的 flow-main.js 也是同一个套路（cache + BLUEV_VELOCITY_CONFIG 触发重发）。
  var contentReady = false;
  var pendingMsgs = [];
  function emit(msg) {
    if (!contentReady) {
      if (pendingMsgs.length < 120) pendingMsgs.push(msg);
      return;
    }
    try { window.postMessage(msg, window.location.origin); } catch (e) {}
  }
  function flushPending() {
    var list = pendingMsgs;
    pendingMsgs = [];
    for (var i = 0; i < list.length; i++) {
      try { window.postMessage(list[i], window.location.origin); } catch (e) {}
    }
  }
  window.addEventListener("message", function (e) {
    if (e.source !== window) return;
    if (e.origin && e.origin !== window.location.origin) return;
    if (!e.data || e.data.__xrhCtl !== CTL) return;
    var next = e.data.on === true;
    if (next !== followOn) followGen += 1;
    followOn = next;
    if (!contentReady) { contentReady = true; flushPending(); }
  });
  // 新装入时问一声当前是否已同意（content.js 可能比本脚本先就绪）
  try { window.postMessage({ __xrh: MARK, type: "hello" }, window.location.origin); } catch (e) {}

  // ---------- 关注 / 取关请求识别（移植自原作）----------
  var REST_FOLLOW = /\/i\/api\/1\.1\/friendships\/(create|destroy)\.json/;
  var GQL_FOLLOW = /\/graphql\/[^/]+\/(CreateFriendship|DestroyFriendship|Follow|Unfollow|FollowUser|UnfollowUser|FollowUsers|UnfollowUsers|CreateFollow|DestroyFollow)\b/;
  var LIMIT_CODES = [88, 161, 344];
  var LIMIT_TEXT = /unable to follow|can't follow|cannot follow|limit|无法关注|上限|限制/i;

  function classifyFollow(url) {
    if (typeof url !== "string") return null;
    // 只认 x.com / twitter.com 的请求（或相对路径）；别的域名即使路径像也不认
    if (url.indexOf("://") >= 0 && !/(^|\/\/|\.)(x|twitter)\.com\//.test(url)) return null;
    var m = url.match(REST_FOLLOW);
    if (m) return m[1] === "create" ? "follow" : "unfollow";
    // 新版接口在 api.x.com 下，不带 /i/api 前缀；仍然按 friendships/create|destroy 判
    m = url.match(/\/friendships\/(create|destroy)/);
    if (m) return m[1] === "create" ? "follow" : "unfollow";
    m = url.match(GQL_FOLLOW);
    if (m) return /^(CreateFriendship|Follow|FollowUser|FollowUsers|CreateFollow)$/.test(m[1]) ? "follow" : "unfollow";
    // 2026-12 改版后的 GraphQL 操作名可能是别的写法（如 /graphql/<queryId>/FollowUser）。
    // 取路径最后一段当操作名，只认「动作型」名字；2.26.20 的「看到 follow 就当关注」太宽 ——
    // 打开 Following / Followers 列表页时的读接口也带 follow，会被误记成关注事件，
    // 这就是「没点关注数字却涨了」的原因。
    var op = String(url).split("?")[0].split("/").pop() || "";
    if (!op) return null;
    var FOLLOW_OP = /^(?:(?:un)?follow(?:user|users|account|accounts)|(?:un)?follow|(?:create|destroy)(?:follow|friendship)s?)$/i;
    if (!FOLLOW_OP.test(op)) return null;
    return /^(unfollow|destroy)/i.test(op) ? "unfollow" : "follow";
  }

  function findScreenName(body) {
    if (!body || typeof body !== "object") return "";
    if (typeof body.screen_name === "string") return body.screen_name;
    var stack = [body], steps = 0;
    while (stack.length && steps < 20000) {
      var cur = stack.pop();
      steps++;
      if (cur && typeof cur === "object") {
        if (typeof cur.screen_name === "string" && cur.screen_name) return cur.screen_name;
        for (var k in cur) { if (cur[k] && typeof cur[k] === "object") stack.push(cur[k]); }
      }
    }
    return "";
  }

  // 把一次关注/取关的结果整理成事件，交给 content.js 记账
  function postFollowEvent(kind, status, text) {
    var body = null;
    try { body = JSON.parse(text); } catch (e) {}
    var err = body && Array.isArray(body.errors) && body.errors[0];
    var ok = status >= 200 && status < 300 && !err;
    var code = err && typeof err.code === "number" ? err.code : null;
    var message = err ? String(err.message || "") : "";
    var limit = !ok && (status === 429 || LIMIT_CODES.indexOf(code) >= 0 || LIMIT_TEXT.test(message));
    try {
      emit({
        __xrh: MARK, type: "followEvt",
        event: {
          type: kind, ok: ok, limit: limit, status: status, code: code, message: message,
          user: ok ? findScreenName(body) : "",
          path: window.location.pathname, ts: Date.now()
        }
      });
    } catch (e) {}
  }

  // 找出响应里带关注关系的用户：你是否关注对方、对方是否关注你。
  // 兼容三套字段：
  //   旧 legacy.following / legacy.followed_by
  //   中 relationship_perspectives.following / followed_by
  //   新（2026-12 改版）用户对象顶层 is_following / is_followed_by，用户名在 core.screen_name，
  //   用户 ID 可能只在 base64 的 id（"User:12345"）里
  function decodeUid(id) {
    if (typeof id !== "string" || !id) return "";
    try {
      var dec = atob(id);
      var m = /:(\d{5,})$/.exec(dec);
      return m ? m[1] : "";
    } catch (e) { return ""; }
  }

  function scanRelations(body) {
    var out = [];
    var stack = [body];
    var steps = 0;
    while (stack.length && steps < MAX_NODES && out.length < MAX_REL) {
      var cur = stack.pop();
      steps++;
      if (!cur || typeof cur !== "object") continue;
      var leg = cur.legacy || {};
      var rp = cur.relationship_perspectives || {};
      var name = leg.screen_name || (cur.core && cur.core.screen_name) || "";
      var uid = cur.rest_id ? String(cur.rest_id) : decodeUid(cur.id);
      var f;
      if (typeof cur.is_following === "boolean") f = cur.is_following;
      else if (typeof leg.following === "boolean") f = leg.following;
      else if (typeof rp.following === "boolean") f = rp.following;
      var fb;
      if (typeof cur.is_followed_by === "boolean") fb = cur.is_followed_by;
      else if (typeof leg.followed_by === "boolean") fb = leg.followed_by;
      else if (typeof rp.followed_by === "boolean") fb = rp.followed_by;
      // f：你是否正在关注对方；只有字段明确存在时才上报「没关注」，避免数据不全时误删
      if (name && uid && typeof f === "boolean") {
        out.push({ name: String(name), uid: uid, f: f, fb: fb === true });
      }
      for (var k in cur) {
        var v = cur[k];
        if (v && typeof v === "object") stack.push(v);
      }
    }
    return out;
  }

  function postRelations(text) {
    // 快速预筛：没有关系字段的响应直接跳过（is_followed_by 也含 followed_by 子串）
    if (text.indexOf("followed_by") < 0 && text.indexOf("relationship_perspectives") < 0 &&
        text.indexOf('"is_following"') < 0) return;
    var body;
    try { body = JSON.parse(text); } catch (e) { return; }
    var users = scanRelations(body);
    if (!users.length) return;
    try { emit({ __xrh: MARK, type: "followRel", users: users }); } catch (e) {}
  }

  function isGraphQL(url) {
    // 2026-12 改版后接口路径不一定带 /i/api/graphql/，放宽到任何含 graphql 或 /i/api/ 的请求；
    // 真正 parse 的开销由 handleText 里的文本预筛挡住。
    return typeof url === "string" && (url.indexOf("/graphql") >= 0 || url.indexOf("/i/api/") >= 0);
  }

  // ---------- 诊断探针：看到过哪些 API 请求、卡在哪一步 ----------
  var DIAG = { seen: 0, gql: 0, prefilter: 0, parsed: 0, empty: 0, urls: [], skipSamples: [], parsedUrls: [], tweetSample: null, followish: [] };
  var diagT = 0;
  function postDiag() {
    if (diagT) return;
    diagT = setTimeout(function () {
      diagT = 0;
      try {
        emit({ __xrh: MARK, type: "apiDiag", diag: {
          seen: DIAG.seen, gql: DIAG.gql, prefilter: DIAG.prefilter,
          parsed: DIAG.parsed, empty: DIAG.empty, urls: DIAG.urls.slice(0, 12),
          skipSamples: DIAG.skipSamples.slice(0, 2), parsedUrls: DIAG.parsedUrls.slice(0, 3),
          tweetSample: DIAG.tweetSample, followish: DIAG.followish.slice(0, 10)
        } });
      } catch (e) {}
    }, 800);
  }
  // 记一个被预筛跳过的响应样本：URL + 顶层字段名（拿不到就截前 300 字）。
  // 只用于诊断报告，帮我们看清新版接口到底长什么样。
  function noteSkipSample(url, text) {
    if (DIAG.skipSamples.length >= 2) return;
    var path = String(url || "").split("?")[0].slice(0, 120);
    var info = { url: path, keys: [], head: "" };
    try {
      var j = JSON.parse(text);
      if (j && typeof j === "object") {
        info.keys = Object.keys(j).slice(0, 12);
        if (j.data && typeof j.data === "object") info.dataKeys = Object.keys(j.data).slice(0, 12);
      }
    } catch (e) {
      info.head = String(text || "").replace(/\s+/g, " ").slice(0, 300);
    }
    DIAG.skipSamples.push(info);
  }

  // 推文响应形状采样：在 TweetDetail / TweetResultByRestId 里找 legacy 字段最多的那个对象，
  // 记下它的键名和 JSON 片段。新版把 legacy 砍到只剩几个字段，靠这个看真实结构。
  function sampleTweetShape(json) {
    var out = { dataKeys: [], nodeKeys: [], legacyKeys: [], snippet: "" };
    try {
      if (json && json.data && typeof json.data === "object") out.dataKeys = Object.keys(json.data).slice(0, 12);
      var stack = [json], steps = 0, best = null, bestN = -1;
      while (stack.length && steps < 20000) {
        var cur = stack.pop(); steps++;
        if (!cur || typeof cur !== "object") continue;
        if (cur.legacy && typeof cur.legacy === "object") {
          var n = 0; for (var lk in cur.legacy) n++;
          if (n > bestN) { best = cur; bestN = n; }
        }
        for (var k in cur) { var v = cur[k]; if (v && typeof v === "object") stack.push(v); }
      }
      if (best) {
        out.nodeKeys = Object.keys(best).slice(0, 30);
        out.legacyKeys = Object.keys(best.legacy).slice(0, 30);
        out.snippet = JSON.stringify(best).slice(0, 700);
        // 回复关系 / 互动数 / 浏览量在新版可能藏在 details / counts / views 里，一并采出来
        out.details = best.details != null ? JSON.stringify(best.details).slice(0, 260) : "";
        out.counts = best.counts != null ? JSON.stringify(best.counts).slice(0, 220) : "";
        out.views = best.views != null ? JSON.stringify(best.views).slice(0, 160) : "";
      }
    } catch (e) {}
    return out;
  }
  function noteApiUrl(url) {
    if (typeof url !== "string" || !url) return;
    if (url.indexOf("/graphql") < 0 && url.indexOf("/i/api/") < 0 && url.indexOf("/api/") < 0) return;
    DIAG.seen++;
    var p = url.split("?")[0].replace(/^https?:\/\/[^/]+/, "");
    if (p.length > 90) p = p.slice(0, 90);
    if (DIAG.urls.indexOf(p) < 0 && DIAG.urls.length < 12) DIAG.urls.push(p);
    // 关注相关（跟 follow / friendship 沾边）的请求单独记一份，用来查关注事件为什么没计上
    if (/follow|friendship/i.test(p) && DIAG.followish.indexOf(p) < 0 && DIAG.followish.length < 10) DIAG.followish.push(p);
    postDiag();
  }

  function pickScreenName(o) {
    if (!o || typeof o !== "object") return "";
    var lg = o.legacy;
    var cands = [
      lg && lg.screen_name, lg && lg.screenName,
      o.screen_name, o.screenName, o.screen_name_str,
      // 2026-12 改版：用户名挪到 core.screen_name（用户对象本身），
      // 外层 user_results 包装对象则要钻 result.core.screen_name
      o.core && o.core.screen_name,
      o.result && o.result.core && o.result.core.screen_name
    ];
    for (var i = 0; i < cands.length; i++) {
      if (typeof cands[i] === "string" && cands[i]) return cands[i];
    }
    return "";
  }

  // 推文 ID 的前 41 位是毫秒时间戳（X 雪花 ID）。新版 legacy 里不再给 created_at，
  // 用它反推发布时间，不依赖字段名。
  function tsFromId(id) {
    try {
      var s = String(id || "");
      if (!/^\d{15,}$/.test(s)) return 0;
      return Number(BigInt(s) >> 22n) + 1288834974657;
    } catch (e) { return 0; }
  }

  function pickId(o) {
    if (!o || typeof o !== "object") return "";
    var lg = o.legacy;
    var cands = [
      o.rest_id, o.id_str,
      lg && lg.id_str, lg && lg.user_id_str, lg && lg.userId_str,
      o.user_id_str, o.userId, o.user_id
    ];
    for (var i = 0; i < cands.length; i++) {
      var v = cands[i];
      if (v == null) continue;
      var s = String(v);
      if (/^\d{1,25}$/.test(s)) return s;      // 只要纯数字 ID，跳过 base64 的 "VXNlcjo…"
    }
    // o.id 可能是 base64，也可能正好是数字
    if (o.id != null && /^\d{1,25}$/.test(String(o.id))) return String(o.id);
    return "";
  }

  function numStr(v) {
    if (v == null) return "";
    var s = String(v);
    return /^\d{1,25}$/.test(s) ? s : "";
  }

  // views.count / ext_views.count 可能是数字、数字字符串，也可能整个对象不存在。
  // 统一返回 null（没有这个字段）或非负整数（有）。
  // 区分「没有数据」和「数据是 0」很重要：刚发的帖子 X 会返回 count:"0"，
  // 那是真实值，不能当成缺失丢掉，否则算速率时会拿不到起点。
  function pickCount(o) {
    if (!o || typeof o !== "object") return null;
    var c = o.count;
    if (c == null) return null;
    var n = typeof c === "number" ? c : parseInt(String(c), 10);
    if (!isFinite(n) || n < 0) return null;
    return n;
  }

  // ---------- 从响应 JSON 里提取关系 ----------
  function extract(json) {
    var users = {};                 // userId -> screen_name（小写）
    var tweets = [];
    var seenTweet = {};
    var meCandidates = [];          // data.user.result / data.viewer 之类，可能是当前登录用户
    var views = [];                 // 浏览量样本：{id, v, at}
    var seenView = {};
    var nodes = 0;
    var keySample = {};             // 出现过的字段名，用于诊断

    function noteUser(id, sn) {
      if (!id || !sn) return;
      sn = String(sn).toLowerCase();
      if (!/^[a-z0-9_]{1,15}$/.test(sn)) return;
      if (!users[id] && Object.keys(users).length < MAX_USERS) users[id] = sn;
    }

    function sampleKeys(o, tag) {
      if (keySample[tag]) return;
      try { keySample[tag] = Object.keys(o).slice(0, 24); } catch (e) {}
    }

    function walk(node, depth) {
      if (!node || depth > 60 || nodes > MAX_NODES) return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length && i < 800; i++) walk(node[i], depth + 1);
        return;
      }
      if (typeof node !== "object") return;
      nodes++;

      // 1) 任何「同时有 id 和 screen_name」的对象都当成用户收下来，不认嵌套路径
      var sn = pickScreenName(node);
      var uid = pickId(node);
      if (sn && uid) noteUser(uid, sn);
      if (sn) sampleKeys(node, "user");

      // 2) 推文对象：legacy 里带 id_str
      var lg = node.legacy;
      if (lg && typeof lg === "object") {
        sampleKeys(lg, "tweetLegacy");
        var tid = numStr(lg.id_str) || numStr(node.rest_id);
        var rts = numStr(lg.in_reply_to_status_id_str) || numStr(lg.in_reply_to_status_id);
        var rtu = numStr(lg.in_reply_to_user_id_str) || numStr(lg.in_reply_to_user_id);
        if (tid && (rts || rtu) && !seenTweet[tid]) {
          seenTweet[tid] = 1;
          // 作者 ID 优先用 legacy.user_id_str；2026-12 改版后 legacy 没有这个字段，
          // 退到 core.user_results.rest_id（包装对象上就有）
          var coreWrap = node.core && node.core.user_results;
          var authorId = numStr(lg.user_id_str) || numStr(lg.user_id) ||
            numStr(coreWrap && coreWrap.rest_id) || "";
          var authorSn = "";
          var cand = (coreWrap && coreWrap.result) ||
            node.user || (node.user_results && node.user_results.result) || null;
          if (cand) {
            authorSn = pickScreenName(cand);
            if (!authorId) authorId = pickId(cand);
            if (authorSn && authorId) noteUser(authorId, authorSn);
          }
          // v2.12 实测：core.user_results 这条路在某些响应形状下不存在（withAuthorName = 0），
          // 但 legacy 上有 in_reply_to_screen_name —— 回复对象的用户名直接给了，
          // 不必依赖 userId→用户名 映射，冷启动也不会丢数据。
          var replyToSn = "";
          if (typeof lg.in_reply_to_screen_name === "string") replyToSn = lg.in_reply_to_screen_name;
          if (replyToSn && rtu) noteUser(rtu, replyToSn);
          if (tweets.length < MAX_TWEETS) {
            tweets.push({
              id: tid,
              authorId: authorId,
              author: authorSn ? authorSn.toLowerCase() : "",
              replyToStatus: rts,
              replyToUser: rtu,
              replyToScreen: replyToSn ? replyToSn.toLowerCase() : ""
            });
          }
        }
      }

      // 3) 浏览量：X 把 views / ext_views 放在推文对象上（与 legacy 同级），
      //    count 有时是字符串有时是数字，两种都收。created_at 用来算「发布至今多少小时」。
      //    与回复关系无关，所以独立于上面的 tweets 判断，任何带 id_str 的推文都看一眼。
      if (lg && typeof lg === "object") {
        var vid = numStr(lg.id_str) || numStr(node.rest_id);
        if (vid && !seenView[vid]) {
          var vc = pickCount(node.views);
          if (vc === null) vc = pickCount(node.ext_views);
          if (vc !== null) {
            seenView[vid] = 1;
            if (views.length < MAX_TWEETS) {
              views.push({
                id: vid,
                v: vc,
                // 新版 legacy 不再给 created_at，用雪花 ID 反推发布时间
                at: (typeof lg.created_at === "string" && lg.created_at) ? lg.created_at
                  : (tsFromId(vid) ? new Date(tsFromId(vid)).toISOString() : "")
              });
            }
          }
        }
      }

      for (var k in node) {
        if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
        var v = node[k];
        if (v && typeof v === "object") walk(v, depth + 1);
      }
    }

    try { walk(json, 0); } catch (e) { return null; }

    // 「可能是我」：个人页/with_replies 响应里的 data.user.result，以及 data.viewer
    try {
      var d = json && json.data;
      if (d) {
        [["user", d.user && d.user.result], ["user2", d.user], ["viewer", d.viewer],
         ["viewer2", d.viewer && d.viewer.user_results && d.viewer.user_results.result]]
          .forEach(function (pair) {
            var o = pair[1];
            if (!o || typeof o !== "object") return;
            var s = pickScreenName(o), id = pickId(o);
            if (s && id) { noteUser(id, s); meCandidates.push({ id: id, screenName: s.toLowerCase() }); }
          });
      }
    } catch (e) {}

    if (!tweets.length && !views.length && !Object.keys(users).length) return null;
    return {
      users: users,
      tweets: tweets,
      views: views,
      me: meCandidates,
      sample: {
        users: Object.keys(users).length,
        tweets: tweets.length,
        views: views.length,
        withAuthorId: tweets.filter(function (t) { return !!t.authorId; }).length,
        withAuthorName: tweets.filter(function (t) { return !!t.author; }).length,
        withReplyToScreen: tweets.filter(function (t) { return !!t.replyToScreen; }).length,
        nodes: nodes,
        keys: keySample
      }
    };
  }

  function post(payload) {
    try {
      emit({
        __xrh: MARK, type: "tweets",
        users: payload.users, tweets: payload.tweets, me: payload.me, sample: payload.sample
      });
    } catch (e) {}
    // 浏览量走独立消息：type:"tweets" 那条通道对接的是互动记账，
    // 混进去会让那边的去重/计数逻辑多一层判断，出问题时也难定位。
    if (payload.views && payload.views.length) {
      try {
        emit({
          __xrh: MARK, type: "views", views: payload.views
        });
      } catch (e) {}
    }
  }

  function handleText(url, text) {
    if (!isGraphQL(url) || !text) return;
    DIAG.gql++;
    // 快速预筛：回复关系、用户名、浏览量三样都没有的响应直接跳过，避免白白 parse 大对象。
    // views 这一项是 v2 加的 —— 只看前两个字段会把「只有浏览量的响应」漏掉，
    // 比如 TweetDetail 之外的纯 timeline 刷新。v2.26.5 再补 view_count / rest_id 两个
    // 新版可能用的字段名；改了名字也不会整个跳过。
    if (text.indexOf("in_reply_to_") < 0 && text.indexOf("screen_name") < 0 &&
        text.indexOf('"views"') < 0 && text.indexOf('"ext_views"') < 0 &&
        text.indexOf('"view_count"') < 0 && text.indexOf("rest_id") < 0) {
      DIAG.prefilter++;
      noteSkipSample(url, text);
      postDiag();
      return;
    }
    var json;
    try { json = JSON.parse(text); } catch (e) { DIAG.empty++; postDiag(); return; }
    if (!DIAG.tweetSample && /TweetDetail|TweetResultByRestId/.test(url)) {
      DIAG.tweetSample = sampleTweetShape(json);
    }
    var out = extract(json);
    if (out) {
      DIAG.parsed++;
      if (DIAG.parsedUrls.length < 3) DIAG.parsedUrls.push(String(url || "").split("?")[0].slice(0, 120));
      post(out);
    } else DIAG.empty++;
    postDiag();
  }

  // ---------- 一个响应该观察什么 ----------
  // followOn 为 false（未同意）时，关注类请求一律不观察，等于这部分数据一个字节都不读。
  function plan(url, gen) {
    if (typeof url !== "string" || !url) return null;
    noteApiUrl(url);
    if (followOn && gen === followGen) {
      var kind = classifyFollow(url);
      if (kind) return { follow: kind, gen: gen };
    }
    if (!isGraphQL(url)) return null;
    return { gql: true, url: url, rel: followOn && gen === followGen, gen: gen };
  }

  function observe(p, status, text) {
    if (!p) return;
    // 在途请求期间用户关掉了同意：立即作废，不上报
    if ((p.follow || p.rel) && p.gen !== followGen) return;
    if (p.follow) { postFollowEvent(p.follow, status, text); return; }
    handleText(p.url, text);              // 原有：回复关系提取，行为不变
    if (p.rel) postRelations(text);       // 新增：回关关系扫描，需同意
  }

  function xhrText(x) {
    try {
      if (x.responseType === "" || x.responseType === "text") return x.responseText;
      if (x.response && typeof x.response === "object") return JSON.stringify(x.response);
    } catch (e) {}
    return "";
  }

  // ---------- 包住 fetch ----------
  var origFetch = ORIG.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function (input) {
      var url = "";
      try {
        url = typeof input === "string" ? input
          : (input && typeof input.url === "string") ? input.url : "";
      } catch (e) {}
      var p = plan(url, followGen);
      var out = origFetch.apply(this, arguments);
      if (!p) return out;
      // clone() 而不是直接读 body：不能干扰页面自己的消费
      try {
        out.then(function (res) {
          if (!res || typeof res.clone !== "function") return;
          res.clone().text().then(function (t) { observe(p, res.status, t); }, function () {});
        }, function () {});
      } catch (e) {}
      return out;
    };
  }

  // ---------- 包住 XMLHttpRequest ----------
  var XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype && typeof ORIG.open === "function") {
    var origOpen = ORIG.open;
    var origSend = ORIG.send;
    XHR.prototype.open = function (method, url) {
      try { this.__xrhUrl = typeof url === "string" ? url : String(url || ""); } catch (e) { this.__xrhUrl = ""; }
      return origOpen.apply(this, arguments);
    };
    XHR.prototype.send = function () {
      var self = this;
      var p = plan(self.__xrhUrl, followGen);
      if (p) {
        // loadend 而不是 load：撞限时请求可能是失败的，那一下正是要记的
        self.addEventListener("loadend", function () { observe(p, self.status, xhrText(self)); });
      }
      return origSend.apply(this, arguments);
    };
  }

  // 供测试直接调用，不依赖真实网络
  window.__xrhClassifyFollow = classifyFollow;
})();
