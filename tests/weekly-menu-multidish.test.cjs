'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {createRequire} = require('node:module');
const calendar = require('../utils/calendar');
const selectors = require('../utils/selectors');
const mealPlans = require('../utils/meal-plans');
const {mergeSnapshots} = require('../utils/sync-merge');
const {removeUnusedStarterRecipes} = require('../utils/retired-starter-recipes');
const {normalizeMealPlan, normalizeDays, dayVersion} = require('../utils/public-meal-plans');
const profileContent = require('../utils/profile-content');
const syncValidate = require('../cloudfunctions/babyBitesSync/validate');
const socialPrivateValidate = require('../cloudfunctions/babyBitesSocial/private-snapshot');
const analysisValidate = require('../cloudfunctions/babyBitesAnalysis/validate');

const root = path.resolve(__dirname, '..');
const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
const OWNER = 'a'.repeat(64);
const DATE = '2026-11-05';
const TODAY = '2026-11-04';
const tap = values => ({currentTarget: {dataset: values}});

function setupStore(count = 7) {
  const storage = new Map();
  global.wx = {
    getStorageSync: key => clone(storage.get(key)),
    setStorageSync: (key, value) => storage.set(key, clone(value))
  };
  const storePath = path.join(root, 'utils/store.js');
  delete require.cache[storePath];
  const store = require(storePath);
  store.bindAccount(OWNER);
  const starter = require('../data/recipes');
  const ids = [];
  for (let i = 0; i < count; i++) {
    const base = starter[i % starter.length];
    const id = store.saveRecipe({...clone(base), id: undefined, name: base.name + (i + 1), isExample: false});
    ids.push(id);
  }
  return {store, ids, storage};
}

test('store persists multi-dish meals, enforces max 6 unique dishes, and preserves single-dish format', () => {
  const {store, ids} = setupStore(7);
  const [single] = store.saveMealPlans([{date: DATE, meal: 'breakfast', recipeId: ids[0]}]);
  assert.equal(single.recipeId, ids[0]);
  assert.equal(single.recipeIds, undefined, 'single-dish plan omits recipeIds for backward compatibility');

  const [multi] = store.saveMealPlans([{date: DATE, meal: 'lunch', recipeIds: [ids[0], ids[1], ids[2]]}]);
  assert.equal(multi.recipeId, ids[0]);
  assert.deepEqual(multi.recipeIds, [ids[0], ids[1], ids[2]]);

  assert.throws(() => store.saveMealPlans([{date: DATE, meal: 'dinner', recipeIds: [ids[0], ids[0]]}]), /失效|不正确/);
  assert.throws(() => store.saveMealPlans([{date: DATE, meal: 'dinner', recipeIds: ids.slice(0, 7)}]), /失效|不正确/);
  assert.throws(() => store.saveMealPlans([{date: DATE, meal: 'dinner', recipeId: ids[1], recipeIds: [ids[0], ids[1]]}]), /失效|不正确/);

  // Atomic update + removal in one call
  const before = store.getState().mealPlans;
  store.saveMealPlans([{date: DATE, meal: 'lunch', recipeIds: [ids[0], ids[2]]}],
    {expected: before, removeIds: [mealPlans.planId(DATE, 'breakfast')]});
  const after = store.getState().mealPlans;
  assert.equal(after.length, 1);
  assert.deepEqual(after[0].recipeIds, [ids[0], ids[2]]);
});

test('per-dish completion allows adding/removing sibling dishes while locking completed dishes', () => {
  const {store, ids} = setupStore(4);
  const today = selectors.today();
  const [plan] = store.saveMealPlans([{date: today, meal: 'lunch', recipeIds: [ids[0], ids[1]]}]);

  const log0 = store.completeMeal({planId: plan.id, recipeId: ids[0], rating: 3});
  const log1 = store.completeMeal({planId: plan.id, recipeId: ids[1], rating: 2});
  assert.equal(log0, 'meal-log-' + plan.id);
  assert.notEqual(log1, log0);
  assert.ok(log1.startsWith('meal-dish-'));
  assert.ok(log1.length <= 100);
  // Idempotent on repeat completion
  assert.equal(store.completeMeal({planId: plan.id, recipeId: ids[1], rating: 1}), log1);

  // Adding a 3rd dish alongside completed dishes succeeds
  const [expanded] = store.saveMealPlans([{date: today, meal: 'lunch', recipeIds: [ids[0], ids[1], ids[2]]}]);
  assert.deepEqual(expanded.recipeIds, [ids[0], ids[1], ids[2]]);

  // Removing the uncompleted 3rd dish succeeds
  const [trimmed] = store.saveMealPlans([{date: today, meal: 'lunch', recipeIds: [ids[0], ids[1]]}]);
  assert.deepEqual(trimmed.recipeIds, [ids[0], ids[1]]);

  // Removing a completed dish is rejected
  assert.throws(() => store.saveMealPlans([{date: today, meal: 'lunch', recipeIds: [ids[0]]}]), /用餐记录/);
  assert.throws(() => store.removeMealPlan(plan.id), /用餐记录/);
});

test('deleting one recipe from a multi-dish meal keeps remaining dishes in store and sync-merge', () => {
  const {store, ids} = setupStore(3);
  store.saveMealPlans([{date: DATE, meal: 'breakfast', recipeIds: [ids[0], ids[1]]}]);
  store.deleteRecipe(ids[0]);
  const plans = store.getState().mealPlans;
  assert.equal(plans.length, 1);
  assert.equal(plans[0].recipeId, ids[1]);
  assert.equal(plans[0].recipeIds, undefined);

  // Sync merge strips only deleted recipes and keeps surviving dish
  const local = store.getSyncSnapshot();
  const extraRecipe = {...clone(local.data.recipes[0]), id: 'r-extra', updatedAt: 500};
  const plan = {id: mealPlans.planId(DATE, 'dinner'), date: DATE, meal: 'dinner',
    recipeId: ids[1], recipeIds: [ids[1], 'r-extra'], createdAt: 100, updatedAt: 200};
  const snapA = {version: 1, data: {...clone(local.data), recipes: [...clone(local.data.recipes), extraRecipe], mealPlans: [plan]},
    deleted: {recipes: [], logs: [], mealPlans: []}};
  const snapB = {version: 1, data: clone(local.data),
    deleted: {recipes: [{id: 'r-extra', updatedAt: 900}], logs: [], mealPlans: []}};
  const merged = mergeSnapshots(snapA, snapB);
  const mergedDinner = merged.data.mealPlans.find(item => item.meal === 'dinner');
  assert.ok(mergedDinner);
  assert.equal(mergedDinner.recipeId, ids[1]);
  assert.equal(mergedDinner.recipeIds, undefined);
});

