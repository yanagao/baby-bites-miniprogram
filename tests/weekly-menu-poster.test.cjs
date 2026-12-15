'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const poster = require('../utils/weekly-menu-poster');
const calendar = require('../utils/calendar');
const {planId} = require('../utils/meal-plans');

const START = '2026-11-05';

test('wrapDishes breaks lines cleanly at dish boundaries and wraps overly long single names', () => {
  const measure = text => text.length * 16;
  const wrapped = poster.wrapDishes(['南瓜小米粥', '蒸蛋羹', '清炒西兰花', '冬瓜排骨汤'], 176, measure);
  assert.deepEqual(wrapped, ['南瓜小米粥、蒸蛋羹', '清炒西兰花、冬瓜排骨汤']);

  const longWrapped = poster.wrapDishes(['超长名字的超级美味无敌宝宝辅食蔬菜肉末拌饭'], 160, measure);
  assert.ok(longWrapped.length >= 2);
  assert.equal(longWrapped.join(''), '超长名字的超级美味无敌宝宝辅食蔬菜肉末拌饭');
});

test('buildWeekPosterData supports both saved state and draft with multiple dishes per meal', () => {
  const state = {
    nickname: '小团子',
    recipes: [
      {id: 'r1', name: '南瓜小米粥'},
      {id: 'r2', name: '蒸蛋羹'},
      {id: 'r3', name: '番茄牛肉饭'},
      {id: 'r4', name: '清炒西兰花'}
    ],
    mealPlans: [
      {id: planId(START, 'breakfast'), date: START, meal: 'breakfast', recipeId: 'r1', recipeIds: ['r1', 'r2'], createdAt: 1, updatedAt: 1},
      {id: planId(calendar.shiftDate(START, 2), 'lunch'), date: calendar.shiftDate(START, 2), meal: 'lunch', recipeId: 'r3', recipeIds: ['r3', 'r4'], createdAt: 1, updatedAt: 1}
    ]
  };
  const fromState = poster.buildWeekPosterData({start: START, state});
  assert.equal(fromState.nickname, '小团子');
  assert.equal(fromState.days.length, 7);
  assert.deepEqual(fromState.days[0].meals[0].dishes, ['南瓜小米粥', '蒸蛋羹']);
  assert.deepEqual(fromState.days[2].meals[1].dishes, ['番茄牛肉饭', '清炒西兰花']);

  const fromDraft = poster.buildWeekPosterData({
    nickname: '小团子',
    start: START,
    state,
    draft: [{date: START, meal: 'dinner', recipeId: 'r4', recipeIds: ['r4', 'r2']}]
  });
  assert.deepEqual(fromDraft.days[0].meals[2].dishes, ['清炒西兰花', '蒸蛋羹']);
  assert.deepEqual(fromDraft.days[0].meals[0].dishes, []);
});

test('computeLayout calculates totals, handles dense 7-day multi-dish weeks within iOS texture limit, and rejects empty weeks', () => {
  const emptyDays = Array.from({length: 7}, (_, i) => ({
    date: calendar.shiftDate(START, i),
    meals: [{meal: 'breakfast', label: '早餐', dishes: []}]
  }));
  assert.throws(() => poster.computeLayout({nickname: '宝宝', start: START, end: calendar.shiftDate(START, 6), days: emptyDays}), /至少一道菜/);

  // Dense 7 days x 3 meals x 6 dishes
  const denseDays = Array.from({length: 7}, (_, i) => ({
    date: calendar.shiftDate(START, i),
    meals: [
      {meal: 'breakfast', label: '早餐', dishes: ['南瓜小米粥', '水煮鹌鹑蛋', '山药松饼', '蓝莓酸奶', '苹果泥', '核桃芝麻粉']},
      {meal: 'lunch', label: '午餐', dishes: ['番茄牛肉烩饭', '清炒西兰花', '冬瓜排骨汤', '胡萝卜肉丸', '蒜蓉菠菜', '紫薯泥']},
      {meal: 'dinner', label: '晚餐', dishes: ['三文鱼土豆泥', '清蒸鳕鱼', '香菇鸡肉粥', '蒸蛋羹', '丝瓜豆腐汤', '香蕉燕麦饼']}
    ]
  }));
  const layout = poster.computeLayout({nickname: '米粒', start: START, end: calendar.shiftDate(START, 6), days: denseDays});
  assert.equal(layout.plannedDays, 7);
  assert.equal(layout.mealCount, 21);
  assert.equal(layout.dishCount, 126);
  assert.equal(layout.width, 600);
  assert.ok(layout.destHeight <= poster.MAX_DEST_HEIGHT, 'destHeight must stay <= 4000 for iOS canvas stability');
  assert.match(layout.title, /米粒的一周食谱/);
  assert.match(layout.summary, /7 天 · 21 餐 · 126 道菜/);
});

