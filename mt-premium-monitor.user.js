// ==UserScript==
// @name         美团闪购配送费溢价监控
// @namespace    mt-shangoue-premium-monitor
// @version      1.2.12
// @description  全量订单流水 + 溢价提取 + 3小时缓存 + 钉钉推送 + 自动刷新（多实例共享存储架构）
// @author       you
// @match        https://shangoue.meituan.com/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @connect      oapi.dingtalk.com
// @downloadURL  https://cdn.jsdelivr.net/gh/deacyn154/mt-premium-monitor@main/mt-premium-monitor.user.js
// @updateURL    https://cdn.jsdelivr.net/gh/deacyn154/mt-premium-monitor@main/mt-premium-monitor.user.js
// @supportURL   https://github.com/deacyn154/mt-premium-monitor/issues
// ==/UserScript==

(function () {
    'use strict';

    var VERSION = '1.2.12';
    var K_CFG = 'mtpm_cfg';
    var K_FLOW = 'mtpm_flow';
    var K_PEND = 'mtpm_pending';
    var K_STATE = 'mtpm_state';     // 门店溢价状态
    var K_SEEN = 'mtpm_seen';       // 已推送去重
    var K_STATS = 'mtpm_stats';     // 今日统计
    var K_VER_NOTIFIED = 'mtpm_ver_notified';  // 已推送过更新日志的版本号
    var DEFAULT_KEYWORDS = ['高峰', '溢价', '动态', '恶劣天气', '春节'];
    var CHANGELOG = {
        '1.2.8': [
            '钉钉通知标题改为「某某店溢价X元」格式',
            '「开始溢价」文案改为「溢价」'
        ],
        '1.2.9': [
            '新增版本更新日志推送：脚本更新后自动推送一条更新说明到钉钉',
            '仅在版本号变化且已配置钉钉 Webhook 时触发，刷新页面不重复发'
        ],
        '1.2.10': [
            '修复「测试钉钉」按钮无效：参数错位导致消息正文为空被钉钉拒收',
            '所有钉钉消息自动兜底带「溢价」关键词，避免被机器人自定义关键词拦截',
            '钉钉发送结果改为可见：成功/失败均弹窗提示，失败显示具体 errcode 原因'
        ],
        '1.2.12': [
            '按「同店相邻订单」规则表（5条）重写告警判定：覆盖开始/持续/提升/降低/<阈值/停止全场景',
            '修复溢价「降低」「停止」从不提醒：门店状态对象未挂回存储，st.active 恒为 false',
            '持续溢价按规则表立即推送（之前误以为可省去，实际是规则要求）',
            'premium=0 也推「观察期」通知，备注为「无溢价」（与「低于阈值」区分）',
            '「溢价降低至¥1内」标题用动态阈值显示实际配置值',
            '停止通知补充备注：最后溢价金额与发生时间',
            '溢价状态改用门店ID作key，店名格式差异或改名不影响状态延续'
        ]
    };
    var FLOW_TTL = 3 * 60 * 60 * 1000;
    var FLOW_MAX = 300;

    // ==================== 通用工具 ====================

    function readJson(key, fallback) {
        try {
            var v = GM_getValue(key, null);
            return v == null ? fallback : JSON.parse(v);
        } catch (e) { return fallback; }
    }
    function writeJson(key, val) {
        try { GM_setValue(key, JSON.stringify(val)); } catch (e) {}
    }
    function r2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
    function nowStr() {
        var d = new Date();
        function p(x) { return x < 10 ? '0' + x : '' + x; }
        return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    }
    function todayStr() {
        var d = new Date();
        return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    }
    function shortPoi(name) {
        var m = String(name || '').match(/[（(]([^（）()]+)[）)]/);
        return m ? m[1] : name;
    }
    function safeParse(s) {
        if (!s) return null;
        if (typeof s === 'object') return s;
        try { return JSON.parse(s); } catch (e) { return null; }
    }
    function escapeHtml(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
        });
    }

    // ==================== 配置 ====================

    var cfgDefaults = {
        webhook: '',
        threshold: 1,
        keywords: DEFAULT_KEYWORDS.join(','),
        refreshSec: 60,
        autoRefresh: true,
        showFlow: true,
        showPending: false,
        collapsed: false
    };
    var cfg = Object.assign({}, cfgDefaults, readJson(K_CFG, {}));

    function saveCfg() { writeJson(K_CFG, cfg); }
    function keywordsArr() {
        var arr = String(cfg.keywords || '').split(/[,，\s]+/).filter(Boolean);
        return arr.length ? arr : DEFAULT_KEYWORDS.slice();
    }

    // ==================== 共享存储操作（读-改-写）====================

    function updateFlow(fn) {
        var list = readJson(K_FLOW, []);
        fn(list);
        var cutoff = Date.now() - FLOW_TTL;
        list = list.filter(function (f) { return f.ts > cutoff; }).slice(0, FLOW_MAX);
        writeJson(K_FLOW, list);
        return list;
    }

    function bumpStats(field) {
        var s = readJson(K_STATS, { day: '', scanned: 0, alerted: 0 });
        var day = todayStr();
        if (s.day !== day) { s.day = day; s.scanned = 0; s.alerted = 0; }
        s[field]++;
        writeJson(K_STATS, s);
    }

    // ==================== 通知 ====================

    // 钉钉机器人「自定义关键词」安全设置要求：消息内容必须包含至少一个关键词，
    // 否则钉钉返回 310000 静默拒收。这里统一兜底，保证每条消息都带「溢价」二字。
    var DING_KEYWORD = '溢价';

    function sendDing(title, markdownText, cb) {
        // 兼容单参数调用（旧写法只传 markdown 文本），避免 text 为 undefined 导致钉钉拒收
        if (markdownText === undefined || markdownText === null) {
            markdownText = title;
            title = '溢价监控通知';
        }
        title = String(title || '');
        markdownText = String(markdownText || '');
        // 关键词兜底：title 或正文任一不含关键词就补上，防止被钉钉安全设置拦掉
        if (title.indexOf(DING_KEYWORD) === -1) title = DING_KEYWORD + ' | ' + title;
        if (markdownText.indexOf(DING_KEYWORD) === -1) markdownText += '\n\n> 溢价监控';

        var url = String(cfg.webhook || '').trim();
        if (!/^https:\/\/oapi\.dingtalk\.com\/robot\/send\?access_token=/.test(url)) {
            console.error('[MT溢价] Webhook 未配置或格式不正确，未发送');
            if (cb) cb(false, 'Webhook 未配置或格式不正确');
            return;
        }
        GM_xmlhttpRequest({
            method: 'POST', url: url,
            headers: { 'Content-Type': 'application/json;charset=utf-8' },
            timeout: 10000,
            data: JSON.stringify({ msgtype: 'markdown', markdown: { title: title, text: markdownText } }),
            onload: function (res) {
                // 钉钉即使拒收也返回 HTTP 200，必须解析 body 里的 errcode 才知道成败
                var code = -1, msg = '';
                try {
                    var r = JSON.parse(res.responseText || '{}');
                    code = r.errcode; msg = r.errmsg || '';
                } catch (e) { msg = '响应解析失败: ' + (res.responseText || '').slice(0, 200); }
                if (code === 0) {
                    console.log('[MT溢价] 钉钉发送成功');
                    if (cb) cb(true, 'ok');
                } else {
                    var tip = msg;
                    if (code === 310000 && /keywords/i.test(msg)) {
                        tip = '被钉钉「自定义关键词」拦截：消息不含机器人设置的关键词';
                    } else if (code === 300001) {
                        tip = 'Webhook token 无效';
                    } else if (code === 130101 || /limit/i.test(msg)) {
                        tip = '触发钉钉频率限制（每分钟最多20条）';
                    }
                    console.error('[MT溢价] 钉钉发送失败 errcode=' + code + ' ' + msg);
                    if (cb) cb(false, 'errcode=' + code + '\n' + tip);
                }
            },
            onerror: function () {
                console.error('[MT溢价] 钉钉请求失败');
                if (cb) cb(false, '网络请求失败（检查是否被拦截 / @connect 权限）');
            },
            ontimeout: function () {
                console.error('[MT溢价] 钉钉请求超时');
                if (cb) cb(false, '请求超时（10秒）');
            }
        });
    }

    // 版本更新日志推送：仅在版本号变化 + 已配置钉钉时触发一次
    function notifyUpdate() {
        var last = '';
        try { last = GM_getValue(K_VER_NOTIFIED, ''); } catch (e) {}
        if (last === VERSION) return;
        var url = String(cfg.webhook || '').trim();
        if (!/^https:\/\/oapi\.dingtalk\.com\/robot\/send\?access_token=/.test(url)) {
            // 钉钉 Webhook 尚未配置：暂不推送，保持 pending，配好后会自动补发
            return;
        }
        var log = CHANGELOG[VERSION] || [];
        var lines = ['### 📦 溢价监控已更新至 v' + VERSION + '\n',
            '- 更新时间: ' + todayStr() + ' ' + nowStr()];
        if (log.length) {
            lines.push('- 本次更新:');
            log.forEach(function (s) { lines.push('  - ' + s); });
        } else {
            lines.push('- 例行更新');
        }
        lines.push('');
        lines.push('> 本通知仅在版本更新后推送一次');
        sendDing('溢价监控更新 v' + VERSION, lines.join('\n'));
        try { GM_setValue(K_VER_NOTIFIED, VERSION); } catch (e) {}
    }

    // ==================== 告警核心（共享状态版）====================

    function evaluateAlert(oid, poiName, seq, premium, entry, poiId) {
        // 每次评估前重读配置，保证设置修改后立即生效（多实例共享）
        cfg = Object.assign({}, cfgDefaults, readJson(K_CFG, {}));
        bumpStats('scanned');
        var shortName = shortPoi(poiName);
        var state = readJson(K_STATE, {});   // key -> {active, lastPremium, lastPremiumTime, lowStreak}
        // 用门店ID做状态key：店名可能存在半角/全角括号差异或改名，用ID才能保证同一门店状态跨周期延续
        var stateKey = String(poiId || poiName);
        var st = state[stateKey];
        if (!st) {
            st = { active: false, lastPremium: null, lastPremiumTime: '', lowStreak: 0 };
            // ★ 必须挂回 state：否则下面所有 st.xxx 修改只作用于局部变量，
            //   永远写不进存储 → active 恒为 false → 溢价「降低」「停止」条件永不成立
            state[stateKey] = st;
        }
        var seen = readJson(K_SEEN, {});     // oid -> ts（防同一订单重复评估）

        if (seen[oid]) {   // 已评估过的订单不再处理（防重复推送）
            writeJson(K_STATE, state);
            return;
        }
        seen[oid] = Date.now();
        var keys = Object.keys(seen);
        if (keys.length > 2400) {
            keys.sort(function (a, b) { return seen[a] - seen[b]; });
            while (keys.length > 2400) delete seen[keys.shift()];
        }
        writeJson(K_SEEN, seen);

        var isOver = premium >= cfg.threshold;
        var dir = '';
        var notify = false;
        var endPremium = null;      // 停止时的最后溢价金额（用于停止通知备注）
        var endPremiumTime = '';    // 停止时的最后溢价时间

        if (isOver) {
            // 规则表第1-4行：本单 ≥ 阈值，4 种情况都立即推
            if (!st.active) {
                dir = '溢价';           // 上一单无溢价 → 开始溢价
            } else if (st.lastPremium != null && premium > st.lastPremium) {
                dir = '溢价提升';       // 上一单溢价，本单金额更高
            } else if (st.lastPremium != null && premium < st.lastPremium) {
                dir = '溢价降低';       // 上一单溢价，本单金额更低（仍≥阈值）
            } else {
                dir = '持续溢价';       // 上一单溢价，本单金额相同
            }
            st.active = true;
            st.lastPremium = premium;
            st.lastPremiumTime = (entry && entry.time) || nowStr();
            st.lowStreak = 0;
            st.observing = false;
            notify = true;              // 4 种情况都立即推
        } else {
            st.lowStreak = (st.lowStreak || 0) + 1;
            if (st.active && st.lowStreak === 1) {
                // 溢价中 → 第一单低于阈值：推送「溢价降低」，进入观察期
                dir = '溢价降低';
                notify = true;
                st.observing = true;
            } else if (st.active && st.lowStreak >= 2) {
                // 连续两单无溢价 → 溢价停止
                endPremium = st.lastPremium;
                endPremiumTime = st.lastPremiumTime || '';
                st.active = false;
                st.lastPremium = null;
                st.lastPremiumTime = '';
                st.lowStreak = 0;
                st.observing = false;
                dir = '溢价停止';
                notify = true;
            } else if (!st.active) {
                st.lastPremium = null;
                st.observing = false;
            }
        }

        // 【调试日志】测试期在 F12 控制台可看到每单的完整判定过程，便于核对规则表
        try {
            console.log(TAG + ' [判定] ' + shortName
                + ' | 溢价=¥' + premium + ' 阈值=¥' + cfg.threshold
                + ' | 方向=' + (dir || '无')
                + ' | 推送=' + (notify ? '是' : '否')
                + ' | active=' + st.active
                + ' last=' + st.lastPremium
                + ' lowStreak=' + st.lowStreak
                + (endPremium != null ? ' 最后溢价=¥' + endPremium : ''));
        } catch (e) {}

        if (notify) {
            bumpStats('alerted');
            if (dir === '溢价停止') {
                var stopTitle = shortName + '溢价停止';
                var stopBody = '### ' + stopTitle + '\n\n'
                    + '- 门店: ' + poiName + '\n'
                    + '- 序号: ' + seq + '\n'
                    + '- 连续两单无溢价';
                if (endPremium != null) {
                    stopBody += '\n- 最后溢价: ¥' + endPremium
                        + (endPremiumTime ? '（' + endPremiumTime + '）' : '');
                }
                sendDing(stopTitle, stopBody);
            } else {
                var amountText = (dir === '溢价降低' && !isOver ? '至¥' + cfg.threshold + '内' : premium + '元');
                var title = shortName + dir + amountText;
                var head = '### ' + title + '\n\n'
                    + '- 门店: ' + poiName + '\n'
                    + '- 序号: ' + seq + '\n';
                if (dir === '溢价降低' && !isOver) {
                    // 上一单溢价，本单 < 阈值：第一单降级提示，备注观察期
                    if (premium === 0) {
                        head += '- 当前溢价: ¥0（无溢价，观察期）';
                    } else {
                        head += '- 当前溢价: ¥' + premium + '（低于阈值 ¥' + cfg.threshold + '，观察期）';
                    }
                } else {
                    head += '- 当前溢价: ¥' + premium;
                }
                sendDing(title, head);
            }
            // 标记流水推送状态
            updateFlow(function (list) {
                for (var i = 0; i < list.length; i++) {
                    if (list[i].oid === oid) { list[i].push = 'pushed'; break; }
                }
            });
        }

        writeJson(K_STATE, state);
    }

    // ==================== 数据解析（iframe 实例跑这里）====================

    function isTargetUrl(u) {
        return typeof u === 'string' && u.indexOf('/gw/api/unified/r/order/') !== -1;
    }

    function handleBody(bodyText) {
        var root = safeParse(bodyText);
        var list = root && root.data && Array.isArray(root.data.orderList) ? root.data.orderList : null;
        if (!list) return;
        list.forEach(parseOneOrder);
    }

    function parseOneOrder(o) {
        var info = safeParse(o.orderInfo) || {};
        var common = safeParse(o.commonInfo) || {};
        var basic = info.unifiedBasicInfo || {};
        var logistics = info.unifiedLogisticsInfo || {};
        var dfv = logistics.deliveryFeeVO || null;

        var oid = basic.wmOrderViewId || common.wmOrderViewIdStr || '';
        if (!oid) return;
        var poiName = basic.wmPoiName || ('门店' + basic.wmPoiId);
        var poiId = basic.wmPoiId || poiName;   // 门店ID：作为溢价状态的稳定key
        var seq = basic.dayseq != null ? '#' + basic.dayseq
            : (common.wm_poi_order_dayseq != null ? '#' + common.wm_poi_order_dayseq : '--');
        var statusDesc = basic.orderStatusDesc || '';
        var orderTime = basic.orderTimeFmt || '';

        // 流水更新（去重保留推送标记）
        var existing = null;
        updateFlow(function (list) {
            for (var i = 0; i < list.length; i++) {
                if (list[i].oid === oid) { existing = list[i]; list.splice(i, 1); break; }
            }
        });
        var entry = {
            oid: oid, poi: poiName, seq: seq, status: statusDesc, time: orderTime,
            premium: 0, items: [], ts: Date.now(), t: nowStr(),
            push: existing ? existing.push : undefined
        };

        if (!dfv || !dfv.feeDetail || !Array.isArray(dfv.feeDetail.shippingFeeList)) {
            if (dfv && Number(dfv.payType) === 0) {
                entry.status = '商家自配';
                entry.push = 'skip';
                updateFlow(function (list) { list.unshift(entry); });
                return;
            }
            entry.status = statusDesc + '(待复查)';
            updateFlow(function (list) { list.unshift(entry); });
            addPending(poiName, seq, oid, statusDesc);
            return;
        }

        removePending(oid);

        entry.items = dfv.feeDetail.shippingFeeList.map(function (f) {
            return { name: String(f.feeName || ''), tip: String(f.feeTip || ''), fee: Number(f.fee) || 0 };
        });

        var kws = keywordsArr();
        var premium = 0;
        entry.items.forEach(function (f) {
            for (var i = 0; i < kws.length; i++) {
                if (f.name.indexOf(kws[i]) !== -1) { premium += f.fee; break; }
            }
        });
        premium = r2(premium);
        entry.premium = premium;

        // 推送标记：已有标记（已推送/无需推送）必须保留，避免刷新后被覆盖回待推送
        if (!entry.push) {
            if (premium > 0 && premium >= cfg.threshold) entry.push = undefined; // 待推送，等 evaluateAlert 判定
            else entry.push = 'skip';
        }

        updateFlow(function (list) { list.unshift(entry); });
        evaluateAlert(oid, poiName, seq, premium, entry, poiId);

        // 评估结束后从存储重读本订单最终推送标记（evaluateAlert 内部会写 pushed/skip）
        var finalPush = null;
        readJson(K_FLOW, []).forEach(function (f) {
            if (f.oid === oid) finalPush = f.push;
        });
        if (finalPush !== entry.push) {
            entry.push = finalPush;
        }
    }

    // ==================== 待复查 ====================

    function addPending(poiName, seq, oid, statusDesc) {
        var list = readJson(K_PEND, []);
        if (list.some(function (p) { return p.oid === oid; })) return;
        list.unshift({ poi: poiName, seq: seq, oid: oid, t: nowStr() });
        writeJson(K_PEND, list.slice(0, 200));
    }
    function removePending(oid) {
        var list = readJson(K_PEND, []);
        var n = list.filter(function (p) { return p.oid !== oid; });
        if (n.length !== list.length) writeJson(K_PEND, n);
    }

    // ==================== Hook 注入 ====================

    var TAG = '[MT溢价]';

    function patchWindow(target, tag) {
        if (!target || !target.XMLHttpRequest) return false;
        if (target.XMLHttpRequest.prototype.__mtPmHooked) return false;
        try { target.XMLHttpRequest.prototype.__mtPmHooked = true; } catch (e) {}

        console.log(TAG + ' 挂载钩子 -> ' + tag);

        var origOpen = target.XMLHttpRequest.prototype.open;
        var origSend = target.XMLHttpRequest.prototype.send;
        target.XMLHttpRequest.prototype.open = function (method, url) {
            this.__mtMonitorUrl = url;
            return origOpen.apply(this, arguments);
        };
        target.XMLHttpRequest.prototype.send = function () {
            var xhr = this;
            xhr.addEventListener('load', function () {
                try {
                    if (!isTargetUrl(xhr.__mtMonitorUrl)) return;
                    console.log(TAG + ' 拦截到订单接口');
                    var text = xhr.responseType === '' || xhr.responseType === 'text' ? xhr.responseText
                        : (xhr.response ? JSON.stringify(xhr.response) : null);
                    if (text && text.indexOf('"orderList"') !== -1) handleBody(text);
                } catch (e) { console.error(TAG + ' 解析失败', e); }
            });
            return origSend.apply(this, arguments);
        };

        try {
            if (target.fetch && !target.fetch.__mtPmWrapped) {
                var origFetch = target.fetch;
                var wrappedFetch = function (input, init) {
                    var url = '';
                    try { url = typeof input === 'string' ? input : (input && input.url) || ''; } catch (e) {}
                    var result = origFetch.apply(this, arguments);
                    if (isTargetUrl(url)) {
                        result.then(function (res) {
                            try {
                                res.clone().text().then(function (t) {
                                    if (t.indexOf('"orderList"') !== -1) handleBody(t);
                                }).catch(function () {});
                            } catch (e) {}
                        }).catch(function () {});
                    }
                    return result;
                };
                wrappedFetch.__mtPmWrapped = true;
                target.fetch = wrappedFetch;
            }
        } catch (e) {}
        return true;
    }

    function collectDocs(rootDoc, out, depth) {
        if (!rootDoc || depth > 8 || out.indexOf(rootDoc) !== -1) return;
        out.push(rootDoc);
        var iframes = rootDoc.getElementsByTagName('iframe');
        for (var i = 0; i < iframes.length; i++) {
            try {
                var fw = iframes[i].contentWindow;
                if (fw && fw.document) collectDocs(fw.document, out, depth + 1);
            } catch (e) {}
        }
        try {
            var walker = rootDoc.createTreeWalker(rootDoc, NodeFilter.SHOW_ELEMENT, null, false);
            while (walker.nextNode()) {
                var el = walker.currentNode;
                if (el.shadowRoot) collectDocs(el.shadowRoot, out, depth + 1);
            }
        } catch (e) {}
    }

    function scanFrames() {
        var docs = [];
        collectDocs(document, docs, 0);
        docs.forEach(function (d, i) {
            try {
                var w = d.defaultView;
                if (w) patchWindow(w, 'doc#' + i);
            } catch (e) {}
        });
    }

    // ==================== 自动刷新 ====================

    function findOrderTabBtn(doc, label) {
        var nodes = doc.querySelectorAll('div,span,a,li,button,[class*=tab]');
        for (var i = 0; i < nodes.length; i++) {
            var el = nodes[i];
            var t = (el.textContent || '').trim();
            if (!t || t.length > 12) continue;
            if (t === label) return el;
        }
        return null;
    }

    function getMainFrameDoc() {
        var docs = [];
        collectDocs(document, docs, 0);
        for (var i = 0; i < docs.length; i++) {
            if (findOrderTabBtn(docs[i], '今日待办') || findOrderTabBtn(docs[i], '全部订单')) return docs[i];
        }
        return null;
    }

    function autoRefreshTick() {
        var doc = getMainFrameDoc();
        if (!doc) return;
        var todo = findOrderTabBtn(doc, '今日待办');
        var all = findOrderTabBtn(doc, '全部订单');
        if (!todo || !all) return;
        console.log(TAG + ' 自动刷新：今日待办 → 全部订单');
        todo.click();
        setTimeout(function () { all.click(); }, 600);
    }

    // ==================== UI（顶层实例）====================

    var ui = null;
    var css = [
        '#mtpm-panel{position:fixed;top:64px;right:16px;z-index:2147483600;width:380px;background:#fff;border-radius:10px;',
        'box-shadow:0 6px 28px rgba(0,0,0,.22);font-family:system-ui,"Microsoft YaHei",sans-serif;font-size:12px;color:#333;overflow:hidden}',
        '#mtpm-panel.mtpm-collapsed #mtpm-body{display:none}',
        '#mtpm-head{display:flex;align-items:center;gap:8px;padding:8px 12px;background:#ff6d00;color:#fff;cursor:move;user-select:none;font-size:13px;font-weight:bold}',
        '#mtpm-head .dot{width:8px;height:8px;border-radius:50%;background:#43cf7c}',
        '#mtpm-head .sp{flex:1}',
        '#mtpm-head .btn{cursor:pointer;padding:1px 7px;border-radius:5px;background:rgba(255,255,255,.18);font-weight:normal;font-size:12px}',
        '#mtpm-settings{display:none;padding:10px 12px;background:#fafafa;border-bottom:1px solid #eee}',
        '#mtpm-settings.show{display:block}',
        '#mtpm-settings label{display:block;margin:6px 0 3px;color:#666}',
        '#mtpm-settings input{width:100%;box-sizing:border-box;padding:4px 7px;border:1px solid #ddd;border-radius:5px;font-size:12px}',
        '#mtpm-settings .row{display:flex;gap:8px;margin-top:9px}',
        '#mtpm-settings .op{flex:1;text-align:center;padding:5px 0;border-radius:5px;cursor:pointer;border:1px solid #ddd;background:#fff}',
        '#mtpm-settings .op.primary{background:#ff6d00;color:#fff;border-color:#ff6d00}',
        '#mtpm-premium{max-height:150px;overflow:auto;border-bottom:1px solid #f0f0f0}',
        '#mtpm-flow{max-height:160px;overflow:auto}',
        '.mtpm-title{padding:4px 12px;background:#f7f8fa;color:#888;font-size:11px}',
        '#mtpm-table{width:100%;border-collapse:collapse}',
        '#mtpm-table td{padding:4px 8px;border-bottom:1px solid #f4f4f4;vertical-align:top}',
        '.mtpm-badge{display:inline-block;padding:0 5px;border-radius:4px;font-size:10px;font-weight:bold}',
        '.mtpm-push{background:#e6f4ff;color:#1677ff}',
        '.mtpm-skip{background:#f2f2f2;color:#999}',
        '.mtpm-wait{background:#ffecec;color:#e63c31}',
        '.mtpm-muted{color:#999}',
        '#mtpm-pending{display:none;border-top:1px dashed #eee}',
        '#mtpm-pending.show{display:block}',
        '#mtpm-pending-title{padding:4px 12px;color:#b58900;font-size:11px;background:#fffbe6}',
        '#mtpm-pending-body{max-height:100px;overflow:auto;padding:0 12px 6px}',
        '#mtpm-foot{padding:4px 12px 6px;color:#bbb;font-size:11px;display:flex;gap:10px;flex-wrap:wrap;align-items:center}',
        '#mtpm-foot a{color:#999;cursor:pointer;text-decoration:underline}'
    ].join('');

    function isTop() {
        try { return window.top === window; } catch (e) { return false; }
    }

    function buildUi() {
        if (document.getElementById('mtpm-panel')) return;
        var style = document.createElement('style');
        style.textContent = css;
        document.head.appendChild(style);

        var panel = document.createElement('div');
        panel.id = 'mtpm-panel';
        panel.innerHTML =
            '<div id="mtpm-head"><span class="dot"></span><span>溢价监控 v' + VERSION + '</span><span class="sp"></span>' +
            '<span class="btn" id="mtpm-toggle-set">设置</span><span class="btn" id="mtpm-collapse">收起</span></div>' +
            '<div id="mtpm-body">' +
            '<div id="mtpm-settings">' +
            '<label>钉钉 Webhook</label>' +
            '<input type="text" id="mtpm-webhook" placeholder="https://oapi.dingtalk.com/robot/send?access_token=xxx" autocomplete="off">' +
            '<label>告警阈值（元，≥该值推送）</label>' +
            '<input type="number" id="mtpm-threshold" min="0" step="0.1">' +
            '<label>溢价关键词</label>' +
            '<input type="text" id="mtpm-keywords">' +
            '<label>自动刷新间隔（秒，最低30，重载生效）</label>' +
            '<input type="number" id="mtpm-refresh" min="30" step="10">' +
            '<div class="row"><div class="op primary" id="mtpm-save">保存</div>' +
            '<div class="op" id="mtpm-test">测试钉钉</div>' +
            '<div class="op" id="mtpm-clear">清空缓存</div></div>' +
            '</div>' +
            '<div class="mtpm-title">⚠ 溢价订单 <span id="mtpm-premium-count" class="mtpm-muted"></span></div>' +
            '<div id="mtpm-premium"><table id="mtpm-premium-table"><tbody></tbody></table></div>' +
            '<div class="mtpm-title">📋 订单流水 <span id="mtpm-flow-count" class="mtpm-muted"></span></div>' +
            '<div id="mtpm-flow"><table id="mtpm-flow-table"><tbody></tbody></table></div>' +
            '<div id="mtpm-pending"><div id="mtpm-pending-title"></div><div id="mtpm-pending-body"><table width="100%"></table></div></div>' +
            '<div id="mtpm-foot"></div>' +
            '</div>';
        document.body.appendChild(panel);

        ui = {
            panel: panel,
            premiumTbody: panel.querySelector('#mtpm-premium-table tbody'),
            premiumCount: panel.querySelector('#mtpm-premium-count'),
            flowTbody: panel.querySelector('#mtpm-flow-table tbody'),
            flowCount: panel.querySelector('#mtpm-flow-count'),
            flowBox: panel.querySelector('#mtpm-flow'),
            premiumBox: panel.querySelector('#mtpm-premium'),
            flowSection: panel.querySelector('#mtpm-flow'),
            pendingBox: panel.querySelector('#mtpm-pending'),
            pendingTitle: panel.querySelector('#mtpm-pending-title'),
            pendingTable: panel.querySelector('#mtpm-pending table'),
            foot: panel.querySelector('#mtpm-foot'),
            setBox: panel.querySelector('#mtpm-settings')
        };

        panel.querySelector('#mtpm-collapse').addEventListener('click', function () {
            cfg.collapsed = !cfg.collapsed;
            panel.classList.toggle('mtpm-collapsed', cfg.collapsed);
            this.textContent = cfg.collapsed ? '展开' : '收起';
            saveCfg();
        });
        // 设置面板打开时同步最新值
        panel.querySelector('#mtpm-toggle-set').addEventListener('click', function () {
            var box = ui.setBox;
            if (!box.classList.contains('show')) {
                box.querySelector('#mtpm-webhook').value = cfg.webhook || '';
                box.querySelector('#mtpm-threshold').value = cfg.threshold;
                box.querySelector('#mtpm-keywords').value = cfg.keywords || DEFAULT_KEYWORDS.join(',');
                box.querySelector('#mtpm-refresh').value = cfg.refreshSec;
            }
            box.classList.toggle('show');
        });
        panel.querySelector('#mtpm-save').addEventListener('click', function () {
            cfg.webhook = panel.querySelector('#mtpm-webhook').value.trim();
            cfg.threshold = Math.max(0, Number(panel.querySelector('#mtpm-threshold').value) || 1);
            cfg.keywords = panel.querySelector('#mtpm-keywords').value.trim() || DEFAULT_KEYWORDS.join(',');
            cfg.refreshSec = Math.max(30, Number(panel.querySelector('#mtpm-refresh').value) || 60);
            saveCfg();
            alert('已保存（刷新间隔重载后生效）');
        });
        panel.querySelector('#mtpm-test').addEventListener('click', function () {
            var btn = this;
            cfg.webhook = panel.querySelector('#mtpm-webhook').value.trim();
            saveCfg();
            if (!/^https:\/\/oapi\.dingtalk\.com\/robot\/send\?access_token=/.test(cfg.webhook)) {
                alert('Webhook 格式不正确\n应形如: https://oapi.dingtalk.com/robot/send?access_token=xxx');
                return;
            }
            var old = btn.textContent;
            btn.textContent = '发送中...';
            // 标题与正文均含「溢价」关键词，避免被钉钉自定义关键词安全设置拦截
            sendDing('溢价监控测试 v' + VERSION,
                '### 溢价监控测试消息\n\n- 来源: 美团溢价监控 v' + VERSION + '\n- 时间: ' + todayStr() + ' ' + nowStr() + '\n\n> 收到本条说明钉钉推送链路正常',
                function (ok, msg) {
                    btn.textContent = old;
                    if (ok) alert('✅ 钉钉发送成功，请查看群消息');
                    else alert('❌ 钉钉发送失败\n\n' + msg);
                });
        });
        panel.querySelector('#mtpm-clear').addEventListener('click', function () {
            if (!confirm('清空全部缓存？')) return;
            writeJson(K_FLOW, []);
            writeJson(K_PEND, []);
            writeJson(K_STATE, {});
            writeJson(K_SEEN, {});
            updateUi();
        });

        if (cfg.collapsed) panel.classList.add('mtpm-collapsed');
        // 回填已保存的配置（修复刷新后输入框为空）
        panel.querySelector('#mtpm-webhook').value = cfg.webhook || '';
        panel.querySelector('#mtpm-threshold').value = cfg.threshold;
        panel.querySelector('#mtpm-keywords').value = cfg.keywords || DEFAULT_KEYWORDS.join(',');
        panel.querySelector('#mtpm-refresh').value = cfg.refreshSec;
        // 初始显隐
        ui.flowSection.style.display = cfg.showFlow ? '' : 'none';
        ui.premiumBox.style.display = '';

        makeDraggable(panel, panel.querySelector('#mtpm-head'));
    }

    function makeDraggable(el, handle) {
        var sx, sy, ox, oy, moving = false;
        handle.addEventListener('mousedown', function (e) {
            if (e.target.classList.contains('btn')) return;
            moving = true;
            sx = e.clientX; sy = e.clientY;
            var rect = el.getBoundingClientRect();
            ox = rect.left; oy = rect.top;
            e.preventDefault();
        });
        document.addEventListener('mousemove', function (e) {
            if (!moving) return;
            el.style.left = (ox + e.clientX - sx) + 'px';
            el.style.top = (oy + e.clientY - sy) + 'px';
            el.style.right = 'auto';
        });
        document.addEventListener('mouseup', function () { moving = false; });
    }

    function renderFoot(stats) {
        ui.foot.innerHTML =
            '<a id="mtpm-f-flow">流水(' + (cfg.showFlow ? '隐藏' : '显示') + ')</a>' +
            '<a id="mtpm-f-pending">待复查(' + (cfg.showPending ? '隐藏' : '显示') + ')</a>' +
            '<span>扫描 ' + (stats.scanned || 0) + ' · 告警 ' + (stats.alerted || 0) + '</span>' +
            '<span>v' + VERSION + '</span>';
        ui.foot.querySelector('#mtpm-f-flow').addEventListener('click', function () {
            cfg.showFlow = !cfg.showFlow;
            ui.flowSection.style.display = cfg.showFlow ? '' : 'none';
            saveCfg();
            updateUi();
        });
        ui.foot.querySelector('#mtpm-f-pending').addEventListener('click', function () {
            cfg.showPending = !cfg.showPending;
            saveCfg();
            updateUi();
        });
    }

    function updateUi() {
        if (!ui) return;
        var flow = readJson(K_FLOW, []);
        var pending = readJson(K_PEND, []);
        var stats = readJson(K_STATS, {});
        if (stats.day !== todayStr()) { stats = { day: todayStr(), scanned: 0, alerted: 0 }; }

        // 溢价提取框
        var premiumRows = flow.filter(function (f) { return f.premium > 0; });
        ui.premiumCount.textContent = '（' + premiumRows.length + ' 单）';
        var ph = '';
        premiumRows.forEach(function (rec) {
            var badge = rec.push === 'pushed' ? '<span class="mtpm-badge mtpm-push">已推送</span>'
                : rec.push === 'skip' ? '<span class="mtpm-badge mtpm-skip">无需推送</span>'
                : '<span class="mtpm-badge mtpm-wait">待推送</span>';
            ph += '<tr title="' + escapeHtml(rec.items.map(function (f) { return f.name + ' ' + f.fee; }).join(' | ')) + '">' +
                '<td style="width:46px"><b style="color:' + (rec.premium >= cfg.threshold ? '#e63c31' : '#999') + '">' + escapeHtml(rec.seq) + '</b></td>' +
                '<td><span style="max-width:110px;display:inline-block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:middle">' + escapeHtml(shortPoi(rec.poi)) + '</span></td>' +
                '<td style="width:56px"><b style="color:' + (rec.premium >= cfg.threshold ? '#e63c31' : '#999') + '">¥' + rec.premium.toFixed(2) + '</b></td>' +
                '<td style="width:62px">' + badge + '</td></tr>';
        });
        ui.premiumTbody.innerHTML = ph || '<tr><td class="mtpm-muted" colspan="4" align="center">暂无溢价订单</td></tr>';

        // 订单流水
        ui.flowCount.textContent = '（' + flow.length + ' 条）';
        var fh = '';
        flow.forEach(function (rec) {
            fh += '<tr>' +
                '<td style="width:52px" class="mtpm-muted">' + escapeHtml(rec.t) + '</td>' +
                '<td style="width:44px"><b>' + escapeHtml(rec.seq) + '</b></td>' +
                '<td><span style="max-width:110px;display:inline-block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:middle">' + escapeHtml(shortPoi(rec.poi)) + '</span> <span class="mtpm-muted">' + escapeHtml(rec.status) + '</span></td>' +
                '<td style="width:52px">' + (rec.premium > 0 ? '<b style="color:#e63c31">¥' + rec.premium.toFixed(2) + '</b>' : '<span class="mtpm-muted">—</span>') + '</td></tr>';
        });
        ui.flowTbody.innerHTML = fh || '<tr><td class="mtpm-muted" colspan="4" align="center">暂无数据，等待订单接口返回</td></tr>';
        ui.flowBox.scrollTop = 0;

        // 待复查
        if (cfg.showPending && pending.length) {
            ui.pendingBox.classList.add('show');
            ui.pendingTitle.textContent = '待复查 ' + pending.length + ' 单（未分配骑手，刷新后自动补抓）';
            var pth = '';
            pending.slice(0, 50).forEach(function (p) {
                pth += '<tr><td style="width:50px">' + escapeHtml(p.seq) + '</td>' +
                    '<td><span style="max-width:110px;display:inline-block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escapeHtml(p.poi) + '</span></td>' +
                    '<td class="mtpm-muted" style="width:56px">' + escapeHtml(p.t) + '</td></tr>';
            });
            ui.pendingTable.innerHTML = pth;
        } else {
            ui.pendingBox.classList.remove('show');
        }

        renderFoot(stats);
    }

    // ==================== 启动 ====================

    function start() {
        console.log(TAG + ' 已启动 v' + VERSION + (isTop() ? ' [顶层]' : ' [iframe]'));
        if (isTop()) notifyUpdate();
        scanFrames();
        setInterval(scanFrames, 1500);

        // 数据实例：负责自动刷新Tab（refreshSec 变化下次 interval 自然生效）
        if (isTop()) {
            setInterval(function () {
                // 每轮都重读配置，保证顶层保存后立即生效
                cfg = Object.assign({}, cfgDefaults, readJson(K_CFG, {}));
                if (!cfg.autoRefresh) return;
                autoRefreshTick();
            }, Math.max(30, Number(cfg.refreshSec) || 60) * 1000);
        }

        // UI：仅顶层渲染
        if (isTop()) {
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', function () {
                    buildUi();
                    updateUi();
                    setInterval(updateUi, 2000); // 每2s从共享存储重读渲染
                });
            } else {
                buildUi();
                updateUi();
                setInterval(updateUi, 2000);
            }
        }
    }

    start();

    if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('显示/隐藏 监控面板', function () {
            var p = document.getElementById('mtpm-panel');
            if (p) { p.style.display = p.style.display === 'none' ? '' : 'none'; }
        });
    }
})();
