'use strict';
const calendar = require('./calendar');
const {MEALS, planRecipeIds, planCustomDishes} = require('./meal-plans');
const WIDTH = 600, CARD_HEIGHT = 480, MAX_DEST_HEIGHT = 4000;
const CANVAS_ID = 'weekly-menu-canvas', MASCOT_SRC = '/assets/cute/pocket-mascot.png';
const QR_STORE_KEY = 'baby-bites-week-qr-v1';
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
const SHORT_MEAL = {breakfast: '早', lunch: '午', dinner: '晚'};
const MEAL_STYLES = {
breakfast: {label: '早餐', bg: '#fff1b8', color: '#8a6d2f'},
lunch: {label: '午餐', bg: '#dcf3ec', color: '#276e60'},
dinner: {label: '晚餐', bg: '#e1f3fc', color: '#2b6d8e'}
};
let mascotCacheWx = null, mascotCacheVal = null;
function call(method, options, page) {
return new Promise((resolve, reject) => {
const args = Object.assign({}, options, {success: resolve, fail: reject});
if (page) wx[method](args, page); else wx[method](args);
});
}
function remove(filePath) {
if (!filePath || typeof wx === 'undefined' || typeof wx.getFileSystemManager !== 'function') return;
wx.getFileSystemManager().unlink({filePath, fail() {}});
}
function getCachedQr(scope, start, envVersion) {
if (!scope || !start || !envVersion || typeof wx === 'undefined' ||
typeof wx.getStorageSync !== 'function' || typeof wx.getFileSystemManager !== 'function') return null;
try {
const map = wx.getStorageSync(QR_STORE_KEY);
const entry = map && typeof map === 'object' ? map[scope + '|' + envVersion + '|' + start] : null;
if (!entry || typeof entry.codePath !== 'string' || !entry.codePath || !/^[a-f0-9]{32}$/.test(entry.profileId || '')) return null;
const fs = wx.getFileSystemManager();
if (typeof fs.accessSync === 'function') fs.accessSync(entry.codePath);
return entry;
} catch (_) { return null; }
}
async function resolveQr(scope, start, envVersion, code) {
if (!code || typeof code.codeURL !== 'string' || !/^https:\/\/[^\s/@]+(?:\/|$)/.test(code.codeURL)) return null;
if (typeof wx === 'undefined' || typeof wx.downloadFile !== 'function') return {...code, codePath: '', cached: false};
let temp = '';
try {
const dl = await call('downloadFile', {url: code.codeURL, timeout: 15000});
temp = (dl && dl.statusCode === 200 && dl.tempFilePath) || '';
if (!temp) { remove(dl && dl.tempFilePath); return null; }
const userDir = wx.env && wx.env.USER_DATA_PATH;
const fs = typeof wx.getFileSystemManager === 'function' ? wx.getFileSystemManager() : null;
if (code.hasCommittedWeek && scope && userDir && fs && typeof fs.copyFileSync === 'function' && typeof wx.setStorageSync === 'function') {
const dest = userDir + '/wqr-' + envVersion + '-' + start.replace(/-/g, '') + '-' + code.profileId.slice(0, 8) + '.png';
try {
fs.copyFileSync(temp, dest);
remove(temp); temp = '';
const prev = (typeof wx.getStorageSync === 'function' && wx.getStorageSync(QR_STORE_KEY)) || {};
const entries = Object.entries(typeof prev === 'object' && prev ? prev : {});
const key = scope + '|' + envVersion + '|' + start;
const filtered = entries.filter(([k]) => k !== key);
while (filtered.length >= 12) {
const [, old] = filtered.shift();
if (old && old.codePath && old.codePath !== dest) remove(old.codePath);
}
const entry = {codePath: dest, profileId: code.profileId, authorName: code.authorName || '小口袋', start, envVersion, hasCommittedWeek: true};
filtered.push([key, entry]);
wx.setStorageSync(QR_STORE_KEY, Object.fromEntries(filtered));
return {...entry, cached: true};
} catch (_) {}
}
return {...code, codePath: temp, cached: false};
} catch (_) { remove(temp); return null; }
}
function canvasImagePath(value, fallback) {
if (typeof value !== 'string' || !value) return fallback;
return /^(?:\.\/)?assets\//.test(value) ? '/' + value.replace(/^\.\//, '') : value;
}
function estimateWidth(text, fontSize) {
let total = 0;
for (const ch of Array.from(String(text || ''))) total += ch.charCodeAt(0) > 255 ? fontSize : fontSize * 0.58;
return total;
}
function makeMeasurer(ctx, fontSize) {
return value => {
if (ctx && typeof ctx.measureText === 'function') {
try {
if (typeof ctx.setFontSize === 'function') ctx.setFontSize(fontSize);
const measured = ctx.measureText(String(value || ''));
if (measured && Number.isFinite(measured.width) && measured.width > 0) return measured.width;
} catch (_) {}
}
return estimateWidth(value, fontSize);
};
}
function truncateLine(text, maxWidth, measure) {
const value = String(text || '');
if (measure(value) <= maxWidth) return value;
let current = '';
for (const ch of Array.from(value)) {
if (measure(current + ch + '…') > maxWidth) break;
current += ch;
}
return (current || value.slice(0, 1)) + '…';
}
function wrapChars(text, maxWidth, measure) {
const result = [];
let line = '';
for (const ch of Array.from(String(text || ''))) {
if (!line || measure(line + ch) <= maxWidth) { line += ch; continue; }
result.push(line); line = ch;
}
if (line) result.push(line);
return result;
}
function wrapDishes(dishes, maxWidth, measure) {
const clean = (Array.isArray(dishes) ? dishes : []).map(n => String(n || '').trim()).filter(Boolean);
if (!clean.length) return [];
const lines = [];
let current = '';
for (const dish of clean) {
if (!current) {
if (measure(dish) <= maxWidth) current = dish;
else { const parts = wrapChars(dish, maxWidth, measure); lines.push(...parts.slice(0, -1)); current = parts[parts.length - 1] || ''; }
continue;
}
const combined = current + '、' + dish;
if (measure(combined) <= maxWidth) { current = combined; continue; }
lines.push(current);
if (measure(dish) <= maxWidth) current = dish;
else { const parts = wrapChars(dish, maxWidth, measure); lines.push(...parts.slice(0, -1)); current = parts[parts.length - 1] || ''; }
}
if (current) lines.push(current);
return lines;
}
function buildWeekPosterData({nickname, start, state, draft}) {
const validStart = calendar.parseDate(start) ? start : '';
if (!validStart) return null;
const end = calendar.shiftDate(validStart, 6);
const recipes = new Map(((state && state.recipes) || []).map(r => [r.id, r]));
const plans = new Map(((state && state.mealPlans) || []).map(p => [p.id, p]));
const draftMap = Array.isArray(draft) ? new Map(draft.map(item => [item.date + ':' + item.meal, item])) : null;
const days = Array.from({length: 7}, (_, offset) => {
const date = calendar.shiftDate(validStart, offset);
const weekday = WEEKDAYS[calendar.parseDate(date).getDay()];
const meals = MEALS.map(meal => {
const entry = draftMap ? draftMap.get(date + ':' + meal.value) : plans.get('meal-' + date + '-' + meal.value);
const ids = entry ? planRecipeIds(entry) : [], custom = entry ? planCustomDishes(entry) : [];
const dishes = ids.map(id => (recipes.get(id) || {}).name || '').filter(Boolean).concat(custom);
return {meal: meal.value, label: meal.label, dishes};
});
return {date, weekday, dayLabel: calendar.dayLabel(date), meals};
});
return {
nickname: String(nickname || (state && state.nickname) || '宝宝').trim() || '宝宝',
start: validStart, end, rangeLabel: calendar.dayLabel(validStart) + ' — ' + calendar.dayLabel(end), days
};
}
function computeLayout(input, measureDish) {
if (!input || !Array.isArray(input.days) || !input.days.length) throw Error('一周食谱数据不完整，请重试。');
const measure = typeof measureDish === 'function' ? measureDish : text => estimateWidth(text, 16);
const CARD_X = 28, CARD_W = WIDTH - 56, INNER_X = 40, INNER_W = CARD_W - 24;
const DISH_TEXT_X = INNER_X + 76, DISH_MAX_W = INNER_X + INNER_W - DISH_TEXT_X - 14;
const LINE_H = 24, CARD_GAP = 14, hasCode = Boolean(input.hasCode || input.codePath || input.codeURL);
const FOOTER_H = hasCode ? 156 : 60;
let plannedDays = 0, mealCount = 0, dishCount = 0, cursorY = 196;
const cards = input.days.map(day => {
const date = day.date || '', parsed = calendar.parseDate(date);
const weekday = day.weekday || (parsed ? WEEKDAYS[parsed.getDay()] : '');
const dayText = day.dayLabel || (parsed ? calendar.dayLabel(date) : date);
const plannedMeals = (Array.isArray(day.meals) ? day.meals : []).map(meal => {
const lines = wrapDishes(meal.dishes, DISH_MAX_W, measure);
const rawDishes = (Array.isArray(meal.dishes) ? meal.dishes : []).map(v => String(v || '').trim()).filter(Boolean);
return {meal: meal.meal, label: meal.label || (MEAL_STYLES[meal.meal] && MEAL_STYLES[meal.meal].label) || '',
rawDishes, lines, dishCount: rawDishes.length};
}).filter(meal => meal.lines.length > 0);
if (!plannedMeals.length) {
const card = {date, weekday, dayText, empty: true, dishCount: 0, x: CARD_X, y: cursorY, w: CARD_W, h: 48, rows: []};
cursorY += 48 + CARD_GAP;
return card;
}
plannedDays += 1;
let dayDishCount = 0, innerY = 0;
const rows = plannedMeals.map(meal => {
mealCount += 1; dishCount += meal.dishCount; dayDishCount += meal.dishCount;
const rowH = Math.max(38, meal.lines.length * LINE_H + 16);
const row = {...meal, offsetY: innerY, h: rowH};
innerY += rowH;
return row;
});
const cardH = 44 + innerY + 12;
const card = {date, weekday, dayText, empty: false, dishCount: dayDishCount, x: CARD_X, y: cursorY, w: CARD_W, h: cardH,
innerX: INNER_X, innerY: cursorY + 44, innerW: INNER_W, innerH: innerY, dishTextX: DISH_TEXT_X, lineH: LINE_H, rows};
cursorY += cardH + CARD_GAP;
return card;
});
if (!dishCount) throw Error('先安排至少一道菜，再生成食谱图。');
const totalHeight = cursorY + FOOTER_H;
const scale = Math.min(2, MAX_DEST_HEIGHT / totalHeight);
const nickname = String(input.nickname || '宝宝').trim() || '宝宝';
const rangeLabel = input.rangeLabel || (calendar.parseDate(input.start) && calendar.parseDate(input.end)
? calendar.dayLabel(input.start) + ' — ' + calendar.dayLabel(input.end) : '');
return {
width: WIDTH, height: totalHeight, destWidth: Math.round(WIDTH * scale), destHeight: Math.round(totalHeight * scale),
title: nickname + '的一周食谱', rangeLabel, summary: '共安排 ' + plannedDays + ' 天 · ' + mealCount + ' 餐 · ' + dishCount + ' 道菜',
plannedDays, mealCount, dishCount, cards, footerY: cursorY, hasCode
};
}
function roundRect(ctx, x, y, w, h, r) {
const radius = Math.min(r, w / 2, h / 2);
ctx.beginPath(); ctx.moveTo(x + radius, y); ctx.lineTo(x + w - radius, y);
ctx.quadraticCurveTo(x + w, y, x + w, y + radius); ctx.lineTo(x + w, y + h - radius);
ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h); ctx.lineTo(x + radius, y + h);
ctx.quadraticCurveTo(x, y + h, x, y + h - radius); ctx.lineTo(x, y + radius);
ctx.quadraticCurveTo(x, y, x + radius, y); ctx.closePath();
}
function fillRoundRect(ctx, x, y, w, h, r, fill, stroke) {
roundRect(ctx, x, y, w, h, r);
if (fill) { ctx.setFillStyle(fill); ctx.fill(); }
if (stroke) { ctx.setStrokeStyle(stroke); ctx.setLineWidth(1); ctx.stroke(); }
}
function circle(ctx, x, y, radius, color) {
ctx.setFillStyle(color); ctx.beginPath(); ctx.arc(x, y, radius, 0, Math.PI * 2); ctx.fill();
}
async function loadMascot(guard) {
if (typeof wx !== 'undefined' && mascotCacheWx === wx && mascotCacheVal) { guard(); return mascotCacheVal; }
try {
const info = await call('getImageInfo', {src: MASCOT_SRC});
guard();
const path = canvasImagePath(info.path, MASCOT_SRC);
if (path) {
mascotCacheWx = wx; mascotCacheVal = {...info, path};
return mascotCacheVal;
}
} catch (_) { guard(); }
return null;
}
function drawBanner(ctx, layout, mascot) {
const sky = ctx.createLinearGradient(0, 0, WIDTH, 180);
sky.addColorStop(0, '#73c6e8'); sky.addColorStop(1, '#eff8f8');
ctx.setFillStyle(sky); ctx.fillRect(0, 0, WIDTH, 178);
circle(ctx, 532, 42, 26, '#fff1b8');
[[44, 42, 14], [62, 36, 19], [81, 43, 14], [452, 66, 12], [468, 60, 16], [485, 67, 12]]
.forEach(([x, y, radius]) => circle(ctx, x, y, radius, 'rgba(255,255,255,0.88)'));
ctx.setFillStyle('rgba(85,187,164,0.36)'); ctx.beginPath();
ctx.moveTo(0, 124); ctx.quadraticCurveTo(160, 92, 360, 178); ctx.lineTo(0, 178); ctx.closePath(); ctx.fill();
ctx.setFillStyle('#55bba4'); ctx.beginPath();
ctx.moveTo(WIDTH, 114); ctx.quadraticCurveTo(468, 118, 290, 178); ctx.lineTo(WIDTH, 178); ctx.closePath(); ctx.fill();
ctx.setFillStyle('#ffffff'); ctx.beginPath();
ctx.moveTo(0, 170); ctx.quadraticCurveTo(WIDTH / 2, 148, WIDTH, 170); ctx.lineTo(WIDTH, 192); ctx.lineTo(0, 192); ctx.closePath(); ctx.fill();
const textX = mascot ? 116 : 32;
if (mascot) {
circle(ctx, 68, 86, 36, '#ffffff');
ctx.save(); ctx.beginPath(); ctx.arc(68, 86, 31, 0, Math.PI * 2); ctx.clip();
ctx.drawImage(mascot.path, 37, 55, 62, 62); ctx.restore();
}
const titleMeasure = makeMeasurer(ctx, 25);
ctx.setTextAlign('left'); ctx.setFillStyle('#244249'); ctx.setFontSize(25);
ctx.fillText(truncateLine(layout.title, WIDTH - textX - 32, titleMeasure), textX, 70);
if (layout.rangeLabel) { ctx.setFillStyle('#345158'); ctx.setFontSize(15); ctx.fillText(layout.rangeLabel, textX, 98); }
const summaryMeasure = makeMeasurer(ctx, 13);
const summaryW = Math.min(WIDTH - textX - 32, Math.ceil(summaryMeasure(layout.summary) + 28));
fillRoundRect(ctx, textX, 112, summaryW, 28, 14, 'rgba(255,255,255,0.94)', '#d5e9ec');
ctx.setFillStyle('#276e60'); ctx.setFontSize(13);
ctx.fillText(truncateLine(layout.summary, summaryW - 20, summaryMeasure), textX + 14, 131);
}
function drawDayCard(ctx, card) {
if (card.empty) {
fillRoundRect(ctx, card.x, card.y, card.w, card.h, 14, '#f7fbfb', '#e3eff1');
fillRoundRect(ctx, card.x + 14, card.y + 12, 48, 24, 12, '#e3eff1');
ctx.setTextAlign('center'); ctx.setFillStyle('#82969a'); ctx.setFontSize(13); ctx.fillText('周' + card.weekday, card.x + 38, card.y + 29);
ctx.setTextAlign('left'); ctx.setFillStyle('#82969a'); ctx.setFontSize(15); ctx.fillText(card.dayText, card.x + 74, card.y + 30);
ctx.setTextAlign('right'); ctx.setFillStyle('#a7b7bb'); ctx.setFontSize(13); ctx.fillText('自由安排', card.x + card.w - 16, card.y + 29);
return;
}
fillRoundRect(ctx, card.x, card.y, card.w, card.h, 16, '#eff8f8', '#d5e9ec');
fillRoundRect(ctx, card.x + 14, card.y + 10, 48, 24, 12, '#55bba4');
ctx.setTextAlign('center'); ctx.setFillStyle('#153f37'); ctx.setFontSize(13); ctx.fillText('周' + card.weekday, card.x + 38, card.y + 27);
ctx.setTextAlign('left'); ctx.setFillStyle('#345158'); ctx.setFontSize(16); ctx.fillText(card.dayText, card.x + 74, card.y + 28);
ctx.setTextAlign('right'); ctx.setFillStyle('#577479'); ctx.setFontSize(13); ctx.fillText(card.dishCount + ' 道菜', card.x + card.w - 16, card.y + 27);
fillRoundRect(ctx, card.innerX, card.innerY, card.innerW, card.innerH, 12, '#ffffff');
card.rows.forEach((row, rowIndex) => {
const rowTop = card.innerY + row.offsetY;
if (rowIndex > 0) { ctx.setFillStyle('#ebf3f4'); ctx.fillRect(card.innerX + 14, rowTop, card.innerW - 28, 1); }
const style = MEAL_STYLES[row.meal] || {label: row.label, bg: '#eff8f8', color: '#577479'};
fillRoundRect(ctx, card.innerX + 12, rowTop + 9, 52, 22, 11, style.bg);
ctx.setTextAlign('center'); ctx.setFillStyle(style.color); ctx.setFontSize(12); ctx.fillText(style.label, card.innerX + 38, rowTop + 24);
ctx.setTextAlign('left'); ctx.setFillStyle('#345158'); ctx.setFontSize(16);
row.lines.forEach((line, i) => ctx.fillText(line, card.dishTextX, rowTop + 25 + i * card.lineH));
});
}
function drawFooter(ctx, layout, codePath, envVersion) {
if (codePath) {
fillRoundRect(ctx, 28, layout.footerY + 6, WIDTH - 56, 132, 16, '#eff8f8', '#d5e9ec');
fillRoundRect(ctx, 444, layout.footerY + 14, 116, 116, 12, '#ffffff');
ctx.drawImage(codePath, 450, layout.footerY + 20, 104, 104);
ctx.setTextAlign('left');
ctx.setFillStyle('#244249'); ctx.setFontSize(18); ctx.fillText('长按识别小程序码', 48, layout.footerY + 48);
ctx.setFillStyle('#577479'); ctx.setFontSize(14); ctx.fillText('打开「小口袋」查看这周食谱与做法', 48, layout.footerY + 76);
ctx.setFillStyle('#82969a'); ctx.setFontSize(12);
ctx.fillText(envVersion === 'trial' ? '体验版 · 小口袋（需体验权限）'
: envVersion === 'develop' ? '开发版 · 小口袋（需开发权限）' : '小口袋 · 今天辅食吃什么', 48, layout.footerY + 104);
return;
}
ctx.setFillStyle('#e5eff1'); ctx.fillRect(28, layout.footerY + 8, WIDTH - 56, 1);
ctx.setTextAlign('center'); ctx.setFillStyle('#82969a'); ctx.setFontSize(13);
ctx.fillText('小口袋 · 今天辅食吃什么', WIDTH / 2, layout.footerY + 38);
}
function drawShareCard(ctx, layout, mascot) {
ctx.setFillStyle('#ffffff'); ctx.fillRect(0, 0, WIDTH, CARD_HEIGHT);
const sky = ctx.createLinearGradient(0, 0, WIDTH, 84);
sky.addColorStop(0, '#73c6e8'); sky.addColorStop(1, '#eff8f8');
ctx.setFillStyle(sky); ctx.fillRect(0, 0, WIDTH, 84);
circle(ctx, 548, 26, 18, '#fff1b8');
ctx.setFillStyle('#55bba4'); ctx.beginPath();
ctx.moveTo(WIDTH, 48); ctx.quadraticCurveTo(470, 56, 330, 84); ctx.lineTo(WIDTH, 84); ctx.closePath(); ctx.fill();
const tx = mascot ? 78 : 22;
if (mascot) {
circle(ctx, 44, 42, 23, '#ffffff');
ctx.save(); ctx.beginPath(); ctx.arc(44, 42, 20, 0, Math.PI * 2); ctx.clip();
ctx.drawImage(mascot.path, 24, 22, 40, 40); ctx.restore();
}
const mTitle = makeMeasurer(ctx, 20), mSub = makeMeasurer(ctx, 13), mRow = makeMeasurer(ctx, 13);
ctx.setTextAlign('left'); ctx.setFillStyle('#244249'); ctx.setFontSize(20);
ctx.fillText(truncateLine(layout.title, WIDTH - tx - 24, mTitle), tx, 38);
ctx.setFillStyle('#345158'); ctx.setFontSize(13);
ctx.fillText(truncateLine((layout.rangeLabel ? layout.rangeLabel + ' · ' : '') + layout.summary, WIDTH - tx - 24, mSub), tx, 62);
layout.cards.slice(0, 7).forEach((card, idx) => {
const y = 90 + idx * 54;
fillRoundRect(ctx, 18, y, WIDTH - 36, 49, 12, card.empty ? '#f7fbfb' : '#eff8f8', card.empty ? '#e3eff1' : '#d5e9ec');
fillRoundRect(ctx, 28, y + 12, 44, 24, 12, card.empty ? '#e3eff1' : '#55bba4');
ctx.setTextAlign('center'); ctx.setFillStyle(card.empty ? '#82969a' : '#153f37'); ctx.setFontSize(12);
ctx.fillText('周' + card.weekday, 50, y + 29);
ctx.setTextAlign('left');
if (card.empty) {
ctx.setFillStyle('#9db0b4'); ctx.setFontSize(13); ctx.fillText(card.dayText + ' · 自由安排', 84, y + 29);
return;
}
const segs = card.rows.map(r => (SHORT_MEAL[r.meal] || r.label) + '：' + (r.rawDishes || r.lines).join('、'));
ctx.setFillStyle('#345158'); ctx.setFontSize(13);
if (segs.length === 1) {
ctx.fillText(truncateLine(segs[0], 484, mRow), 84, y + 30);
} else {
const first = segs.length === 3 && mRow(segs[0] + '   ' + segs[1]) <= 484 ? segs[0] + '   ' + segs[1] : segs[0];
const second = first === segs[0] ? segs.slice(1).join('   ') : segs[2];
ctx.fillText(truncateLine(first, 484, mRow), 84, y + 21);
ctx.fillText(truncateLine(second, 484, mRow), 84, y + 40);
}
});
}
function waitCanvasResize(fast) {
return new Promise(resolve => {
const finish = () => setTimeout(resolve, fast ? 0 : 24);
if (typeof wx !== 'undefined' && typeof wx.nextTick === 'function') wx.nextTick(finish); else finish();
});
}
async function renderShareCard(page, input, guard = () => {}) {
guard();
const ctx = wx.createCanvasContext(CANVAS_ID, page);
const layout = computeLayout(input, makeMeasurer(ctx, 16));
const mascot = await loadMascot(guard);
guard();
drawShareCard(ctx, layout, mascot);
await new Promise(resolve => ctx.draw(false, resolve));
guard();
const card = await call('canvasToTempFilePath', {
canvasId: CANVAS_ID, x: 0, y: 0, width: WIDTH, height: CARD_HEIGHT,
destWidth: 750, destHeight: 600, fileType: 'jpg', quality: 0.92
}, page);
try { guard(); } catch (error) { remove(card && card.tempFilePath); throw error; }
return (card && card.tempFilePath) || '';
}
async function render(page, input, guard = () => {}) {
let downloadedCode = '';
let codePath = input && typeof input.codePath === 'string' ? input.codePath : '';
try {
guard();
if (!codePath && input && typeof input.codeURL === 'string' && /^https:\/\/[^\s/@]+(?:\/|$)/.test(input.codeURL) &&
typeof wx !== 'undefined' && typeof wx.downloadFile === 'function') {
try {
const dl = await call('downloadFile', {url: input.codeURL, timeout: 15000});
const candidate = dl && dl.tempFilePath ? dl.tempFilePath : '';
if (dl && dl.statusCode === 200 && candidate) { downloadedCode = candidate; codePath = candidate; }
else remove(candidate);
} catch (_) {}
}
const ctx = wx.createCanvasContext(CANVAS_ID, page);
const layout = computeLayout({...input, codeURL: '', codePath: '', hasCode: Boolean(codePath)}, makeMeasurer(ctx, 16));
if (page && typeof page.setData === 'function') {
const sameH = page._lastPosterCanvasH === layout.height;
page._lastPosterCanvasH = layout.height;
page.setData({posterCanvasHeight: layout.height});
await waitCanvasResize(sameH);
guard();
}
const mascot = await loadMascot(guard);
guard();
ctx.setFillStyle('#ffffff'); ctx.fillRect(0, 0, layout.width, layout.height);
drawBanner(ctx, layout, mascot);
layout.cards.forEach(card => drawDayCard(ctx, card));
drawFooter(ctx, layout, codePath, input && input.envVersion);
await new Promise(resolve => ctx.draw(false, resolve));
guard();
const result = await call('canvasToTempFilePath', {
canvasId: CANVAS_ID, x: 0, y: 0, width: layout.width, height: layout.height,
destWidth: layout.destWidth, destHeight: layout.destHeight, fileType: 'jpg', quality: 0.92
}, page);
try { guard(); } catch (error) { remove(result && result.tempFilePath); throw error; }
if (!result || !result.tempFilePath) throw Error('食谱图还未生成，请重试。');
if (input && input.withShareCard && page) {
try {
drawShareCard(ctx, layout, mascot);
await new Promise(resolve => ctx.draw(false, resolve));
const card = await call('canvasToTempFilePath', {
canvasId: CANVAS_ID, x: 0, y: 0, width: WIDTH, height: CARD_HEIGHT,
destWidth: 750, destHeight: 600, fileType: 'jpg', quality: 0.92
}, page);
const sharePath = (card && card.tempFilePath) || '';
if (sharePath) {
try { guard(); page._posterShareImage = sharePath; }
catch (err) { remove(sharePath); remove(result.tempFilePath); throw err; }
}
} catch (err) {
if (err && err.code === 'CANCELLED') throw err;
}
}
return result.tempFilePath;
} finally { remove(downloadedCode); }
}
async function openPagePoster(page, {scope, start, input, canShare, fetchCode, request, guard}) {
const acc = typeof wx !== 'undefined' && typeof wx.getAccountInfoSync === 'function' ? wx.getAccountInfoSync() : null;
const envVersion = (acc && acc.miniProgram && acc.miniProgram.envVersion) || 'release';
const setShare = qr => {
if (qr && qr.hasCommittedWeek && canShare()) page._posterShare = {profileId: qr.profileId, authorName: qr.authorName || '小口袋', start, scope};
};
const finishCard = async () => {
const img = await renderShareCard(page, input, guard).catch(() => '');
if (img) { try { guard(); page._posterShareImage = img; } catch (_) { remove(img); } }
};
const cached = getCachedQr(scope, start, envVersion);
if (cached) {
setShare(cached);
const posterPath = await render(page, {...input, codePath: cached.codePath, envVersion}, guard);
guard();
page.setData({posterPath, posterLoading: false, posterCanShare: Boolean(page._posterShare)});
await finishCard();
if (!page._posterShare) {
Promise.resolve().then(() => fetchCode(start, envVersion)).then(code => {
guard(); setShare(code);
if (page._posterShare) page.setData({posterCanShare: true});
}).catch(() => {});
}
return;
}
const qrTask = Promise.resolve().then(async () => {
const code = await fetchCode(start, envVersion);
return code && code.codeURL ? await resolveQr(scope, start, envVersion, code) : null;
}).catch(() => null);
const quick = await Promise.race([qrTask.then(v => ({done: true, v})), new Promise(r => setTimeout(() => r({done: false}), 100))]);
guard();
if (quick.done) {
const qr = quick.v;
try {
setShare(qr);
const qrOpts = qr ? (qr.codePath ? {codePath: qr.codePath, envVersion} : (qr.codeURL ? {codeURL: qr.codeURL, envVersion} : {})) : {};
const posterPath = await render(page, {...input, ...qrOpts}, guard);
guard();
page.setData({posterPath, posterLoading: false, posterCanShare: Boolean(page._posterShare)});
await finishCard();
} finally { if (qr && qr.codePath && !qr.cached) remove(qr.codePath); }
return;
}
const firstPath = await render(page, input, guard);
guard();
page.setData({posterPath: firstPath, posterLoading: false, posterCanShare: false});
await finishCard();
page._qrUpgradeTask = qrTask.then(async qr => {
if (!qr || (!qr.codePath && !qr.codeURL)) return;
try {
guard(); setShare(qr);
const upgraded = await render(page, {...input, ...(qr.codePath ? {codePath: qr.codePath} : {codeURL: qr.codeURL}), envVersion}, guard);
try { guard(); } catch (e) { remove(upgraded); throw e; }
const prev = page.data.posterPath;
page.setData({posterPath: upgraded, posterCanShare: Boolean(page._posterShare)});
if (prev && prev !== upgraded) remove(prev);
} catch (_) {}
finally { if (qr.codePath && !qr.cached) remove(qr.codePath); }
}).finally(() => { if (request === page._posterRequest) page._qrUpgradeTask = null; });
}
module.exports = {CANVAS_ID, WIDTH, CARD_HEIGHT, MAX_DEST_HEIGHT, wrapDishes, buildWeekPosterData, computeLayout, getCachedQr, resolveQr, render, renderShareCard, openPagePoster, remove};