test('render resizes canvas, draws weekly poster, falls back without mascot, and unlinks cancelled exports', async () => {
  const drawn = [];
  const unlinked = [];
  const fakeCtx = {
    createLinearGradient: () => ({addColorStop() {}}),
    setFillStyle() {}, setStrokeStyle() {}, setLineWidth() {}, setFontSize() {}, setTextAlign() {},
    fillRect() {}, fill() {}, stroke() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
    quadraticCurveTo() {}, arc() {}, clip() {}, save() {}, restore() {}, drawImage() {},
    fillText(text) { drawn.push(text); },
    measureText: text => ({width: String(text).length * 14}),
    draw(_reserve, cb) { cb(); }
  };
  let canvasExportArgs = null;
  global.wx = {
    createCanvasContext: () => fakeCtx,
    getImageInfo: ({fail}) => fail(Error('no mascot')),
    canvasToTempFilePath: opts => {
      canvasExportArgs = opts;
      opts.success({tempFilePath: '/tmp/weekly-menu.png'});
    },
    getFileSystemManager: () => ({unlink: ({filePath}) => unlinked.push(filePath)})
  };

  const pageData = {};
  const page = {setData: patch => Object.assign(pageData, patch)};
  const input = {
    nickname: '豆豆',
    start: START,
    end: calendar.shiftDate(START, 6),
    days: Array.from({length: 7}, (_, i) => ({
      date: calendar.shiftDate(START, i),
      meals: i === 0
        ? [{meal: 'breakfast', label: '早餐', dishes: ['南瓜粥', '鸡蛋羹']}, {meal: 'lunch', label: '午餐', dishes: ['牛肉饭', '西兰花']}]
        : []
    }))
  };

  const output = await poster.render(page, input, () => {});
  assert.equal(output, '/tmp/weekly-menu.png');
  assert.ok(pageData.posterCanvasHeight > 500);
  assert.equal(canvasExportArgs.canvasId, poster.CANVAS_ID);
  assert.equal(canvasExportArgs.height, pageData.posterCanvasHeight);
  assert.ok(drawn.some(text => text.includes('豆豆的一周食谱')));
  assert.ok(drawn.some(text => text.includes('南瓜粥、鸡蛋羹')));
  assert.ok(drawn.some(text => text.includes('牛肉饭、西兰花')));

  // Cancelled after export cleans up temp file
  let calls = 0;
  await assert.rejects(() => poster.render(page, input, () => {
    calls++;
    if (calls >= 6) throw Error('CANCELLED');
  }), /CANCELLED/);
  assert.deepEqual(unlinked, ['/tmp/weekly-menu.png']);
});