test('starter recipes referenced as secondary dishes are not retired', () => {
  const starter = require('../data/recipes').slice(0, 2).map(item => ({...clone(item), updatedAt: 0, isExample: true}));
  const data = {
    recipes: starter,
    logs: [],
    mealPlans: [{id: mealPlans.planId(DATE, 'breakfast'), date: DATE, meal: 'breakfast',
      recipeId: starter[0].id, recipeIds: [starter[0].id, starter[1].id], createdAt: 1, updatedAt: 1}]
  };
  const filtered = removeUnusedStarterRecipes(data);
  assert.equal(filtered.recipes.length, 2);
});

test('cloud validators accept valid multi-dish snapshots and reject malformed recipeIds', () => {
  const {store, ids} = setupStore(7);
  store.saveMealPlans([{date: DATE, meal: 'breakfast', recipeIds: [ids[0], ids[1], ids[2]]}]);
  const snapshot = store.getSyncSnapshot();
  const opts = {env: 'test-env', owner: OWNER, now: Date.now()};

  for (const validator of [syncValidate, socialPrivateValidate, analysisValidate]) {
    const validated = validator.validateSnapshot(Buffer.from(JSON.stringify(snapshot)), opts);
    assert.deepEqual(validated.data.mealPlans[0].recipeIds, [ids[0], ids[1], ids[2]]);

    // Mismatched primary recipeId
    const badPrimary = clone(snapshot);
    badPrimary.data.mealPlans[0].recipeIds = [ids[1], ids[0]];
    assert.throws(() => validator.validateSnapshot(Buffer.from(JSON.stringify(badPrimary)), opts), /餐单/);

    // Duplicate dish in recipeIds
    const dup = clone(snapshot);
    dup.data.mealPlans[0].recipeIds = [ids[0], ids[0]];
    assert.throws(() => validator.validateSnapshot(Buffer.from(JSON.stringify(dup)), opts), /餐单/);

    // Exceeding max 6 dishes
    const tooMany = clone(snapshot);
    tooMany.data.mealPlans[0].recipeIds = ids.slice(0, 7);
    assert.throws(() => validator.validateSnapshot(Buffer.from(JSON.stringify(tooMany)), opts), /餐单/);
  }
});

test('public meal plan normalization and profile content support multiple dishes per meal', () => {
  const profileId = 'b'.repeat(32);
  const pubA = {id: '1'.repeat(64), kind: 'public', name: '番茄牛肉饭', minutes: 25, texture: '软烂颗粒', imageKey: '', photoURL: ''};
  const pubB = {id: '2'.repeat(64), kind: 'public', name: '清炒西兰花', minutes: 10, texture: '手指食物', imageKey: '', photoURL: ''};
  const normalized = normalizeMealPlan({
    author: {id: profileId, name: '小厨房', exists: true},
    date: DATE,
    meals: [{meal: 'lunch', label: '午餐', recipe: pubA, recipes: [pubA, pubB]}]
  }, profileId, DATE);
  assert.equal(normalized.meals[0].recipes.length, 2);
  assert.equal(normalized.meals[0].recipe.name, '番茄牛肉饭');

  const days = normalizeDays({days: [{date: DATE, meals: [{meal: 'lunch', label: '午餐', recipe: pubA, recipes: [pubA, pubB]}]}], nextOffset: null}, 0);
  const rendered = profileContent.mealPlanDays(days.days);
  assert.equal(rendered[0].meals[0].name, '番茄牛肉饭、清炒西兰花');

  const state = {recipes: [{id: 'a', name: '菜A'}, {id: 'b', name: '菜B'}],
    mealPlans: [{id: mealPlans.planId(DATE, 'lunch'), date: DATE, meal: 'lunch', recipeId: 'a', recipeIds: ['a', 'b'], createdAt: 1, updatedAt: 1}]};
  const v1 = dayVersion(state, DATE);
  state.recipes[1].name = '菜B新版';
  const v2 = dayVersion(state, DATE);
  assert.notEqual(v1, v2, 'dayVersion reflects updates to secondary dishes');
});

