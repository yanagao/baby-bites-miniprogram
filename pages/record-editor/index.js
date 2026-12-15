const store = require('../../utils/store');
const selectors = require('../../utils/selectors');
const {today} = selectors;
const mealPlans = require('../../utils/meal-plans');
const {MEALS, validMeal} = mealPlans;
const validCustomDish = mealPlans.validCustomDishName || (v => typeof v === 'string' && Boolean(v.trim()) && v.trim().length <= 40 && !/[\u0000-\u001f\u007f]/.test(v));
const dishArtName = mealPlans.dishArtName || (n => { const v = String(n || ''); return v.includes('蛋') ? '鸡蛋' : v.includes('薯') ? '土豆' : v; });
const ui = require('../../utils/ui');
const {createFormSession} = require('../../components/form-session/controller');
const formSession = createFormSession({store, wx});
const portions = ['暂不记录', '吃了一点', '吃了约一半', '吃了大部分', '全部吃完'];
const previousPortions = { '尝了几口': 1, '吃了一些': 2, '吃了一半': 2, '吃了大半': 3, '光盘啦': 4 };
Page({
...formSession.methods,
onShareAppMessage() {
return {title: '小口袋 · 今天辅食吃什么', path: '/pages/home/index', imageUrl: '/assets/cute/pocket-mascot.png'};
},
data: {
...formSession.data,
recipe: null, editing: false, missingMessage: '没有找到这道菜谱，可能已经被删除。',
rating: 0, meal: '', mealOptions: MEALS,
ratingOptions: [{ label: '不太喜欢', value: 1, icon: 'unhappy' }, { label: '还不错', value: 2, icon: 'smile' }, { label: '很喜欢', value: 3, icon: 'happy' }],
date: today(), maxDate: today(), minDate: '', dateVisible: false,
portions, portionOptions: portions.map((label, value) => ({ label, value })), portionIndex: 0,
note: '', error: '', ratingError: '', dateError: '', saving: false,
discardVisible: false,
deleteVisible: false, deleteContent: '', deleting: false,
deleteConfirmButton: { content: '删除记录', theme: 'danger' }
},
onLoad(options) {
this.initDraftSession();
this._draftOwner = store.getSyncInfo().owner;
this._draftScope = store.getSyncInfo().scopeKey || this._draftOwner;
this._unsubscribeAccount = store.subscribe(info => {
this.draftSessionChanged(info);
if (!this._draftOwner && info.owner) { this._draftOwner = info.owner; this._draftScope = info.scopeKey || info.owner; }
});
const now = today();
const minDate = String(Number(now.slice(0, 4)) - 10) + '-01-01';
const requested = typeof options.date === 'string' ? options.date : '';
const parts = requested.split('-').map(Number);
const parsed = new Date(parts[0], parts[1] - 1, parts[2]);
const validRequested = /^\d{4}-\d{2}-\d{2}$/.test(requested) && requested <= now && requested >= minDate &&
parsed.getFullYear() === parts[0] && parsed.getMonth() === parts[1] - 1 && parsed.getDate() === parts[2];
this.setData({ date: !options.logId && validRequested ? requested : now, maxDate: now, minDate,
meal: validMeal(options.meal) ? options.meal : '' });
if (options.logId) {
const log = store.getLog(options.logId);
if (!log) {
this.setData({ missingMessage: '没有找到这条用餐记录，可能已经被删除。' });
return;
}
this.logId = log.id;
this.originalLog = log;
this.recipeId = log.recipeId;
this.customDish = log.customDish || '';
const values = portions.slice();
let portionIndex = log.portion ? values.indexOf(log.portion) : 0;
if (portionIndex < 0 && Object.prototype.hasOwnProperty.call(previousPortions, log.portion)) portionIndex = previousPortions[log.portion];
if (portionIndex < 0) { values.push(log.portion); portionIndex = values.length - 1; }
this.initialPortionIndex = portionIndex;
wx.setNavigationBarTitle({ title: '编辑用餐记录' });
this.setData({
editing: true, rating: log.rating, meal: log.meal || '', date: log.date, minDate: log.date < minDate ? log.date : minDate,
portions: values, portionOptions: values.map((label, value) => ({ label, value })),
portionIndex, note: log.note || ''
});
} else {
this.recipeId = options.id || '';
let rawCustom = typeof options.customDish === 'string' ? options.customDish : '';
try { rawCustom = decodeURIComponent(rawCustom); } catch (_) {}
this.customDish = !this.recipeId && validCustomDish(rawCustom) ? rawCustom.trim() : '';
}
const recipe = this.recipeId ? store.getRecipe(this.recipeId) : null;
const viewRecipe = recipe
? selectors.enrichRecipe({recipes: [recipe], logs: []}, recipe)
: (this.customDish ? {isCustom: true, name: this.customDish, displayPhoto: '', ingredients: [{name: dishArtName(this.customDish)}]} : null);
this.setData({recipe: viewRecipe});
this.initialDraft = this.draftSnapshot();
},
onUnload() { this.disposeDraftSession(); if (this._unsubscribeAccount) this._unsubscribeAccount(); },
clearDraftForScopeChange() { this.originalLog = null; this.recipeId = ''; this.customDish = ''; this.setData({recipe: null, note: '', error: '家庭或账号已变化，请重新打开记录。', discardVisible: false, deleteVisible: false}); },
assertDraftAccount() {
if (this._pageUnloaded) throw Error('页面已关闭，请重新打开后操作。');
if (this._draftLocked) throw Error('微信账号已切换，或家庭已变化，请重新打开后操作。');
const owner = store.getSyncInfo().owner;
if (this._draftOwner && (this._draftOwner !== owner || this._draftScope !== (store.getSyncInfo().scopeKey || owner))) throw Error('微信账号已切换，或家庭已变化，请重新打开用餐记录页后再操作。');
if (!this._draftOwner && owner) { this._draftOwner = owner; this._draftScope = store.getSyncInfo().scopeKey || owner; }
},
draftSnapshot() {
return JSON.stringify({ rating: this.data.rating, meal: this.data.meal, date: this.data.date, portionIndex: this.data.portionIndex, note: this.data.note });
},
updateUnsavedAlert() {
const dirty = this.initialDraft !== undefined && this.draftSnapshot() !== this.initialDraft;
if (dirty === Boolean(this.alertEnabled)) return;
this.alertEnabled = dirty;
if (dirty && typeof wx.enableAlertBeforeUnload === 'function') {
wx.enableAlertBeforeUnload({ message: '用餐记录尚未保存，返回将丢弃本次修改。', fail() {} });
} else if (!dirty && typeof wx.disableAlertBeforeUnload === 'function') {
wx.disableAlertBeforeUnload({ fail() {} });
}
},
leave() {
if (this._pageUnloaded) return;
this.alertEnabled = false;
if (typeof wx.disableAlertBeforeUnload === 'function') wx.disableAlertBeforeUnload({ complete: () => ui.back() });
else ui.back();
},
rate(event) {
if (this.data.saving || this.data.savedComplete || this.data.deleting || this.data.deleteVisible) return;
const rating = Number(event.detail.value);
if (![1, 2, 3].includes(rating)) return;
this.setData({ rating: this.data.rating === rating ? 0 : rating, ratingError: '', error: '' });
this.updateUnsavedAlert();
},
chooseMeal(event) {
if (this.data.saving || this.data.savedComplete || this.data.deleting || this.data.deleteVisible) return;
const meal = event.currentTarget.dataset.meal;
if (!validMeal(meal)) return;
this.setData({meal, error: ''}); this.updateUnsavedAlert();
},
openDate() {
if (!this.data.saving && !this.data.savedComplete && !this.data.deleting && !this.data.deleteVisible) this.setData({ dateVisible: true, maxDate: today() });
},
moveDate(event) {
if (this.data.saving || this.data.savedComplete || this.data.deleting || this.data.deleteVisible) return;
const delta = Number(event.currentTarget.dataset.delta);
if (delta !== -1 && delta !== 1) return;
const [year, month, day] = this.data.date.split('-').map(Number);
const date = new Date(year, month - 1, day + delta);
const value = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
if (value < this.data.minDate || value > today()) return;
this.changeDate({detail: {value}});
},
tapRating(event) { this.rate({detail: {value: event.currentTarget.dataset.value}}); },
tapPortion(event) { this.portion({detail: {value: event.currentTarget.dataset.value}}); },
changeDate(event) {
if (this.data.saving || this.data.savedComplete || this.data.deleting || this.data.deleteVisible) return;
this.setData({ date: event.detail.value, dateVisible: false, dateError: '', error: '' });
this.updateUnsavedAlert();
},
closeDate() { this.setData({ dateVisible: false }); },
portion(event) {
if (this.data.saving || this.data.savedComplete || this.data.deleting || this.data.deleteVisible) return;
const portionIndex = Number(event.detail.value);
if (!Number.isInteger(portionIndex) || portionIndex < 0 || portionIndex >= this.data.portions.length) return;
this.setData({ portionIndex, error: '' });
this.updateUnsavedAlert();
},
note(event) {
if (this.data.saving || this.data.savedComplete || this.data.deleting || this.data.deleteVisible) return;
this.setData({ note: event.detail.value, error: '' });
this.updateUnsavedAlert();
},
save() {
if (this.data.saving || this.data.savedComplete || this.data.deleting || this.data.deleteVisible || !this.data.recipe) return;
const date = this.data.date;
const parts = typeof date === 'string' ? date.split('-').map(Number) : [];
const parsed = new Date(parts[0], parts[1] - 1, parts[2]);
const validDate = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && date <= today() &&
parsed.getFullYear() === parts[0] && parsed.getMonth() === parts[1] - 1 && parsed.getDate() === parts[2];
this.setData({
ratingError: [0, 1, 2, 3].includes(this.data.rating) ? '' : '请选择有效的本次喜好',
dateError: validDate ? '' : '请选择今天或之前的有效日期', error: ''
});
if (this.data.ratingError || this.data.dateError) return;
this.setData({ saving: true });
try {
this.assertDraftAccount();
const portion = this.originalLog && this.data.portionIndex === this.initialPortionIndex
? this.originalLog.portion || '' : this.data.portionIndex ? this.data.portions[this.data.portionIndex] : '';
const input = { ...(this.customDish && !this.recipeId ? {recipeId: '', customDish: this.customDish} : {recipeId: this.recipeId}),
rating: this.data.rating, date, portion, note: this.data.note.trim(), ...(validMeal(this.data.meal) ? {meal: this.data.meal} : {}) };
if (this.logId) store.updateLog(this.logId, input);
else store.addLog(input);
this.initialDraft = this.draftSnapshot();
wx.showToast({ title: '记录已保存', icon: 'success' });
this.finishSaved();
} catch (error) {
this.setData({ error: error.message || '记录未保存，请重试' });
} finally { this.setData({ saving: false }); }
},
back() {
if (this.data.saving || this.data.savedComplete || this.data.deleting || this.data.deleteVisible) return;
if (this.initialDraft !== undefined && this.draftSnapshot() !== this.initialDraft) this.setData({ discardVisible: true });
else this.leave();
},
continueEditing() { this.setData({ discardVisible: false }); },
discard() {
if (this.data.saving || this.data.savedComplete || this.data.deleting || this.data.deleteVisible) return;
this.setData({ discardVisible: false }); this.leave();
},
deleteLog() {
if (!this.data.editing || !this.logId || !this.data.recipe || this.data.saving || this.data.savedComplete || this.data.deleting || this.data.discardVisible) return;
const dirty = this.initialDraft !== undefined && this.draftSnapshot() !== this.initialDraft;
this.setData({
deleteVisible: true,
deleteContent: `${this.originalLog.date} 的「${this.data.recipe.name}」用餐记录将被删除，无法恢复。菜谱会保留。${dirty ? '本次未保存的修改也会丢弃。' : ''}`
});
},
cancelDelete() {
if (this.data.deleting) return;
this.setData({ deleteVisible: false });
},
confirmDelete() {
if (!this.data.deleteVisible || !this.data.editing || !this.logId || this.data.saving || this.data.deleting) return;
this.setData({ deleting: true, deleteVisible: false });
try {
this.assertDraftAccount();
store.deleteLog(this.logId);
this.initialDraft = this.draftSnapshot();
wx.showToast({ title: '记录已删除', icon: 'none' });
this.leave();
} catch (error) {
this.setData({ deleting: false });
ui.error(error);
}
}
});