test('render downloads and draws bottom MiniProgram QR code when codeURL is provided, cleans up temp QR file, and falls back gracefully on download failure', async () => {
  const drawnText = [];
  const drawnImages = [];
  const unlinked = [];
  let downloadFail = false;
  const fakeCtx = {
    createLinearGradient: () => ({addColorStop() {}}),
    setFillStyle() {}, setStrokeStyle() {}, setLineWidth() {}, setFontSize() {}, setTextAlign() {},
    fillRect() {}, fill() {}, stroke() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
    quadraticCurveTo() {}, arc() {}, clip() {}, save() {}, restore() {},
    drawImage(src, x, y, w, h) { drawnImages.push({src, x, y, w, h}); },
    fillText(text) { drawnText.push(text); },
    measureText: text => ({width: String(text).length * 14}),
    draw(_reserve, cb) { cb(); }
  };
  global.wx = {
    createCanvasContext: () => fakeCtx,
    getImageInfo: ({fail}) => fail(Error('no mascot')),
    downloadFile: opts => {
      if (downloadFail) opts.fail(Error('offline'));
      else opts.success({statusCode: 200, tempFilePath: '/tmp/wxacode-week.png'});
    },
    canvasToTempFilePath: opts => opts.success({
      tempFilePath: opts.height === 480 ? '/tmp/weekly-share-card.jpg' : '/tmp/weekly-menu-with-qr.png'
    }),
    getFileSystemManager: () => ({unlink: ({filePath}) => unlinked.push(filePath)})
  };

  const pageData = {};
  const page = {setData: patch => Object.assign(pageData, patch)};
  const baseInput = {
    nickname: '小团子',
    start: START,
    end: calendar.shiftDate(START, 6),
    days: Array.from({length: 7}, (_, i) => ({
      date: calendar.shiftDate(START, i),
      meals: i === 0 ? [{meal: 'breakfast', label: '早餐', dishes: ['南瓜小米粥', '水煮蛋']}] : []
    }))
  };

  const withoutQrHeight = poster.computeLayout(baseInput).height;
  const out = await poster.render(page, {
    ...baseInput,
    codeURL: 'https://cloud.example/week-code.png',
    envVersion: 'release',
    withShareCard: true
  }, () => {});
  assert.equal(out, '/tmp/weekly-menu-with-qr.png');
  assert.equal(page._posterShareImage, '/tmp/weekly-share-card.jpg');
  assert.equal(pageData.posterCanvasHeight, withoutQrHeight + 96);
  assert.ok(drawnImages.some(img => img.src === '/tmp/wxacode-week.png' && img.w === 104 && img.h === 104));
  assert.ok(drawnText.some(t => t.includes('长按识别小程序码')));
  assert.ok(drawnText.some(t => t.includes('打开「小口袋」查看这周食谱与做法')));
  assert.deepEqual(unlinked, ['/tmp/wxacode-week.png']);

  // Fallback when downloadFile fails: still renders standard compact footer without throwing
  downloadFail = true;
  drawnText.length = 0;
  drawnImages.length = 0;
  const fallbackOut = await poster.render(page, {
    ...baseInput,
    codeURL: 'https://cloud.example/week-code.png',
    envVersion: 'trial'
  }, () => {});
  assert.equal(fallbackOut, '/tmp/weekly-menu-with-qr.png');
  assert.equal(pageData.posterCanvasHeight, withoutQrHeight);
  assert.equal(drawnImages.length, 0);
});