test('meal-plan page supports multi-dish selection, removal, saving, and poster generation', async () => {
  const info = {owner: 'alice', scopeKey: 'personal:alice', scope: {kind: 'personal', id: 'alice'}};
  const state = {nickname: '糖糖', recipes: [
    {id: 'a', name: '南瓜小米粥', minutes: 20, texture: '软烂颗粒', ingredients: [{name: '南瓜', amount: ''}], steps: ['煮']},
    {id: 'b', name: '菠菜鸡蛋饼', minutes: 15, texture: '手指食物', ingredients: [{name: '菠菜', amount: ''}], steps: ['煎']},
    {id: 'c', name: '清蒸鳕鱼', minutes: 15, texture: '软烂颗粒', ingredients: [{name: '鳕鱼', amount: ''}], steps: ['蒸']}
  ], logs: [], mealPlans: []};
  const savedCalls = [], unlinked = [], savedAlbum = [];
  const store = {
    getSyncInfo: () => clone(info),
    getState: () => clone(state),
    getRecipe: id => state.recipes.find(item => item.id === id),
    subscribe: () => () => {},
    saveMealPlans(entries, options) { savedCalls.push(clone({entries, options})); }
  };
  const fakePoster = {
    buildWeekPosterData: input => ({...input, built: true}),
    render: async () => '/tmp/week-poster.png',
    remove: p => unlinked.push(p)
  };
  let definition;
  const wx = {
    showToast() {}, navigateBack() {}, switchTab() {}, navigateTo() {},
    enableAlertBeforeUnload() {}, disableAlertBeforeUnload() {},
    saveImageToPhotosAlbum(opts) { savedAlbum.push(opts.filePath); opts.success(); opts.complete(); },
    previewImage() {}, openSetting() {}
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'pages/meal-plan/index.js'), 'utf8'), {
    Page(value) { definition = value; }, wx, getCurrentPages: () => [{}, {}],
    require(name) {
      if (name.endsWith('/store')) return store;
      if (name.endsWith('/selectors')) return {today: () => TODAY, listRecipes: d => d.recipes.map(r => ({...r, displayPhoto: '', ageLabel: ''}))};
      if (name.endsWith('/calendar')) return calendar;
      if (name.endsWith('/meal-plans')) return mealPlans;
      if (name.endsWith('/weekly-menu-poster')) return fakePoster;
      throw Error(name);
    }
  });
  const page = {...definition, data: clone(definition.data), setData(patch) { Object.assign(this.data, clone(patch)); }};
  page.onLoad({});

  // Multi-select 3 dishes in one add session
  page.openPicker(tap({date: '2026-11-05', meal: 'lunch', mode: 'add'}));
  assert.equal(page.data.pickerMode, 'add');
  page.selectRecipe(tap({id: 'a'}));
  page.selectRecipe(tap({id: 'b'}));
  page.selectRecipe(tap({id: 'c'}));
  assert.equal(page.data.pickerVisible, true, 'picker stays open in multi-select add mode');
  assert.equal(page.data.count, 1);
  assert.equal(page.data.dishCount, 3);
  assert.equal(page.data.visibleDays[0].meals[1].dishes.length, 3);

  // Toggle off dish b inside picker
  page.selectRecipe(tap({id: 'b'}));
  assert.equal(page.data.dishCount, 2);
  page.closePicker();

  // Generate poster & save to album
  await page.generatePoster();
  assert.equal(page.data.posterVisible, true);
  assert.equal(page.data.posterPath, '/tmp/week-poster.png');
  page.savePoster();
  assert.deepEqual(savedAlbum, ['/tmp/week-poster.png']);
  page.closePoster();
  assert.deepEqual(unlinked, ['/tmp/week-poster.png']);

  // Remove 2nd dish and verify save payload
  page.removeDish(tap({date: '2026-11-05', meal: 'lunch', index: 1}));
  assert.equal(page.data.dishCount, 1);
  // Add back b so we save a 2-dish meal
  page.openPicker(tap({date: '2026-11-05', meal: 'lunch', mode: 'add'}));
  page.selectRecipe(tap({id: 'b'}));
  page.closePicker();
  page.save();
  assert.equal(savedCalls.length, 1);
  assert.deepEqual(savedCalls[0].entries, [{date: '2026-11-05', meal: 'lunch', recipeId: 'a', recipeIds: ['a', 'b']}]);
});

test('records page supports adding, removing, completing multiple dishes and generating week poster', async () => {
  const storage = new Map();
  let definition;
  const unlinked = [];
  const wx = {
    getStorageSync: key => clone(storage.get(key)),
    setStorageSync: (key, value) => storage.set(key, clone(value)),
    navigateTo() {}, showToast() {}, previewImage() {}, openSetting() {},
    saveImageToPhotosAlbum(opts) { opts.success(); opts.complete(); }
  };
  const storeFile = path.join(root, 'utils/store.js');
  const mod = {exports: {}};
  vm.runInNewContext(fs.readFileSync(storeFile, 'utf8'), {wx, module: mod, require: createRequire(storeFile)});
  const store = mod.exports;
  store.bindAccount(OWNER);
  const starter = require('../data/recipes').slice(0, 3);
  const ids = starter.map(recipe => store.saveRecipe({...clone(recipe), id: undefined}));

  const fakePoster = {
    buildWeekPosterData: input => ({...input}),
    render: async () => '/tmp/records-week.png',
    remove: p => unlinked.push(p)
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'pages/records/index.js'), 'utf8'), {
    wx, Page(value) { definition = value; },
    require(name) {
      if (name.endsWith('/store')) return store;
      if (name.endsWith('/selectors')) return selectors;
      if (name.endsWith('/calendar')) return calendar;
      if (name.endsWith('/meal-plans')) return mealPlans;
      if (name.endsWith('/tab-bar')) return {syncTabBar() {}};
      if (name.endsWith('/weekly-menu-poster')) return fakePoster;
      throw Error(name);
    }
  });
  const page = {...definition, data: clone(definition.data), setData(patch) { Object.assign(this.data, clone(patch)); }};
  page.onLoad(); page.onShow();
  const scope = page.data.scope;

  // Add 2 dishes to breakfast in one action
  page.choosePlan(tap({meal: 'breakfast', action: 'add', scope}));
  page.selectRecipe(tap({id: ids[0], scope}));
  page.selectRecipe(tap({id: ids[1], scope}));
  assert.deepEqual(page.data.pickerSelectedIds, [ids[0], ids[1]]);
  page.savePickedPlan();
  assert.equal(page.data.rows[0].cards.length, 2);
  assert.equal(page.data.plannedDishCount, 2);
  assert.equal(page.data.weekPlannedCount, 2);

  // Complete only the 2nd dish
  const secondCard = page.data.rows[0].cards[1];
  page.openCompletion(tap({id: secondCard.planId, recipeId: secondCard.recipeId, scope}));
  page.completeMeal();
  assert.equal(page.data.rows[0].cards[0].log, null);
  assert.ok(page.data.rows[0].cards[1].log);

  // Remove the uncompleted 1st dish; 2nd completed dish stays
  const firstCard = page.data.rows[0].cards[0];
  page.removePlannedDish(tap({id: firstCard.planId, recipeId: firstCard.recipeId, scope}));
  assert.equal(page.data.rows[0].cards.length, 1);
  assert.equal(page.data.rows[0].cards[0].recipeId, ids[1]);

  // Generate weekly poster from records tab
  await page.generateWeekPoster();
  assert.equal(page.data.posterVisible, true);
  assert.equal(page.data.posterPath, '/tmp/records-week.png');
  page.closeWeekPoster();
  assert.deepEqual(unlinked, ['/tmp/records-week.png']);
});

