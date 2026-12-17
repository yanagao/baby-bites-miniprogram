const social = require('../../utils/social');
const store = require('../../utils/store');
const {findRecipeAllergens} = require('../../utils/allergies');
const account = require('../profile/account');
const {syncTabBar} = require('../../utils/tab-bar');

function read(tab, search, cursor, options) {
return tab === 'following' ? social.getFeed(cursor, options) : social.getDiscover({search, cursor, ...(options && options.force === true ? {force: true} : {})});
}
function readVersion(tab, result) {
const getter = tab === 'following' ? social.getFeedReadVersion : social.getDiscoverReadVersion;
if (typeof getter === 'function') return arguments.length > 1 ? getter(result) : getter();
if (arguments.length > 1) return undefined;
return typeof social.getReadVersion === 'function' ? social.getReadVersion() : null;
}
function appendUnique(existing, incoming) {
const known = new Set(existing.map(item => item.id));
return existing.concat(incoming.filter(item => {
if (known.has(item.id)) return false;
known.add(item.id);
return true;
}));
}
function recommend(recipes) {
// Offer a mix of real recipe categories; no popularity metrics are invented.
const groups = new Map();
recipes.forEach(recipe => {
const category = recipe.category || '';
if (!groups.has(category)) groups.set(category, []);
groups.get(category).push(recipe);
});
const result = [];
while (result.length < recipes.length) groups.forEach(items => { if (items.length) result.push(items.shift()); });
return result;
}

