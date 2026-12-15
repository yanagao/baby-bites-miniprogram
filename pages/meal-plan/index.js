'use strict';
const store = require('../../utils/store');
const selectors = require('../../utils/selectors');
const calendar = require('../../utils/calendar');
const mealPlans = require('../../utils/meal-plans');
const {MEALS, planId} = mealPlans;
const MAX_DISHES = mealPlans.MAX_DISHES_PER_MEAL || 6, MAX_CUSTOM_LEN = mealPlans.MAX_CUSTOM_DISH_LENGTH || 40;
const QUICK_PRESETS = mealPlans.QUICK_CUSTOM_DISHES || ['水煮蛋', '蒸红薯', '蒸山药', '玉米', '西兰花', '蓝莓', '酸奶', '牛奶'];
const getPlanRecipeIds = mealPlans.planRecipeIds || (p => p && Array.isArray(p.recipeIds) && p.recipeIds.length ? p.recipeIds.slice() : (p && typeof p.recipeId === 'string' && p.recipeId ? [p.recipeId] : []));
const getPlanCustomDishes = mealPlans.planCustomDishes || (p => p && Array.isArray(p.customDishes) ? p.customDishes.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()) : []);
const isValidCustomDish = mealPlans.validCustomDishName || (v => typeof v === 'string' && Boolean(v.trim()) && v.trim().length <= MAX_CUSTOM_LEN && !/[\u0000-\u001f\u007f]/.test(v));
const artNameFor = mealPlans.dishArtName || (n => { const v = String(n || ''); return v.includes('蛋') ? '鸡蛋' : v.includes('薯') ? '土豆' : v; });
const scopeKey = info => info.scopeKey || info.owner || '';
const clone = value => JSON.parse(JSON.stringify(value));
const weekday = date => ['日', '一', '二', '三', '四', '五', '六'][calendar.parseDate(date).getDay()];
const dayLabel = date => calendar.dayLabel(date) + ' · 周' + weekday(date);
const choiceKey = entries => JSON.stringify(entries.map(({date, meal, recipeIds, customDishes}) => [date, meal, recipeIds || [], customDishes || []]));
Page({
data: {
start: '', end: '', today: '', rangeLabel: '', selectedDate: '', selectedLabel: '', days: [],
visibleDays: [], wholeWeek: false, count: 0, dishCount: 0, canSave: false, familyActive: false,
error: '', locked: false, saving: false, maxDishes: MAX_DISHES,
pickerVisible: false, pickerMode: 'replace', pickerReplaceKind: 'recipe', pickerReplaceIndex: 0,
pickerTitle: '', pickerCount: 0, search: '', pickerRecipes: [], pickerDate: '', pickerMeal: '', pickerNotice: '',
customInput: '', customInputTrimmed: '', quickCustomChips: [], extraCustomTags: [],
posterVisible: false, posterLoading: false, posterPath: '', posterError: '', savingPoster: false,
posterCanShare: false, albumDenied: false, posterCanvasHeight: 960,
discardVisible: false, discardTitle: '放弃本次安排？', discardText: '尚未确认的餐单不会保存。'
},
onLoad(options = {}) {
const info = store.getSyncInfo();
this._owner = info.owner || ''; this._scope = scopeKey(info); this._disposed = false; this._locked = false;
this._posterRequest = 0; this._posterShare = null;
this._unsubscribe = store.subscribe(next => this.checkScope(next));
const today = selectors.today();
const start = calendar.parseDate(options.start) && options.start >= today ? options.start : calendar.shiftDate(today, 1);
this.setRange(start, options.date);
if (MEALS.some(meal => meal.value === options.meal)) this._initialMeal = options.meal;
},
onReady() {
if (this._initialMeal) {
const meal = this._initialMeal; this._initialMeal = '';
this.openPicker({currentTarget: {dataset: {date: this.data.selectedDate, meal}}});
}
},
onShow() {
if (!this.checkScope()) return;
if (this._pendingCustomDish) {
const target = this._pendingCustomDish;
const match = (store.getState().recipes || []).find(r => r && r.name === target);
if (match) {
this._pendingCustomDish = '';
this.applyPromotedCustomDish({recipeId: match.id, customDish: target, name: match.name});
return;
}
}
this.render();
},
onUnload() {
this._disposed = true; this.disposePoster(true);
if (this._unsubscribe) this._unsubscribe();
},
checkScope(info = store.getSyncInfo()) {
if (this._disposed || this._locked) return false;
if (!this._owner && info.owner && (!info.scope || info.scope.kind === 'personal')) {
this._owner = info.owner; this._scope = scopeKey(info);
}
if (this._owner !== (info.owner || '') || this._scope !== scopeKey(info)) {
this._locked = true; this._draft = []; this._basePlans = []; this._pendingStart = ''; this._pendingCustomDish = '';
this.disposePoster(true);
this.setData({locked: true, saving: false, days: [], visibleDays: [], count: 0, dishCount: 0, canSave: false,
pickerVisible: false, pickerRecipes: [], search: '', customInput: '', customInputTrimmed: '',
quickCustomChips: [], extraCustomTags: [], discardVisible: false, posterCanShare: false,
posterVisible: false, posterLoading: false, posterPath: '', posterError: '', savingPoster: false, albumDenied: false,
error: '家庭或账号已变化，请返回餐单重新安排。'});
this.clearUnloadAlert(); return false;
}
return true;
},
editable() { return this.checkScope() && !this.data.saving && !this._saved; },
setRange(start, selected) {
if (!this.editable() || !calendar.parseDate(start)) return;
this.disposePoster();
const state = store.getState(), end = calendar.shiftDate(start, 6);
this._basePlans = clone((state.mealPlans || []).filter(plan => plan.date >= start && plan.date <= end));
this._draft = [];
for (let offset = 0; offset < 7; offset++) {
const date = calendar.shiftDate(start, offset);
for (const meal of MEALS) {
const existing = this._basePlans.find(plan => plan.id === planId(date, meal.value));
const recipeIds = existing ? getPlanRecipeIds(existing) : [];
const customDishes = existing ? getPlanCustomDishes(existing) : [];
this._draft.push({date, meal: meal.value, recipeId: recipeIds[0] || '', recipeIds, customDishes});
}
}
this._initialChoices = choiceKey(this._draft);
this.setData({start, end, today: selectors.today(),
selectedDate: calendar.parseDate(selected) && selected >= start && selected <= end ? selected : start,
rangeLabel: calendar.dayLabel(start) + ' — ' + calendar.dayLabel(end), error: '', pickerVisible: false, search: ''});
this.render(); this.updateUnloadAlert();
},
isDishCompleted(state, date, meal, recipeId) {
return !!recipeId && state.logs.some(log => log.date === date && log.meal === meal && log.recipeId === recipeId);
},
isCustomDishCompleted(state, date, meal, name) {
return !!name && state.logs.some(log => log.date === date && log.meal === meal && log.customDish === name);
},
isCompleted(state, item) {
const ids = item && Array.isArray(item.recipeIds) ? item.recipeIds : item && item.recipeId ? [item.recipeId] : [];
const custom = item && Array.isArray(item.customDishes) ? item.customDishes : [];
return (ids.length + custom.length) > 0 &&
ids.every(recipeId => this.isDishCompleted(state, item.date, item.meal, recipeId)) &&
custom.every(name => this.isCustomDishCompleted(state, item.date, item.meal, name));
},
totalSlotCount(item) { return item ? (item.recipeIds ? item.recipeIds.length : 0) + (item.customDishes ? item.customDishes.length : 0) : 0; },
render() {
if (!this.checkScope() || !this._draft) return;
const state = store.getState(), recipes = selectors.listRecipes(state, {sort: 'recent'});
const recipeMap = new Map(recipes.map(recipe => [recipe.id, recipe]));
const days = Array.from({length: 7}, (_, offset) => {
const date = calendar.shiftDate(this.data.start, offset);
const meals = this._draft.filter(item => item.date === date).map(item => {
const customList = item.customDishes || [];
const recipeDishes = item.recipeIds.map((recipeId, index) => ({
kind: 'recipe', key: 'recipe:' + recipeId, rowIndex: index, index, recipeId,
recipe: recipeMap.get(recipeId) || null, missing: !recipeMap.has(recipeId),
completed: this.isDishCompleted(state, item.date, item.meal, recipeId)
}));
const customDishesView = customList.map((name, customIndex) => ({
kind: 'custom', key: 'custom:' + name, rowIndex: recipeDishes.length + customIndex,
index: customIndex, customName: name, artName: artNameFor(name),
completed: this.isCustomDishCompleted(state, item.date, item.meal, name)
}));
const dishes = recipeDishes.concat(customDishesView);
const validCount = recipeDishes.filter(d => d.recipe).length + customDishesView.length;
return {
...item, id: planId(item.date, item.meal), label: MEALS.find(m => m.value === item.meal).label,
dishes, dishCount: validCount, canAdd: dishes.length < MAX_DISHES,
recipe: recipeDishes[0] ? recipeDishes[0].recipe : null,
missing: recipeDishes.some(d => d.missing),
completed: recipeDishes.length > 0 && !customDishesView.length && recipeDishes.every(d => d.completed)
};
});
const count = meals.filter(m => m.dishCount > 0).length;
const dishCount = meals.reduce((sum, m) => sum + m.dishCount, 0);
return {date, day: Number(date.slice(-2)), weekday: weekday(date), label: dayLabel(date),
selected: date === this.data.selectedDate, meals, count, dishCount};
});
const info = store.getSyncInfo();
const count = days.reduce((sum, day) => sum + day.count, 0);
const dishCount = days.reduce((sum, day) => sum + day.dishCount, 0);
const hasRemovals = (this._basePlans || []).some(base => {
const entry = this._draft.find(item => planId(item.date, item.meal) === base.id);
return !entry || !this.totalSlotCount(entry);
});
this.setData({today: selectors.today(), days, visibleDays: this.data.wholeWeek ? days : days.filter(day => day.selected),
count, dishCount, canSave: count > 0 || hasRemovals, selectedLabel: dayLabel(this.data.selectedDate),
familyActive: !!(info.scope && info.scope.kind === 'family')});
if (this.data.pickerVisible) this.filterRecipes();
},
chooseDay(event) {
if (!this.editable()) return;
const date = event.currentTarget.dataset.date;
if (!this.data.days.some(day => day.date === date)) return;
this.setData({selectedDate: date, wholeWeek: false}); this.render();
},
toggleWeek() { if (this.editable()) { this.setData({wholeWeek: !this.data.wholeWeek}); this.render(); } },
changeStart(event) {
if (!this.editable()) return;
const start = event.detail.value;
if (!calendar.parseDate(start) || start < selectors.today() || start === this.data.start) return;
if (this.dirty()) {
this._pendingStart = start;
this.setData({discardVisible: true, discardTitle: '更换安排日期？', discardText: '当前未确认的安排会丢弃，已确认的餐单会保留。'});
} else this.setRange(start);
},
openPicker(event) {
if (!this.editable()) return;
const {date, meal, mode, kind, index} = event.currentTarget.dataset;
const item = this._draft.find(entry => entry.date === date && entry.meal === meal);
if (!item) return;
const state = store.getState(), pickerMode = mode === 'add' ? 'add' : 'replace';
const replaceKind = kind === 'custom' ? 'custom' : 'recipe', replaceIndex = index === undefined ? 0 : Number(index);
if (pickerMode === 'replace') {
if (replaceKind === 'custom') {
const targetName = item.customDishes && item.customDishes[replaceIndex];
if (targetName && this.isCustomDishCompleted(state, date, meal, targetName)) return;
} else {
const targetId = item.recipeIds[replaceIndex];
if (targetId && this.isDishCompleted(state, date, meal, targetId)) return;
if (!targetId && this.isCompleted(state, item)) return;
}
} else if (this.totalSlotCount(item) >= MAX_DISHES) {
wx.showToast({title: '每餐最多安排 ' + MAX_DISHES + ' 道菜', icon: 'none'}); return;
}
this.setData({pickerVisible: true, pickerMode, pickerReplaceKind: replaceKind, pickerReplaceIndex: replaceIndex,
pickerDate: date, pickerMeal: meal, pickerCount: this.totalSlotCount(item), search: '', customInput: '',
customInputTrimmed: '', error: '', pickerNotice: '', pickerTitle: dayLabel(date) + ' · ' + MEALS.find(e => e.value === meal).label});
this.filterRecipes();
},
filterRecipes() {
const state = store.getState();
const item = this._draft && this._draft.find(e => e.date === this.data.pickerDate && e.meal === this.data.pickerMeal);
const chosen = new Set(item ? item.recipeIds : []), customSet = new Set(item && item.customDishes ? item.customDishes : []);
const quickSet = new Set(QUICK_PRESETS);
const quickCustomChips = QUICK_PRESETS.map(name => ({name, selected: customSet.has(name)}));
const extraCustomTags = (item && item.customDishes ? item.customDishes : []).filter(name => !quickSet.has(name));
const pickerRecipes = selectors.listRecipes(state, {search: this.data.search, sort: 'recent'}).map(recipe => ({
...recipe, selected: chosen.has(recipe.id),
locked: chosen.has(recipe.id) && this.isDishCompleted(state, this.data.pickerDate, this.data.pickerMeal, recipe.id)
}));
this.setData({pickerRecipes, quickCustomChips, extraCustomTags, pickerCount: this.totalSlotCount(item)});
},
searchRecipes(event) {
if (!this.editable()) return;
this.setData({search: typeof event.detail.value === 'string' ? event.detail.value.slice(0, 60) : ''}); this.filterRecipes();
},
inputCustomDish(event) {
if (!this.editable()) return;
const raw = typeof (event && event.detail && event.detail.value) === 'string' ? event.detail.value.slice(0, MAX_CUSTOM_LEN) : '';
this.setData({customInput: raw, customInputTrimmed: raw.trim(), pickerNotice: ''});
},
applyCustomDishChoice(rawName, toggleWhenPresent = false) {
if (!this.editable() || !this.data.pickerVisible) return;
const name = typeof rawName === 'string' ? rawName.trim() : '';
if (!isValidCustomDish(name)) { this.setData({pickerNotice: '请填写 1–' + MAX_CUSTOM_LEN + ' 个字的菜名。'}); return; }
const item = this._draft.find(e => e.date === this.data.pickerDate && e.meal === this.data.pickerMeal);
if (!item) { this.closePicker(); this.render(); return; }
item.customDishes = item.customDishes || [];
if (this.data.pickerMode === 'add') {
const existingIdx = item.customDishes.indexOf(name);
if (existingIdx >= 0) {
if (toggleWhenPresent) {
if (this.isCustomDishCompleted(store.getState(), item.date, item.meal, name)) {
this.setData({pickerNotice: '这道菜已记录用餐，不能取消选择。'}); return;
}
item.customDishes.splice(existingIdx, 1);
this.setData({customInput: '', customInputTrimmed: '', pickerNotice: ''});
this.render(); this.updateUnloadAlert();
} else this.setData({customInput: '', customInputTrimmed: '', pickerNotice: '「' + name + '」已在本餐中。'});
return;
}
if (this.totalSlotCount(item) >= MAX_DISHES) { this.setData({pickerNotice: '每餐最多安排 ' + MAX_DISHES + ' 道菜。'}); return; }
item.customDishes.push(name);
this.setData({customInput: '', customInputTrimmed: '', pickerNotice: ''});
this.render(); this.updateUnloadAlert();
return;
}
const state = store.getState();
const idx = Number.isInteger(this.data.pickerReplaceIndex) && this.data.pickerReplaceIndex >= 0 ? this.data.pickerReplaceIndex : 0;
if (this.data.pickerReplaceKind === 'custom') {
if (idx < item.customDishes.length) {
const dup = item.customDishes.indexOf(name);
if (dup >= 0 && dup !== idx) item.customDishes.splice(idx, 1); else item.customDishes[idx] = name;
} else if (!item.customDishes.includes(name) && this.totalSlotCount(item) < MAX_DISHES) item.customDishes.push(name);
} else {
const targetId = item.recipeIds[idx];
if (targetId && this.isDishCompleted(state, item.date, item.meal, targetId)) { this.closePicker(); this.render(); return; }
if (idx < item.recipeIds.length) item.recipeIds.splice(idx, 1);
if (!item.customDishes.includes(name)) item.customDishes.push(name);
item.recipeId = item.recipeIds[0] || '';
}
this.closePicker(); this.render(); this.updateUnloadAlert();
},
addCustomDish() { this.applyCustomDishChoice(this.data.customInput, false); },
toggleQuickCustomDish(event) {
this.applyCustomDishChoice(event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.name, true);
},
closePicker() {
if (!this.data.saving) {
this.setData({pickerVisible: false, search: '', customInput: '', customInputTrimmed: '',
pickerRecipes: [], quickCustomChips: [], extraCustomTags: [], pickerNotice: ''});
}
},
pickerChange(event) { if (!event.detail.visible) this.closePicker(); },
selectRecipe(event) {
if (!this.editable() || !this.data.pickerVisible) return;
const id = event.currentTarget.dataset.id, state = store.getState();
if (!state.recipes.some(r => r.id === id)) { this.setData({error: '这道菜谱已被移除，请重新选择。'}); return; }
const item = this._draft.find(e => e.date === this.data.pickerDate && e.meal === this.data.pickerMeal);
if (!item) { this.closePicker(); this.render(); return; }
if (this.data.pickerMode === 'add') {
const existingIndex = item.recipeIds.indexOf(id);
if (existingIndex >= 0) {
if (this.isDishCompleted(state, item.date, item.meal, id)) { this.setData({pickerNotice: '这道菜已记录用餐，不能取消选择。'}); return; }
item.recipeIds.splice(existingIndex, 1);
} else {
if (this.totalSlotCount(item) >= MAX_DISHES) { this.setData({pickerNotice: '每餐最多安排 ' + MAX_DISHES + ' 道菜。'}); return; }
item.recipeIds.push(id);
}
item.recipeId = item.recipeIds[0] || '';
this.setData({pickerNotice: ''}); this.render(); this.updateUnloadAlert();
return;
}
const replaceIndex = Number.isInteger(this.data.pickerReplaceIndex) && this.data.pickerReplaceIndex >= 0 ? this.data.pickerReplaceIndex : 0;
if (this.data.pickerReplaceKind === 'custom') {
if (item.customDishes && replaceIndex < item.customDishes.length) item.customDishes.splice(replaceIndex, 1);
if (!item.recipeIds.includes(id) && this.totalSlotCount(item) < MAX_DISHES) item.recipeIds.push(id);
item.recipeId = item.recipeIds[0] || '';
this.closePicker(); this.render(); this.updateUnloadAlert();
return;
}
const targetId = item.recipeIds[replaceIndex];
if (targetId && this.isDishCompleted(state, item.date, item.meal, targetId)) { this.closePicker(); this.render(); return; }
if (!item.recipeIds.length) {
if (this.totalSlotCount(item) >= MAX_DISHES) { this.setData({pickerNotice: '每餐最多安排 ' + MAX_DISHES + ' 道菜。'}); return; }
item.recipeIds = [id];
} else if (replaceIndex < item.recipeIds.length) {
const duplicate = item.recipeIds.indexOf(id);
if (duplicate >= 0 && duplicate !== replaceIndex) {
if (this.isDishCompleted(state, item.date, item.meal, id)) { this.setData({pickerNotice: '这道菜已在本餐中，请选择其他菜谱。'}); return; }
item.recipeIds.splice(replaceIndex, 1);
} else item.recipeIds[replaceIndex] = id;
} else if (!item.recipeIds.includes(id) && this.totalSlotCount(item) < MAX_DISHES) item.recipeIds.push(id);
item.recipeId = item.recipeIds[0] || '';
this.closePicker(); this.render(); this.updateUnloadAlert();
},
removeDish(event) {
if (!this.editable()) return;
const {date, meal, kind, index} = event.currentTarget.dataset;
const item = this._draft.find(e => e.date === date && e.meal === meal);
const idx = Number(index);
if (!item || !Number.isInteger(idx) || idx < 0) return;
if (kind === 'custom') {
if (!item.customDishes || idx >= item.customDishes.length) return;
if (this.isCustomDishCompleted(store.getState(), date, meal, item.customDishes[idx])) return;
item.customDishes.splice(idx, 1);
} else {
if (idx >= item.recipeIds.length) return;
if (this.isDishCompleted(store.getState(), date, meal, item.recipeIds[idx])) return;
item.recipeIds.splice(idx, 1); item.recipeId = item.recipeIds[0] || '';
}
this.setData({error: ''}); this.render(); this.updateUnloadAlert();
},
viewRecipe(event) {
if (!this.editable()) return;
const id = event.currentTarget.dataset.id;
if (store.getRecipe(id)) wx.navigateTo({url: '/pages/detail/index?id=' + encodeURIComponent(id)});
},
applyPromotedCustomDish(payload) {
if (!this.editable() || !this._draft || !payload || !payload.recipeId) return;
const state = store.getState();
if (!(state.recipes || []).some(item => item.id === payload.recipeId)) return;
const targets = new Set([payload.customDish, payload.name].filter(Boolean));
if (!targets.size) return;
this._basePlans = clone((state.mealPlans || []).filter(plan => plan.date >= this.data.start && plan.date <= this.data.end));
let changed = false;
for (const slot of this._draft) {
const custom = slot.customDishes || [];
if (!custom.some(name => targets.has(name))) continue;
slot.customDishes = custom.filter(name => !targets.has(name));
if (!slot.recipeIds.includes(payload.recipeId)) slot.recipeIds.push(payload.recipeId);
slot.recipeId = slot.recipeIds[0] || '';
changed = true;
}
if (changed) {
const baseDraft = [];
for (let offset = 0; offset < 7; offset++) {
const date = calendar.shiftDate(this.data.start, offset);
for (const meal of MEALS) {
const existing = this._basePlans.find(plan => plan.id === planId(date, meal.value));
const recipeIds = existing ? getPlanRecipeIds(existing) : [];
const customDishes = existing ? getPlanCustomDishes(existing) : [];
baseDraft.push({date, meal: meal.value, recipeId: recipeIds[0] || '', recipeIds, customDishes});
}
}
this._initialChoices = choiceKey(baseDraft);
this.render(); this.updateUnloadAlert();
}
},
supplementCustomDish(event) {
if (!this.editable()) return;
const {date, meal, index, custom} = event.currentTarget.dataset;
let customName = typeof custom === 'string' ? custom.trim() : '';
if (!customName && date && meal) {
const item = this._draft.find(e => e.date === date && e.meal === meal), idx = Number(index);
if (item && item.customDishes && Number.isInteger(idx) && idx >= 0 && idx < item.customDishes.length) customName = item.customDishes[idx];
}
if (!isValidCustomDish(customName)) return;
this._pendingCustomDish = customName;
wx.navigateTo({url: '/pages/editor/index?customDish=' + encodeURIComponent(customName),
events: {customDishPromoted: payload => { this._pendingCustomDish = ''; this.applyPromotedCustomDish(payload); }}});
},
dirty() { return !!this._draft && choiceKey(this._draft) !== this._initialChoices; },
updateUnloadAlert() {
const dirty = this.dirty();
if (dirty === this._alertEnabled) return;
this._alertEnabled = dirty;
if (dirty && wx.enableAlertBeforeUnload) wx.enableAlertBeforeUnload({message: '餐单尚未确认，离开会丢弃本次安排。', fail() {}});
else this.clearUnloadAlert();
},
clearUnloadAlert() { this._alertEnabled = false; if (wx.disableAlertBeforeUnload) wx.disableAlertBeforeUnload({fail() {}}); },
save() {
if (!this.editable()) return;
const entries = this._draft.filter(item => this.totalSlotCount(item) > 0).map(item => ({
date: item.date, meal: item.meal, recipeId: item.recipeIds[0] || '',
...(item.recipeIds.length > 1 ? {recipeIds: item.recipeIds.slice()} : {}),
...(item.customDishes && item.customDishes.length ? {customDishes: item.customDishes.slice()} : {})
}));
const activeIds = new Set(entries.map(item => planId(item.date, item.meal)));
const removeIds = (this._basePlans || []).map(plan => plan.id).filter(id => !activeIds.has(id));
if (!entries.length && !removeIds.length) { this.setData({error: '先选择至少一餐，再确认餐单。'}); return; }
this.setData({saving: true, error: ''});
try {
if (!this.checkScope()) return;
const options = {expected: clone(this._basePlans), ...(removeIds.length ? {removeIds} : {})};
store.saveMealPlans(clone(entries), options);
if (!this.checkScope()) return;
this._saved = true; this._initialChoices = choiceKey(this._draft); this.clearUnloadAlert();
const pages = getCurrentPages(), previous = pages[pages.length - 2];
const confirmedDate = entries.some(e => e.date === this.data.selectedDate)
? this.data.selectedDate : (entries[0] ? entries[0].date : this.data.selectedDate);
if (previous && previous.route === 'pages/records/index' && previous._scope === this._scope &&
typeof previous.selectConfirmedDate === 'function') previous.selectConfirmedDate(confirmedDate, this._scope);
wx.showToast({title: '餐单已确认', icon: 'success'}); this.leave();
} catch (error) { if (this.checkScope()) this.setData({error: error.message || '餐单未保存，请重试。'}); }
finally { if (!this._disposed && !this._locked) this.setData({saving: false}); }
},
disposePoster(silent = false) {
this._posterRequest = (this._posterRequest || 0) + 1;
this._posterShare = null; this._qrUpgradeTask = null;
const oldShare = this._posterShareImage; this._posterShareImage = '';
const oldPath = this.data.posterPath;
if (oldPath || oldShare) {
try {
const poster = require('../../utils/weekly-menu-poster');
if (oldPath) poster.remove(oldPath);
if (oldShare) poster.remove(oldShare);
} catch (_) {}
}
if (!silent && !this._disposed) {
this.setData({posterVisible: false, posterLoading: false, posterPath: '', posterError: '',
posterCanShare: false, savingPoster: false, albumDenied: false});
}
},
async generatePoster() {
if (!this.checkScope() || this.data.saving || this.data.posterLoading) return;
if (!this.data.dishCount) { wx.showToast({title: '先安排至少一道菜，再生成图片', icon: 'none'}); return; }
const poster = require('../../utils/weekly-menu-poster');
if (this.data.posterPath) poster.remove(this.data.posterPath);
if (this._posterShareImage) { poster.remove(this._posterShareImage); this._posterShareImage = ''; }
const request = ++this._posterRequest, scope = this._scope, start = this.data.start;
this._posterShare = null; this._qrUpgradeTask = null;
const guard = () => {
if (this._disposed || this._locked || request !== this._posterRequest || scope !== this._scope || !this.checkScope()) {
const error = Error('CANCELLED'); error.code = 'CANCELLED'; throw error;
}
};
this.setData({posterVisible: true, posterLoading: true, posterPath: '', posterError: '',
posterCanShare: false, savingPoster: false, albumDenied: false});
try {
const state = store.getState(), input = poster.buildWeekPosterData({nickname: state.nickname, start, state, draft: this._draft});
const fetchCode = (st, env) => require('../../utils/social').getWeekShareCode(st, env);
if (typeof poster.openPagePoster === 'function') {
await poster.openPagePoster(this, {scope, start, input, request, guard, fetchCode, canShare: () => !this.dirty() && !store.getSyncInfo().dirty});
} else {
let codeURL = '';
try {
const code = await fetchCode(start, 'release'); guard();
if (code && code.codeURL) codeURL = code.codeURL;
if (code && code.hasCommittedWeek && !this.dirty() && !store.getSyncInfo().dirty) this._posterShare = {profileId: code.profileId, authorName: code.authorName || '小口袋', start, scope};
} catch (e) { if (e && e.code === 'CANCELLED') throw e; }
const posterPath = await poster.render(this, {...input, ...(codeURL ? {codeURL, envVersion: 'release'} : {}), withShareCard: true}, guard);
guard();
this.setData({posterPath, posterLoading: false, posterCanShare: Boolean(this._posterShare)});
}
} catch (error) {
if (!this._disposed && !this._locked && request === this._posterRequest && this.data.posterVisible) {
this.setData({posterLoading: false, posterError: error.message || '一周食谱图暂时无法生成，请重试。'});
}
}
},
closePoster() { if (!this.data.savingPoster) this.disposePoster(); },
posterVisibleChange(event) { if (!event.detail.visible) this.closePoster(); },
previewPoster() {
if (this.checkScope() && this.data.posterVisible && this.data.posterPath) {
wx.previewImage({current: this.data.posterPath, urls: [this.data.posterPath]});
}
},
async savePoster() {
if (!this.checkScope() || !this.data.posterVisible || !this.data.posterPath || this.data.savingPoster) return;
const request = this._posterRequest;
this.setData({savingPoster: true, albumDenied: false, posterError: ''});
if (this._qrUpgradeTask) {
try { await this._qrUpgradeTask; } catch (_) {}
if (this._disposed || this._locked || request !== this._posterRequest || !this.data.posterPath) return;
}
wx.saveImageToPhotosAlbum({
filePath: this.data.posterPath,
success: () => { if (!this._disposed && !this._locked && request === this._posterRequest) wx.showToast({title: '食谱图已保存', icon: 'success'}); },
fail: error => {
if (this._disposed || this._locked || request !== this._posterRequest) return;
const denied = /auth|deny|denied|authorize|permission/i.test((error && error.errMsg) || '');
this.setData({albumDenied: denied, posterError: denied ? '保存图片需要相册权限，也可以点开图片后长按保存。' : '暂时无法保存，请点开图片后长按保存。'});
},
complete: () => { if (!this._disposed && !this._locked && request === this._posterRequest) this.setData({savingPoster: false}); }
});
},
albumSettings() { if (this.checkScope() && this.data.albumDenied) wx.openSetting({}); },
back() {
if (this._disposed || this.data.saving) return;
if (this.dirty() && !this._locked) {
this._pendingStart = '';
this.setData({discardVisible: true, discardTitle: '放弃本次安排？', discardText: '尚未确认的餐单不会保存。'});
} else this.leave();
},
cancelDiscard() { this._pendingStart = ''; this.setData({discardVisible: false}); },
confirmDiscard() {
if (!this.editable()) return;
const start = this._pendingStart; this._pendingStart = '';
this.setData({discardVisible: false});
if (start) this.setRange(start); else this.leave();
},
leave() {
this.clearUnloadAlert();
if (getCurrentPages().length > 1) wx.navigateBack(); else wx.switchTab({url: '/pages/records/index'});
},
onShareAppMessage() {
if (this._posterShare && this.data.posterVisible && this.checkScope() && this._posterShare.scope === this._scope &&
!this.dirty() && !store.getSyncInfo().dirty) {
return {
title: this.data.rangeLabel + ' 一周食谱 · ' + this._posterShare.authorName,
path: '/pages/public-meal-plan/index?profileId=' + this._posterShare.profileId + '&start=' + this._posterShare.start,
imageUrl: this._posterShareImage || this.data.posterPath || '/assets/cute/pocket-mascot.png'
};
}
return {title: '小口袋 · 今天辅食吃什么', path: '/pages/home/index', imageUrl: this._posterShareImage || this.data.posterPath || '/assets/cute/pocket-mascot.png'};
}
});