test('custom dish names work standalone or mixed with cookbook recipes across store, sync, cloud, poster and UIs', async () => {
  const {store, ids} = setupStore(2);

  // 1. Custom-only meal (no cookbook recipe needed!)
  const [customOnly] = store.saveMealPlans([{date: DATE, meal: 'breakfast', customDishes: [' 水煮蛋 ', '牛奶']}]);
  assert.equal(customOnly.recipeId, '');
  assert.equal(customOnly.recipeIds, undefined);
  assert.deepEqual(customOnly.customDishes, ['水煮蛋', '牛奶']);

  // 2. Mixed cookbook + custom dishes
  const [mixed] = store.saveMealPlans([{date: DATE, meal: 'lunch', recipeIds: [ids[0], ids[1]], customDishes: ['蒸红薯', '蓝莓']}]);
  assert.deepEqual(mixed.recipeIds, [ids[0], ids[1]]);
  assert.deepEqual(mixed.customDishes, ['蒸红薯', '蓝莓']);

  // Invalid custom dishes rejected (empty, > 40 chars, duplicate, or total > 6)
  assert.throws(() => store.saveMealPlans([{date: DATE, meal: 'dinner', customDishes: ['']}]), /失效|不正确/);
  assert.throws(() => store.saveMealPlans([{date: DATE, meal: 'dinner', customDishes: ['水煮蛋', '水煮蛋']}]), /失效|不正确/);
  assert.throws(() => store.saveMealPlans([{date: DATE, meal: 'dinner', recipeIds: [ids[0], ids[1]], customDishes: ['a', 'b', 'c', 'd', 'e']}]), /失效|不正确/);

  // Cloud validators accept both custom-only and mixed meals, and reject recipeId:'' without customDishes
  const snapshot = store.getSyncSnapshot();
  const opts = {env: 'test-env', owner: OWNER, now: Date.now()};
  for (const validator of [syncValidate, socialPrivateValidate, analysisValidate]) {
    const validated = validator.validateSnapshot(Buffer.from(JSON.stringify(snapshot)), opts);
    assert.deepEqual(validated.data.mealPlans.find(p => p.meal === 'breakfast').customDishes, ['水煮蛋', '牛奶']);
    const bad = clone(snapshot);
    bad.data.mealPlans.find(p => p.meal === 'breakfast').customDishes = undefined;
    assert.throws(() => validator.validateSnapshot(Buffer.from(JSON.stringify(bad)), opts), /餐单/);
  }

  // Deleting all cookbook recipes in a mixed meal preserves its custom dishes
  store.deleteRecipe(ids[0]);
  store.deleteRecipe(ids[1]);
  const survivingLunch = store.getState().mealPlans.find(p => p.meal === 'lunch');
  assert.ok(survivingLunch);
  assert.equal(survivingLunch.recipeId, '');
  assert.deepEqual(survivingLunch.customDishes, ['蒸红薯', '蓝莓']);

  // Poster includes custom dishes seamlessly
  const poster = require('../utils/weekly-menu-poster');
  const posterData = poster.buildWeekPosterData({start: DATE, state: store.getState()});
  assert.deepEqual(posterData.days[0].meals[0].dishes, ['水煮蛋', '牛奶']);
  assert.deepEqual(posterData.days[0].meals[1].dishes, ['蒸红薯', '蓝莓']);

  // Meal-plan page UI: typing custom dish & tapping quick chip with 0 cookbook recipes
  let definition;
  const savedCalls = [];
  const uiStore = {
    getSyncInfo: () => ({owner: 'alice', scopeKey: 'personal:alice', scope: {kind: 'personal', id: 'alice'}}),
    getState: () => ({nickname: '宝宝', recipes: [], logs: [], mealPlans: []}),
    getRecipe: () => null,
    subscribe: () => () => {},
    saveMealPlans(entries, options) { savedCalls.push(clone({entries, options})); }
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'pages/meal-plan/index.js'), 'utf8'), {
    Page(value) { definition = value; },
    wx: {showToast() {}, navigateBack() {}, switchTab() {}, navigateTo() {}, enableAlertBeforeUnload() {}, disableAlertBeforeUnload() {}},
    getCurrentPages: () => [{}, {}],
    require(name) {
      if (name.endsWith('/store')) return uiStore;
      if (name.endsWith('/selectors')) return {today: () => TODAY, listRecipes: () => []};
      if (name.endsWith('/calendar')) return calendar;
      if (name.endsWith('/meal-plans')) return mealPlans;
      throw Error(name);
    }
  });
  const page = {...definition, data: clone(definition.data), setData(patch) { Object.assign(this.data, clone(patch)); }};
  page.onLoad({});
  page.openPicker(tap({date: '2026-11-05', meal: 'breakfast', mode: 'add'}));
  page.toggleQuickCustomDish(tap({name: '水煮蛋'}));
  page.inputCustomDish({detail: {value: ' 蒸玉米 '}});
  page.addCustomDish();
  page.closePicker();
  assert.equal(page.data.count, 1);
  assert.equal(page.data.dishCount, 2);
  page.save();
  assert.deepEqual(savedCalls[0].entries, [{date: '2026-11-05', meal: 'breakfast', recipeId: '', customDishes: ['水煮蛋', '蒸玉米']}]);
});

