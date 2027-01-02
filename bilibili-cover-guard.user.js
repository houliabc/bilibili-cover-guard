// ==UserScript==
// @name         B站净化助手（封面遮罩 + 人像屏蔽）
// @namespace    https://github.com/houliabc/bilibili-cover-guard
// @version      4.2.1
// @description  减少无意识刷B站：全局强模糊/去色封面（双击解锁/永久遮罩/关闭），叠加人脸+肤色检测、UP主黑名单、标题关键词正则与学习类白名单；命中即折叠并锁死点击。纯本地运行，无账号、无上报。
// @author       houliabc
// @license      MIT
// @match        https://www.bilibili.com/*
// @match        https://search.bilibili.com/*
// @icon         https://www.bilibili.com/favicon.ico
// @supportURL   https://github.com/houliabc/bilibili-cover-guard/issues
// @homepageURL  https://github.com/houliabc/bilibili-cover-guard
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      hdslb.com
// @connect      cdn.jsdelivr.net
// @connect      fastly.jsdelivr.net
// @connect      gcore.jsdelivr.net
// @connect      unpkg.com
// @connect      *
// ==/UserScript==

/*
 * v4.2.1：
 *   - 「净化助手」悬浮按钮支持按住直接拖动（鼠标 / 触屏），松手后记住位置，
 *     窗口缩放/全屏退出后自动保持贴边且不跑出视口；控制面板跟随按钮位置展开。
 *
 * v4.2.0：
 *   - 全局遮罩「悬停解锁」改为「双击解锁」：悬停不再显示封面，单击拦截并提示，双击才临时显形，移开鼠标恢复模糊；
 *     旧配置里的 hover 模式自动迁移为双击模式。
 *   - 画面检测设为「关闭」时不再下载封面做空判定，也不再加载人脸模型，只保留全局遮罩和 UP/关键词过滤。
 *
 * v4.1.2：
 *   - 视频进入全屏（原生全屏 / B站网页全屏）时自动隐藏悬浮按钮、控制面板和关键词弹窗，
 *     退出全屏后恢复，避免看视频时被脚本界面挡住。
 *
 * v4.1.1：
 *   - 更名为「B站净化助手（封面遮罩 + 人像屏蔽）」，同步更新悬浮按钮与面板标题文案。
 *
 * v4.1.0 修复（基于 v4.0.0 合并版）：
 *   - 人脸检测前显式初始化 TensorFlow.js 后端：优先 webgl，失败自动回退 cpu；
 *     解决 WebGL 不可用时模型加载失败、只跑肤色检测导致漏掉人像封面的问题。
 *   - 通过 unsafeWindow / window 双通道取 faceapi，兼容 Tampermonkey 沙箱与页面上下文。
 *   - 面板显示人脸模型状态（可用/加载失败 + 后端），便于确认是否真的启用了人脸检测。
 *   - 人脸输入尺寸默认 224 → 320，并自动迁移旧配置；实测截图里的多人拼图/小脸封面在 224 下漏检、320 下可命中。
 *
 * v4.0.0 合并自：
 *   - 1_封面遮罩-零依赖.user.js v1.0.0
 *   - 3_封面人像屏蔽器-有脸就折.user.js v3.1.0
 *
 * 保留原 localStorage 键（biliCoverBlurCfg_v1 / biliCoverFaceCfg_v3 / biliFaceKeywords_v3），
 * 已有设置、UP 黑名单和自定义关键词会自动继承。
 * 安装后请关闭/删除旧的脚本 1 和脚本 3，避免重复运行。
 */