test('openPagePoster renders immediately when cloud QR is slow, upgrades with QR once ready, and hits local QR disk cache on subsequent opens with zero network calls', async () => {
  const storage = new Map();
  const files = new Set();
  const unlinked = [];
  let exportSeq = 0;
  const fakeCtx = {
    createLinearGradient: () => ({addColorStop() {}}),
    setFillStyle() {}, setStrokeStyle() {}, setLineWidth() {}, setFontSize() {}, setTextAlign() {},
    fillRect() {}, fill() {}, stroke() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
    quadraticCurveTo() {}, arc() {}, clip() {}, save() {}, restore() {}, drawImage() {},
    fillText() {}, measureText: text => ({width: String(text).length * 14}),
    draw(_reserve, cb) { cb(); }
  };
  global.wx = {
    env: {USER_DATA_PATH: '/userdata'},
    getAccountInfoSync: () => ({miniProgram: {envVersion: 'release'}}),
    getStorageSync: k => storage.get(k),
    setStorageSync: (k, v) => storage.set(k, v),
    createCanvasContext: () => fakeCtx,
    getImageInfo: ({success}) => success({path: '/assets/cute/pocket-mascot.png', width: 80, height: 80}),
    downloadFile: ({success}) => {
      const tmp = '/tmp/dl-qr.png';
      files.add(tmp);
      success({statusCode: 200, tempFilePath: tmp});
    },
    canvasToTempFilePath: opts => {
      exportSeq += 1;
      const fp = `/tmp/export-${exportSeq}-${opts.height}.jpg`;
      files.add(fp);
      opts.success({tempFilePath: fp});
    },
    getFileSystemManager: () => ({
      accessSync: fp => { if (!files.has(fp)) throw Error('ENOENT'); },
      copyFileSync: (src, dest) => { if (!files.has(src)) throw Error('ENOENT'); files.add(dest); },
      unlink: ({filePath}) => { files.delete(filePath); unlinked.push(filePath); }
    })
  };

  const PROFILE = 'a1b2c3d4e5f607189900aabbccddeeff';
  const input = {
    nickname: '小团子',
    start: START,
    end: calendar.shiftDate(START, 6),
    days: Array.from({length: 7}, (_, i) => ({
      date: calendar.shiftDate(START, i),
      meals: i === 0 ? [{meal: 'breakfast', label: '早餐', dishes: ['南瓜粥', '水煮蛋']}] : []
    }))
  };

  // 1. Slow cloud QR (260ms): first paint finishes BEFORE cloud QR returns!
  let fetchCount = 0;
  let releaseQr;
  const qrGate = new Promise(resolve => { releaseQr = resolve; });
  const page1 = {
    _posterRequest: 1,
    data: {posterPath: '', posterLoading: true, posterCanShare: false},
    setData(patch) { Object.assign(this.data, patch); }
  };
  await poster.openPagePoster(page1, {
    scope: 'family:test',
    start: START,
    input,
    request: 1,
    guard: () => {},
    canShare: () => true,
    fetchCode: async () => {
      fetchCount += 1;
      await qrGate;
      return {profileId: PROFILE, authorName: '厨房', start: START, hasCommittedWeek: true, codeURL: 'https://cdn.example/wqr.png'};
    }
  });
  assert.equal(page1.data.posterLoading, false, 'poster is already visible before slow cloud QR finishes');
  assert.ok(page1.data.posterPath, 'first-stage local poster path is set immediately');
  assert.equal(page1.data.posterCanShare, false);
  const firstStagePath = page1.data.posterPath;

  // Release cloud QR -> upgrades poster in background and caches QR to USER_DATA_PATH
  releaseQr();
  await page1._qrUpgradeTask;
  assert.equal(page1.data.posterCanShare, true);
  assert.notEqual(page1.data.posterPath, firstStagePath, 'upgraded poster replaces initial no-QR poster');
  assert.ok(unlinked.includes(firstStagePath), 'initial no-QR temp poster is unlinked after upgrade');

  // 2. Second open for same week hits persistent USER_DATA_PATH QR cache with ZERO cloud calls!
  const page2 = {
    _posterRequest: 2,
    data: {posterPath: '', posterLoading: true, posterCanShare: false},
    setData(patch) { Object.assign(this.data, patch); }
  };
  await poster.openPagePoster(page2, {
    scope: 'family:test',
    start: START,
    input,
    request: 2,
    guard: () => {},
    canShare: () => true,
    fetchCode: async () => { throw Error('must not call network on local QR cache hit'); }
  });
  assert.equal(fetchCount, 1);
  assert.equal(page2.data.posterLoading, false);
  assert.equal(page2.data.posterCanShare, true);
  assert.ok(page2.data.posterPath.includes('-' + (poster.computeLayout({...input, hasCode: true}).height) + '.jpg'));
});