Page({
onShareAppMessage() {
return {title: '发现辅食菜谱 · 小口袋', path: '/pages/discover/index', imageUrl: '/assets/cute/pocket-mascot.png'};
},
data: {tab: 'recommended', search: '', query: '', loading: true, loadingMore: false,
error: '', loadMoreError: '', recipes: [], nextCursor: null, hasAllergies: false, skippedAllergyCount: 0},
onLoad() { this.request = 0; this._allRecipes = []; this._renderedSource = null; this._renderedAllergyKey = ''; account.bind(this); },
onShow() {
syncTabBar(this);
if (!account.check(this)) return;
if (this._loadFlight && this._loadFlight.request === this.request) return this._loadFlight.work;
if (!this.data.error && !this.data.loading && this._loadedKey === this.data.tab + ':' + this.data.query && this._loadedVersion === readVersion(this.data.tab)) { this.refreshAllergies(); return; }
return this.load();
},
onReady() { syncTabBar(this); },
onUnload() { this.request++; this._loadFlight = null; account.dispose(this); },
reload() { return account.reload(this, {force: true}); },
disposeLocalContent() { this._allRecipes = []; this._loadedKey = ''; this._loadedAt = 0; this._loadedVersion = undefined; this._loadFlight = null; this._renderedSource = null; this._renderedAllergyKey = ''; this.setData({hasAllergies: false, skippedAllergyCount: 0}); },
refreshAllergies() {
if (!account.check(this)) return;
const allergies = store.getAllergyFilterEnabled() ? store.getState().allergies || [] : [];
const all = this._allRecipes || [];
const allergyKey = JSON.stringify(allergies);
if (this._renderedSource === all && this._renderedAllergyKey === allergyKey) return;
const recipes = allergies.length ? all.filter(recipe => !findRecipeAllergens(recipe, allergies).length) : all;
this._renderedSource = all;
this._renderedAllergyKey = allergyKey;
this.setData({recipes, hasAllergies: Boolean(allergies.length), skippedAllergyCount: all.length - recipes.length});
},
changeTab(event) { const tab = event.detail.value; if (!account.check(this) || !['recommended', 'latest', 'following'].includes(tab) || tab === this.data.tab) return; this.setData({tab, search: '', query: ''}); return this.load(); },
searchInput(event) { if (account.check(this)) this.setData({search: typeof event.detail.value === 'string' ? event.detail.value.slice(0, 60) : ''}); },
submitSearch(event) { if (!account.check(this)) return; const v = event && event.detail && event.detail.value, query = (typeof v === 'string' ? v : this.data.search).trim().slice(0, 60); this.setData({search: query, query, tab: 'latest'}); return this.load(); },
clearSearch() { if (!account.check(this)) return; this.setData({search: '', query: ''}); return this.load(); },
load(options) { if (!account.check(this)) return; const work = this.loadList(options), flight = {request: this.request, work}, done = () => { if (this._loadFlight === flight) this._loadFlight = null; }; this._loadFlight = flight; work.then(done, done); return work; },
async loadList(options) {
if (!account.check(this)) return;
const request = ++this.request, {tab, query} = this.data, version = readVersion(tab);
this._allRecipes = []; this._renderedSource = null; this._renderedAllergyKey = '';
this.setData({loading: true, loadingMore: false, error: '', loadMoreError: '', recipes: [], nextCursor: null, hasAllergies: false, skippedAllergyCount: 0});
try {
const result = await read(tab, query, undefined, options);
if (!account.check(this) || request !== this.request) return;
const recipes = appendUnique([], result.recipes), rv = readVersion(tab, result);
this._allRecipes = tab === 'recommended' ? recommend(recipes) : recipes;
this._loadedKey = tab + ':' + query; this._loadedAt = Date.now(); this._loadedVersion = rv === undefined ? version : rv;
this.setData({loading: false, nextCursor: result.nextCursor || null}); this.refreshAllergies();
} catch (error) {
if (!account.check(this) || request !== this.request) return;
if (error.code === 'ACCOUNT_CHANGED') { account.invalidate(this); return; }
this.setData({loading: false, error: error.message || '暂时无法加载菜谱，请重试。'});
}
},
async loadMore() {
if (!account.check(this) || this.data.loading || this.data.loadingMore || this.data.error || !this.data.nextCursor) return;
const request = this.request, {tab, query, nextCursor} = this.data;
this.setData({loadingMore: true, loadMoreError: ''});
try {
const result = await read(tab, query, nextCursor);
if (!account.check(this) || request !== this.request) return;
this._allRecipes = appendUnique(this._allRecipes || [], tab === 'recommended' ? recommend(result.recipes) : result.recipes);
this.setData({nextCursor: result.nextCursor || null}); this.refreshAllergies();
} catch (error) {
if (!account.check(this) || request !== this.request) return;
if (error.code === 'ACCOUNT_CHANGED') account.invalidate(this); else this.setData({loadMoreError: error.message || '下一页未能加载，请重试。'});
} finally { if (account.check(this) && request === this.request) this.setData({loadingMore: false}); }
},
onReachBottom() { if (!this.data.loadMoreError) return this.loadMore(); },
onPullDownRefresh() {
if (this._pullDownFlight) return this._pullDownFlight;
const work = Promise.resolve(this.accountSession && this.accountSession.changed ? this.reload() : this.load({force: true})).finally(() => { if (this._pullDownFlight === work) this._pullDownFlight = null; if (wx.stopPullDownRefresh) wx.stopPullDownRefresh(); });
this._pullDownFlight = work; return work;
},
photoError(event) {
if (!account.check(this)) return;
const {id, url} = event.detail && event.detail.id ? event.detail : event.currentTarget.dataset;
this._allRecipes = (this._allRecipes || []).map(item => item.id === id && (item.displayPhoto || item.photoURL) === url ? {...item, photoURL: '', displayPhoto: ''} : item);
if (this._renderedSource) this._renderedSource = this._allRecipes;
const index = this.data.recipes.findIndex(item => item.id === id && (item.displayPhoto || item.photoURL) === url);
if (index >= 0) this.setData({[`recipes[${index}].photoURL`]: '', [`recipes[${index}].displayPhoto`]: ''});
},
openRecipe(event) { if (!account.check(this)) return; const id = event.detail && event.detail.id || event.currentTarget.dataset.id; if (this.data.recipes.some(item => item.id === id)) wx.navigateTo({url: '/pages/public-recipe/index?id=' + encodeURIComponent(id)}); },
openProfile(event) { if (!account.check(this)) return; const id = event.detail && event.detail.id || event.currentTarget.dataset.id; if (this.data.recipes.some(item => item.profileId === id)) wx.navigateTo({url: '/pages/profile/index?id=' + encodeURIComponent(id)}); },
openFollowing() { if (account.check(this)) wx.navigateTo({url: '/pages/following/index?tab=people'}); },
showLatest() { return this.changeTab({detail: {value: 'latest'}}); }
});