test('supplementing a custom dish pre-fills editor and atomically upgrades planned meals and open drafts', async () => {
  const {store, ids} = setupStore(1);
  const starter = require('../data/recipes')[0];

  // Plan two meals containing custom dish '鳕鱼豆腐胡萝卜饼' (one custom-only, one mixed)
  store.saveMealPlans([
    {date: '2026-11-05', meal: 'dinner', customDishes: ['鳕鱼豆腐胡萝卜饼', '焯水小油菜段']},
    {date: '2026-11-06', meal: 'lunch', recipeId: ids[0], customDishes: ['鳕鱼豆腐胡萝卜饼']}
  ]);

  // Saving the recipe (even if user refines the title slightly) promotes all matching customDishes
  const createdId = store.saveRecipe({
    ...clone(starter),
    id: undefined,
    name: '鳕鱼豆腐胡萝卜软饼',
    isExample: false
  }, 0, {linkCustomDish: '鳕鱼豆腐胡萝卜饼'});

  const plans = store.getState().mealPlans;
  const monDinner = plans.find(p => p.date === '2026-11-05' && p.meal === 'dinner');
  assert.equal(monDinner.recipeId, createdId);
  assert.deepEqual(monDinner.customDishes, ['焯水小油菜段']);

  const tueLunch = plans.find(p => p.date === '2026-11-06' && p.meal === 'lunch');
  assert.deepEqual(tueLunch.recipeIds, [ids[0], createdId]);
  assert.equal(tueLunch.customDishes, undefined);

  // Editor page pre-fills customDish on load and passes linkCustomDish + emits event on save
  let editorDef;
  let emitted = null;
  const wxEditor = {
    setNavigationBarTitle() {}, showToast() {}, navigateBack() {},
    enableAlertBeforeUnload() {}, disableAlertBeforeUnload(o) { if (o && o.complete) o.complete(); }
  };
  const editorFile = path.join(root, 'pages/editor/index.js');
  vm.runInNewContext(fs.readFileSync(editorFile, 'utf8'), {
    Page(v) { editorDef = v; }, wx: wxEditor,
    require(name) {
      if (name.endsWith('/store')) return store;
      return createRequire(editorFile)(name);
    }
  });
  const editorPage = {
    ...editorDef,
    data: clone(editorDef.data),
    setData(patch) {
      for (const [k, v] of Object.entries(patch)) {
        if (k.startsWith('form.')) this.data.form[k.slice(5)] = clone(v);
        else this.data[k] = clone(v);
      }
    },
    getOpenerEventChannel: () => ({emit: (evt, payload) => { emitted = {evt, payload}; }})
  };
  editorPage.onLoad({customDish: encodeURIComponent('焯水小油菜段')});
  assert.equal(editorPage.data.form.name, '焯水小油菜段');
  assert.equal(editorPage.data.sourceCustomDish, '焯水小油菜段');
  editorPage.input({currentTarget: {dataset: {field: 'ingredients'}}, detail: {value: '小油菜 50克'}});
  editorPage.input({currentTarget: {dataset: {field: 'steps'}}, detail: {value: '水开焯熟切段'}});
  await editorPage.save();
  assert.ok(emitted && emitted.evt === 'customDishPromoted');
  assert.equal(emitted.payload.customDish, '焯水小油菜段');

  const updatedDinner = store.getState().mealPlans.find(p => p.date === '2026-11-05' && p.meal === 'dinner');
  assert.deepEqual(updatedDinner.recipeIds, [createdId, emitted.payload.recipeId]);
  assert.equal(updatedDinner.customDishes, undefined);

  // Weekly planner draft upgrades custom dish cleanly via supplementCustomDish event callback
  let planDef;
  const navigations = [];
  vm.runInNewContext(fs.readFileSync(path.join(root, 'pages/meal-plan/index.js'), 'utf8'), {
    Page(v) { planDef = v; },
    wx: {navigateTo(opts) { navigations.push(opts); }, showToast() {}, navigateBack() {}, switchTab() {}, enableAlertBeforeUnload() {}, disableAlertBeforeUnload() {}},
    getCurrentPages: () => [{}, {}],
    require(name) {
      if (name.endsWith('/store')) return store;
      if (name.endsWith('/selectors')) return {today: () => TODAY, listRecipes: d => d.recipes.map(r => ({...r, displayPhoto: '', ageLabel: ''}))};
      if (name.endsWith('/calendar')) return calendar;
      if (name.endsWith('/meal-plans')) return mealPlans;
      throw Error(name);
    }
  });
  const planPage = {...planDef, data: clone(planDef.data), setData(patch) { Object.assign(this.data, clone(patch)); }};
  planPage.onLoad({});
  planPage.openPicker(tap({date: '2026-11-07', meal: 'breakfast', mode: 'add'}));
  planPage.inputCustomDish({detail: {value: '燕麦烘蛋'}});
  planPage.addCustomDish();
  planPage.closePicker();
  planPage.supplementCustomDish(tap({date: '2026-11-07', meal: 'breakfast', index: 0, custom: '燕麦烘蛋'}));
  assert.equal(navigations.length, 1);
  assert.match(navigations[0].url, /\/pages\/editor\/index\?customDish=/);
  const newEggId = store.saveRecipe({...clone(starter), id: undefined, name: '燕麦烘蛋', isExample: false});
  navigations[0].events.customDishPromoted({recipeId: newEggId, customDish: '燕麦烘蛋', name: '燕麦烘蛋'});
  const slot = planPage._draft.find(d => d.date === '2026-11-07' && d.meal === 'breakfast');
  assert.deepEqual(clone(slot.recipeIds), [newEggId]);
  assert.deepEqual(clone(slot.customDishes), []);
});