(function () {
  'use strict';
  try { if (window.top !== window.self) return; } catch (e) { return; }

  // ==================== 配置：全局遮罩 ====================
  const BLUR_KEY = 'biliCoverBlurCfg_v1';
  const BLUR_DEF = {
    mode: 'dblclick',   // 'dblclick' 双击解锁 | 'lock' 永久遮罩 | 'off' 关闭
    blur: 18,           // 模糊半径 px，想更狠调 24~30
    gray: 1,            // 去色强度 0~1
    dim: 0.8,           // 压暗 0~1
    killPreview: true   // 干掉悬停自动播放预览
  };

  const blurCfg = Object.assign({}, BLUR_DEF);
  try { Object.assign(blurCfg, JSON.parse(localStorage.getItem(BLUR_KEY) || '{}')); } catch (e) {}
  const saveBlur = () => { try { localStorage.setItem(BLUR_KEY, JSON.stringify(blurCfg)); } catch (e) {} };
  // 旧版默认是悬停解锁；升级后统一改为双击解锁，避免旧配置把悬停行为带回来
  if (blurCfg.mode === 'hover' || !['dblclick', 'lock', 'off'].includes(blurCfg.mode)) {
    blurCfg.mode = 'dblclick';
    saveBlur();
  }

  // 用链接地址定位封面，而不是依赖 class 名——B站改版时 class 会变，href 不会
  const IMG_LINK_SEL = [
    'a[href*="/video/BV"]',
    'a[href*="/bangumi/"]',
    'a[href*="/cheese/"]'
  ];
  const IMG_SEL = IMG_LINK_SEL.map((s) => s + ' img');
  const UNLOCK_SEL = IMG_LINK_SEL.map((s) => s + '[data-bili-dbl-unlocked="1"] img');

  const style = document.createElement('style');
  style.id = 'bili-cover-guard-style';
  (document.head || document.documentElement).appendChild(style);

  function renderBlurCss() {
    let css = '';

    if (blurCfg.mode !== 'off') {
      css += IMG_SEL.join(',') + `{filter:blur(${blurCfg.blur}px) grayscale(${blurCfg.gray}) brightness(${blurCfg.dim}) !important;` +
             `transition:filter .18s ease !important;}\n`;
      if (blurCfg.mode === 'dblclick') {
        css += UNLOCK_SEL.join(',') + '{filter:none !important;}\n';
      }
    }

    if (blurCfg.killPreview) {
      css += '.bili-video-card__image--wrap video,.bili-video-card__image--preview,' +
             '.feed-card video,.bili-video-card__image--wrap .bili-video-card__image--preview' +
             '{display:none !important;}\n';
    }

    style.textContent = css;
  }
  renderBlurCss();

  // ==================== 配置：人像屏蔽 ====================
  const FACE_KEY = 'biliCoverFaceCfg_v3';
  const FACE_DEF = {
    mode: 'both',              // 'both' | 'face' | 'skin' | 'off'（仅画面检测；UP/关键词始终生效）
    faceScore: 0.30,
    faceInput: 320,            // 320 对多人拼图/小脸封面召回明显好于旧默认 224
    skinTh: 0.40,
    blurPx: 26,
    lockClick: true,           // 屏蔽后禁止打开（核心开关）
    whitelistOn: true,
    blacklistUP: [
      'ins学习资料',
      '海外译制局',
      'YouTube_海外译制局',
      '莎布Shub',
      '合集侠1412',
      '六本木の山ツー',
      '一里ouo',
      'ASMR千秀妍',
      '卡秃噜皮君',
      '伊凡的生活',
      '炮灰自救系统',
      '中华有诺',
      '天下美景分享',
      'Jack勇向前',
      '叶烁要加油_Jack切片',
      '我的世界皓',
      '摔哥秀',
      '摔角秀'
    ],
    debug: false,
    maxConcurrent: 2
  };

  const faceCfg = Object.assign({}, FACE_DEF);
  try {
    const saved = JSON.parse(localStorage.getItem(FACE_KEY) || '{}');
    Object.assign(faceCfg, saved);
    if (!Array.isArray(faceCfg.blacklistUP)) faceCfg.blacklistUP = FACE_DEF.blacklistUP.slice();
    if (faceCfg.faceInput === 224) faceCfg.faceInput = 320; // 旧默认值自动升级，提升小脸/多人封面召回
  } catch (e) {}
  const saveFace = () => { try { localStorage.setItem(FACE_KEY, JSON.stringify(faceCfg)); } catch (e) {} };

  // ===== 学习/工具类白名单 =====
  const WHITELIST = [
    /考研|研[0-9零一二三]|初试|复试|上岸|调剂|保研|推免|绩点|导师|论文|毕设|毕业设计|答辩/,
    /肖[一二三四五六七八1-8]|腿姐|徐涛|空卡|大牙|小崔说数|没咋了|宋浩|张宇|武忠祥|李林|汤家凤|唐迟|刘晓艳|王江涛|石雷鹏|田静|苏一|涛言涛语/,
    /408|数据结构|操作系统|组成原理|计网|计算机网络|编译原理|数据库|微机原理/,
    /高数|线代|概率论|微积分|积分|微分|极限|矩阵|特征值|二次型|级数|多元函数/,
    /英语|阅读|作文|翻译|完形|语法|长难句|真题|四六级|雅思|托福/,
    /马原|毛中特|史纲|思修|时政|新思想|政经|经济学|背诵|带背|知识点/,
    /精讲|讲解|课程|网课|笔记|复习|速成|冲刺|模考|押题|选填|分析题|选择题|大题|公式|考点|刷题|错题|讲义|课件/,
    /iPad|iPhone|备忘录|笔记软件|Notability|GoodNotes|MarginNote|Anki|Obsidian|平板|手写|电子笔记/,
    /编程|代码|算法|LeetCode|Java|Python|C\+\+|前端|后端|Linux|Git|Docker|AI|大模型|Prompt/
  ];

  function cardOf(anchor) {
    return anchor.closest('.bili-video-card, .feed-card, .video-card') || anchor;
  }

  function hitWhitelist(anchor) {
    if (!faceCfg.whitelistOn) return false;
    const txt = ((cardOf(anchor).innerText || '') + ' ' + (anchor.getAttribute('title') || '')).slice(0, 300);
    if (!txt.trim()) return false;
    return WHITELIST.some((re) => re.test(txt));
  }

  function hitUPBlacklist(anchor) {
    if (!faceCfg.blacklistUP || !faceCfg.blacklistUP.length) return '';
    const txt = cardOf(anchor).innerText || '';
    for (const n of faceCfg.blacklistUP) {
      if (n && txt.includes(n)) return n;
    }
    return '';
  }

  // ===== 标题关键词黑名单 =====
  // 依据真实历史记录里的搬运号模板整理；每行一条，支持正则；不区分大小写。
  const DEFAULT_KEYWORDS = [
    // ===== A 档：搬运号 / 合集号模板（零误杀）=====
    'ins海外', '海外离大谱', '海外大谱', '离大谱', '不打码', '刷ins',
    '海外译制', '译制局', 'youtube', '油管',
    '每日挼图', '每日吊图', '吊图', '挼图', '奖励挑战', '凌驾挑战',
    '几倍速', '每日挑战', '每天挑战', '歪果仁',
    // ===== A2 档：从 1207 条真实历史实测出的系列词 =====
    '不奖励自己挑战', '奖励自己挑战', '戒冲', '小玩具', '圣杯战争',
    '杯子测评', '郊狼', '梦遗', '正片合集', '防伪豆', '视频合集',
    '下三路', '舔耳', '内搭', '少妇', '女陪', '嫂子',
    'すぱすぱ', 'セクシー', '美谷朱音', '轩子',
    // ===== J 档：短剧 / 竖屏剧 =====
    '短剧', '微短剧', '超短剧', '竖屏剧', '小短剧', '短剧解说',
    '短剧推荐', '短剧分享', '短剧资源', '短剧演员', '一口气看完',
    '\\d+集全', '全\\d+集', '大结局', '抖音短剧', '快手短剧',
    '赘婿', '上门女婿', '战神归来', '兵王', '龙王', '神医', '神豪',
    '霸总', '豪门总裁', '重生之', '穿越之', '开局就是', '扮猪吃虎',
    '打脸', '退婚', '废物女婿', '隐世高手', '签到',
    '甜宠', '虐恋', '先婚后爱', '契约婚姻', '闪婚', '隐婚',
    '追妻火葬场', '真假千金', '替嫁', '娇妻', '白月光', '马甲',
    '离婚后', '复婚', '恶婆婆', '婆媳大战', '家族联姻',
    '嫡女', '庶女', '世子', '王爷', '王妃', '贵妃', '宫斗',
    '长公主', '侯府', '穿越成',
    '擦边短剧', '绿茶',
    // ===== B 档：擦边话术（低误杀）=====
    '防止抑郁', '看压抑', '压抑了', '不是普通观众', '闺蜜都得散',
    '这歌唱的很直白', '这个赛道还是只有你', '这赛道', '只有你一个人',
    '懂的都懂', '老司机', '进来就别走', '慎入', '高能预警',
    '建议反复观看', '看到最后有惊喜', '我不信你能坚持', '坚持到第几秒',
    '全程高能', '无解说', '纯享', '这谁顶得住', '谁顶得住', '太顶了',
    '顶不住', '丝滑', '炸裂', '封神', '流鼻血', '绷不住了', '受不了',
    // ===== C 档：美女 / 颜值（各种美女全杀）=====
    '美女', '大美女', '小姐姐', '小妹妹', '妹子', '萌妹', '甜妹', '辣妹',
    '御姐', '女神', '女大学生', '高校女神', '校园女神', '校花', '班花',
    '空姐', '女主播', '女网红', '网红脸', '颜值', '高颜值', '神仙颜值',
    '颜值天花板', '清纯', '初恋脸', '初恋感', '氛围感', '元气少女', '少女感',
    'jk', 'jk制服', '黑丝', '白丝', '肉丝', '丝袜', 'cosplay', '漫展',
    '女朋友视角', '男朋友视角', '老婆视角', '第一视角',
    // ===== D 档：身体 / 穿着（低误杀）=====
    '身材', '好身材', '身材管理', '这身材', '大长腿', '这腿', '腿精', '美腿',
    '细腰', '蚂蚁腰', '小蛮腰', 'A4腰', '马甲线', '蜜桃臀', '翘臀',
    '锁骨', '直角肩', '天鹅颈', '穿搭', 'ootd', '每日穿搭', '显身材',
    '显腿长', '紧身', '包臀', '短裙', '超短裙', '热裤', '吊带', '小吊带',
    '抹胸', '露肩', '露背', '一字肩', '低胸', '深V', '泳装', '比基尼',
    '睡衣', '浴巾', '湿身', '若隐若现', '微胖', '纯欲', '又纯又欲',
    '性感', '妩媚', '撩人', '勾人', '擦边',
    // ===== E 档：场景诱导（中等误杀）=====
    '健身房日常', '健身日常', '瑜伽裤', '宅舞', '舞蹈区', '钢管舞', '拉丁舞',
    '肚皮舞', '啦啦操', '课桌操', '泳池', '游泳池', '泡温泉', '澡堂',
    '洗浴中心', '车模', 'showgirl', '走秀', '时装秀', '内衣秀', '维密',
    '写真', '个人写真', '旅拍', '街拍', '街头采访', '随机采访',
    '街头搭讪', '搭讪', '相亲', '恋爱脑', '前任', '整容', '医美',
    // ===== H 档：英文关键词（海外搬运号用）=====
    'hot girl', 'hotgirl', 'sexy', 'bikini', 'lingerie',
    'try on haul', 'haul', 'grwm', 'tiktok', 'instagram', 'onlyfans',
    'gym girl', 'fit girl', 'dance cover', 'fancam', '直拍'
  ];

  const KW_STORE = 'biliFaceKeywords_v3';
  let keywords = DEFAULT_KEYWORDS.slice();
  try {
    const raw = localStorage.getItem(KW_STORE);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) keywords = arr.filter((s) => typeof s === 'string');
    }
  } catch (e) {}

  function hitTitleKeyword(anchor) {
    if (!keywords.length) return '';
    const card = cardOf(anchor);
    const txt = ((card.innerText || '') + ' ' + (anchor.getAttribute('title') || '')).toLowerCase();
    if (!txt.trim()) return '';
    for (const raw of keywords) {
      const kw = String(raw || '').trim();
      if (!kw) continue;
      try {
        if (new RegExp(kw, 'i').test(txt)) return kw;
      } catch (e) {
        if (txt.indexOf(kw.toLowerCase()) !== -1) return kw;
      }
    }
    return '';
  }

  // ===== 基础工具 =====
  function gmBlob(url) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') return reject(new Error('no GM_xmlhttpRequest'));
      GM_xmlhttpRequest({
        method: 'GET', url, responseType: 'blob', timeout: 15000,
        onload: (r) => (r.status >= 200 && r.status < 400 && r.response) ? resolve(r.response) : reject(new Error('http ' + r.status)),
        onerror: () => reject(new Error('net error')),
        ontimeout: () => reject(new Error('timeout'))
      });
    });
  }

  function loadScript(src, timeoutMs = 12000) {
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        s.onload = s.onerror = null;
        if (ok) res(); else { try { s.remove(); } catch (e) {} rej(new Error('load fail: ' + src)); }
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      s.onload = () => finish(true);
      s.onerror = () => finish(false);
      s.src = src;
      s.crossOrigin = 'anonymous';
      (document.head || document.documentElement).appendChild(s);
    });
  }

  function blobToImage(blob) {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.src = url;
    return img.decode()
      .catch(() => new Promise((r) => { img.onload = r; img.onerror = r; }))
      .then(() => ({ img, url }));
  }

  // ===== 引擎A：人脸 =====
  const FACE_CDNS = [
    'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.15',
    'https://fastly.jsdelivr.net/npm/@vladmandic/face-api@1.7.15',
    'https://gcore.jsdelivr.net/npm/@vladmandic/face-api@1.7.15',
    'https://unpkg.com/@vladmandic/face-api@1.7.15'
  ];
  let faceapi = null, faceLoading = null;
  let faceApiBase = '';
  let faceStatus = 'idle';       // idle | loading | ready | failed
  let faceBackend = '';
  let faceError = '';
  let faceRuntimeError = '';
  let faceFailedAt = 0;

  function getFaceApi() {
    try { if (typeof unsafeWindow !== 'undefined' && unsafeWindow.faceapi) return unsafeWindow.faceapi; } catch (e) {}
    try { if (window.faceapi) return window.faceapi; } catch (e) {}
    return null;
  }

  async function ensureFace() {
    if (faceapi) return faceapi;
    if (faceLoading) return faceLoading;
    if (faceFailedAt && Date.now() - faceFailedAt < 30000) {
      throw new Error('人脸模型加载失败，稍后重试：' + faceError);
    }
    faceStatus = 'loading';
    syncUI();
    faceLoading = (async () => {
      let api = getFaceApi();
      let lastErr = null;
      if (!api) {
        for (const base of FACE_CDNS) {
          try {
            await loadScript(base + '/dist/face-api.js');
            api = getFaceApi();
            if (api) { faceApiBase = base; break; }
            lastErr = new Error('faceapi 全局对象未找到（脚本加载被拦截或处于隔离上下文）');
          } catch (e) { lastErr = e; }
        }
      }
      if (!api) throw (lastErr || new Error('faceapi 加载失败'));

      // 关键：先初始化 TensorFlow.js 后端。部分 Chrome 关闭硬件加速/WebGL 不可用时，
      // 默认后端会导致模型加载失败；这里显式尝试 webgl，再回退 cpu。
      if (api.tf) {
        let backendOk = false;
        for (const backend of ['webgl', 'cpu']) {
          try {
            const switched = await api.tf.setBackend(backend);
            if (switched) { await api.tf.ready(); backendOk = true; break; }
          } catch (e) { /* 尝试下一个后端 */ }
        }
        if (!backendOk) {
          try { await api.tf.ready(); } catch (e) {}
        }
        try { faceBackend = api.tf.getBackend() || ''; } catch (e) {}
      }

      // 模型文件也做多镜像回退，避免单个 CDN 在校园网/代理下不可用
      const modelBases = (faceApiBase ? [faceApiBase] : []).concat(FACE_CDNS.filter((b) => b !== faceApiBase));
      let modelLoaded = false;
      let modelErr = null;
      for (const base of modelBases) {
        try {
          await api.nets.tinyFaceDetector.loadFromUri(base + '/model/');
          modelLoaded = true;
          faceApiBase = base;
          break;
        } catch (e) { modelErr = e; }
      }
      if (!modelLoaded) throw (modelErr || new Error('人脸模型加载失败'));

      faceapi = api;
      faceStatus = 'ready';
      faceError = '';
      faceRuntimeError = '';
      faceFailedAt = 0;
      syncUI();
      return api;
    })().catch((e) => {
      faceStatus = 'failed';
      faceError = (e && e.message) ? e.message : String(e);
      faceFailedAt = Date.now();
      console.warn('[封面人像屏蔽] 人脸模型加载失败，本页退回肤色检测：', e);
      faceLoading = null;
      syncUI();
      throw e;
    });
    return faceLoading;
  }

  async function countFaces(blob) {
    const api = await ensureFace();
    const { img, url } = await blobToImage(blob);
    let n = 0;
    try {
      const dets = await api.detectAllFaces(img,
        new api.TinyFaceDetectorOptions({ inputSize: faceCfg.faceInput, scoreThreshold: faceCfg.faceScore }));
      n = dets.length;
    } finally {
      URL.revokeObjectURL(url);
    }
    return n;
  }

  // ===== 引擎B：肤色 =====
  function isSkin(r, g, b) {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    return r > 95 && g > 40 && b > 20 && (mx - mn) > 15 && Math.abs(r - g) > 15 && r > g && r > b;
  }

  async function skinScore(blob) {
    const bmp = await createImageBitmap(blob);
    const W = 48, H = Math.max(1, Math.round(W * bmp.height / bmp.width));
    const cv = (typeof OffscreenCanvas !== 'undefined')
      ? new OffscreenCanvas(W, H)
      : Object.assign(document.createElement('canvas'), { width: W, height: H });
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0, W, H);
    const d = ctx.getImageData(0, 0, W, H).data;
    if (bmp.close) bmp.close();

    let skin = 0, skinC = 0, centerN = 0, satSum = 0, lumSum = 0;
    const n = W * H;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const r = d[i], g = d[i + 1], b = d[i + 2];
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        satSum += mx ? (mx - mn) / mx : 0;
        lumSum += (0.299 * r + 0.587 * g + 0.114 * b) / 255;
        const inC = x > W * 0.2 && x < W * 0.8 && y > H * 0.15 && y < H * 0.85;
        if (inC) centerN++;
        if (isSkin(r, g, b)) { skin++; if (inC) skinC++; }
      }
    }
    const skinR = skin / n;
    const skinCenterR = skinC / Math.max(1, centerN);
    const sat = satSum / n;
    const lum = lumSum / n;

    let score = 0;
    score += Math.max(0, skinR - 0.16) * 1.8;
    score += Math.max(0, skinCenterR - 0.18) * 1.5;
    if (sat < 0.32) score += 0.10;
    if (lum > 0.55 && lum < 0.85) score += 0.05;
    if (sat > 0.45) score -= 0.15;
    return Math.max(0, Math.min(1, score));
  }

  // ===== 判定 =====
  async function judge(blob) {
    const reasons = [];
    let score = 0;
    const useFace = faceCfg.mode === 'both' || faceCfg.mode === 'face';
    const useSkin = faceCfg.mode === 'both' || faceCfg.mode === 'skin';

    if (useFace) {
      try {
        const n = await countFaces(blob);
        if (n > 0) { reasons.push('人脸×' + n); score = 1; }
      } catch (e) {
        if (!faceRuntimeError) {
          faceRuntimeError = (e && e.message) ? e.message : String(e);
          console.warn('[封面人像屏蔽] 人脸检测异常，本张改用肤色：', e);
          syncUI();
        }
      }
    }
    if (useSkin && score < 1) {
      const s = await skinScore(blob);
      if (s >= faceCfg.skinTh) { reasons.push('肤色' + s.toFixed(2)); score = Math.max(score, s); }
    }
    return { hit: reasons.length > 0, span: reasons.join('+'), score };
  }

  // ===== 锁死 / 解锁 =====
  function lockCard(card) {
    card.classList.add('bili-bface-locked');
    card.querySelectorAll('a').forEach((a) => {
      a.dataset.bfaceLocked = '1';
      a.style.pointerEvents = 'none';
      a.style.cursor = 'default';
      a.setAttribute('tabindex', '-1');
      a.setAttribute('draggable', 'false');
    });
  }

  function unlockCard(card) {
    card.classList.remove('bili-bface-locked');
    card.querySelectorAll('a').forEach((a) => {
      delete a.dataset.bfaceLocked;
      a.style.pointerEvents = '';
      a.style.cursor = '';
      a.removeAttribute('tabindex');
      a.removeAttribute('draggable');
    });
  }

  function toast(text) {
    if (!document.body) return;
    const t = document.createElement('div');
    t.textContent = text;
    t.style.cssText =
      'position:fixed;left:50%;top:18%;transform:translateX(-50%);z-index:2147483600;' +
      'background:rgba(0,0,0,.85);color:#fff;padding:8px 16px;border-radius:8px;' +
      'font:13px/1.5 -apple-system,"Microsoft YaHei",sans-serif;pointer-events:none;' +
      'opacity:0;transition:opacity .18s';
    document.body.appendChild(t);
    requestAnimationFrame(() => { t.style.opacity = '1'; });
    setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 220); }, 1200);
  }

  // 全局兜底：落在已锁卡片里的点击一律拦掉（含中键、键盘 Enter）
  function guard(e) {
    const t = e.target;
    if (!t || !t.closest) return;
    const locked = t.closest('a[data-bface-locked="1"], .bili-bface-locked');
    if (!locked) return;
    if (e.type === 'keydown' && e.key !== 'Enter') return;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    if (e.type === 'click') toast('已屏蔽，不可打开');
  }

  // ===== 全局遮罩：双击解锁 =====
  const DBL_WINDOW_MS = 380;
  let dblPending = null;
  let dblPendingTimer = 0;

  function coverAnchorOf(target) {
    if (!target || !target.closest) return null;
    return target.closest(IMG_LINK_SEL.join(','));
  }

  function handleBlurClick(e) {
    if (blurCfg.mode !== 'dblclick') return;
    const anchor = coverAnchorOf(e.target);
    if (!anchor) return;
    if (anchor.dataset.biliDblUnlocked === '1') return;
    // 被折叠的卡片交给遮罩自己处理（它本来就是双击还原）
    if ((e.target.closest && e.target.closest('.bili-face-ov')) ||
        (e.target.closest && e.target.closest('.bili-bface-locked'))) return;

    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();

    const now = Date.now();
    if (dblPending && dblPending.anchor === anchor && now - dblPending.at <= DBL_WINDOW_MS) {
      if (dblPendingTimer) clearTimeout(dblPendingTimer);
      dblPending = null;
      dblPendingTimer = 0;
      anchor.dataset.biliDblUnlocked = '1';
      toast('已解锁封面，移开鼠标后恢复');
      return;
    }

    if (dblPendingTimer) clearTimeout(dblPendingTimer);
    dblPending = { anchor, at: now };
    dblPendingTimer = setTimeout(() => {
      if (dblPending && dblPending.anchor === anchor) toast('双击查看封面');
      dblPending = null;
      dblPendingTimer = 0;
    }, DBL_WINDOW_MS);
  }

  function handleBlurDblclick(e) {
    if (blurCfg.mode !== 'dblclick') return;
    const anchor = coverAnchorOf(e.target);
    if (!anchor) return;
    if ((e.target.closest && e.target.closest('.bili-face-ov')) ||
        (e.target.closest && e.target.closest('.bili-bface-locked'))) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
  }

  function handleBlurMouseOut(e) {
    if (blurCfg.mode !== 'dblclick') return;
    const anchor = e.target && e.target.closest ? e.target.closest('a[data-bili-dbl-unlocked="1"]') : null;
    if (!anchor) return;
    const to = e.relatedTarget;
    if (to && anchor.contains(to)) return;
    delete anchor.dataset.biliDblUnlocked;
  }

  // ===== 遮罩 =====
  function paintMask(card, host, reason, kind) {
    if (!card || !host) return;
    if (card.querySelector('.bili-face-ov')) return;

    const ov = document.createElement('div');
    ov.className = 'bili-face-ov';
    ov.style.cssText =
      'position:absolute;inset:0;z-index:99;pointer-events:auto;cursor:not-allowed;' +
      'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;' +
      'background:rgba(16,16,18,.96);color:#c9c9c9;text-align:center;padding:6px;' +
      'font:12px/1.4 -apple-system,"Microsoft YaHei",sans-serif;user-select:none;';

    const title = kind === 'up'
      ? '🚫 已屏蔽该 UP 主'
      : (kind === 'kw' ? '🚫 命中屏蔽关键词' : '⚠ 人像封面，已屏蔽');
    ov.innerHTML =
      '<span style="font-size:13px">' + title + '</span>' +
      '<span style="font-size:10px;opacity:.5">' + (reason || '') + '</span>' +
      '<span style="font-size:10px;opacity:.45">双击临时还原</span>';

    // 单击：什么都不做，只提示
    ['click', 'mousedown', 'mouseup', 'auxclick'].forEach((ev) => {
      ov.addEventListener(ev, (e) => {
        e.preventDefault(); e.stopPropagation();
        if (e.stopImmediatePropagation) e.stopImmediatePropagation();
        if (ev === 'click') toast('已屏蔽，不可打开');
      }, true);
    });

    // 双击：临时还原（同时解除全局模糊，避免还原后又被遮罩盖住）
    ov.addEventListener('dblclick', (e) => {
      e.preventDefault(); e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      const coverA = coverAnchorOf(ov) ||
        (card.matches && card.matches(IMG_LINK_SEL.join(',')) ? card : card.querySelector(IMG_LINK_SEL.join(',')));
      ov.remove();
      unlockCard(card);
      if (coverA) coverA.dataset.biliDblUnlocked = '1';
      host.querySelectorAll('img').forEach((im) => { im.style.filter = ''; });
      host.querySelectorAll('[data-bface-hidden]').forEach((el) => {
        el.style.visibility = '';
        delete el.dataset.bfaceHidden;
      });
      toast('已临时还原');
    }, true);

    // 遮罩必须能收到事件：封面容器要定位，且遮罩自身 pointer-events 为 auto
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';

    // 隐藏封面区其它子元素（img、时长条、播放按钮），杜绝从缝里点进去
    Array.prototype.forEach.call(host.children, (c) => {
      if (c === ov) return;
      c.style.visibility = 'hidden';
      c.dataset.bfaceHidden = '1';
    });

    host.appendChild(ov);
    lockCard(card);
    if (!faceCfg.lockClick) unlockCard(card);
  }

  function foldImage(anchor, reason) {
    const card = cardOf(anchor);
    const img = anchor.querySelector('img');
    if (!img || !card) return;
    const host = img.closest('.bili-video-card__image--wrap, .bili-video-card__image, picture') || img.parentElement || anchor;
    img.style.transition = 'filter .2s';
    img.style.filter = `blur(${faceCfg.blurPx}px) grayscale(1) brightness(.5)`;
    paintMask(card, host, reason, 'face');
  }

  function foldUP(anchor, upName) {
    const card = cardOf(anchor);
    if (!card) return;
    const img = anchor.querySelector('img');
    const host = img
      ? (img.closest('.bili-video-card__image--wrap, .bili-video-card__image, picture') || img.parentElement || anchor)
      : card;
    paintMask(card, host, 'UP：' + upName, 'up');
  }

  function foldKW(anchor, kw) {
    const card = cardOf(anchor);
    if (!card) return;
    const img = anchor.querySelector('img');
    const host = img
      ? (img.closest('.bili-video-card__image--wrap, .bili-video-card__image, picture') || img.parentElement || anchor)
      : card;
    paintMask(card, host, '关键词：' + kw, 'kw');
  }

  // ===== 调度 =====
  const queue = [];
  let running = 0;
  let checked = 0, folded = 0, skipped = 0;

  function pump() {
    while (running < faceCfg.maxConcurrent && queue.length) {
      const a = queue.shift();
      running++;
      processOne(a).catch(() => {}).finally(() => { running--; pump(); });
    }
  }

  async function processOne(anchor) {
    const img = anchor.querySelector('img');
    if (!img) return;

    const badUP = hitUPBlacklist(anchor);
    if (badUP) {
      anchor.dataset.bface = 'up';
      foldUP(anchor, badUP);
      folded++; syncUI();
      return;
    }

    if (hitWhitelist(anchor)) {
      anchor.dataset.bface = 'skip';
      skipped++; syncUI();
      return;
    }

    const badKW = hitTitleKeyword(anchor);
    if (badKW) {
      anchor.dataset.bface = 'kw';
      foldKW(anchor, badKW);
      folded++; syncUI();
      return;
    }

    // 画面检测关闭时直接结束：不再下载封面 blob，也不跑空的人像判定
    if (faceCfg.mode === 'off') {
      anchor.dataset.bface = 'done';
      return;
    }

    if (anchor.dataset.bface === 'done') return;
    const url = img.currentSrc || img.src;
    if (!url || !/^https?:/i.test(url)) return;
    if (img.naturalWidth && img.naturalWidth < 160) return;

    anchor.dataset.bface = 'run';
    try {
      const blob = await gmBlob(url);
      const r = await judge(blob);
      anchor.dataset.bface = 'done';
      checked++;
      if (r.hit) {
        folded++;
        foldImage(anchor, r.span);
      }
      syncUI();
    } catch (e) {
      anchor.dataset.bface = 'err';
      if (faceCfg.debug) console.warn('[封面人像屏蔽] 失败', url, e);
    }
  }

  const io = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      io.unobserve(en.target);
      queue.push(en.target);
    }
    pump();
  }, { rootMargin: '300px 0px' });

  function scan() {
    document.querySelectorAll('a[href*="/video/BV"]').forEach((a) => {
      if (a.dataset.bface) return;
      if (!a.querySelector('img')) return;
      a.dataset.bface = 'wait';
      io.observe(a);
    });
  }

  // ==================== 全屏隐藏脚本界面 ====================
  const FS_ATTR = 'data-bili-guard-fs';
  const fsStyle = document.createElement('style');
  fsStyle.id = 'bili-cover-guard-fs-style';
  fsStyle.textContent =
    'html[' + FS_ATTR + '="1"] #bili-cover-guard-fab,' +
    'html[' + FS_ATTR + '="1"] #bili-cover-guard-panel,' +
    'html[' + FS_ATTR + '="1"] #bili-face-kwp { display: none !important; }';
  (document.head || document.documentElement).appendChild(fsStyle);

  const uiStyle = document.createElement('style');
  uiStyle.id = 'bili-cover-guard-ui-style';
  uiStyle.textContent =
    '#bili-cover-guard-fab { cursor: grab; touch-action: none; }' +
    '#bili-cover-guard-fab.bili-fab-dragging { cursor: grabbing !important; opacity: 1 !important; }' +
    'html.bili-fab-dragging, html.bili-fab-dragging * { user-select: none !important; -webkit-user-select: none !important; }';
  (document.head || document.documentElement).appendChild(uiStyle);

  let inPlayerFullscreen = false;

  function isPlayerFullscreen() {
    // 1) 浏览器原生全屏（Fullscreen API：播放器或页面 requestFullscreen）
    if (document.fullscreenElement || document.webkitFullscreenElement ||
        document.mozFullScreenElement || document.msFullscreenElement) {
      return true;
    }
    // 2) B站「网页全屏」/网页播放器全屏：播放器容器铺满整个视口（不是普通宽屏/剧场模式）
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    if (!vw || !vh) return false;
    const players = document.querySelectorAll(
      '.bpx-player-container, #bilibili-player, .bilibili-player-video-wrap'
    );
    for (const el of players) {
      const r = el.getBoundingClientRect();
      if (r.top <= 8 && r.left <= 8 && r.width >= vw * 0.92 && r.height >= vh * 0.9) {
        return true;
      }
    }
    return false;
  }

  function syncFullscreenUI() {
    const full = isPlayerFullscreen();
    if (full === inPlayerFullscreen) return;
    inPlayerFullscreen = full;
    if (full) {
      document.documentElement.setAttribute(FS_ATTR, '1');
      cancelFabDrag();
      panelOpen = false;
      if (ui) ui.panel.style.display = 'none';
    } else {
      document.documentElement.removeAttribute(FS_ATTR);
      syncFabPosition();
      if (ui) paintUI();
    }
  }

  // ==================== 统一 UI ====================
  const BLUR_LABEL = { dblclick: '双击解锁', lock: '永久遮罩', off: '已关闭' };
  const FACE_LABEL = { both: '人脸+肤色', face: '仅人脸', skin: '仅肤色', off: '关闭' };
  const BLUR_OPTIONS = [['dblclick', '双击解锁'], ['lock', '永久遮罩'], ['off', '已关闭']];
  const FACE_OPTIONS = [['both', '人脸+肤色'], ['face', '仅人脸'], ['skin', '仅肤色'], ['off', '关闭']];

  let ui = null;
  let panelOpen = false;

  // ==================== 悬浮按钮拖动 ====================
  const FAB_POS_KEY = 'biliCoverFabPos_v1';
  const FAB_EDGE_MARGIN = 8;
  const FAB_DRAG_PX = 4;
  let fabDrag = null;
  let fabDragSuppressClick = false;
  let fabDragSuppressTimer = null;

  function clampFabPosition(left, top, width, height) {
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const maxLeft = Math.max(FAB_EDGE_MARGIN, vw - width - FAB_EDGE_MARGIN);
    const maxTop = Math.max(FAB_EDGE_MARGIN, vh - height - FAB_EDGE_MARGIN);
    return {
      left: Math.round(Math.min(Math.max(FAB_EDGE_MARGIN, left), maxLeft)),
      top: Math.round(Math.min(Math.max(FAB_EDGE_MARGIN, top), maxTop))
    };
  }

  function readFabPosition() {
    try {
      const p = JSON.parse(localStorage.getItem(FAB_POS_KEY) || 'null');
      if (!p || typeof p !== 'object') return null;
      if (p.anchorX !== 'left' && p.anchorX !== 'right') return null;
      if (p.anchorY !== 'top' && p.anchorY !== 'bottom') return null;
      if (!Number.isFinite(p.offsetX) || p.offsetX < 0) return null;
      if (!Number.isFinite(p.offsetY) || p.offsetY < 0) return null;
      return p;
    } catch (e) { return null; }
  }

  function writeFabPosition(left, top, width, height) {
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const distLeft = Math.max(FAB_EDGE_MARGIN, Math.round(left));
    const distRight = Math.max(FAB_EDGE_MARGIN, Math.round(vw - (left + width)));
    const distTop = Math.max(FAB_EDGE_MARGIN, Math.round(top));
    const distBottom = Math.max(FAB_EDGE_MARGIN, Math.round(vh - (top + height)));
    try {
      localStorage.setItem(FAB_POS_KEY, JSON.stringify({
        anchorX: distLeft <= distRight ? 'left' : 'right',
        offsetX: distLeft <= distRight ? distLeft : distRight,
        anchorY: distTop <= distBottom ? 'top' : 'bottom',
        offsetY: distTop <= distBottom ? distTop : distBottom
      }));
    } catch (e) {}
  }

  function applyFabPosition(pos) {
    if (!ui || !pos) return;
    const fab = ui.fab;
    const rect = fab.getBoundingClientRect();
    const width = rect.width || fab.offsetWidth || 120;
    const height = rect.height || fab.offsetHeight || 28;
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const rawLeft = pos.anchorX === 'right' ? vw - width - pos.offsetX : pos.offsetX;
    const rawTop = pos.anchorY === 'bottom' ? vh - height - pos.offsetY : pos.offsetY;
    const c = clampFabPosition(rawLeft, rawTop, width, height);
    fab.style.left = c.left + 'px';
    fab.style.top = c.top + 'px';
    fab.style.right = 'auto';
    fab.style.bottom = 'auto';
  }

  function syncFabPosition() {
    if (!ui) return;
    const pos = readFabPosition();
    if (pos) {
      applyFabPosition(pos);
    } else {
      ui.fab.style.left = '';
      ui.fab.style.top = '';
      ui.fab.style.right = '16px';
      ui.fab.style.bottom = '16px';
    }
    positionPanel();
  }

  function positionPanel() {
    if (!ui || !panelOpen) return;
    const fab = ui.fab;
    const panel = ui.panel;
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const fr = fab.getBoundingClientRect();
    if (!vw || !vh || !fr.width) return;
    const margin = 8;
    const gap = 8;
    panel.style.maxHeight = Math.max(120, vh - margin * 2) + 'px';
    panel.style.overflowY = 'auto';
    const pw = panel.offsetWidth || 322;
    const ph = panel.offsetHeight || 220;
    let left = fr.right - pw;
    const maxLeft = Math.max(margin, vw - pw - margin);
    left = Math.min(Math.max(margin, left), maxLeft);
    let top;
    const spaceAbove = fr.top - gap - margin;
    const spaceBelow = vh - fr.bottom - gap - margin;
    if (spaceAbove >= ph || spaceAbove >= spaceBelow) {
      top = fr.top - gap - ph;
    } else {
      top = fr.bottom + gap;
    }
    top = Math.min(Math.max(margin, top), Math.max(margin, vh - margin - ph));
    panel.style.left = Math.round(left) + 'px';
    panel.style.top = Math.round(top) + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }

  function cleanupFabDrag() {
    if (!fabDrag) return;
    const id = fabDrag.pointerId;
    fabDrag = null;
    const fab = ui && ui.fab;
    if (fab) {
      fab.classList.remove('bili-fab-dragging');
      try {
        if (typeof fab.releasePointerCapture === 'function' && id !== undefined) fab.releasePointerCapture(id);
      } catch (e) {}
    }
    document.documentElement.classList.remove('bili-fab-dragging');
    document.removeEventListener('pointermove', onFabPointerMove, true);
    document.removeEventListener('pointerup', onFabPointerUp, true);
    document.removeEventListener('pointercancel', onFabPointerCancel, true);
    window.removeEventListener('blur', onFabPointerCancel);
  }

  function onFabPointerDown(e) {
    if (!ui) return;
    if (e && e.shiftKey) return;
    const isTouch = e && e.pointerType === 'touch';
    if (e && typeof e.button === 'number' && e.button !== 0 && !isTouch) return;
    clearTimeout(fabDragSuppressTimer);
    fabDragSuppressClick = false;
    if (fabDrag) cleanupFabDrag();
    const fab = ui.fab;
    const rect = fab.getBoundingClientRect();
    fabDrag = {
      pointerId: e ? e.pointerId : undefined,
      startX: Number(e && e.clientX) || 0,
      startY: Number(e && e.clientY) || 0,
      left: rect.left,
      top: rect.top,
      width: rect.width || fab.offsetWidth || 120,
      height: rect.height || fab.offsetHeight || 28,
      dragging: false,
      lastLeft: rect.left,
      lastTop: rect.top
    };
    document.addEventListener('pointermove', onFabPointerMove, true);
    document.addEventListener('pointerup', onFabPointerUp, true);
    document.addEventListener('pointercancel', onFabPointerCancel, true);
    window.addEventListener('blur', onFabPointerCancel);
    try {
      if (typeof fab.setPointerCapture === 'function' && fabDrag.pointerId !== undefined) fab.setPointerCapture(fabDrag.pointerId);
    } catch (err) {}
  }

  function onFabPointerMove(e) {
    if (!fabDrag) return;
    if (fabDrag.pointerId !== undefined && e && e.pointerId !== undefined && e.pointerId !== fabDrag.pointerId) return;
    const dx = (Number(e && e.clientX) || 0) - fabDrag.startX;
    const dy = (Number(e && e.clientY) || 0) - fabDrag.startY;
    const fab = ui && ui.fab;
    if (!fab) return;
    if (!fabDrag.dragging) {
      if (Math.hypot(dx, dy) < FAB_DRAG_PX) return;
      fabDrag.dragging = true;
      fab.classList.add('bili-fab-dragging');
      document.documentElement.classList.add('bili-fab-dragging');
      fab.style.opacity = '1';
    }
    if (e && e.cancelable && typeof e.preventDefault === 'function') e.preventDefault();
    const c = clampFabPosition(fabDrag.left + dx, fabDrag.top + dy, fabDrag.width, fabDrag.height);
    fabDrag.lastLeft = c.left;
    fabDrag.lastTop = c.top;
    fab.style.left = c.left + 'px';
    fab.style.top = c.top + 'px';
    fab.style.right = 'auto';
    fab.style.bottom = 'auto';
    positionPanel();
  }

  function onFabPointerUp(e) {
    if (!fabDrag) return;
    if (fabDrag.pointerId !== undefined && e && e.pointerId !== undefined && e.pointerId !== fabDrag.pointerId) return;
    const d = fabDrag;
    cleanupFabDrag();
    if (d.dragging) {
      writeFabPosition(d.lastLeft, d.lastTop, d.width, d.height);
      fabDragSuppressClick = true;
      clearTimeout(fabDragSuppressTimer);
      fabDragSuppressTimer = setTimeout(() => { fabDragSuppressClick = false; }, 80);
      positionPanel();
    }
  }

  function onFabPointerCancel() {
    if (!fabDrag) return;
    const wasDragging = fabDrag.dragging;
    cleanupFabDrag();
    if (wasDragging) syncFabPosition();
  }

  function cancelFabDrag() {
    if (!fabDrag) return;
    const wasDragging = fabDrag.dragging;
    cleanupFabDrag();
    if (wasDragging) syncFabPosition();
  }

  function optionButtons(action, options, current) {
    return options.map(([val, label]) => {
      const active = val === current;
      const st =
        'padding:4px 8px;border-radius:6px;border:1px solid ' + (active ? '#00a1d6' : 'rgba(255,255,255,.18)') + ';' +
        'background:' + (active ? '#00a1d6' : 'transparent') + ';color:' + (active ? '#fff' : '#ccc') + ';' +
        'font:12px/1.4 -apple-system,\'Microsoft YaHei\',sans-serif;cursor:pointer;';
      return `<button type="button" data-bili-guard="${action}" data-val="${val}" style="${st}">${label}</button>`;
    }).join('');
  }

  function faceModelLabel() {
    const statusMap = { idle: '未加载', loading: '加载中…', ready: '可用', failed: '加载失败' };
    let text = '人脸模型：' + (statusMap[faceStatus] || faceStatus);
    if (faceStatus === 'ready') {
      if (faceBackend) text += ' · ' + faceBackend;
      if (faceRuntimeError) text += ' · 检测异常';
    } else if (faceStatus === 'failed') {
      text += '（已回退肤色）';
    }
    return text;
  }

  function paintUI() {
    if (!ui) return;
    ui.fab.textContent = `净化助手 · ${BLUR_LABEL[blurCfg.mode] || '?'} / ${FACE_LABEL[faceCfg.mode] || '?'} · 折${folded}`;
    const stats = document.getElementById('bili-cover-guard-stats');
    if (stats) stats.textContent = `已检 ${checked} · 折叠 ${folded} · 跳过 ${skipped}`;
    const model = document.getElementById('bili-cover-guard-model');
    if (model) {
      model.textContent = faceModelLabel();
      const err = faceStatus === 'failed' ? faceError : faceRuntimeError;
      model.title = err || '';
    }
  }

  function updatePanel() {
    if (!ui) return;
    ui.panel.innerHTML =
      '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:9px">' +
        '<b style="font-size:13px;color:#fff">B站净化助手</b>' +
        '<span data-bili-guard="close" style="cursor:pointer;font-size:18px;line-height:1;color:#aaa">×</span>' +
      '</div>' +
      '<div style="color:#aaa;margin-bottom:5px">全局遮罩</div>' +
      '<div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:10px">' +
        optionButtons('blur', BLUR_OPTIONS, blurCfg.mode) +
      '</div>' +
      '<div style="color:#aaa;margin-bottom:5px">画面检测 <span style="opacity:.65">（UP 主/标题关键词始终生效）</span></div>' +
      '<div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:10px">' +
        optionButtons('face', FACE_OPTIONS, faceCfg.mode) +
      '</div>' +
      '<div style="padding-top:8px;border-top:1px solid rgba(255,255,255,.12)">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">' +
          '<span id="bili-cover-guard-stats" style="color:#999;font-size:11px;line-height:1.4">' +
            `已检 ${checked} · 折叠 ${folded} · 跳过 ${skipped}` +
          '</span>' +
          '<button type="button" data-bili-guard="kw" style="padding:5px 9px;border-radius:6px;border:1px solid rgba(255,255,255,.22);background:transparent;color:#ddd;font:11px/1.4 -apple-system,\'Microsoft YaHei\',sans-serif;cursor:pointer;white-space:nowrap">编辑关键词</button>' +
        '</div>' +
        '<div id="bili-cover-guard-model" style="color:#888;font-size:11px;line-height:1.4;margin-top:5px"></div>' +
      '</div>';
    const model = ui.panel.querySelector('#bili-cover-guard-model');
    if (model) {
      model.textContent = faceModelLabel();
      const err = faceStatus === 'failed' ? faceError : faceRuntimeError;
      model.title = err || '';
    }
  }

  function ensureUI() {
    if (ui || !document.body) return;

    const fab = document.createElement('div');
    fab.id = 'bili-cover-guard-fab';
    fab.style.cssText =
      'position:fixed;right:16px;bottom:16px;z-index:2147483000;padding:6px 11px;border-radius:14px;' +
      'background:rgba(0,0,0,.68);color:#fff;font:12px/1.4 -apple-system,"Microsoft YaHei",sans-serif;' +
      'cursor:pointer;user-select:none;opacity:.62;transition:opacity .2s;backdrop-filter:blur(4px);white-space:nowrap;';

    const panel = document.createElement('div');
    panel.id = 'bili-cover-guard-panel';
    panel.style.cssText =
      'display:none;position:fixed;right:16px;bottom:54px;z-index:2147483001;width:296px;padding:12px 13px 11px;' +
      'border-radius:12px;background:rgba(24,24,28,.97);color:#ddd;' +
      'box-shadow:0 10px 32px rgba(0,0,0,.45);border:1px solid rgba(255,255,255,.12);' +
      'font:12px/1.55 -apple-system,"Microsoft YaHei",sans-serif;backdrop-filter:blur(8px);';

    fab.addEventListener('mouseenter', () => { if (!fabDrag || !fabDrag.dragging) fab.style.opacity = '1'; });
    fab.addEventListener('mouseleave', () => { if (!fabDrag || !fabDrag.dragging) fab.style.opacity = '.62'; });
    fab.addEventListener('pointerdown', onFabPointerDown);
    fab.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (fabDragSuppressClick) {
        fabDragSuppressClick = false;
        clearTimeout(fabDragSuppressTimer);
        return;
      }
      if (e.shiftKey) { panelOpen = false; panel.style.display = 'none'; openKeywordPanel(); return; }
      panelOpen = !panelOpen;
      panel.style.display = panelOpen ? 'block' : 'none';
      if (panelOpen) { updatePanel(); positionPanel(); }
    });
    fab.title = '按住拖动：移动悬浮条　单击：打开净化助手面板　Shift+单击：编辑关键词黑名单';

    panel.addEventListener('mousedown', (e) => e.stopPropagation());
    panel.addEventListener('click', (e) => {
      e.stopPropagation();
      const b = e.target && e.target.closest ? e.target.closest('[data-bili-guard]') : null;
      if (!b) return;
      const act = b.getAttribute('data-bili-guard');
      if (act === 'close') {
        panelOpen = false;
        panel.style.display = 'none';
        return;
      }
      if (act === 'blur') {
        blurCfg.mode = b.getAttribute('data-val');
        saveBlur();
        renderBlurCss();
        updatePanel();
        paintUI();
        return;
      }
      if (act === 'face') {
        faceCfg.mode = b.getAttribute('data-val');
        saveFace();
        location.reload();
        return;
      }
      if (act === 'kw') {
        panelOpen = false;
        panel.style.display = 'none';
        openKeywordPanel();
      }
    });

    document.body.appendChild(fab);
    document.body.appendChild(panel);
    ui = { fab, panel };
    syncFabPosition();
    paintUI();
  }

  function syncUI() {
    if (!ui) ensureUI();
    if (ui) paintUI();
  }

  // ===== 关键词编辑弹窗 =====
  function openKeywordPanel() {
    if (document.getElementById('bili-face-kwp')) return;
    if (!document.body) return;
    const wrap = document.createElement('div');
    wrap.id = 'bili-face-kwp';
    wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483003;background:rgba(0,0,0,.45);' +
      'display:flex;align-items:center;justify-content:center;';
    const box = document.createElement('div');
    box.style.cssText = 'width:min(640px,92vw);max-height:84vh;background:#fff;border-radius:10px;' +
      'display:flex;flex-direction:column;overflow:hidden;box-shadow:0 14px 44px rgba(0,0,0,.35);' +
      'font:13px/1.6 -apple-system,"Microsoft YaHei",sans-serif;';
    box.innerHTML =
      '<div style="background:#00a1d6;color:#fff;padding:11px 15px;font-weight:600;' +
        'display:flex;justify-content:space-between;align-items:center">' +
        '<span>标题关键词黑名单（每行一条，支持正则）</span>' +
        '<span data-x="1" style="cursor:pointer;font-size:19px;line-height:1">×</span>' +
      '</div>' +
      '<div style="padding:9px 15px;color:#777;font-size:12px;background:#fafafa;' +
        'border-bottom:1px solid #eee">不区分大小写。命中任一条 → 折叠并锁死点击。清空则不启用。</div>' +
      '<textarea data-ta="1" spellcheck="false" style="flex:1;min-height:340px;border:0;outline:0;' +
        'padding:12px 15px;font:12px/1.75 Consolas,Menlo,monospace;resize:none"></textarea>' +
      '<div style="padding:10px 15px;border-top:1px solid #eee;display:flex;gap:8px;justify-content:flex-end">' +
        '<button data-reset="1" style="padding:7px 14px;border:1px solid #ddd;background:#fff;' +
          'border-radius:6px;cursor:pointer;font-size:13px">恢复默认</button>' +
        '<button data-save="1" style="padding:7px 16px;border:0;background:#00a1d6;color:#fff;' +
          'border-radius:6px;cursor:pointer;font-size:13px">保存并刷新</button>' +
      '</div>';
    wrap.appendChild(box);
    document.body.appendChild(wrap);

    const ta = box.querySelector('[data-ta]');
    ta.value = keywords.join('\n');

    const close = () => wrap.remove();
    box.querySelector('[data-x]').addEventListener('click', close);
    wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
    box.querySelector('[data-reset]').addEventListener('click', () => {
      ta.value = DEFAULT_KEYWORDS.join('\n');
    });
    box.querySelector('[data-save]').addEventListener('click', () => {
      const arr = ta.value.split('\n').map((s) => s.trim()).filter(Boolean);
      try { localStorage.setItem(KW_STORE, JSON.stringify(arr)); } catch (e) {}
      location.reload();
    });
  }

  // ==================== 启动 ====================
  const boot = () => {
    ensureUI();
    scan();
    syncUI();
    syncFullscreenUI();
    document.addEventListener('fullscreenchange', syncFullscreenUI, true);
    document.addEventListener('webkitfullscreenchange', syncFullscreenUI, true);
    window.addEventListener('resize', () => { syncFullscreenUI(); syncFabPosition(); }, { passive: true });
    setInterval(syncFullscreenUI, 250);
    const mo = new MutationObserver(() => {
      if (boot._t) return;
      boot._t = setTimeout(() => { boot._t = null; scan(); syncFullscreenUI(); }, 400);
    });
    mo.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('scroll', () => { scan(); }, { passive: true });

    ['click', 'mousedown', 'auxclick', 'keydown'].forEach((ev) =>
      document.addEventListener(ev, guard, true));
    document.addEventListener('click', handleBlurClick, true);
    document.addEventListener('dblclick', handleBlurDblclick, true);
    document.addEventListener('mouseout', handleBlurMouseOut, true);

    if (faceCfg.mode !== 'off' && (faceCfg.mode === 'both' || faceCfg.mode === 'face')) {
      ensureFace().catch(() => {});
    }
  };

  if (document.body) boot();
  else document.addEventListener('DOMContentLoaded', boot, { once: true });
})();