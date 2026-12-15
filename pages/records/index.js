const {syncTabBar} = require('../../utils/tab-bar');
const store = require('../../utils/store');
const selectors = require('../../utils/selectors');
const calendar = require('../../utils/calendar');
const mealPlans = require('../../utils/meal-plans');
const {MEALS, validMeal, planId} = mealPlans;
const MAX_DISHES = mealPlans.MAX_DISHES_PER_MEAL || 6, MAX_CUSTOM_LEN = mealPlans.MAX_CUSTOM_DISH_LENGTH || 40;
const QUICK_PRESETS = mealPlans.QUICK_CUSTOM_DISHES || ['水煮蛋', '蒸红薯', '蒸山药', '玉米', '西兰花', '蓝莓', '酸奶', '牛奶'];
const getPlanRecipeIds = mealPlans.planRecipeIds || (p => p && Array.isArray(p.recipeIds) && p.recipeIds.length ? p.recipeIds.slice() : (p && typeof p.recipeId === 'string' && p.recipeId ? [p.recipeId] : []));
const getPlanCustomDishes = mealPlans.planCustomDishes || (p => p && Array.isArray(p.customDishes) ? p.customDishes.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()) : []);
const isValidCustomDish = mealPlans.validCustomDishName || (v => typeof v === 'string' && Boolean(v.trim()) && v.trim().length <= MAX_CUSTOM_LEN && !/[\u0000-\u001f\u007f]/.test(v));
const artNameFor = mealPlans.dishArtName || (n => { const v = String(n || ''); return v.includes('蛋') ? '鸡蛋' : v.includes('薯') ? '土豆' : v; });
const dataset = event => event && event.currentTarget && event.currentTarget.dataset || {};
const scopeOf = () => { const info = store.getSyncInfo(); return info.scopeKey || info.owner || ''; };
Page({
onShareAppMessage() {
if (this._posterShare && this.data.posterVisible && this._posterShare.scope === scopeOf() &&
this._posterShare.start === this.data.weekStart && !store.getSyncInfo().dirty) {
const ps = this._posterShare;
return {title: calendar.dayLabel(ps.start) + ' — ' + calendar.dayLabel(calendar.shiftDate(ps.start, 6)) + ' 一周食谱 · ' + ps.authorName,
path: '/pages/public-meal-plan/index?profileId=' + ps.profileId + '&start=' + ps.start,
imageUrl: this._posterShareImage || this.data.posterPath || '/assets/cute/pocket-mascot.png'};
}
if (this.checkDayShare()) {
const share = this._dayShare;
return {title: calendar.dayLabel(share.date) + '餐单 · ' + share.author.name,
path: '/pages/public-meal-plan/index?profileId=' + share.author.id + '&date=' + share.date,
imageUrl: '/assets/cute/pocket-mascot.png'};
}
return {title: '小口袋 · 今天辅食吃什么', path: '/pages/home/index', imageUrl: '/assets/cute/pocket-mascot.png'};
},
data: {
warning: '', error: '', stats: {logCount: 0, triedCount: 0}, logs: [], legacyLogs: [], recipes: [],
filter: 'all', selectedDate: '', today: '', weekStart: '', days: [], rows: [],
monthLabel: '', selectedLabel: '', latestDate: '', canNextWeek: true, scope: '',
familyActive: false, nickname: '宝宝', plannedCount: 0, plannedDishCount: 0, weekPlannedCount: 0,
planStatus: '', future: false, maxDishes: MAX_DISHES,
dayShareVisible: false, dayShareLoading: false, dayShareError: '', dayShareMeals: [], dayShareLabel: '',
posterVisible: false, posterLoading: false, posterPath: '', posterError: '', savingPoster: false,
posterCanShare: false, albumDenied: false, posterCanvasHeight: 960,
recordPickerVisible: false, pickerMode: 'record', pickerAction: 'replace', pickerMeal: 'breakfast', pickerMealLabel: '早餐',
pickerSearch: '', pickerRecipes: [], pickerSelected: '', pickerSelectedIds: [],
pickerCustomInput: '', pickerCustomTrimmed: '', pickerCustomDishes: [], pickerQuickChips: [], pickerExtraTags: [],
pickerDate: '', savingPlan: false, mealOptions: MEALS,
completeVisible: false, completion: null, completionRating: 0, completionPortion: '', completing: false,
completionRatings: [{value: 1, label: '不太喜欢'}, {value: 2, label: '还不错'}, {value: 3, label: '很喜欢'}],
completionPortions: ['尝了几口', '吃了一些', '吃了大半', '光盘啦'],
filters: [{value: 'all', name: '全部'}, {value: '3', name: '很喜欢'}, {value: '2', name: '还不错'}, {value: '1', name: '不太喜欢'}]
},
onLoad() {
this._disposed = false; this._scope = scopeOf(); this._dayShareRequest = 0; this._posterRequest = 0; this._posterShare = null; this._posterShareImage = '';
this._unsubscribe = store.subscribe(() => { this.checkScope(); this.checkDayShare(); });
},
onShow() { syncTabBar(this); this.refresh(); },
onReady() { syncTabBar(this); },
onUnload() {
this._disposed = true; this._dayShareRequest++; this._dayShare = null;
this.disposeWeekPoster(true);
if (this._unsubscribe) this._unsubscribe();
},
checkScope() {
if (this._disposed) return false;
const scope = scopeOf();
if (this._scope === undefined) this._scope = scope;
if (scope !== this._scope) {
this._dayShareRequest++; this._dayShare = null;
this.disposeWeekPoster(true);
this._scope = scope; this._pickerBase = null; this._pendingScope = null;
this._pickerReplaceId = ''; this._pickerReplaceCustom = '';
this.setData({recordPickerVisible: false, completeVisible: false, completion: null,
pickerRecipes: [], pickerSearch: '', pickerSelected: '', pickerSelectedIds: [],
pickerCustomInput: '', pickerCustomTrimmed: '', pickerCustomDishes: [], pickerQuickChips: [], pickerExtraTags: [],
selectedDate: '', filter: 'all', error: '', savingPlan: false, completing: false,
dayShareVisible: false, dayShareLoading: false, dayShareMeals: [], dayShareError: '',
posterVisible: false, posterLoading: false, posterPath: '', posterError: '', posterCanShare: false, savingPoster: false, albumDenied: false});
return false;
}
return true;
},
currentEvent(event) {
if (!this.checkScope()) { this.refresh(); return false; }
const displayed = dataset(event).scope;
return displayed === undefined || displayed === scopeOf();
},
refresh() {
if (this._disposed) return;
try {
this.checkScope();
const state = store.getState(), info = store.getSyncInfo(), today = selectors.today();
const followToday = !this.data.selectedDate || this.data.selectedDate === this.data.today;
const selectedDate = followToday ? today : this.data.selectedDate;
if (selectedDate !== this.data.selectedDate && this.data.dayShareVisible) this.closeDayShare();
const start = calendar.weekStart(selectedDate), end = calendar.shiftDate(start, 6);
const allLogs = selectors.listLogs(state, 'all');
const dayLogs = allLogs.filter(log => log.date === selectedDate);
const logs = dayLogs.filter(log => this.data.filter === 'all' || log.rating === Number(this.data.filter));
const recipes = selectors.listRecipes(state, {sort: 'recent'});
const recipeMap = new Map(recipes.map(recipe => [recipe.id, recipe]));
const allPlans = state.mealPlans || [], plans = allPlans.filter(plan => plan.date === selectedDate);
const weekPlannedCount = allPlans.filter(plan => plan.date >= start && plan.date <= end)
.reduce((sum, plan) => sum + getPlanRecipeIds(plan).filter(id => recipeMap.has(id)).length + getPlanCustomDishes(plan).length, 0);
let plannedDishCount = 0;
const rows = MEALS.map(meal => {
const plan = plans.find(item => item.meal === meal.value);
const matching = dayLogs.filter(log => log.meal === meal.value);
const usedLogIds = new Set(), cards = [];
const planIds = plan ? getPlanRecipeIds(plan) : [], customList = plan ? getPlanCustomDishes(plan) : [];
planIds.forEach(recipeId => {
if (!recipeMap.has(recipeId)) return;
plannedDishCount += 1;
const done = matching.find(log => !usedLogIds.has(log.id) && log.recipeId === recipeId);
if (done) usedLogIds.add(done.id);
cards.push({key: plan.id + ':' + recipeId, planId: plan.id, recipeId, isCustom: false, recipe: recipeMap.get(recipeId), log: done || null});
});
customList.forEach(customName => {
plannedDishCount += 1;
const done = matching.find(log => !usedLogIds.has(log.id) && log.customDish === customName);
if (done) usedLogIds.add(done.id);
cards.push({key: plan.id + ':custom:' + customName, planId: plan.id, isCustom: true, customName, artName: artNameFor(customName), log: done || null});
});
matching.filter(log => !usedLogIds.has(log.id)).forEach(log => {
if (log.customDish) cards.push({key: log.id, isCustom: true, customName: log.customDish, artName: artNameFor(log.customDish), log});
else if (recipeMap.has(log.recipeId)) cards.push({key: log.id, recipeId: log.recipeId, isCustom: false, recipe: recipeMap.get(log.recipeId), log});
});
const slotTotal = planIds.length + customList.length;
return {...meal, cards, plannedDishCount: slotTotal, canAddPlan: slotTotal < MAX_DISHES};
});
const familyActive = !!(info.scope && info.scope.kind === 'family');
this.setData({today, selectedDate, weekStart: start,
days: calendar.weekDays(start, selectedDate, today, allLogs.map(log => log.date).concat(allPlans.map(plan => plan.date))),
monthLabel: start.slice(0, 4) + ' 年 ' + calendar.monthLabel(start), selectedLabel: calendar.dayLabel(selectedDate),
canNextWeek: !!calendar.shiftDate(start, 7), latestDate: allLogs.length ? allLogs[0].date : '',
future: selectedDate > today, logs, legacyLogs: logs.filter(log => !validMeal(log.meal)), rows,
stats: calendar.weeklyStats(allLogs, today), recipes, warning: store.getWarning(),
familyActive, nickname: state.nickname || '宝宝', plannedCount: plans.length, plannedDishCount, weekPlannedCount, scope: this._scope,
planStatus: plans.length ? (familyActive ? '家庭餐单' : '我的餐单') + (info.dirty ? ' · 待同步' : ' · 已确认') : ''});
if (this.data.recordPickerVisible) this.filterPicker();
} catch (error) { wx.showToast({title: error.message || '暂时无法读取餐单', icon: 'none'}); }
},
chooseFilter(event) {
const filter = String(dataset(event).value === undefined ? event.detail.value : dataset(event).value);
if (!this.data.filters.some(item => item.value === filter)) return;
this.setData({filter}); this.refresh();
},
chooseDay(event) {
const date = dataset(event).date;
if (!calendar.parseDate(date) || !this.currentEvent(event)) return;
this.closeRecordPicker(); this.closeCompletion(); this.closeDayShare();
this.setData({selectedDate: date, filter: 'all', error: ''}); this.refresh();
},
changeCalendarDate(event) { this.chooseDay({currentTarget: {dataset: {date: event.detail.value}}}); },
moveWeek(event) {
const direction = Number(dataset(event).direction);
if (![1, -1].includes(direction)) return;
const date = calendar.shiftDate(this.data.selectedDate, direction * 7);
if (date) this.chooseDay({currentTarget: {dataset: {date}}});
},
previousDay() { this.chooseDay({currentTarget: {dataset: {date: calendar.shiftDate(this.data.selectedDate, -1)}}}); },
viewLatest() { if (this.data.latestDate) this.chooseDay({currentTarget: {dataset: {date: this.data.latestDate}}}); },
resetFilter() { this.setData({filter: 'all'}); this.refresh(); },
goToday() { this.chooseDay({currentTarget: {dataset: {date: selectors.today()}}}); },
selectConfirmedDate(date, scope) {
if (this.checkScope() && scope === scopeOf() && calendar.parseDate(date)) {
if (date !== this.data.selectedDate) this.closeDayShare();
this.setData({selectedDate: date, filter: 'all', error: ''}); this.refresh();
}
},
editWeek() {
if (!this.checkScope()) return;
const today = selectors.today();
const start = this.data.selectedDate < today ? today : this.data.selectedDate;
wx.navigateTo({url: '/pages/meal-plan/index?start=' + start});
},
checkDayShare() {
if (!this._dayShare) return false;
const share = this._dayShare;
const current = !this._disposed && share.scope === scopeOf() && share.date === this.data.selectedDate &&
!store.getSyncInfo().dirty && require('../../utils/public-meal-plans').dayVersion(store.getState(), share.date) === share.localVersion;
if (!current) {
this._dayShare = null;
if (!this._disposed && this.data.dayShareVisible) {
this.setData({dayShareMeals: [], dayShareError: '餐单已有更新，请重新准备分享。'});
}
}
return current;
},
async openDayShare() {
if (!this.checkScope() || this._disposed || this.data.dayShareLoading) return;
const date = this.data.selectedDate;
if (!(store.getState().mealPlans || []).some(plan => plan.date === date)) {
wx.showToast({title: '先安排这一天的餐单', icon: 'none'}); return;
}
const request = ++this._dayShareRequest, scope = scopeOf();
this._dayShare = null;
this.setData({dayShareVisible: true, dayShareLoading: true, dayShareError: '', dayShareMeals: [], dayShareLabel: calendar.dayLabel(date)});
const current = () => !this._disposed && request === this._dayShareRequest && scope === scopeOf() && date === this.data.selectedDate;
try {
const result = await require('../../utils/social').getMealPlanShareLink(date);
if (!current()) return;
this._dayShare = {...result, scope};
if (!this.checkDayShare()) return;
this.setData({dayShareMeals: result.meals.map(meal => {
const list = Array.isArray(meal.recipes) && meal.recipes.length ? meal.recipes : [meal.recipe];
const names = list.filter(Boolean).map(item => item.name).concat(meal.customDishes || []);
return {meal: meal.meal, label: meal.label, name: names.length ? names.join('、') : '菜谱暂不可查看'};
})});
} catch (error) {
if (current()) this.setData({dayShareError: error.userMessage || error.message || '餐单暂时无法分享，请重试。'});
} finally { if (current()) this.setData({dayShareLoading: false}); }
},
closeDayShare() {
this._dayShareRequest++; this._dayShare = null;
this.setData({dayShareVisible: false, dayShareLoading: false, dayShareError: '', dayShareMeals: []});
},
dayShareChange(event) { if (!event.detail.visible) this.closeDayShare(); },
disposeWeekPoster(silent = false) {
this._posterRequest = (this._posterRequest || 0) + 1;
this._posterShare = null; this._qrUpgradeTask = null;
const oldShare = this._posterShareImage; this._posterShareImage = '';
if (this.data.posterPath || oldShare) {
try {
const poster = require('../../utils/weekly-menu-poster');
if (this.data.posterPath) poster.remove(this.data.posterPath);
if (oldShare) poster.remove(oldShare);
} catch (_) {}
}
if (!silent && !this._disposed) {
this.setData({posterVisible: false, posterLoading: false, posterPath: '', posterError: '',
posterCanShare: false, savingPoster: false, albumDenied: false});
}
},
async generateWeekPoster() {
if (!this.checkScope() || this._disposed || this.data.posterLoading) return;
const start = this.data.weekStart || calendar.weekStart(this.data.selectedDate || selectors.today());
if (!this.data.weekPlannedCount) { wx.showToast({title: '本周还没有安排食谱，先去排一周食谱吧', icon: 'none'}); return; }
const poster = require('../../utils/weekly-menu-poster');
if (this.data.posterPath) poster.remove(this.data.posterPath);
if (this._posterShareImage) { poster.remove(this._posterShareImage); this._posterShareImage = ''; }
const request = ++this._posterRequest, scope = scopeOf();
this._posterShare = null; this._qrUpgradeTask = null;
const guard = () => {
if (this._disposed || request !== this._posterRequest || scope !== scopeOf() || !this.checkScope()) {
const error = Error('CANCELLED'); error.code = 'CANCELLED'; throw error;
}
};
this.setData({posterVisible: true, posterLoading: true, posterPath: '', posterError: '',
posterCanShare: false, savingPoster: false, albumDenied: false});
try {
const state = store.getState(), input = poster.buildWeekPosterData({nickname: state.nickname, start, state});
const fetchCode = (st, env) => require('../../utils/social').getWeekShareCode(st, env);
if (typeof poster.openPagePoster === 'function') {
await poster.openPagePoster(this, {scope, start, input, request, guard, fetchCode, canShare: () => !store.getSyncInfo().dirty});
} else {
let codeURL = '';
try {
const code = await fetchCode(start, 'release'); guard();
if (code && code.codeURL) codeURL = code.codeURL;
if (code && code.hasCommittedWeek && !store.getSyncInfo().dirty) this._posterShare = {profileId: code.profileId, authorName: code.authorName || '小口袋', start, scope};
} catch (e) { if (e && e.code === 'CANCELLED') throw e; }
const posterPath = await poster.render(this, {...input, ...(codeURL ? {codeURL, envVersion: 'release'} : {}), withShareCard: true}, guard);
guard();
this.setData({posterPath, posterLoading: false, posterCanShare: Boolean(this._posterShare)});
}
} catch (error) {
if (!this._disposed && request === this._posterRequest && scope === scopeOf() && this.data.posterVisible) {
this.setData({posterLoading: false, posterError: error.message || '一周食谱图暂时无法生成，请重试。'});
}
}
},
closeWeekPoster() { if (!this.data.savingPoster) this.disposeWeekPoster(); },
weekPosterChange(event) { if (!event.detail.visible) this.closeWeekPoster(); },
previewWeekPoster() {
if (this.checkScope() && this.data.posterVisible && this.data.posterPath) {
wx.previewImage({current: this.data.posterPath, urls: [this.data.posterPath]});
}
},
async saveWeekPoster() {
if (!this.checkScope() || !this.data.posterVisible || !this.data.posterPath || this.data.savingPoster) return;
const request = this._posterRequest, scope = scopeOf();
this.setData({savingPoster: true, albumDenied: false, posterError: ''});
if (this._qrUpgradeTask) {
try { await this._qrUpgradeTask; } catch (_) {}
if (this._disposed || request !== this._posterRequest || scope !== scopeOf() || !this.data.posterPath) return;
}
wx.saveImageToPhotosAlbum({
filePath: this.data.posterPath,
success: () => { if (!this._disposed && request === this._posterRequest && scope === scopeOf()) wx.showToast({title: '食谱图已保存', icon: 'success'}); },
fail: error => {
if (this._disposed || request !== this._posterRequest || scope !== scopeOf()) return;
const denied = /auth|deny|denied|authorize|permission/i.test((error && error.errMsg) || '');
this.setData({albumDenied: denied, posterError: denied ? '保存图片需要相册权限，也可以点开图片后长按保存。' : '暂时无法保存，请点开图片后长按保存。'});
},
complete: () => { if (!this._disposed && request === this._posterRequest && scope === scopeOf()) this.setData({savingPoster: false}); }
});
},
albumSettings() { if (this.checkScope() && this.data.albumDenied) wx.openSetting({}); },
openRecordPicker(event) {
if (!this.currentEvent(event) || this.data.selectedDate > selectors.today()) return;
const meal = validMeal(dataset(event).meal) ? dataset(event).meal : 'breakfast';
this.openPicker('record', meal);
},
choosePlan(event) {
const data = dataset(event);
if (!this.currentEvent(event) || !validMeal(data.meal)) return;
this.openPicker('plan', data.meal, data.action === 'add' ? 'add' : 'replace',
typeof data.replace === 'string' ? data.replace : '', typeof data.replaceCustom === 'string' ? data.replaceCustom : '');
},
openPicker(mode, meal, action = 'replace', replaceId = '', replaceCustom = '') {
this._pendingScope = scopeOf();
const id = planId(this.data.selectedDate, meal);
this._pickerBase = (store.getState().mealPlans || []).filter(plan => plan.id === id);
this._pickerReplaceId = replaceId; this._pickerReplaceCustom = replaceCustom;
const existingIds = this._pickerBase.length ? getPlanRecipeIds(this._pickerBase[0]) : [];
const existingCustom = this._pickerBase.length ? getPlanCustomDishes(this._pickerBase[0]) : [];
if (mode === 'plan' && action === 'add' && existingIds.length + existingCustom.length >= MAX_DISHES) {
wx.showToast({title: '每餐最多安排 ' + MAX_DISHES + ' 道菜', icon: 'none'}); return;
}
this.setData({recordPickerVisible: true, pickerMode: mode, pickerAction: action, pickerMeal: meal,
pickerMealLabel: MEALS.find(item => item.value === meal).label, pickerDate: this.data.selectedDate,
pickerSelected: '', pickerSelectedIds: [], pickerCustomInput: '', pickerCustomTrimmed: '', pickerCustomDishes: [],
pickerSearch: '', error: ''});
this.filterPicker();
},
filterPicker() {
const query = this.data.pickerSearch.trim().toLowerCase();
const basePlan = this._pickerBase && this._pickerBase[0];
const existingIds = new Set(basePlan ? getPlanRecipeIds(basePlan) : []);
const existingCustom = new Set(basePlan ? getPlanCustomDishes(basePlan) : []);
const draftedCustom = new Set(this.data.pickerCustomDishes || []);
const selectedSet = new Set(this.data.pickerSelectedIds || []);
if (this.data.pickerSelected) selectedSet.add(this.data.pickerSelected);
const quickSet = new Set(QUICK_PRESETS);
this.setData({
pickerQuickChips: QUICK_PRESETS.map(name => ({name, inMeal: this.data.pickerAction === 'add' && existingCustom.has(name), selected: draftedCustom.has(name)})),
pickerExtraTags: (this.data.pickerCustomDishes || []).filter(name => !quickSet.has(name)),
pickerRecipes: this.data.recipes.filter(r => !query || (r.name + ' ' + r.ingredientText).toLowerCase().includes(query)).map(r => ({
...r, inMeal: this.data.pickerMode === 'plan' && this.data.pickerAction === 'add' && existingIds.has(r.id), selected: selectedSet.has(r.id)
}))
});
},
changePickerSearch(event) { this.setData({pickerSearch: event.detail.value}); this.filterPicker(); },
inputPickerCustom(event) {
const raw = typeof (event && event.detail && event.detail.value) === 'string' ? event.detail.value.slice(0, MAX_CUSTOM_LEN) : '';
this.setData({pickerCustomInput: raw, pickerCustomTrimmed: raw.trim(), error: ''});
},
applyPickerCustom(rawName, toggleWhenSelected = false) {
if (!this.checkScope() || !this.data.recordPickerVisible || this._pendingScope !== scopeOf()) return;
const name = typeof rawName === 'string' ? rawName.trim() : '';
if (!isValidCustomDish(name)) { this.setData({error: '请填写 1–' + MAX_CUSTOM_LEN + ' 个字的菜名。'}); return; }
if (this.data.pickerMode === 'record') {
const date = this.data.pickerDate, meal = this.data.pickerMeal;
if (date > selectors.today()) return;
this.closeRecordPicker();
wx.navigateTo({url: '/pages/record-editor/index?customDish=' + encodeURIComponent(name) + '&date=' + date + '&meal=' + meal});
return;
}
const basePlan = this._pickerBase && this._pickerBase[0];
const existingIds = basePlan ? getPlanRecipeIds(basePlan) : [], existingCustom = basePlan ? getPlanCustomDishes(basePlan) : [];
if (this.data.pickerAction === 'add') {
if (existingCustom.includes(name)) {
this.setData({pickerCustomInput: '', pickerCustomTrimmed: '', error: '「' + name + '」已经在本餐安排里啦。'}); return;
}
const nextCustom = (this.data.pickerCustomDishes || []).slice(), pos = nextCustom.indexOf(name);
if (pos >= 0) { if (toggleWhenSelected) nextCustom.splice(pos, 1); }
else {
if (existingIds.length + existingCustom.length + this.data.pickerSelectedIds.length + nextCustom.length >= MAX_DISHES) {
this.setData({error: '每餐最多安排 ' + MAX_DISHES + ' 道菜。'}); return;
}
nextCustom.push(name);
}
this.setData({pickerCustomDishes: nextCustom, pickerCustomInput: '', pickerCustomTrimmed: '', error: ''});
this.filterPicker(); return;
}
const already = (this.data.pickerCustomDishes || [])[0] === name;
this.setData({pickerCustomDishes: already && toggleWhenSelected ? [] : [name], pickerSelected: '', pickerSelectedIds: [],
pickerCustomInput: '', pickerCustomTrimmed: '', error: ''});
this.filterPicker();
},
addPickerCustom() { this.applyPickerCustom(this.data.pickerCustomInput, false); },
togglePickerQuickCustom(event) { if (this.currentEvent(event)) this.applyPickerCustom(dataset(event).name, true); },
choosePickerMeal(event) {
const meal = dataset(event).meal;
if (!validMeal(meal) || this.data.pickerMode !== 'record') return;
this.setData({pickerMeal: meal, pickerMealLabel: MEALS.find(item => item.value === meal).label});
},
closeRecordPicker() {
if (!this.data.savingPlan) {
this.setData({recordPickerVisible: false, pickerSelected: '', pickerSelectedIds: [],
pickerCustomInput: '', pickerCustomTrimmed: '', pickerCustomDishes: [], pickerSearch: ''});
}
},
recordPickerChange(event) { if (!event.detail.visible) this.closeRecordPicker(); },
selectRecipe(event) {
if (!this.currentEvent(event) || !this.data.recordPickerVisible || this._pendingScope !== scopeOf()) return;
const id = dataset(event).id;
if (!this.data.pickerRecipes.some(r => r.id === id)) return;
if (this.data.pickerMode === 'plan') {
if (this.data.pickerAction === 'add') {
const basePlan = this._pickerBase && this._pickerBase[0];
const existingIds = basePlan ? getPlanRecipeIds(basePlan) : [], existingCustom = basePlan ? getPlanCustomDishes(basePlan) : [];
if (existingIds.includes(id)) { this.setData({error: '这道菜已经在本餐安排里啦。'}); return; }
const selected = this.data.pickerSelectedIds.slice(), pos = selected.indexOf(id);
if (pos >= 0) selected.splice(pos, 1);
else {
if (existingIds.length + existingCustom.length + selected.length + (this.data.pickerCustomDishes || []).length >= MAX_DISHES) {
this.setData({error: '每餐最多安排 ' + MAX_DISHES + ' 道菜。'}); return;
}
selected.push(id);
}
this.setData({pickerSelectedIds: selected, pickerSelected: selected[0] || '', error: ''});
this.filterPicker(); return;
}
this.setData({pickerSelected: id, pickerSelectedIds: [id], pickerCustomDishes: [], error: ''});
this.filterPicker(); return;
}
const date = this.data.pickerDate, meal = this.data.pickerMeal;
if (date > selectors.today()) return;
this.closeRecordPicker();
wx.navigateTo({url: '/pages/record-editor/index?id=' + encodeURIComponent(id) + '&date=' + date + '&meal=' + meal});
},
savePickedPlan() {
const selectedIds = this.data.pickerSelectedIds && this.data.pickerSelectedIds.length
? this.data.pickerSelectedIds.slice() : (this.data.pickerSelected ? [this.data.pickerSelected] : []);
const draftedCustom = (this.data.pickerCustomDishes || []).slice();
const typedPending = this.data.pickerCustomInput ? this.data.pickerCustomInput.trim() : '';
if (typedPending && isValidCustomDish(typedPending) && !draftedCustom.includes(typedPending)) {
if (this.data.pickerAction === 'replace' && !selectedIds.length && !draftedCustom.length) draftedCustom.push(typedPending);
else if (this.data.pickerAction === 'add') draftedCustom.push(typedPending);
}
if (!this.checkScope() || this.data.savingPlan || !this.data.recordPickerVisible || this.data.pickerMode !== 'plan' ||
this._pendingScope !== scopeOf() || (!selectedIds.length && !draftedCustom.length)) return;
this.setData({savingPlan: true, error: ''});
try {
const basePlan = this._pickerBase && this._pickerBase[0];
const existingIds = basePlan ? getPlanRecipeIds(basePlan) : [], existingCustom = basePlan ? getPlanCustomDishes(basePlan) : [];
let nextIds = [], nextCustom = [];
if (this.data.pickerAction === 'add') {
nextIds = existingIds.slice(); nextCustom = existingCustom.slice();
selectedIds.forEach(id => { if (!nextIds.includes(id)) nextIds.push(id); });
draftedCustom.forEach(name => { if (!nextCustom.includes(name)) nextCustom.push(name); });
} else if (this._pickerReplaceId && existingIds.includes(this._pickerReplaceId)) {
nextCustom = existingCustom.slice();
if (selectedIds.length) {
existingIds.forEach(id => { const v = id === this._pickerReplaceId ? selectedIds[0] : id; if (!nextIds.includes(v)) nextIds.push(v); });
} else if (draftedCustom.length) {
nextIds = existingIds.filter(id => id !== this._pickerReplaceId);
if (!nextCustom.includes(draftedCustom[0])) nextCustom.push(draftedCustom[0]);
}
} else if (this._pickerReplaceCustom && existingCustom.includes(this._pickerReplaceCustom)) {
nextIds = existingIds.slice();
if (draftedCustom.length) {
existingCustom.forEach(n => { const v = n === this._pickerReplaceCustom ? draftedCustom[0] : n; if (!nextCustom.includes(v)) nextCustom.push(v); });
} else if (selectedIds.length) {
nextCustom = existingCustom.filter(n => n !== this._pickerReplaceCustom);
if (!nextIds.includes(selectedIds[0])) nextIds.push(selectedIds[0]);
}
} else { nextIds = selectedIds.slice(); nextCustom = draftedCustom.slice(); }
store.saveMealPlans([{date: this.data.pickerDate, meal: this.data.pickerMeal, recipeId: nextIds[0] || '',
...(nextIds.length > 1 ? {recipeIds: nextIds} : {}), ...(nextCustom.length ? {customDishes: nextCustom} : {})}], {expected: this._pickerBase});
this.setData({recordPickerVisible: false, pickerSelected: '', pickerSelectedIds: [],
pickerCustomInput: '', pickerCustomTrimmed: '', pickerCustomDishes: []});
this.refresh(); wx.showToast({title: '已安排', icon: 'success'});
} catch (error) { this.setData({error: error.message || '安排未保存，请重试。'}); }
finally { this.setData({savingPlan: false}); }
},
removePlannedDish(event) {
if (!this.currentEvent(event)) return;
const {id, recipeId, custom} = dataset(event);
const plan = (store.getState().mealPlans || []).find(item => item.id === id);
if (!plan) return;
const ids = getPlanRecipeIds(plan), customList = getPlanCustomDishes(plan);
let remainingIds = ids, remainingCustom = customList;
if (typeof custom === 'string' && custom) {
if (!customList.includes(custom)) return;
remainingCustom = customList.filter(item => item !== custom);
} else {
const target = recipeId || plan.recipeId;
if (!ids.includes(target)) return;
remainingIds = ids.filter(item => item !== target);
}
try {
if (!remainingIds.length && !remainingCustom.length) store.removeMealPlan(plan.id);
else store.saveMealPlans([{date: plan.date, meal: plan.meal, recipeId: remainingIds[0] || '',
...(remainingIds.length > 1 ? {recipeIds: remainingIds} : {}), ...(remainingCustom.length ? {customDishes: remainingCustom} : {})}], {expected: [plan]});
this.setData({error: ''}); this.refresh(); wx.showToast({title: '已移除', icon: 'success'});
} catch (error) { this.setData({error: error.message || '暂时无法移除，请重试。'}); }
},
openCompletion(event) {
if (!this.currentEvent(event) || this.data.future) return;
const data = dataset(event), id = data.id, targetRecipeId = data.recipeId, targetCustom = typeof data.custom === 'string' ? data.custom : '';
const allCards = this.data.rows.reduce((all, row) => all.concat(row.cards), []);
const plan = (store.getState().mealPlans || []).find(item => item.id === id);
if (!plan) return;
if (targetCustom) {
const card = allCards.find(item => item.planId === id && item.isCustom && !item.log && item.customName === targetCustom);
if (!card || !getPlanCustomDishes(plan).includes(card.customName)) return;
this._pendingScope = scopeOf();
this.setData({completeVisible: true, completion: {planId: id, isCustom: true, customName: card.customName, artName: card.artName,
date: plan.date, mealLabel: MEALS.find(item => item.value === plan.meal).label}, completionRating: 0, completionPortion: '', error: ''});
return;
}
const card = allCards.find(item => item.planId === id && !item.isCustom && !item.log && (!targetRecipeId || item.recipe.id === targetRecipeId));
if (!card || !getPlanRecipeIds(plan).includes(card.recipe.id)) return;
this._pendingScope = scopeOf();
this.setData({completeVisible: true, completion: {planId: id, isCustom: false, recipe: card.recipe, date: plan.date,
mealLabel: MEALS.find(item => item.value === plan.meal).label}, completionRating: 0, completionPortion: '', error: ''});
},
rateCompletion(event) {
const value = Number(dataset(event).value);
if (this.data.completing || ![1, 2, 3].includes(value)) return;
this.setData({completionRating: this.data.completionRating === value ? 0 : value});
},
portionCompletion(event) {
const value = dataset(event).value;
if (this.data.completing || !this.data.completionPortions.includes(value)) return;
this.setData({completionPortion: this.data.completionPortion === value ? '' : value});
},
closeCompletion() { if (!this.data.completing) this.setData({completeVisible: false, completion: null}); },
completionChange(event) { if (!event.detail.visible) this.closeCompletion(); },
completeMeal() {
if (!this.checkScope() || this._pendingScope !== scopeOf() || this.data.completing || !this.data.completeVisible || !this.data.completion) return;
this.setData({completing: true, error: ''});
try {
const current = this.data.completion;
store.completeMeal({planId: current.planId, ...(current.isCustom ? {customDish: current.customName} : {recipeId: current.recipe.id}),
rating: this.data.completionRating, portion: this.data.completionPortion, note: ''});
this.setData({completeVisible: false, completion: null}); this.refresh();
wx.showToast({title: '这一餐已完成', icon: 'success'});
} catch (error) { this.setData({error: error.message || '暂未完成，请重试。'}); }
finally { this.setData({completing: false}); }
},
viewRecipe(event) {
const id = dataset(event).id;
if (this.currentEvent(event) && this.data.recipes.some(r => r.id === id)) wx.navigateTo({url: '/pages/detail/index?id=' + encodeURIComponent(id)});
},
supplementCustomDish(event) {
if (!this.currentEvent(event)) return;
const custom = dataset(event).custom;
if (typeof custom !== 'string' || !custom.trim()) return;
wx.navigateTo({url: '/pages/editor/index?customDish=' + encodeURIComponent(custom.trim())});
},
addRecipe() { this.closeRecordPicker(); wx.navigateTo({url: '/pages/editor/index'}); },
goRecipes() { wx.navigateTo({url: '/pages/recipes/index'}); },
editLog(event) {
const id = dataset(event).id;
if (this.currentEvent(event) && store.getState().logs.some(log => log.id === id && log.date === this.data.selectedDate)) {
wx.navigateTo({url: '/pages/record-editor/index?logId=' + encodeURIComponent(id)});
}
}
});