test('encodeWeekScene and decodeWeekScene round-trip 32-hex profileId + YYYY-MM-DD within 32-char wxacode scene limit', () => {
  const pid = '4f8a0c19e23b7d65a1b2c3d4e5f60718';
  const start = '2026-12-14';
  const scene = mealPlans.encodeWeekScene(pid, start);
  assert.equal(scene.length, 31);
  assert.ok(scene.length <= 32);
  assert.deepEqual(mealPlans.decodeWeekScene(scene), {profileId: pid, start});
  assert.deepEqual(mealPlans.decodeWeekScene(encodeURIComponent(scene)), {profileId: pid, start});
  assert.equal(mealPlans.encodeWeekScene('invalid', start), '');
  assert.equal(mealPlans.decodeWeekScene('w000000000000000000000020261340'), null);
});

test('weekly meal plan sharing, weekShareCode QR scene, and public-meal-plan jump-back via URL and QR scene work end-to-end', async () => {
  const PROFILE = '4f8a0c19e23b7d65a1b2c3d4e5f60718';
  const PUBLIC_RECIPE = 'd'.repeat(64);
  const START = '2026-12-14';
  const END = '2026-12-20';
  const scene = mealPlans.encodeWeekScene(PROFILE, START);

  // 1. Test cloud meal-plans handler for weekMealPlan, shareWeekMealPlan, and weekShareCode (with 41030 fallback)
  const {createMealPlans, encodeWeekScene: cloudEncode} = require('../cloudfunctions/babyBitesSocial/meal-plans');
  assert.equal(cloudEncode(PROFILE, START), scene);

  const wxacodeCalls = [];
  let fail41030Once = false;
  const fakeSnapshot = {
    data: {
      recipes: [{id: 'pumpkin-millet', name: '南瓜小米粥', updatedAt: 10}],
      mealPlans: [
        {id: mealPlans.planId(START, 'breakfast'), date: START, meal: 'breakfast', recipeId: 'pumpkin-millet', customDishes: ['水煮蛋'], updatedAt: 10},
        {id: mealPlans.planId('2026-12-16', 'lunch'), date: '2026-12-16', meal: 'lunch', recipeId: '', customDishes: ['小饭团', '水油焖西兰花'], updatedAt: 10}
      ]
    },
    deleted: {mealPlans: [], recipes: []}
  };
  const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const handleCloud = createMealPlans({
    cloud: {
      openapi: {
        wxacode: {
          async getUnlimited(args) {
            wxacodeCalls.push(args);
            if (fail41030Once && args.page === 'pages/public-meal-plan/index') {
              const err = new Error('invalid page'); err.errCode = 41030; throw err;
            }
            return {errCode: 0, buffer: pngHeader};
          }
        }
      },
      async uploadFile({cloudPath}) { return {fileID: 'cloud://env-test.bucket/' + cloudPath}; },
      async getTempFileURL({fileList}) { return {fileList: [{fileID: fileList[0].fileID, status: 0, tempFileURL: 'https://cdn.example/week-qr.png'}]}; }
    },
    get: async () => null,
    profile: async id => (id === PROFILE ? {_id: PROFILE, owner: OWNER, name: '小口袋厨房'} : null),
    profileIdFor: () => PROFILE,
    recipeIdFor: () => PUBLIC_RECIPE,
    isPublished: () => true,
    renderRecipe: async () => null,
    committedSnapshot: async () => ({snapshot: fakeSnapshot, account: {revision: 1, attributionV1Revision: 1}}),
    activeRecipe: (snap, id) => snap.data.recipes.find(r => r.id === id) || null,
    scopeKey: () => 'personal',
    isProfileId: v => /^[a-f0-9]{32}$/.test(v),
    pageOffset: v => v || 0,
    reject(msg, code) { const e = new Error(msg); e.code = code; throw e; },
    assertCommitted: async () => {},
    ensureProfile: async () => ({_id: PROFILE, owner: OWNER, name: '小口袋厨房'}),
    unique: () => 'tok123',
    codeExtension: () => 'png',
    rejectCodeUnavailable(err) { throw err; }
  });
  const ctx = {
    owner: OWNER, env: 'env-test', isBuiltin: async () => false,
    assertScope: async () => {}, expectedScope: undefined,
    renderProfile: async a => ({id: a._id, exists: true, name: a.name})
  };

  const weekRes = await handleCloud({action: 'weekMealPlan', profileId: PROFILE, start: START}, ctx);
  assert.equal(weekRes.start, START);
  assert.equal(weekRes.end, END);
  assert.equal(weekRes.days.length, 2);
  assert.deepEqual(weekRes.days[0].meals[0].customDishes, ['水煮蛋']);
  assert.deepEqual(weekRes.days[1].meals[0].customDishes, ['小饭团', '水油焖西兰花']);

  const codeRes = await handleCloud({action: 'weekShareCode', start: START, envVersion: 'release'}, ctx);
  assert.equal(codeRes.codeURL, 'https://cdn.example/week-qr.png');
  assert.equal(codeRes.hasCommittedWeek, true);
  assert.equal(wxacodeCalls[0].page, 'pages/public-meal-plan/index');
  assert.equal(wxacodeCalls[0].scene, scene);

  // Fallback to pages/profile/index when pages/public-meal-plan/index is not yet published in release (41030)
  fail41030Once = true;
  wxacodeCalls.length = 0;
  const fallbackCodeRes = await handleCloud({action: 'weekShareCode', start: START, envVersion: 'release'}, ctx);
  assert.equal(fallbackCodeRes.codeURL, 'https://cdn.example/week-qr.png');
  assert.equal(wxacodeCalls.length, 2);
  assert.equal(wxacodeCalls[1].page, 'pages/profile/index');
  assert.equal(wxacodeCalls[1].scene, PROFILE);

  // 2. Test public-meal-plan page loading via scanned QR code (?scene=w...) and forwarding via onShareAppMessage
  const publicPlans = require('../utils/public-meal-plans');
  const normalizedWeek = publicPlans.normalizeWeekMealPlan(weekRes, PROFILE, START);
  assert.equal(normalizedWeek.days.length, 2);

  let pubDef;
  const pubFile = path.join(root, 'pages/public-meal-plan/index.js');
  const fakeStore = {
    getSyncInfo: () => ({owner: OWNER, scopeKey: OWNER, scope: {kind: 'personal', id: OWNER}}),
    subscribe: () => () => {}
  };
  vm.runInNewContext(fs.readFileSync(pubFile, 'utf8'), {
    Page(v) { pubDef = v; },
    wx: {navigateTo() {}, showToast() {}, switchTab() {}},
    getCurrentPages: () => [{}],
    require(name) {
      if (name.endsWith('/social')) return {getReadVersion: () => 1, getWeekMealPlan: async (pid, st) => {
        assert.equal(pid, PROFILE); assert.equal(st, START);
        return clone(normalizedWeek);
      }};
      if (name.endsWith('/store')) return fakeStore;
      if (name.endsWith('/account')) return {bind() {}, check: () => true, dispose() {}, reload: p => p.load({force: true}), invalidate() {}};
      return createRequire(pubFile)(name);
    }
  });
  const pubPage = {...pubDef, data: clone(pubDef.data), setData(patch) { Object.assign(this.data, clone(patch)); }};
  pubPage.onLoad({scene: encodeURIComponent(scene)});
  await pubPage.onShow();
  assert.equal(pubPage.data.ready, true);
  assert.equal(pubPage.data.isWeek, true);
  assert.equal(pubPage.data.visibleWeekDays.length, 2);
  assert.equal(pubPage.data.visibleWeekDays[0].meals[0].dishes.length, 2);
  assert.equal(pubPage.data.visibleWeekDays[0].meals[0].dishes[1].customName, '水煮蛋');

  const forwarded = pubPage.onShareAppMessage();
  assert.equal(forwarded.path, '/pages/public-meal-plan/index?profileId=' + PROFILE + '&start=' + START);
  assert.match(forwarded.title, /一周食谱/);

  // Toggle between whole-week and single-day view
  pubPage.chooseWeekDay(tap({date: '2026-12-16'}));
  assert.equal(pubPage.data.wholeWeek, false);
  assert.equal(pubPage.data.visibleWeekDays.length, 1);
  pubPage.toggleWeekView();
  assert.equal(pubPage.data.wholeWeek, true);
  assert.equal(pubPage.data.visibleWeekDays.length, 2);

  // 3. Test records page unified generateWeekPoster() + onShareAppMessage() jump-back path & weekly menu share card image
  let recDef;
  const unlinkedPaths = [];
  const recState = {
    nickname: '私人宝宝名',
    recipes: [],
    logs: [],
    mealPlans: [{id: mealPlans.planId(START, 'breakfast'), date: START, meal: 'breakfast', recipeId: '', customDishes: ['水煮蛋']}]
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'pages/records/index.js'), 'utf8'), {
    Page(v) { recDef = v; },
    wx: {showToast() {}},
    require(name) {
      if (name.endsWith('/store')) return {
        getState: () => clone(recState),
        getSyncInfo: () => ({owner: OWNER, scopeKey: OWNER, scope: {kind: 'personal', id: OWNER}, dirty: false}),
        getWarning: () => '',
        subscribe: () => () => {}
      };
      if (name.endsWith('/selectors')) return {today: () => START, listLogs: () => [], listRecipes: () => []};
      if (name.endsWith('/calendar')) return calendar;
      if (name.endsWith('/meal-plans')) return mealPlans;
      if (name.endsWith('/public-meal-plans')) return publicPlans;
      if (name.endsWith('/tab-bar')) return {syncTabBar() {}};
      if (name.endsWith('/social')) return {
        getWeekShareCode: async st => ({
          profileId: PROFILE,
          authorName: '公开厨房',
          start: st,
          end: END,
          hasCommittedWeek: true,
          envVersion: 'release',
          codeURL: 'https://cdn.example/week-qr.png'
        })
      };
      if (name.endsWith('/weekly-menu-poster')) return {
        buildWeekPosterData: input => ({...input}),
        render: async (p, input) => {
          assert.equal(input.withShareCard, true);
          assert.equal(input.codeURL, 'https://cdn.example/week-qr.png');
          p._posterShareImage = '/tmp/week-share-card.jpg';
          return '/tmp/week-poster-full.png';
        },
        remove: fp => unlinkedPaths.push(fp)
      };
      throw Error(name);
    }
  });
  const recPage = {...recDef, data: clone(recDef.data), setData(patch) { Object.assign(this.data, clone(patch)); }};
  recPage.onLoad(); recPage.onShow();
  await recPage.generateWeekPoster();
  assert.equal(recPage.data.posterVisible, true);
  assert.equal(recPage.data.posterCanShare, true);
  const recShare = recPage.onShareAppMessage();
  assert.equal(recShare.path, '/pages/public-meal-plan/index?profileId=' + PROFILE + '&start=' + START);
  assert.equal(recShare.imageUrl, '/tmp/week-share-card.jpg');
  assert.doesNotMatch(JSON.stringify(recShare), /私人宝宝名/);
  recPage.closeWeekPoster();
  assert.deepEqual(unlinkedPaths, ['/tmp/week-poster-full.png', '/tmp/week-share-card.jpg']);
});

test('custom dishes support 已做 completion with portion & rating, editing in record-editor, sync/analysis validation, and seamless log upgrade on 补充菜谱', async () => {
  const storage = new Map();
  const navs = [];
  const wx = {
    getStorageSync: k => clone(storage.get(k)),
    setStorageSync: (k, v) => storage.set(k, clone(v)),
    navigateTo(opts) { navs.push(opts.url); },
    setNavigationBarTitle() {},
    navigateBack() {},
    showToast() {},
    enableAlertBeforeUnload() {},
    disableAlertBeforeUnload(o) { if (o && o.complete) o.complete(); }
  };
  const storeFile = path.join(root, 'utils/store.js');
  const mod = {exports: {}};
  vm.runInNewContext(fs.readFileSync(storeFile, 'utf8'), {wx, module: mod, require: createRequire(storeFile)});
  const store = mod.exports;
  store.bindAccount(OWNER);

  const today = selectors.today();
  // 1. Plan a meal with two custom dishes ("水煮蛋", "蒸红薯")
  store.saveMealPlans([{date: today, meal: 'breakfast', customDishes: ['水煮蛋', '蒸红薯']}]);

  // 2. Open records page and tap 已做 on "水煮蛋", recording portion "吃了大半" and rating 3
  let recDef;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'pages/records/index.js'), 'utf8'), {
    wx, Page(v) { recDef = v; },
    require(name) {
      if (name.endsWith('/store')) return store;
      if (name.endsWith('/selectors')) return selectors;
      if (name.endsWith('/calendar')) return calendar;
      if (name.endsWith('/meal-plans')) return mealPlans;
      if (name.endsWith('/tab-bar')) return {syncTabBar() {}};
      throw Error(name);
    }
  });
  const recPage = {...recDef, data: clone(recDef.data), setData(p) { Object.assign(this.data, clone(p)); }};
  recPage.onLoad(); recPage.onShow();
  const scope = recPage.data.scope;
  const eggCard = recPage.data.rows[0].cards[0];
  assert.equal(eggCard.isCustom, true);
  assert.equal(eggCard.customName, '水煮蛋');
  assert.equal(eggCard.log, null);

  recPage.openCompletion(tap({id: eggCard.planId, custom: '水煮蛋', scope}));
  assert.equal(recPage.data.completeVisible, true);
  assert.equal(recPage.data.completion.isCustom, true);
  assert.equal(recPage.data.completion.customName, '水煮蛋');
  recPage.rateCompletion(tap({value: 3}));
  recPage.portionCompletion(tap({value: '吃了大半'}));
  recPage.completeMeal();

  assert.equal(recPage.data.completeVisible, false);
  const doneEggCard = recPage.data.rows[0].cards[0];
  assert.ok(doneEggCard.log, 'custom dish card now carries completed meal log');
  assert.equal(doneEggCard.log.portion, '吃了大半');
  assert.equal(doneEggCard.log.rating, 3);
  assert.equal(recPage.data.rows[0].cards[1].log, null, 'sibling custom dish remains pending');

  // Cannot remove a completed custom dish without deleting its log first
  assert.throws(() => store.saveMealPlans([{date: today, meal: 'breakfast', customDishes: ['蒸红薯']}]), /已有用餐记录/);

  // 3. Edit the custom dish log in record-editor (change portion to "全部吃完" and add note)
  recPage.editLog(tap({id: doneEggCard.log.id, scope}));
  assert.ok(navs[0].includes('/pages/record-editor/index?logId='));
  let recEdDef;
  const recEdFile = path.join(root, 'pages/record-editor/index.js');
  vm.runInNewContext(fs.readFileSync(recEdFile, 'utf8'), {
    wx, Page(v) { recEdDef = v; },
    getCurrentPages: () => [{}, {}],
    require(name) {
      if (name.endsWith('/store')) return store;
      return createRequire(recEdFile)(name);
    }
  });
  const recEdPage = {...recEdDef, data: clone(recEdDef.data), setData(p) { Object.assign(this.data, clone(p)); }};
  recEdPage.onLoad({logId: doneEggCard.log.id});
  assert.equal(recEdPage.data.editing, true);
  assert.equal(recEdPage.data.recipe.isCustom, true);
  assert.equal(recEdPage.data.recipe.name, '水煮蛋');
  assert.equal(recEdPage.data.portionIndex, 3, '吃了大半 maps cleanly to portion index 3');
  recEdPage.tapPortion(tap({value: 4})); // 全部吃完
  recEdPage.note({detail: {value: '蛋白蛋黄都吃完了'}});
  recEdPage.save();

  const updatedLog = store.getLog(doneEggCard.log.id);
  assert.equal(updatedLog.customDish, '水煮蛋');
  assert.equal(updatedLog.portion, '全部吃完');
  assert.equal(updatedLog.note, '蛋白蛋黄都吃完了');

  // 4. Verify sync merge + all 3 cloud validators + analysis feeding-data builder accept custom dish logs!
  const snap = store.getSyncSnapshot();
  const merged = mergeSnapshots(snap, snap);
  assert.equal(merged.data.logs.length, 1);
  assert.equal(merged.data.logs[0].customDish, '水煮蛋');

  const rawBuf = Buffer.from(JSON.stringify(snap), 'utf8');
  const syncVal = require('../cloudfunctions/babyBitesSync/validate').validateSnapshot;
  const socialVal = require('../cloudfunctions/babyBitesSocial/private-snapshot').validateSnapshot;
  const analysisVal = require('../cloudfunctions/babyBitesAnalysis/validate').validateSnapshot;
  const {buildFeedingData} = require('../cloudfunctions/babyBitesAnalysis/data');
  for (const fn of [syncVal, socialVal, analysisVal]) {
    const res = fn(rawBuf, OWNER, 'env-test', Date.now());
    assert.equal(res.data.logs[0].customDish, '水煮蛋');
  }
  const feeding = buildFeedingData(snap, {now: Date.now(), source: {revision: 1, updatedAt: Date.now()}, query: {days: 7}});
  assert.equal(feeding.records.length, 1);
  assert.equal(feeding.records[0].recipe.name, '水煮蛋');
  assert.equal(feeding.records[0].portion, '全部吃完');

  // 5. Later 补充菜谱 for "水煮蛋" automatically upgrades BOTH mealPlans AND the historical log to the new recipeId!
  const starter = require('../data/recipes')[0];
  const promotedId = store.saveRecipe({...clone(starter), id: undefined, name: '水煮蛋', isExample: false}, 0, {linkCustomDish: '水煮蛋'});
  const upgradedLog = store.getLog(doneEggCard.log.id);
  assert.equal(upgradedLog.recipeId, promotedId);
  assert.equal(upgradedLog.customDish, undefined);
  assert.equal(upgradedLog.portion, '全部吃完');
});
