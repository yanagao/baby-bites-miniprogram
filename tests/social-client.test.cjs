'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {createHash} = require('node:crypto');
const {createRequire} = require('node:module');
const validator = require('../cloudfunctions/babyBitesSync/validate');
const requireStore = createRequire(path.resolve(__dirname, '../utils/store.js'));
const OWNER = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const PERSONAL = {expectedOwner: OWNER, expectedScope: {kind: 'personal', id: OWNER}, protocolVersion: 2};
const PUBLIC_ID = 'c'.repeat(64);
const PROFILE_ID = 'd'.repeat(32);
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));
const source = name => fs.readFileSync(path.resolve(__dirname, '../utils/', name), 'utf8');
const publicRecipe = () => ({id: PUBLIC_ID, profileId: PROFILE_ID, authorName: '朋友的小厨房', name: '南瓜饭',
  category: '粥饭主食', texture: '软烂颗粒', minutes: 20, ingredients: [{name: '南瓜', amount: '20 克'}],
  steps: ['切碎蒸熟。'], imageKey: 'pumpkin', photoURL: '', updatedAt: 100, publishedAt: 100});
function setupEditedBuiltIn() {
  const recipe = {...copy(require('../data/recipes')[0]), isExample: true, createdAt: 1, updatedAt: 1};
  const data = {version: 1, nickname: '宝宝', profileUpdatedAt: 0, recipes: [recipe], logs: []};
  return setup({storage: new Map([['baby-bites-v1', data]])});
}
function setup(options = {}) {
  const storage = options.storage || new Map();
  const files = new Map();
  const calls = [];
  const hooks = {};
  let downloadSequence = 0;
  let syncOwner = OWNER;
  let syncState = 'synced';
  let now = Date.now();
  class ClockDate extends Date { static now() { return now; } }
  const syncListeners = new Set();
  let syncStatus = {owner: '', identityCheckedAt: 0, revision: 0, publicationVersion: 0};
  const dispatch = (args, action) => Promise.resolve().then(action).then(args.success, args.fail);
  const manager = {
    getFileInfo(args) { dispatch(args, async () => {
      if (hooks.info) await hooks.info();
      return {size: hooks.size == null ? files.get(args.filePath).length : hooks.size};
    }); },
    readFile(args) { dispatch(args, async () => {
      if (hooks.read) await hooks.read();
      return {data: hooks.bytes || files.get(args.filePath)};
    }); },
    copyFile(args) { dispatch(args, async () => {
      files.set(args.destPath, files.get(args.srcPath));
      if (hooks.copy) await hooks.copy();
      return {};
    }); },
    unlink(args) { dispatch(args, () => { files.delete(args.filePath); return {}; }); }
  };
  const wx = {
    env: {USER_DATA_PATH: 'wxfile://usr'},
    getStorageSync(key) { return copy(storage.get(key)); },
    setStorageSync(key, value) { if (hooks.storage) hooks.storage(key); storage.set(key, copy(value)); },
    getStorageInfoSync() { return {keys: [...storage.keys()]}; },
    getFileSystemManager() { return manager; },
    getImageInfo(args) { dispatch(args, async () => {
      calls.push({action: 'imageInfo', src: args.src});
      if (hooks.imageInfo) return hooks.imageInfo(args);
      return {width: 640, height: 480};
    }); },
    compressImage(args) { dispatch(args, async () => {
      calls.push({action: 'compress', width: args.compressedWidth, height: args.compressedHeight});
      if (hooks.compress) return hooks.compress(args);
      const tempFilePath = 'wxfile://tmp/compressed-photo';
      files.set(tempFilePath, PNG);
      return {tempFilePath};
    }); },
    downloadFile(args) { dispatch(args, async () => {
      calls.push({action: 'download', url: args.url});
      const tempFilePath = 'wxfile://tmp/photo-' + ++downloadSequence;
      const result = hooks.download ? await hooks.download(args) : null;
      files.set(tempFilePath, result && result.bytes || PNG);
      return {tempFilePath, statusCode: 200};
    }); },
    cloud: {init() {}, uploadFile(args) { dispatch(args, async () => {
      calls.push({action: 'upload', cloudPath: args.cloudPath, filePath: args.filePath});
      if (hooks.upload) return hooks.upload(args);
      return {fileID: 'cloud://social-test.bucket/' + args.cloudPath};
    }); }, callFunction(args) { dispatch(args, async () => {
      calls.push(copy(args.data));
      if (args.data.action === 'identity') {
        if (hooks.identity) return {result: await hooks.identity()};
        return {result: {owner: syncOwner, revision: 0, fileID: '', ...(options.scope ? {scope: options.scope} : {})}};
      }
      if (hooks.request) {
        const result = await hooks.request(args);
        if (result !== undefined) return {result};
      }
      return {result: args.data.action === 'recipe' ? {recipe: Object.assign(publicRecipe(), options.photo ? {photoURL: 'https://storage.example/photo?sign=123'} : {})} : {ok: true}};
    }); }}
  };
  const storeModule = {exports: {}};
  vm.runInNewContext(source('store.js'), {module: storeModule, require: requireStore, wx, console});
  const store = storeModule.exports;
  if (!options.unbound) store.bindAccount(OWNER);
  if (options.scope) store.bindScope(OWNER, options.scope);
  const sync = {getStatus() { return copy(syncStatus); }, subscribe(listener) { syncListeners.add(listener); return () => syncListeners.delete(listener); }, async syncNow(syncOptions) {
    calls.push({action: 'sync'});
    if (hooks.sync) await hooks.sync(syncOptions);
    store.bindAccount(syncOwner);
    if (options.scope) store.bindScope(syncOwner, options.scope);
    return {state: syncState, owner: syncOwner, message: syncState === 'synced' ? '已同步' : '等待联网同步'};
  }};
  const coverSources = new Map(Object.entries(options.coverSources || {}));
  const coverLoader = {getSource: key => coverSources.get(key) || '',
    isReady: () => false, prepare() { return hooks.coverPrepare ? hooks.coverPrepare() : Promise.resolve(false); }};
  const coverModule = {exports: {}};
  vm.runInNewContext(source('recipe-covers.js'), {module: coverModule, require(name) {
    if (name === './family-photos') return {photoURL: value => value || ''};
    if (name === './cover-loader') return coverLoader;
    if (name === '../data/recipe-cover-catalog') return require('../data/recipe-cover-catalog');
    throw Error(name);
  }});
  const socialModule = {exports: {}};
  vm.runInNewContext(source('social.js'), {module: socialModule, wx, console, ArrayBuffer, Uint8Array, Date: ClockDate,
    require(name) {
      if (name === './store') return store;
      if (name === './cloud-sync') return sync;
      if (name === './recipe-covers') return coverModule.exports;
      if (name === './cover-loader') return coverLoader;
      if (name === './baby-age') return {isValidBirthDate: value => require('../utils/baby-age').isValidBirthDate(value, options.today || '2026-10-29')};
      if (name === './recipe-ages') return require('../utils/recipe-ages');
      if (name === './recipe-origin') return require('../utils/recipe-origin');
      if (name === './recipe-identity') return require('../utils/recipe-identity');
      if (name === './profile-photo') return require('../utils/profile-photo');
      if (name === './profile-avatar') return require('../utils/profile-avatar');
      if (name === './meal-plans') return require('../utils/meal-plans');
      if (name === './public-meal-plans') return require('../utils/public-meal-plans');
      if (name === '../config/cloud') return {env: 'social-test', socialEnabled: options.enabled !== false};
      throw Error(name);
    }});
  return {social: socialModule.exports, store, files, hooks, calls, storage, coverSources,
    advance(milliseconds) { now += milliseconds; }, now() { return now; },
    emitSync(value) { syncStatus = {...syncStatus, ...value}; syncListeners.forEach(listener => listener(copy(syncStatus))); },
    setSyncOwner(value) { syncOwner = value; }, setSyncState(value) { syncState = value; }};
}

test('concurrent and repeated social reads share identity and request work with independent caller data', async () => {
  const app = setup();
  app.hooks.request = args => args.data.action === 'mine' ? {profile: {name: '小厨房'}, published: []} : {profiles: []};
  const [first, second] = await Promise.all([app.social.getMine(), app.social.getMine(), app.social.getFollowing()]);
  assert.deepEqual(app.calls.map(item => item.action), ['identity', 'mine', 'following']);
  first.profile.name = '页面临时修改';
  assert.equal(second.profile.name, '小厨房');
  assert.equal((await app.social.getMine()).profile.name, '小厨房');
  assert.equal(app.calls.length, 3);
});

test('mine results retain their actual read version across cache copies and a later mutation', async () => {
  const app = setup();
  app.hooks.request = args => args.data.action === 'mine' ? {profile: {name: '小厨房'}, published: []} : {following: true};
  const first = await app.social.getMine();
  const cached = await app.social.getMine();
  const version = app.social.getMineReadVersion();
  assert.equal(app.social.getMineReadVersion(first), version);
  assert.equal(app.social.getMineReadVersion(cached), version);
  assert.notEqual(first, cached);
  assert.equal(app.social.getMineReadVersion(copy(first)), undefined);
  assert.equal(app.social.getMineReadVersion(undefined), undefined);
  assert.equal(app.social.getMineReadVersion(null), undefined);
  assert.deepEqual(Object.keys(first), ['profile', 'published']);

  let mutation;
  const result = await app.social.getMine().then(value => {
    // Another microtask can begin a write before the page consumes its result.
    mutation = app.social.setFollowing(PROFILE_ID, true);
    return value;
  });
  assert.equal(app.social.getMineReadVersion(result), version);
  assert.ok(app.social.getMineReadVersion() > version);
  await mutation;
  const updated = await app.social.getMine();
  assert.equal(app.social.getMineReadVersion(updated), app.social.getMineReadVersion());
  assert.equal(app.social.getMineReadVersion(first), version);
});

test('profile, following and publication writes invalidate mine metadata', async t => {
  for (const action of ['profile', 'follow', 'publish', 'unpublish']) await t.test(action, async () => {
    const app = setup(), id = readyUserRecipe(app);
    await app.social.getMine();
    const version = app.social.getMineReadVersion();
    if (action === 'profile') await app.social.saveProfile({name: '新的昵称', bio: ''});
    if (action === 'follow') await app.social.setFollowing(PROFILE_ID, true);
    if (action === 'publish') await app.social.publishRecipe(id);
    if (action === 'unpublish') await app.social.unpublishRecipe(id);
    assert.ok(app.social.getMineReadVersion() > version);
    await app.social.getMine();
    assert.equal(app.calls.filter(item => item.action === 'mine').length, 2);
  });
});

test('read caches expire after 30 seconds and explicit refresh bypasses cached data', async () => {
  const app = setup();
  let count = 0;
  app.hooks.request = () => ({count: ++count});
  assert.equal((await app.social.getMine()).count, 1);
  app.advance(29999);
  assert.equal((await app.social.getMine()).count, 1);
  assert.equal((await app.social.getMine({force: true})).count, 2);
  app.advance(30001);
  assert.equal((await app.social.getMine()).count, 3);
  assert.equal(app.calls.filter(item => item.action === 'identity').length, 2);
});

test('cache keys separate list filters and cursors and never send force to the server', async () => {
  const app = setup();
  for (const input of [{search: '南瓜'}, {search: '土豆'}, {search: '南瓜', cursor: 'page2'}, {search: '南瓜'}, {search: '南瓜', force: true}]) {
    await app.social.getDiscover(input);
  }
  assert.equal(app.calls.filter(item => item.action === 'discover').length, 4);
  assert.equal(app.calls.some(item => Object.hasOwn(item, 'force')), false);
  await app.social.getProfile(PROFILE_ID, 0);
  await app.social.getProfile(PROFILE_ID, 20);
  await app.social.getProfileSummary(PROFILE_ID);
  await app.social.getProfileSummary(PROFILE_ID);
  assert.equal(app.calls.filter(item => item.action === 'profile').length, 2);
  assert.equal(app.calls.filter(item => item.action === 'profileSummary').length, 1);
});

test('public recipe details always recheck publication while concurrent detail reads are coalesced', async () => {
  const app = setup();
  await Promise.all([app.social.getRecipe(PUBLIC_ID), app.social.getRecipe(PUBLIC_ID)]);
  assert.equal(app.calls.filter(item => item.action === 'recipe').length, 1);
  app.hooks.request = () => ({error: {code: 'NOT_PUBLIC'}});
  await assert.rejects(app.social.getRecipe(PUBLIC_ID), /已移除/);
  assert.equal(app.calls.filter(item => item.action === 'recipe').length, 2);
});

test('writes invalidate cached relationships and publication state even when their response fails', async () => {
  const app = setup();
  await app.social.getMine();
  const before = app.social.getReadVersion();
  await app.social.setFollowing(PROFILE_ID, true);
  assert.ok(app.social.getReadVersion() > before);
  await app.social.getMine();
  app.hooks.request = args => args.data.action === 'unpublish' ? Promise.reject(Error('lost response after write')) : undefined;
  const mineVersion = app.social.getMineReadVersion();
  await assert.rejects(app.social.unpublishRecipe('own'), /连接不上/);
  assert.ok(app.social.getMineReadVersion() > mineVersion);
  await app.social.getMine();
  assert.equal(app.calls.filter(item => item.action === 'mine').length, 3);
});

test('a read finishing after a write cannot restore its older result', async () => {
  const app = setup();
  let release, started;
  const pending = new Promise(resolve => { release = resolve; });
  const received = new Promise(resolve => { started = resolve; });
  let count = 0;
  app.hooks.request = async args => {
    if (args.data.action !== 'mine') return;
    count += 1;
    if (count === 1) { started(); await pending; return {published: [{id: PUBLIC_ID}]}; }
    return {published: []};
  };
  const oldRead = app.social.getMine();
  await received;
  await app.social.unpublishRecipe('own');
  release();
  const result = await oldRead;
  assert.deepEqual(copy(result.published), []);
  assert.equal(app.social.getMineReadVersion(result), app.social.getMineReadVersion());
  assert.deepEqual(copy((await app.social.getMine()).published), []);
  assert.equal(count, 2);
});

test('private revisions invalidate other reads while publication updates also invalidate mine', async () => {
  const app = setup();
  await app.social.getMine();
  await app.social.getFollowing();
  app.emitSync({owner: OWNER, revision: app.store.getSyncInfo().revision, lastSyncedAt: app.now()});
  const before = app.social.getReadVersion();
  app.emitSync({lastSyncedAt: app.now() + 1});
  await app.social.getMine();
  assert.equal(app.social.getReadVersion(), before);
  assert.equal(app.calls.filter(item => item.action === 'mine').length, 1);
  const mineVersion = app.social.getMineReadVersion();
  app.emitSync({revision: app.store.getSyncInfo().revision + 1});
  assert.ok(app.social.getReadVersion() > before);
  assert.equal(app.social.getMineReadVersion(), mineVersion);
  await app.social.getMine();
  await app.social.getFollowing();
  assert.equal(app.calls.filter(item => item.action === 'mine').length, 1);
  assert.equal(app.calls.filter(item => item.action === 'following').length, 2);
  app.emitSync({state: 'pending', publicationVersion: 1});
  assert.ok(app.social.getMineReadVersion() > mineVersion);
  await app.social.getMine();
  assert.equal(app.calls.filter(item => item.action === 'mine').length, 2);
});

test('private sync and unrelated missing recipes do not restart or duplicate an in-flight mine read', async () => {
  const app = setup();
  let release, started;
  const pending = new Promise(resolve => { release = resolve; });
  const received = new Promise(resolve => { started = resolve; });
  app.hooks.request = async args => {
    if (args.data.action === 'recipe') return {error: {code: 'NOT_PUBLIC'}};
    if (args.data.action === 'mine') { started(); await pending; return {profile: {name: '小厨房'}, published: []}; }
  };
  const first = app.social.getMine();
  await received;
  const mineVersion = app.social.getMineReadVersion();
  app.emitSync({owner: OWNER, revision: app.store.getSyncInfo().revision + 1});
  await assert.rejects(app.social.getRecipe(PUBLIC_ID), error => error.code === 'NOT_PUBLIC');
  assert.equal(app.social.getMineReadVersion(), mineVersion);
  const second = app.social.getMine();
  release();
  const results = await Promise.all([first, second]);
  assert.equal(app.calls.filter(item => item.action === 'mine').length, 1);
  assert.deepEqual(copy(results[0]), copy(results[1]));
  assert.ok(results.every(result => app.social.getMineReadVersion(result) === mineVersion));
  await app.social.getMine();
  assert.equal(app.calls.filter(item => item.action === 'mine').length, 1);
});

test('a recent private identity check removes redundant social preflight without skipping server owner checks', async () => {
  const app = setup();
  app.emitSync({owner: OWNER, identityCheckedAt: app.now()});
  await app.social.getMine();
  assert.deepEqual(app.calls, [{action: 'mine', ...PERSONAL}]);
  app.advance(30000);
  await app.social.getMine();
  assert.equal(app.calls.filter(item => item.action === 'identity').length, 1);
});

test('account changes clear cached data and identity including switching away and back', async () => {
  const app = setup();
  await app.social.getMine();
  const mineVersion = app.social.getMineReadVersion();
  app.store.bindAccount(OTHER);
  app.store.bindAccount(OWNER);
  assert.ok(app.social.getMineReadVersion() > mineVersion);
  await app.social.getMine();
  assert.equal(app.calls.filter(item => item.action === 'identity').length, 2);
  assert.equal(app.calls.filter(item => item.action === 'mine').length, 2);
});

test('same-account family switches advance mine metadata version and discard the previous result cache', async () => {
  const scope = {kind: 'family', id: 'e'.repeat(64), membershipId: 'f'.repeat(32)};
  const app = setup({scope});
  const first = await app.social.getMine();
  const version = app.social.getMineReadVersion(first);
  app.store.bindScope(OWNER, {kind: 'personal', id: OWNER});
  app.store.bindScope(OWNER, scope);
  assert.ok(app.social.getMineReadVersion() > version);
  const current = await app.social.getMine();
  assert.equal(app.calls.filter(item => item.action === 'mine').length, 2);
  assert.equal(app.social.getMineReadVersion(current), app.social.getMineReadVersion());
  assert.equal(app.social.getMineReadVersion(first), version);
});

test('a private sync identity failure immediately clears social identity and cached reads', async () => {
  const app = setup();
  await app.social.getMine();
  const version = app.social.getReadVersion();
  const mineVersion = app.social.getMineReadVersion();
  app.emitSync({owner: OWNER, identityCheckedAt: 0, identityInvalid: true, state: 'error'});
  assert.ok(app.social.getReadVersion() > version);
  assert.ok(app.social.getMineReadVersion() > mineVersion);
  app.hooks.identity = () => ({error: {code: 'UNAUTHENTICATED'}});
  await assert.rejects(app.social.getMine(), /确认当前微信账号/);
  assert.equal(app.calls.filter(item => item.action === 'identity').length, 2);
  assert.equal(app.calls.filter(item => item.action === 'mine').length, 1);
  app.hooks.identity = null;
  app.emitSync({owner: OWNER, identityCheckedAt: app.now(), identityInvalid: false, state: 'synced'});
  assert.equal((await app.social.getMine()).ok, true);
  assert.equal(app.calls.filter(item => item.action === 'mine').length, 2);
});

test('failed reads are retryable and are never cached', async () => {
  const app = setup();
  app.hooks.request = () => Promise.reject(Error('offline'));
  await assert.rejects(app.social.getMine(), /连接不上/);
  app.hooks.request = () => ({ok: true});
  assert.equal((await app.social.getMine()).ok, true);
  assert.equal(app.calls.filter(item => item.action === 'mine').length, 2);
});

test('a social identity rejection cannot reuse an older private identity check on retry', async () => {
  const app = setup();
  app.emitSync({owner: OWNER, identityCheckedAt: app.now()});
  app.hooks.request = () => ({error: {code: 'ACCOUNT_CHANGED'}});
  await assert.rejects(app.social.getMine(), error => error.code === 'ACCOUNT_CHANGED');
  app.hooks.identity = () => ({owner: OTHER});
  await assert.rejects(app.social.getMine(), error => error.code === 'ACCOUNT_CHANGED');
  assert.deepEqual(app.calls.map(item => item.action), ['mine', 'identity']);
});

test('cached lists use newly available artwork and bound memory instead of retaining every search', async () => {
  const app = setup();
  app.hooks.request = () => ({recipes: [{...publicRecipe(), imageKey: 'dish:carrot-chicken'}]});
  assert.equal((await app.social.getDiscover()).recipes[0].displayPhoto, undefined);
  app.coverSources.set('dish:carrot-chicken', 'wxfile://usr/recipe-cover-cache/carrot-chicken.jpg');
  assert.match((await app.social.getDiscover()).recipes[0].displayPhoto, /carrot-chicken/);
  for (let i = 0; i < 40; i++) await app.social.getDiscover({search: '搜索' + i});
  await app.social.getDiscover();
  assert.equal(app.calls.filter(item => item.action === 'discover').length, 42);
});

test('following uses the verified account without reading, saving or requiring profile details', async () => {
  const app = setup();
  const before = copy(app.store.getState());
  app.hooks.request = args => {
    assert.equal(args.data.action, 'follow');
    assert.equal(args.data.profileId, PROFILE_ID);
    assert.equal(args.data.expectedOwner, OWNER);
    return {following: args.data.following, followedBy: false};
  };
  assert.equal((await app.social.setFollowing(PROFILE_ID, true)).following, true);
  assert.equal((await app.social.setFollowing(PROFILE_ID, false)).following, false);
  assert.deepEqual(app.calls.map(item => item.action), ['identity', 'follow', 'identity', 'follow']);
  assert.deepEqual(copy(app.store.getState()), before);
});

test('legacy follow profile errors offer retry instead of asking for profile completion', async () => {
  const app = setup();
  app.hooks.request = () => ({error: {code: 'PROFILE_REQUIRED'}});
  await assert.rejects(app.social.setFollowing(PROFILE_ID, true), error => {
    assert.equal(error.code, 'PROFILE_REQUIRED');
    assert.equal(error.message, '关注暂时未完成，请稍后重试。');
    return true;
  });
  await assert.rejects(app.social.getShareCode(PROFILE_ID, 'trial'), /请先保存主页资料/);
});

test('saving public recipes retains explicit age groups but never infers them from a starter cover', async () => {
  for (const ageGroups of [undefined, [], ['18+', '9-11', '18+']]) {
    const app = setup();
    app.hooks.request = args => args.data.action === 'recipe' ? {recipe: {...publicRecipe(), imageKey: 'dish:pumpkin-millet',
      ...(ageGroups === undefined ? {} : {ageGroups})}} : undefined;
    const added = await app.social.addToCookbook(PUBLIC_ID);
    const recipe = app.store.getRecipe(added.recipeId);
    if (ageGroups === undefined) assert.equal(Object.hasOwn(recipe, 'ageGroups'), false);
    else assert.deepEqual(copy(recipe.ageGroups), ageGroups.length ? ['9-11', '18+'] : []);
    assert.equal(app.calls.filter(item => item.action === 'download').length, 0);
  }
});

test('invalid public recipe age groups fail before photo download or private writes', async () => {
  for (const ageGroups of [null, '6-8', ['all'], Array(5).fill('6-8')]) {
    const app = setup(), before = copy(app.store.getState());
    app.hooks.request = args => args.data.action === 'recipe' ? {recipe: {...publicRecipe(), ageGroups,
      photoURL: 'https://storage.example/photo'}} : undefined;
    await assert.rejects(app.social.addToCookbook(PUBLIC_ID), /适用月龄/);
    assert.deepEqual(copy(app.store.getState()), before);
    assert.equal(app.files.size, 0); assert.equal(app.calls.filter(item => item.action === 'download').length, 0);
  }
});

test('built-in sharing is rejected without changing stored age metadata', async () => {
  for (const ageGroups of [undefined, [], ['9-11', '12-17']]) {
    const app = setupEditedBuiltIn();
    const snapshot = {version: 1, data: app.store.getState(), deleted: {recipes: [], logs: []}};
    const original = snapshot.data.recipes[0];
    if (ageGroups === undefined) delete original.ageGroups; else original.ageGroups = ageGroups;
    const info = app.store.getSyncInfo();
    app.store.applySyncedSnapshot(snapshot, {owner: OWNER, sequence: info.sequence, revision: 1});
    app.hooks.sync = () => {
      const state = app.store.getSyncInfo();
      if (state.dirty) app.store.applySyncedSnapshot(app.store.getSyncSnapshot(), {owner: OWNER, sequence: state.sequence, revision: state.revision + 1});
    };
    await assert.rejects(app.social.publishRecipe(original.id), error => error.code === 'BUILTIN_RECIPE');
    const stored = app.store.getRecipe(original.id);
    if (ageGroups === undefined) assert.equal(Object.hasOwn(stored, 'ageGroups'), false);
    else assert.deepEqual(copy(stored.ageGroups), ageGroups);
    assert.equal(stored.isExample, true);
    assert.deepEqual(app.calls.map(item => item.action), ['sync']);
  }
});

test('social writes confirm identity and use it as a backend precondition', async () => {
  const app = setup();
  await app.social.saveProfile({name: ' 小厨房 ', bio: ' 家常辅食 '});
  assert.deepEqual(app.calls, [{action: 'identity', protocolVersion: 2}, {action: 'updateProfile', name: '小厨房', bio: '家常辅食', ...PERSONAL}]);
});

test('public catalog covers render from available cache sources and copying never downloads or deletes that source', async () => {
  const cachedCover = 'wxfile://usr/recipe-cover-cache/carrot-chicken.jpg';
  const app = setup({coverSources: {'dish:carrot-chicken': cachedCover}});
  app.files.set(cachedCover, Buffer.from('already verified cache image'));
  app.hooks.request = async args => {
    const recipe = {...publicRecipe(), imageKey: 'dish:carrot-chicken'};
    if (args.data.action === 'recipe') return {recipe};
    if (['profile', 'feed', 'discover'].includes(args.data.action)) return {recipes: [recipe]};
  };
  const detail = await app.social.getRecipe(PUBLIC_ID);
  assert.equal(detail.recipe.displayPhoto, cachedCover);
  assert.equal(detail.recipe.photoURL, '');
  for (const result of [await app.social.getProfile(PROFILE_ID), await app.social.getFeed(), await app.social.getDiscover()]) {
    assert.equal(result.recipes[0].displayPhoto, detail.recipe.displayPhoto);
  }
  const imported = await app.social.addToCookbook(PUBLIC_ID);
  const stored = app.store.getRecipe(imported.recipeId);
  assert.equal(stored.imageKey, 'dish:carrot-chicken');
  assert.equal(stored.photo, ''); assert.equal(stored.displayPhoto, undefined);
  assert.equal(app.calls.filter(call => call.action === 'download').length, 0);
  assert.ok(app.files.has(cachedCover), 'copying must not remove the shared cover cache');
  assert.doesNotMatch(app.store.exportBackup(), /recipe-cover-cache|displayPhoto/);
});

test('a public starter dish with an uploaded photo preserves and copies that photo ahead of its catalog cover', async () => {
  const app = setup({coverSources: {'dish:carrot-chicken': 'https://storage.example/default-cover'}});
  const photoURL = 'https://storage.example/author-photo?sign=current';
  app.hooks.request = async args => args.data.action === 'recipe'
    ? {recipe: {...publicRecipe(), imageKey: 'dish:carrot-chicken', photoURL}} : undefined;
  const detail = await app.social.getRecipe(PUBLIC_ID);
  assert.equal(detail.recipe.photoURL, photoURL);
  assert.equal(detail.recipe.displayPhoto, undefined);
  const imported = await app.social.addToCookbook(PUBLIC_ID);
  const stored = app.store.getRecipe(imported.recipeId);
  assert.equal(stored.imageKey, 'dish:carrot-chicken');
  assert.match(stored.photo, /^wxfile:\/\/usr\/shared-.+\.png$/);
  assert.deepEqual(app.files.get(stored.photo), PNG);
  assert.deepEqual(app.calls.filter(call => call.action === 'download'), [{action: 'download', url: photoURL}]);
  assert.equal(require('../utils/selectors').enrichRecipe(app.store.getState(), stored).displayPhoto, stored.photo);
  assert.equal(stored.displayPhoto, undefined);
});

test('public reads render ready covers independently and missing sources stay empty through copying', {timeout: 1000}, async () => {
  const signedCover = 'https://storage.example/current-cover-signature';
  const app = setup({coverSources: {'dish:pumpkin-millet': signedCover}});
  app.hooks.coverPrepare = () => new Promise(() => {});
  app.hooks.request = async args => {
    if (args.data.action === 'discover') return {recipes: [
      {...publicRecipe(), imageKey: 'dish:pumpkin-millet'},
      {...publicRecipe(), id: 'e'.repeat(64), imageKey: 'dish:carrot-chicken'}
    ]};
    if (args.data.action === 'recipe') return {recipe: {...publicRecipe(), imageKey: 'dish:carrot-chicken'}};
  };
  const result = await app.social.getDiscover();
  assert.equal(result.recipes[0].displayPhoto, signedCover);
  assert.equal(result.recipes[1].displayPhoto, undefined); assert.equal(result.recipes[1].photoURL, '');
  const imported = await app.social.addToCookbook(PUBLIC_ID), stored = app.store.getRecipe(imported.recipeId);
  assert.equal(stored.imageKey, 'dish:carrot-chicken'); assert.equal(stored.photo, ''); assert.equal(stored.displayPhoto, undefined);
  assert.equal(app.calls.filter(call => call.action === 'download').length, 0);
  assert.doesNotMatch(app.store.exportBackup(), /current-cover-signature|recipe-media\/food|displayPhoto/);
});

test('a user recipe cannot acquire a starter photo from a matching name or generic image key during reads or copying', async () => {
  const app = setup();
  const recipe = {...publicRecipe(), name: '南瓜小米粥', imageKey: 'pumpkin'};
  app.hooks.request = async args => {
    if (args.data.action === 'recipe') return {recipe: {...recipe}};
    if (['profile', 'feed', 'discover'].includes(args.data.action)) return {recipes: [{...recipe}]};
  };
  assert.equal((await app.social.getRecipe(PUBLIC_ID)).recipe.displayPhoto, undefined);
  for (const result of [await app.social.getProfile(PROFILE_ID), await app.social.getFeed(), await app.social.getDiscover()]) {
    assert.equal(result.recipes[0].displayPhoto, undefined);
    assert.equal(result.recipes[0].photoURL, '');
  }
  const imported = await app.social.addToCookbook(PUBLIC_ID);
  const stored = app.store.getRecipe(imported.recipeId);
  assert.equal(stored.photo, '');
  assert.equal(require('../utils/selectors').enrichRecipe(app.store.getState(), stored).displayPhoto, '');
  assert.equal(app.calls.filter(call => call.action === 'download').length, 0);
});

test('public baby age forwards zero, whole months, the upper bound and explicit clearing without changing private data', async () => {
  const app = setup();
  const before = copy(app.store.getState());
  for (const babyAgeMonths of [0, 8, 120, null]) {
    await app.social.saveProfile({name: ' 小厨房 ', bio: ' 家常辅食 ', babyAgeMonths});
  }
  assert.deepEqual(app.calls.filter(call => call.action === 'updateProfile'), [0, 8, 120, null].map(babyAgeMonths => ({
    action: 'updateProfile', name: '小厨房', bio: '家常辅食', babyAgeMonths, ...PERSONAL
  })));
  assert.equal(app.calls.filter(call => call.action === 'identity').length, 4);
  assert.deepEqual(copy(app.store.getState()), before);
});

test('legacy profile saves omit baby age instead of clearing it or carrying a previous request value', async () => {
  const app = setup();
  await app.social.saveProfile({name: '小厨房', bio: '', babyAgeMonths: 8});
  await app.social.saveProfile({name: '修改昵称', bio: '修改简介'});
  const request = app.calls.filter(call => call.action === 'updateProfile')[1];
  assert.deepEqual(request, {action: 'updateProfile', name: '修改昵称', bio: '修改简介', ...PERSONAL});
  assert.equal(Object.prototype.hasOwnProperty.call(request, 'babyAgeMonths'), false);
});

test('invalid public baby ages are rejected before identity lookup or cloud requests', () => {
  const app = setup();
  const before = copy(app.store.getState());
  for (const babyAgeMonths of [-1, 121, 0.5, NaN, Infinity, -Infinity, '8', '', true, false, {}, [], undefined]) {
    assert.throws(() => app.social.saveProfile({name: '小厨房', bio: '', babyAgeMonths}), error =>
      error.code === 'INVALID_BABY_AGE' && /0–120/.test(error.message) && error.userMessage === error.message);
  }
  assert.deepEqual(app.calls, []);
  assert.deepEqual(copy(app.store.getState()), before);
});

test('server baby-age validation uses the same friendly message without exposing diagnostics', async () => {
  const app = setup();
  app.hooks.request = () => ({error: {code: 'INVALID_BABY_AGE', message: 'secret server diagnostic'}});
  await assert.rejects(app.social.saveProfile({name: '小厨房', bio: '', babyAgeMonths: 8}), error =>
    error.code === 'INVALID_BABY_AGE' && /月龄/.test(error.message) && /0–120/.test(error.message) && !/secret/.test(error.message));
});

test('baby birthday forwards valid dates, today and explicit clearing without changing private data', async () => {
  const app = setup({today: '2026-10-29'});
  const before = copy(app.store.getState());
  const birthdays = ['1900-01-01', '2024-02-29', '2026-10-29', null];
  for (const babyBirthDate of birthdays) {
    await app.social.saveProfile({name: ' 小厨房 ', bio: ' 家常辅食 ', babyBirthDate});
  }
  assert.deepEqual(app.calls.filter(call => call.action === 'updateProfile'), birthdays.map(babyBirthDate => ({
    action: 'updateProfile', name: '小厨房', bio: '家常辅食', babyBirthDate, ...PERSONAL
  })));
  assert.equal(app.calls.filter(call => call.action === 'identity').length, birthdays.length);
  assert.deepEqual(copy(app.store.getState()), before);
  assert.equal(JSON.stringify(app.store.getSyncSnapshot()).includes('babyBirthDate'), false);
  assert.equal(app.store.exportBackup().includes('babyBirthDate'), false);
});

test('omitted birthdays remain omitted on later saves and legacy manual age stays supported', async () => {
  const app = setup();
  await app.social.saveProfile({name: '小厨房', bio: '', babyBirthDate: '2026-04-29'});
  await app.social.saveProfile({name: '修改昵称', bio: '修改简介'});
  await app.social.saveProfile({name: '旧版资料', bio: '', babyAgeMonths: 8});
  const updates = app.calls.filter(call => call.action === 'updateProfile');
  assert.deepEqual(updates[1], {action: 'updateProfile', name: '修改昵称', bio: '修改简介', ...PERSONAL});
  assert.deepEqual(updates[2], {action: 'updateProfile', name: '旧版资料', bio: '', babyAgeMonths: 8, ...PERSONAL});
  assert.equal(Object.prototype.hasOwnProperty.call(updates[1], 'babyBirthDate'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(updates[2], 'babyBirthDate'), false);
});

test('malformed, impossible, too early and future birthdays fail before identity or cloud requests', () => {
  const app = setup({today: '2026-10-29'});
  const before = copy(app.store.getState());
  const invalid = ['1899-12-31', '1900-02-29', '2025-02-29', '2026-04-31', '2026-00-01', '2026-13-01',
    '2026-01-00', '2026-1-01', '2026-01-1', '2026-10-30', '9999-12-31', '2026-10-29T00:00:00Z',
    ' 2026-10-29 ', '', 'not-a-date', 20261029, true, false, {}, [], undefined];
  for (const babyBirthDate of invalid) {
    assert.throws(() => app.social.saveProfile({name: '小厨房', bio: '', babyBirthDate}), error =>
      error.code === 'INVALID_BABY_BIRTH_DATE' && error.message === '请选择有效的宝宝生日，不能晚于今天。' &&
      error.userMessage === error.message);
  }
  assert.deepEqual(app.calls, []);
  assert.deepEqual(copy(app.store.getState()), before);
});

test('birthday date validation uses the supplied current-day boundary rather than a fixed calendar date', async () => {
  const app = setup({today: '2027-01-01'});
  await app.social.saveProfile({name: '小厨房', bio: '', babyBirthDate: '2027-01-01'});
  assert.throws(() => app.social.saveProfile({name: '小厨房', bio: '', babyBirthDate: '2027-01-02'}), error =>
    error.code === 'INVALID_BABY_BIRTH_DATE');
  assert.equal(app.calls.filter(call => call.action === 'updateProfile').length, 1);
});

test('server birthday validation maps to the friendly message without exposing private diagnostics', async () => {
  const app = setup();
  app.hooks.request = () => ({error: {code: 'INVALID_BABY_BIRTH_DATE', message: 'secret birth date diagnostic'}});
  await assert.rejects(app.social.saveProfile({name: '小厨房', bio: '', babyBirthDate: '2026-04-29'}), error =>
    error.code === 'INVALID_BABY_BIRTH_DATE' && error.message === '请选择有效的宝宝生日，不能晚于今天。' &&
    error.userMessage === error.message && !/secret/.test(error.message));
});

test('account changes during identity prevent sending a birthday update, including A to B to A switches', async () => {
  for (const returnToOriginal of [false, true]) {
    const app = setup();
    const before = copy(app.store.getState());
    app.hooks.identity = () => {
      app.store.bindAccount(OTHER);
      if (returnToOriginal) app.store.bindAccount(OWNER);
      return {owner: returnToOriginal ? OWNER : OTHER, revision: 0, fileID: ''};
    };
    await assert.rejects(app.social.saveProfile({name: '小厨房', bio: '', babyBirthDate: '2026-04-29'}), error =>
      error.code === 'ACCOUNT_CHANGED');
    assert.deepEqual(app.calls.map(call => call.action), ['identity']);
    app.store.bindAccount(OWNER);
    assert.deepEqual(copy(app.store.getState()), before);
  }
});

test('account changes during a birthday response reject stale profile data and retain the request owner', async () => {
  const app = setup();
  const before = copy(app.store.getState());
  app.hooks.request = () => {
    app.store.bindAccount(OTHER);
    return {profile: {id: PROFILE_ID, name: '旧账号', babyBirthDate: '2026-04-29', babyAgeMonths: 6}};
  };
  await assert.rejects(app.social.saveProfile({name: '小厨房', bio: '', babyBirthDate: '2026-04-29'}), error =>
    error.code === 'ACCOUNT_CHANGED');
  assert.deepEqual(app.calls.find(call => call.action === 'updateProfile'), {
    action: 'updateProfile', name: '小厨房', bio: '', babyBirthDate: '2026-04-29', ...PERSONAL
  });
  app.store.bindAccount(OWNER);
  assert.deepEqual(copy(app.store.getState()), before);
});

test('discovery and share-code requests confirm identity and validate user-controlled arguments', async () => {
  const app = setup();
  await app.social.getDiscover({search: ' 南瓜 ', cursor: 'a-cursor'});
  await app.social.getShareCode(PROFILE_ID, 'trial');
  assert.deepEqual(app.calls, [{action: 'identity', protocolVersion: 2}, {action: 'discover', search: '南瓜', cursor: 'a-cursor', ...PERSONAL},
    {action: 'identity', protocolVersion: 2}, {action: 'shareCode', profileId: PROFILE_ID, envVersion: 'trial', ...PERSONAL}]);
  for (const input of [null, {search: 'x'.repeat(61)}, {cursor: {}}, {cursor: 'x'.repeat(4001)}]) {
    assert.throws(() => app.social.getDiscover(input), error => error.code === 'INVALID_INPUT');
  }
  assert.throws(() => app.social.getShareCode('private-owner', 'trial'));
  assert.throws(() => app.social.getShareCode(PROFILE_ID, 'unknown'));
  assert.equal(app.calls.length, 4);
});

test('unpublished QR and server account-switch failures expose safe messages without sensitive diagnostics', async () => {
  const app = setup();
  app.hooks.request = async () => ({error: {code: 'SHARE_CODE_NOT_PUBLISHED', message: 'secret diagnostic'}});
  await assert.rejects(app.social.getShareCode(PROFILE_ID, 'release'), error => /尚未发布/.test(error.message) && !/secret/.test(error.message));
  app.hooks.request = async () => ({error: {code: 'ACCOUNT_CHANGED'}});
  await assert.rejects(app.social.getShareCode(PROFILE_ID, 'trial'), error => error.code === 'ACCOUNT_CHANGED');
});

test('unconfigured social feature rejects requests before any cloud or private snapshot work', async () => {
  const app = setup({enabled: false});
  await assert.rejects(app.social.getMine(), /准备中/);
  await assert.rejects(app.social.publishRecipe('one'), /准备中/);
  await assert.rejects(app.social.unpublishRecipe('one'), /准备中/);
  await assert.rejects(app.social.addToCookbook(PUBLIC_ID), /准备中/);
  assert.deepEqual(app.calls, []);
});

test('unavailable private sync prevents adding a copy without a current cross-device snapshot', async () => {
  const app = setup();
  app.setSyncState('pending');
  await assert.rejects(app.social.addToCookbook(PUBLIC_ID), /等待联网同步/);
  assert.equal(app.calls.length, 1);
});

test('an account switch while identifying prevents requests for the old view', async () => {
  const app = setup();
  app.setSyncOwner(OTHER);
  await assert.rejects(app.social.getMine(), error => error.code === 'ACCOUNT_CHANGED');
  assert.equal(app.calls.length, 1);
});

test('private snapshot errors do not prevent withdrawing public content after successful identity verification', async () => {
  const app = setup();
  app.setSyncState('error');
  await app.social.unpublishRecipe('private-recipe');
  assert.deepEqual(app.calls.map(item => item.action), ['identity', 'unpublish']);
  assert.equal(app.calls[1].expectedOwner, OWNER);
});

test('identity failure never sends a withdrawal request', async () => {
  const app = setup();
  app.hooks.identity = () => ({error: {code: 'UNAUTHENTICATED'}});
  await assert.rejects(app.social.unpublishRecipe('private-recipe'), /确认当前微信账号/);
  assert.deepEqual(app.calls.map(item => item.action), ['identity']);
});

test('an account switch during a cloud response discards its data', async () => {
  const app = setup();
  app.hooks.request = () => { app.store.bindAccount(OTHER); return {profile: {name: 'old user'}}; };
  await assert.rejects(app.social.getProfile(PROFILE_ID), error => error.code === 'ACCOUNT_CHANGED');
});

test('backend errors become safe, actionable Chinese without exposing server details', async () => {
  const app = setup();
  app.hooks.request = () => ({error: {code: 'NOT_FOUND', message: 'secret owner and path'}});
  await assert.rejects(app.social.getRecipe(PUBLIC_ID), error => /已移除/.test(error.message) && !error.message.includes('secret'));
  app.hooks.request = () => ({error: {code: 'ACCOUNT_CHANGED'}});
  await assert.rejects(app.social.getMine(), error => error.code === 'ACCOUNT_CHANGED');
});

test('profile moderation errors explain the rejected field or retry without leaking provider diagnostics', async () => {
  const messages = {
    PROFILE_NAME_REJECTED: '昵称未通过内容审核，请修改后重试。',
    PROFILE_BIO_REJECTED: '简介未通过内容审核，请修改后重试。',
    PROFILE_MODERATION_UNAVAILABLE: '内容审核暂时不可用，资料尚未保存，请稍后重试。'
  };
  for (const [code, message] of Object.entries(messages)) {
    const app = setup();
    app.hooks.request = () => ({error: {code, message: 'secret openid and provider diagnostics'}});
    await assert.rejects(app.social.saveProfile({name: '小厨房', bio: '今天的辅食'}), error =>
      error.code === code && error.userMessage === message && error.message === message);
  }
});

test('publishing never runs while a local edit still awaits synchronization', async () => {
  const app = setup();
  const recipeId = app.store.saveRecipe(Object.assign(publicRecipe(), {id: undefined}));
  await assert.rejects(app.social.publishRecipe(recipeId), /先保存并同步/);
  assert.equal(app.calls.filter(item => item.action === 'publish').length, 0);
});

test('edited built-in recipes remain personal and cannot be published', async () => {
  const app = setupEditedBuiltIn();
  const original = app.store.getState().recipes[0];
  app.store.saveRecipe({...original, name: '我修改过的内置菜谱'});
  app.hooks.sync = () => {
    const info = app.store.getSyncInfo();
    if (info.dirty) app.store.applySyncedSnapshot(app.store.getSyncSnapshot(),
      {owner: OWNER, sequence: info.sequence, revision: info.revision + 1});
  };
  await assert.rejects(app.social.publishRecipe(original.id), error => error.code === 'BUILTIN_RECIPE');
  assert.equal(app.store.getRecipe(original.id).isExample, true);
  assert.equal(app.store.getRecipe(original.id).name, '我修改过的内置菜谱');
  assert.deepEqual(app.calls.map(item => item.action), ['sync']);
});

test('user recipes can be shared directly after synchronization without a preview token or profile setup', async () => {
  const app = setup();
  const id = app.store.saveRecipe({...publicRecipe(), id: undefined, note: '私人心得'});
  app.hooks.sync = () => {
    const info = app.store.getSyncInfo();
    app.store.applySyncedSnapshot(app.store.getSyncSnapshot(),
      {owner: OWNER, sequence: info.sequence, revision: info.revision + 1});
  };
  await app.social.publishRecipe(id);
  assert.deepEqual(app.calls.map(item => item.action), ['sync', 'publish']);
  assert.deepEqual(app.calls[1], {action: 'publish', sourceRecipeId: id, ...PERSONAL});
  assert.equal(app.store.getRecipe(id).isExample, false);
  assert.equal(app.store.getRecipe(id).note, '私人心得');
});

test('duplicate add taps share one request and create an independent attributed recipe', async () => {
  const app = setup();
  const before = app.store.getState();
  const first = app.social.addToCookbook(PUBLIC_ID);
  assert.equal(app.social.addToCookbook(PUBLIC_ID), first);
  const result = await first;
  assert.equal(result.recipeId, 'shared-' + PUBLIC_ID);
  assert.equal(result.added, true);
  const own = app.social.findImportedRecipe(PUBLIC_ID);
  assert.equal(own.note, '');
  assert.equal(own.favorite, false);
  assert.equal(own.isExample, false);
  assert.deepEqual(copy(own.source), {profileId: PROFILE_ID, recipeId: PUBLIC_ID, authorName: '朋友的小厨房'});
  assert.equal(app.store.getState().recipes.length, before.recipes.length + 1);
  assert.deepEqual(copy(app.store.getState().logs), copy(before.logs));
  assert.equal((await app.social.addToCookbook(PUBLIC_ID)).added, false);
  assert.equal(app.calls.filter(item => item.action === 'recipe').length, 1);
  app.store.saveRecipe(Object.assign({}, own, {name: '我改过的南瓜饭'}));
  assert.equal(app.social.findImportedRecipe(PUBLIC_ID).name, '我改过的南瓜饭');
  assert.equal((await app.social.addToCookbook(PUBLIC_ID)).added, false);
  assert.equal(app.social.findImportedRecipe(PUBLIC_ID).name, '我改过的南瓜饭');
});

test('opening an already saved family copy does not queue another save receipt', async () => {
  const scope = {kind: 'family', id: 'f'.repeat(64), membershipId: 'e'.repeat(32)};
  const app = setup({scope});
  app.store.addPublicRecipe(publicRecipe(), OWNER);
  const result = await app.social.addToCookbook(PUBLIC_ID);
  await flushTasks();
  assert.equal(result.added, false);
  assert.equal(app.calls.some(item => item.action === 'recordSave'), false);
});

const publicIdFor = (creator, localId) => createHash('sha256').update('public-recipe:' + creator + ':' + localId).digest('hex');
function syncOriginalRecipe(app, recipe) {
  const info = app.store.getSyncInfo(), snapshot = copy(app.store.getSyncSnapshot());
  snapshot.data.recipes.push(recipe);
  app.store.applySyncedSnapshot(snapshot, {owner: info.owner, scopeKey: info.scopeKey,
    sequence: info.sequence, revision: info.revision + 1});
}

test('saving an own public recipe reuses its private original without overwriting edits or recording another save', async () => {
  const app = setup();
  const id = app.store.saveRecipe({...publicRecipe(), id: undefined, name: '我调整后的南瓜饭',
    note: '宝宝喜欢更软一点', favorite: true, photo: 'wxfile://usr/own-photo.png'}, 3);
  app.store.saveMealPlans([{date: '2026-11-27', meal: 'lunch', recipeId: id}]);
  app.files.set('wxfile://usr/own-photo.png', PNG);
  const publicId = publicIdFor(OWNER, id), before = copy(app.store.getState());
  assert.equal(app.social.findImportedRecipe(publicId).id, id);
  const result = await app.social.addToCookbook(publicId);
  await flushTasks();
  assert.deepEqual(copy(result), {recipeId: id, added: false});
  assert.deepEqual(copy(app.store.getState()), before);
  assert.equal(app.store.getRecipe('shared-' + publicId), null);
  assert.deepEqual(app.calls.filter(item => ['recipe', 'download', 'recordSave'].includes(item.action)), []);
  assert.deepEqual([...app.files.keys()], ['wxfile://usr/own-photo.png']);
  assert.equal(app.storage.has('baby-bites-save-receipts:' + OWNER), false);
});

test('saving a family member public recipe reuses the current family original with the member identity', async () => {
  const scope = {kind: 'family', id: 'f'.repeat(64), membershipId: 'e'.repeat(32)};
  const app = setup({scope}), id = 'family-member-original';
  syncOriginalRecipe(app, {...publicRecipe(), id, createdBy: OTHER, createdAt: 1, updatedAt: 2,
    note: '全家调整后的做法', favorite: true, isExample: false, photo: ''});
  const publicId = publicIdFor(OTHER, id), before = copy(app.store.getState());
  assert.equal(app.social.findImportedRecipe(publicId).id, id);
  assert.equal(app.social.findImportedRecipe(publicIdFor(OWNER, id)), null);
  const result = await app.social.addToCookbook(publicId);
  await flushTasks();
  assert.deepEqual(copy(result), {recipeId: id, added: false});
  assert.deepEqual(copy(app.store.getState()), before);
  assert.deepEqual(app.calls.filter(item => ['recipe', 'download', 'recordSave'].includes(item.action)), []);
  assert.equal([...app.storage.keys()].some(key => key.startsWith('baby-bites-save-receipts:')), false);
});

test('a source copy restored under a nonstandard local ID is reused with all local edits intact', async () => {
  const app = setup(), publicId = publicIdFor(OTHER, 'friends-original');
  const id = app.store.saveRecipe({...publicRecipe(), id: undefined, name: '我改过的做法',
    steps: ['少放水，慢慢蒸软。'], note: '仅本地保存的心得', favorite: true, photo: 'wxfile://usr/restored-photo.png',
    source: {profileId: PROFILE_ID, recipeId: publicId, authorName: '朋友的小厨房'}});
  const before = copy(app.store.getState());
  assert.notEqual(id, 'shared-' + publicId);
  assert.equal(app.social.findImportedRecipe(publicId).id, id);
  const result = await app.social.addToCookbook(publicId);
  await flushTasks();
  assert.deepEqual(copy(result), {recipeId: id, added: false});
  assert.deepEqual(copy(app.store.getState()), before);
  assert.equal(app.social.findImportedRecipe(publicIdFor(OWNER, id)), null, 'an attributed copy is not a new original');
  assert.deepEqual(app.calls.filter(item => ['recipe', 'download', 'recordSave'].includes(item.action)), []);
});

test('recipes with the same name but different original identities are not merged', async () => {
  const app = setup(), publicId = publicIdFor(OTHER, 'new-friends-original');
  const ownId = app.store.saveRecipe({...publicRecipe(), id: undefined, note: '自己的同名菜'});
  const savedId = app.store.saveRecipe({...publicRecipe(), id: undefined, note: '另一位作者的同名菜',
    source: {profileId: 'e'.repeat(32), recipeId: publicIdFor(OTHER, 'another-original'), authorName: '另一位作者'}});
  const ownBefore = copy(app.store.getRecipe(ownId)), savedBefore = copy(app.store.getRecipe(savedId));
  app.hooks.request = args => {
    if (args.data.action === 'recipe') return {recipe: {...publicRecipe(), id: publicId}};
    if (args.data.action === 'recordSave') return {recorded: true};
  };
  assert.equal(app.social.findImportedRecipe(publicId), null);
  const result = await app.social.addToCookbook(publicId);
  await flushTasks();
  assert.deepEqual(copy(result), {recipeId: 'shared-' + publicId, added: true});
  assert.deepEqual(copy(app.store.getRecipe(ownId)), ownBefore);
  assert.deepEqual(copy(app.store.getRecipe(savedId)), savedBefore);
  assert.equal(app.store.getRecipe(result.recipeId).source.recipeId, publicId);
  assert.equal(app.calls.filter(item => item.action === 'recordSave').length, 1);
});

test('an original arriving through sync during photo download wins the import without retaining photos or save receipts', async t => {
  for (const family of [false, true]) await t.test(family ? 'family original' : 'personal original', async () => {
    const scope = family ? {kind: 'family', id: 'f'.repeat(64), membershipId: 'e'.repeat(32)} : undefined;
    const app = setup({scope}), id = 'synced-original', creator = family ? OTHER : OWNER;
    const publicId = publicIdFor(creator, id);
    const original = {...publicRecipe(), id, name: '同步来的原菜谱', note: '保留同步内容', favorite: true,
      photo: '', isExample: false, createdAt: 1, updatedAt: 2, ...(family ? {createdBy: creator} : {})};
    let synced;
    app.hooks.request = args => args.data.action === 'recipe' ?
      {recipe: {...publicRecipe(), id: publicId, photoURL: 'https://storage.example/photo.png'}} : undefined;
    app.hooks.download = () => { syncOriginalRecipe(app, original); synced = copy(app.store.getState()); };
    const result = await app.social.addToCookbook(publicId);
    await flushTasks();
    assert.deepEqual(copy(result), {recipeId: id, added: false});
    assert.deepEqual(copy(app.store.getState()), synced);
    assert.equal(app.store.getRecipe('shared-' + publicId), null);
    assert.equal(app.calls.filter(item => item.action === 'download').length, 1);
    assert.equal(app.files.size, 0, 'both the temporary download and unused persistent copy are removed');
    assert.equal(app.calls.some(item => item.action === 'recordSave'), false);
    assert.equal([...app.storage.keys()].some(key => key.startsWith('baby-bites-save-receipts:')), false);
  });
});

test('original matching only searches the active account and family scope', () => {
  const app = setup(), id = app.store.saveRecipe({...publicRecipe(), id: undefined});
  const publicId = publicIdFor(OWNER, id), original = copy(app.store.getRecipe(id));
  assert.equal(app.social.findImportedRecipe(publicId).id, id);
  app.store.bindAccount(OTHER);
  assert.equal(app.social.findImportedRecipe(publicId), null);
  app.store.bindAccount(OWNER);
  assert.equal(app.social.findImportedRecipe(publicId).id, id);
  app.store.bindScope(OWNER, {kind: 'family', id: 'f'.repeat(64), membershipId: 'e'.repeat(32)});
  assert.equal(app.social.findImportedRecipe(publicId), null);
  app.store.bindScope(OWNER, {kind: 'personal', id: OWNER});
  assert.deepEqual(copy(app.social.findImportedRecipe(publicId)), original);
});

test('different public recipes import concurrently with independent photos and only-needed synchronization', async () => {
  const app = setup(), requests = new Map(), downloads = new Map(), syncOptions = [];
  const ids = [publicIdFor(OTHER, 'first-dish'), publicIdFor(OTHER, 'second-dish')];
  const urls = ['https://storage.example/first.png', 'https://storage.example/second.png'];
  const photos = [Buffer.concat([PNG, Buffer.from([41])]), Buffer.concat([PNG, Buffer.from([82])])];
  app.hooks.sync = options => { syncOptions.push(copy(options)); };
  app.hooks.request = args => {
    if (args.data.action === 'recipe') return new Promise(resolve => requests.set(args.data.recipeId, resolve));
    if (args.data.action === 'recordSave') return {recorded: true};
  };
  app.hooks.download = args => new Promise(resolve => downloads.set(args.url, resolve));
  const first = app.social.addToCookbook(ids[0]), second = app.social.addToCookbook(ids[1]);
  assert.equal(app.social.addToCookbook(ids[0]), first);
  await flushTasks();
  assert.equal(requests.size, 2, 'both recipe requests start before either response arrives');
  assert.deepEqual(syncOptions, [{ifNeeded: true}, {ifNeeded: true}]);
  ids.forEach((id, index) => requests.get(id)({recipe: {...publicRecipe(), id,
    name: index ? '第二道菜' : '第一道菜', photoURL: urls[index]}}));
  await flushTasks();
  assert.equal(downloads.size, 2, 'both photos start downloading before either completes');
  assert.equal(app.social.findImportedRecipe(ids[0]), null);
  assert.equal(app.social.findImportedRecipe(ids[1]), null);
  downloads.get(urls[1])({bytes: photos[1]});
  const secondResult = await second;
  assert.equal(secondResult.recipeId, 'shared-' + ids[1]);
  assert.equal(app.social.findImportedRecipe(ids[0]), null, 'the first import remains independent and pending');
  downloads.get(urls[0])({bytes: photos[0]});
  const firstResult = await first;
  await flushTasks();
  assert.equal(firstResult.recipeId, 'shared-' + ids[0]);
  const saved = ids.map(id => app.social.findImportedRecipe(id));
  assert.notEqual(saved[0].photo, saved[1].photo);
  saved.forEach((recipe, index) => {
    assert.equal(recipe.source.recipeId, ids[index]);
    assert.equal(recipe.name, index ? '第二道菜' : '第一道菜');
    assert.deepEqual(app.files.get(recipe.photo), photos[index]);
  });
  assert.equal(app.calls.filter(item => item.action === 'recipe').length, 2);
  assert.equal(app.calls.filter(item => item.action === 'download').length, 2);
  assert.equal(app.files.size, 2, 'only the two persistent recipe photos remain');
  assert.deepEqual(new Set(app.calls.filter(item => item.action === 'recordSave').map(item => item.recipeId)), new Set(ids));
});

function readyUserRecipe(app) {
  const id = app.store.saveRecipe({...publicRecipe(), id: undefined, note: '不分享的小心得'});
  app.hooks.sync = () => {
    const info = app.store.getSyncInfo();
    if (info.dirty) app.store.applySyncedSnapshot(app.store.getSyncSnapshot(),
      {owner: OWNER, sequence: info.sequence, revision: info.revision + 1});
  };
  return id;
}
function sharePreviewResult() {
  return {recipe: publicRecipe(), author: {id: PROFILE_ID, name: '我的小厨房', bio: '家常辅食', babyAgeMonths: 8},
    previewToken: 'e'.repeat(64), alreadyPublished: false};
}

test('previewing synchronizes private data and requests a read-only preview without publishing or writing a profile', async () => {
  const app = setup(), id = readyUserRecipe(app);
  const server = sharePreviewResult();
  server.recipe.note = '不分享的小心得'; server.recipe.favorite = true;
  server.author.babyBirthDate = '2026-01-01'; server.author.owner = OWNER;
  server.allergies = ['鸡蛋']; server.logs = [{note: '不分享的用餐记录'}];
  app.hooks.request = args => args.data.action === 'previewPublication' ? server : undefined;
  const preview = await app.social.previewPublication(id);
  assert.deepEqual(app.calls.map(item => item.action), ['sync', 'previewPublication']);
  assert.deepEqual(app.calls[1], {action: 'previewPublication', sourceRecipeId: id, ...PERSONAL});
  assert.equal(preview.previewToken, server.previewToken);
  assert.equal(preview.recipe.name, server.recipe.name);
  assert.equal(preview.author.name, server.author.name);
  assert.doesNotMatch(JSON.stringify(preview), /不分享|babyBirthDate|allergies|favorite|logs|owner/);
  assert.equal(app.store.getRecipe(id).note, '不分享的小心得');
});

test('direct sharing omits absent or obsolete invalid preview tokens and preserves valid legacy tokens', async () => {
  for (const token of [undefined, null, '', 'short', {}]) {
    const app = setup(), id = readyUserRecipe(app);
    await app.social.publishRecipe(id, token);
    assert.deepEqual(app.calls.map(item => item.action), ['sync', 'publish']);
    assert.deepEqual(app.calls[1], {action: 'publish', sourceRecipeId: id, ...PERSONAL});
  }
  const app = setup(), id = readyUserRecipe(app), previewToken = 'e'.repeat(64);
  await app.social.publishRecipe(id, previewToken);
  assert.deepEqual(app.calls[1], {action: 'publish', sourceRecipeId: id, previewToken, ...PERSONAL});
});

test('preview response validation rejects broken tokens, photos, author identity and recipe content', async () => {
  for (const alter of [value => { value.previewToken = 'bad'; }, value => { value.alreadyPublished = 'yes'; },
    value => { value.recipe.ingredients = []; }, value => { value.recipe.photoURL = 'http://photo'; },
    value => { value.author.id = 'invalid'; }, value => { value.author.babyAgeMonths = -1; },
    value => { value.recipe.source = {recipeId: 'invalid'}; }]) {
    const app = setup(), id = readyUserRecipe(app), response = sharePreviewResult();
    alter(response);
    app.hooks.request = () => response;
    await assert.rejects(app.social.previewPublication(id), error => error.code === 'INVALID_PREVIEW');
    assert.equal(app.calls.some(item => item.action === 'publish'), false);
  }
});

test('preview failure or account changes cannot result in publication or reuse of old account content', async () => {
  const app = setup(), id = readyUserRecipe(app);
  app.hooks.request = () => { app.store.bindAccount(OTHER); return sharePreviewResult(); };
  await assert.rejects(app.social.previewPublication(id), error => error.code === 'ACCOUNT_CHANGED');
  assert.equal(app.calls.some(item => item.action === 'publish'), false);
});

test('stale confirmation asks for a new preview without silently re-previewing or republishing', async () => {
  const app = setup(), id = readyUserRecipe(app);
  app.hooks.request = () => ({error: {code: 'PREVIEW_STALE', message: 'private diagnostics'}});
  await assert.rejects(app.social.publishRecipe(id, 'e'.repeat(64)), error =>
    error.code === 'PREVIEW_STALE' && /重新查看预览/.test(error.message) && !/private diagnostics/.test(error.message));
  assert.deepEqual(app.calls.map(item => item.action), ['sync', 'publish']);
});

test('copying public photos creates a local persistent file and removes the temporary download', async () => {
  const app = setup({photo: true});
  const result = await app.social.addToCookbook(PUBLIC_ID);
  const recipe = app.store.getRecipe(result.recipeId);
  assert.match(recipe.photo, /^wxfile:\/\/usr\/shared-.+\.png$/);
  assert.equal(app.files.size, 1);
  assert.deepEqual(app.files.get(recipe.photo), PNG);
  assert.ok(!recipe.photo.includes('storage.example'));
  assert.ok(!recipe.photo.startsWith('cloud://'));
});

test('photo signatures work with native ArrayBuffers from another realm', async () => {
  const app = setup({photo: true});
  app.hooks.bytes = vm.runInNewContext('new Uint8Array([137,80,78,71,13,10,26,10,1]).buffer');
  const result = await app.social.addToCookbook(PUBLIC_ID);
  assert.match(app.store.getRecipe(result.recipeId).photo, /\.png$/);
});

test('oversized and invalid image downloads never add partial recipes or retain files', async () => {
  for (const invalid of ['size', 'bytes']) {
    const app = setup({photo: true});
    app.hooks[invalid] = invalid === 'size' ? 2 * 1024 * 1024 + 1 : Buffer.from('invalid');
    await assert.rejects(app.social.addToCookbook(PUBLIC_ID), /照片/);
    assert.equal(app.social.findImportedRecipe(PUBLIC_ID), null);
    assert.equal(app.files.size, 0);
  }
});

test('account changes at each photo await prevent copying data into the new account and clean files', async () => {
  for (const phase of ['download', 'info', 'read', 'copy']) {
    const app = setup({photo: true});
    app.hooks[phase] = () => app.store.bindAccount(OTHER);
    await assert.rejects(app.social.addToCookbook(PUBLIC_ID), error => error.code === 'ACCOUNT_CHANGED');
    assert.equal(app.social.findImportedRecipe(PUBLIC_ID), null);
    assert.equal(app.files.size, 0);
    app.store.bindAccount(OWNER);
    assert.equal(app.social.findImportedRecipe(PUBLIC_ID), null);
  }
});

test('switching from A to B and back to A during identity, sync or download invalidates the request session', async () => {
  for (const phase of ['identity', 'sync', 'download']) {
    const app = setup({photo: true});
    app.hooks[phase] = () => {
      app.store.bindAccount(OTHER);
      app.store.bindAccount(OWNER);
      return {owner: OWNER, revision: 0, fileID: ''};
    };
    const work = phase === 'identity' ? app.social.saveProfile({name: '未提交昵称', bio: ''}) : app.social.addToCookbook(PUBLIC_ID);
    await assert.rejects(work, error => error.code === 'ACCOUNT_CHANGED');
    assert.equal(app.social.findImportedRecipe(PUBLIC_ID), null);
    assert.equal(app.calls.filter(item => item.action === 'updateProfile').length, 0);
    assert.equal(app.files.size, 0);
  }
});

test('a storage write failure removes the newly saved photo and leaves existing recipes intact', async () => {
  const app = setup({photo: true});
  const before = app.store.getState();
  app.hooks.copy = () => { app.hooks.storage = () => { throw Error('Disk full'); }; };
  await assert.rejects(app.social.addToCookbook(PUBLIC_ID), /保存失败/);
  assert.deepEqual(copy(app.store.getState()), copy(before));
  assert.equal(app.files.size, 0);
});

test('a removed recipe cannot be newly copied', async () => {
  const app = setup();
  app.hooks.request = () => ({error: {code: 'NOT_FOUND'}});
  await assert.rejects(app.social.addToCookbook(PUBLIC_ID), /已移除/);
  assert.equal(app.social.findImportedRecipe(PUBLIC_ID), null);
});

test('re-adding a deliberately deleted shared recipe advances past its tombstone', () => {
  const app = setup();
  const first = app.store.addPublicRecipe(publicRecipe(), OWNER);
  app.store.deleteRecipe(first.recipeId);
  const deletion = app.store.getSyncSnapshot().deleted.recipes.find(item => item.id === first.recipeId);
  const second = app.store.addPublicRecipe(publicRecipe(), OWNER);
  assert.equal(second.recipeId, first.recipeId);
  assert.ok(app.store.getRecipe(second.recipeId).updatedAt > deletion.updatedAt);
  assert.equal(app.store.getSyncSnapshot().deleted.recipes.length, 1);
});

test('source metadata survives editing, portable backup, local reload and private cloud validation', async () => {
  const app = setup();
  await app.social.addToCookbook(PUBLIC_ID);
  const own = app.social.findImportedRecipe(PUBLIC_ID);
  app.store.saveRecipe(Object.assign({}, own, {note: '我自己的小心得'}));
  const exported = JSON.parse(app.store.exportBackup());
  const saved = exported.recipes.find(item => item.id === own.id);
  assert.deepEqual(saved.source, copy(own.source));
  app.store.bindAccount(OTHER);
  app.store.bindAccount(OWNER);
  assert.deepEqual(copy(app.store.getRecipe(own.id).source), copy(own.source));
  const snapshot = app.store.getSyncSnapshot();
  const clean = validator.validateSnapshot(Buffer.from(JSON.stringify(snapshot)), {env: 'social-test', owner: OWNER});
  assert.deepEqual(clean.data.recipes.find(item => item.id === own.id).source, copy(own.source));
});

test('malformed source metadata is rejected both locally and by private cloud validation', () => {
  const app = setup();
  const result = app.store.addPublicRecipe(publicRecipe(), OWNER);
  for (const invalid of [{profileId: 'raw-openid'}, {recipeId: '../secret'}, {authorName: ''}, {owner: OWNER}]) {
    const snapshot = copy(app.store.getSyncSnapshot());
    const recipe = snapshot.data.recipes.find(item => item.id === result.recipeId);
    recipe.source = Object.assign(recipe.source, invalid);
    assert.throws(() => app.store.validateSnapshot(snapshot));
    assert.throws(() => validator.validateSnapshot(Buffer.from(JSON.stringify(snapshot)), {env: 'social-test', owner: OWNER}));
  }
});

test('stable shared IDs from a synced second device prevent importing another copy', () => {
  const first = setup();
  first.store.addPublicRecipe(publicRecipe(), OWNER);
  const second = setup();
  const info = second.store.getSyncInfo();
  second.store.applySyncedSnapshot(first.store.getSyncSnapshot(), {owner: OWNER, sequence: info.sequence, revision: 1});
  const count = second.store.getState().recipes.length;
  assert.equal(second.store.addPublicRecipe(publicRecipe(), OWNER).added, false);
  assert.equal(second.store.getState().recipes.length, count);
});

const COOKSNAP_ID = 'f'.repeat(64);
const cooksnapView = () => ({id: COOKSNAP_ID, recipeId: PUBLIC_ID, author: {id: PROFILE_ID, name: '小南瓜'},
  photoURL: 'https://storage.example/cooksnap?sign=123', text: '蒸得很软，宝宝喜欢。', createdAt: 1234, isSelf: true});
const feedbackResult = () => ({saveCount: 2, cooksnapCount: 1, cooksnaps: [cooksnapView()], nextOffset: null});
const cooksnapInput = () => ({photoPath: 'wxfile://tmp/my-dish', text: '蒸得很软，宝宝喜欢。', requestId: 'cooksnap-request-1234'});
const flushTasks = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };

test('feedback reads cache and coalesce while stripping all nonpublic response fields', async () => {
  const app = setup();
  app.hooks.request = () => {
    const result = feedbackResult();
    Object.assign(result.cooksnaps[0], {owner: OWNER, babyBirthDate: '2025-01-01', privatePhoto: 'cloud://secret'});
    result.cooksnaps[0].author.babyName = '宝宝';
    return result;
  };
  const [a, b] = await Promise.all([app.social.getRecipeFeedback(PUBLIC_ID), app.social.getRecipeFeedback(PUBLIC_ID)]);
  assert.deepEqual(copy(a), feedbackResult());
  a.cooksnaps[0].text = 'local edit';
  assert.equal(b.cooksnaps[0].text, cooksnapView().text);
  await app.social.getRecipeFeedback(PUBLIC_ID);
  assert.equal(app.calls.filter(item => item.action === 'recipeFeedback').length, 1);
  await app.social.getRecipeFeedback(PUBLIC_ID, 0, {force: true});
  assert.equal(app.calls.filter(item => item.action === 'recipeFeedback').length, 2);
});

test('feedback rejects malformed photos, wrong recipes and nonadvancing pagination', async () => {
  for (const change of [r => { r.cooksnaps[0].photoURL = 'http://secret'; }, r => { r.cooksnaps[0].recipeId = OTHER; },
    r => { r.saveCount = -1; }, r => { r.nextOffset = 0; }, r => { r.cooksnaps[0].isSelf = 'yes'; }]) {
    const app = setup();
    app.hooks.request = () => { const r = feedbackResult(); change(r); return r; };
    await assert.rejects(app.social.getRecipeFeedback(PUBLIC_ID), error => error.code === 'INVALID_FEEDBACK');
  }
});

test('feedback keeps safe optional author avatars and drops unsafe avatar values', async () => {
  for (const avatarURL of ['https://storage.example/avatar.png?sign=123', undefined, '', 'http://storage.example/avatar.png',
    'cloud://secret', 'javascript:alert(1)', 'https://storage.example\\@other.test/avatar', 'https://storage.example/avatar\n.png']) {
    const app = setup();
    app.hooks.request = () => {
      const result = feedbackResult();
      result.cooksnaps[0].author.avatarURL = avatarURL;
      result.cooksnaps[0].author.avatarFileID = 'cloud://private';
      return result;
    };
    const first = await app.social.getRecipeFeedback(PUBLIC_ID);
    const cached = await app.social.getRecipeFeedback(PUBLIC_ID);
    const expected = cooksnapView().author;
    if (avatarURL === 'https://storage.example/avatar.png?sign=123') expected.avatarURL = avatarURL;
    assert.deepEqual(copy(first.cooksnaps[0].author), expected);
    assert.deepEqual(copy(cached.cooksnaps[0].author), expected);
  }
});

test('author inbox keeps saves anonymous and exposes only the public cooksnap fields', async () => {
  const app = setup();
  app.hooks.request = () => ({saveCount: 1, cooksnapCount: 1, nextOffset: null, items: [
    {id: COOKSNAP_ID, type: 'save', recipeId: PUBLIC_ID, recipeName: '南瓜饭', createdAt: 100, actorName: 'must not leak', actorAvatarURL: 'https://storage.example/private-avatar.png', owner: OTHER, photoURL: 'private', text: 'private'},
    {id: PUBLIC_ID, type: 'cooksnap', recipeId: PUBLIC_ID, recipeName: '南瓜饭', createdAt: 200, actorName: '家长', actorAvatarURL: 'https://storage.example/avatar.png', photoURL: cooksnapView().photoURL, text: '做成了', owner: OWNER}
  ]});
  const result = await app.social.getFeedbackInbox();
  assert.deepEqual(copy(result.items[0]), {id: COOKSNAP_ID, type: 'save', recipeId: PUBLIC_ID, recipeName: '南瓜饭', createdAt: 100, photoURL: '', text: ''});
  assert.equal(Object.hasOwn(result.items[1], 'owner'), false);
  assert.equal(result.items[1].actorName, '家长');
  assert.equal(result.items[1].actorAvatarURL, 'https://storage.example/avatar.png');
});

test('author inbox drops absent and unsafe cooksnap actor avatars', async () => {
  for (const actorAvatarURL of [undefined, '', null, 'http://storage.example/avatar.png', 'cloud://secret',
    'https://storage.example\\@other.test/avatar', 'https://storage.example/avatar\n.png']) {
    const app = setup();
    app.hooks.request = () => ({saveCount: 0, cooksnapCount: 1, nextOffset: null, items: [
      {id: PUBLIC_ID, type: 'cooksnap', recipeId: PUBLIC_ID, recipeName: '南瓜饭', createdAt: 200,
        actorName: '家长', actorAvatarURL, photoURL: cooksnapView().photoURL, text: '做成了'}
    ]});
    const result = await app.social.getFeedbackInbox();
    assert.equal(Object.hasOwn(result.items[0], 'actorAvatarURL'), false);
    assert.equal(result.items[0].actorName, '家长');
  }
});

test('cooksnap submission coalesces taps, uploads an owned image, and strips extra response data', async () => {
  const app = setup();
  const input = cooksnapInput();
  app.files.set(input.photoPath, PNG);
  app.hooks.request = () => ({cooksnap: {...cooksnapView(), owner: OWNER}});
  const first = app.social.addCooksnap(PUBLIC_ID, input);
  assert.equal(app.social.addCooksnap(PUBLIC_ID, input), first);
  assert.deepEqual(copy(await first), {cooksnap: cooksnapView()});
  const upload = app.calls.find(item => item.action === 'upload');
  assert.match(upload.cloudPath, new RegExp('^users/' + OWNER + '/photos/cooksnap-.*\\.png$'));
  const request = app.calls.find(item => item.action === 'addCooksnap');
  assert.equal(request.photoFileID, 'cloud://social-test.bucket/' + upload.cloudPath);
  assert.equal(request.expectedOwner, OWNER);
  assert.equal(app.calls.filter(item => item.action === 'upload').length, 1);
  assert.equal(app.files.has(input.photoPath), true);
});

test('a lost cooksnap response retries the same upload and request without deleting cloud files', async () => {
  const app = setup();
  const input = cooksnapInput();
  app.files.set(input.photoPath, PNG);
  let first = true;
  app.hooks.request = () => { if (first) { first = false; throw Error('response lost'); } return {cooksnap: cooksnapView()}; };
  await assert.rejects(app.social.addCooksnap(PUBLIC_ID, input), error => error.code === 'NETWORK');
  await app.social.addCooksnap(PUBLIC_ID, input);
  const requests = app.calls.filter(item => item.action === 'addCooksnap');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].requestId, requests[1].requestId);
  assert.equal(requests[0].photoFileID, requests[1].photoFileID);
  assert.equal(app.calls.filter(item => item.action === 'upload').length, 1);
  assert.throws(() => app.social.addCooksnap(PUBLIC_ID, {...input, text: 'changed'}), error => error.code === 'CONFLICT');
});

test('large cooksnap input is resized before upload and compressed temporary files are reclaimed', async () => {
  const app = setup();
  const input = cooksnapInput();
  app.files.set(input.photoPath, Buffer.alloc(2 * 1024 * 1024));
  app.hooks.imageInfo = args => args.src === input.photoPath ? {width: 3000, height: 2000} : {width: 750, height: 500};
  app.hooks.request = () => ({cooksnap: cooksnapView()});
  await app.social.addCooksnap(PUBLIC_ID, input);
  assert.deepEqual(app.calls.find(item => item.action === 'compress'), {action: 'compress', width: 750, height: 500});
  assert.equal(app.files.has('wxfile://tmp/compressed-photo'), false);
  assert.equal(app.files.has(input.photoPath), true);
});

test('old clients that ignore resize dimensions cannot upload an oversized cooksnap', async () => {
  const app = setup();
  const input = cooksnapInput();
  app.files.set(input.photoPath, PNG);
  app.hooks.imageInfo = () => ({width: 3000, height: 2000});
  await assert.rejects(app.social.addCooksnap(PUBLIC_ID, input), error => error.code === 'INVALID_COOKSNAP_PHOTO');
  assert.equal(app.calls.some(item => item.action === 'upload' || item.action === 'addCooksnap'), false);
  assert.equal(app.files.has('wxfile://tmp/compressed-photo'), false);
});

test('cooksnap rejects unsupported bytes, oversized originals, mismatched upload ownership and malformed success', async () => {
  for (const mode of ['bytes', 'size', 'owner', 'result']) {
    const app = setup();
    const input = cooksnapInput();
    app.files.set(input.photoPath, mode === 'bytes' ? Buffer.from('not-an-image') : PNG);
    if (mode === 'size') app.hooks.size = 11 * 1024 * 1024;
    if (mode === 'owner') app.hooks.upload = args => ({fileID: 'cloud://wrong-env.bucket/' + args.cloudPath});
    if (mode === 'result') app.hooks.request = () => ({cooksnap: {...cooksnapView(), recipeId: OTHER}});
    await assert.rejects(app.social.addCooksnap(PUBLIC_ID, input));
    if (mode !== 'result') assert.equal(app.calls.some(item => item.action === 'addCooksnap'), false);
  }
});

test('account switches during photo work cannot publish a cooksnap into another session', async () => {
  for (const phase of ['info', 'imageInfo', 'read', 'upload']) {
    const app = setup();
    const input = cooksnapInput();
    app.files.set(input.photoPath, PNG);
    app.hooks[phase] = () => { app.store.bindAccount(OTHER); app.store.bindAccount(OWNER); return {width: 640, height: 480}; };
    await assert.rejects(app.social.addCooksnap(PUBLIC_ID, input), error => error.code === 'ACCOUNT_CHANGED');
    assert.equal(app.calls.some(item => item.action === 'addCooksnap'), false);
  }
});

test('cooksnap input is snapshotted before asynchronous identity checks', async () => {
  const app = setup();
  const input = cooksnapInput();
  app.files.set(input.photoPath, PNG);
  app.hooks.request = () => ({cooksnap: cooksnapView()});
  const work = app.social.addCooksnap(PUBLIC_ID, input);
  input.text = 'not approved'; input.requestId = 'another-request';
  await work;
  const request = app.calls.find(item => item.action === 'addCooksnap');
  assert.equal(request.text, cooksnapInput().text);
  assert.equal(request.requestId, cooksnapInput().requestId);
});

test('deleting a cooksnap validates success and invalidates cached feedback', async () => {
  const app = setup();
  app.hooks.request = args => args.data.action === 'deleteCooksnap' ? {deleted: true} : feedbackResult();
  await app.social.getRecipeFeedback(PUBLIC_ID);
  assert.deepEqual(copy(await app.social.deleteCooksnap(COOKSNAP_ID)), {deleted: true});
  await app.social.getRecipeFeedback(PUBLIC_ID);
  assert.equal(app.calls.filter(item => item.action === 'recipeFeedback').length, 2);
});

test('cooksnap changes and save receipts invalidate feedback without discarding mine metadata', async () => {
  const app = setup(), input = cooksnapInput();
  app.files.set(input.photoPath, PNG);
  app.hooks.request = args => {
    if (args.data.action === 'mine') return {profile: {name: '小厨房'}, published: []};
    if (args.data.action === 'addCooksnap') return {cooksnap: cooksnapView()};
    if (args.data.action === 'deleteCooksnap') return {deleted: true};
    if (args.data.action === 'recipeFeedback') return feedbackResult();
    if (args.data.action === 'recordSave') return {recorded: true};
  };
  await app.social.getMine();
  await app.social.getRecipeFeedback(PUBLIC_ID);
  const mineVersion = app.social.getMineReadVersion(), globalVersion = app.social.getReadVersion();
  await app.social.addCooksnap(PUBLIC_ID, input);
  await app.social.getRecipeFeedback(PUBLIC_ID);
  await app.social.deleteCooksnap(COOKSNAP_ID);
  await app.social.getRecipeFeedback(PUBLIC_ID);
  await app.social.addToCookbook(PUBLIC_ID);
  await flushTasks();
  assert.equal(app.calls.filter(item => item.action === 'recordSave').length, 1);
  assert.deepEqual(app.storage.get('baby-bites-save-receipts:' + OWNER), []);
  await app.social.getRecipeFeedback(PUBLIC_ID);
  await app.social.getMine();
  assert.ok(app.social.getReadVersion() > globalVersion);
  assert.equal(app.social.getMineReadVersion(), mineVersion);
  assert.equal(app.calls.filter(item => item.action === 'mine').length, 1);
  assert.equal(app.calls.filter(item => item.action === 'recipeFeedback').length, 4);
});

test('local cookbook save succeeds immediately while an offline receipt remains for the next successful sync', async () => {
  const app = setup();
  app.hooks.request = args => args.data.action === 'recordSave' ? Promise.reject(Error('offline')) : undefined;
  const result = await app.social.addToCookbook(PUBLIC_ID);
  assert.equal(result.added, true);
  await flushTasks();
  const key = 'baby-bites-save-receipts:' + OWNER;
  assert.deepEqual(app.storage.get(key), [{recipeId: PUBLIC_ID, localRecipeId: result.recipeId}]);
  assert.ok(app.store.getRecipe(result.recipeId));
  app.hooks.request = args => args.data.action === 'recordSave' ? {recorded: true} : undefined;
  app.emitSync({state: 'synced', owner: OWNER, identityInvalid: false, identityCheckedAt: app.now()});
  await flushTasks();
  assert.deepEqual(app.storage.get(key), []);
});

test('persisted pending save receipts resume after restarting the client', async () => {
  const first = setup();
  await first.social.addToCookbook(PUBLIC_ID);
  await flushTasks();
  const next = setup({storage: first.storage});
  next.hooks.request = args => args.data.action === 'recordSave' ? {recorded: false} : undefined;
  next.emitSync({state: 'synced', owner: OWNER, identityInvalid: false, identityCheckedAt: next.now()});
  await flushTasks();
  assert.equal(next.calls.filter(item => item.action === 'recordSave').length, 1);
  assert.deepEqual(next.storage.get('baby-bites-save-receipts:' + OWNER), []);
});

test('saved feedback never publishes before snapshot sync completes or follows account switches', async () => {
  const app = setup();
  let release;
  app.hooks.request = args => {
    if (args.data.action === 'recipe') app.hooks.sync = () => new Promise(resolve => { release = resolve; });
    return undefined;
  };
  const result = await app.social.addToCookbook(PUBLIC_ID);
  await flushTasks();
  assert.ok(app.store.getRecipe(result.recipeId));
  assert.equal(app.calls.some(item => item.action === 'recordSave'), false);
  app.store.bindAccount(OTHER);
  release();
  await flushTasks();
  assert.equal(app.calls.some(item => item.action === 'recordSave'), false);
  assert.equal(app.storage.get('baby-bites-save-receipts:' + OWNER).length, 1);
});

test('deleted local copies and unavailable originals retire obsolete receipts without fake feedback', async () => {
  for (const removedOriginal of [false, true]) {
    const app = setup();
    await app.social.addToCookbook(PUBLIC_ID);
    await flushTasks();
    if (!removedOriginal) app.store.deleteRecipe('shared-' + PUBLIC_ID);
    const before = app.calls.filter(item => item.action === 'recordSave').length;
    app.hooks.request = args => args.data.action === 'recordSave' ? {error: {code: 'NOT_FOUND'}} : undefined;
    app.emitSync({state: 'synced', owner: OWNER, identityInvalid: false, identityCheckedAt: app.now()});
    await flushTasks();
    assert.deepEqual(app.storage.get('baby-bites-save-receipts:' + OWNER), []);
    assert.equal(app.calls.filter(item => item.action === 'recordSave').length - before, removedOriginal ? 1 : 0);
  }
});

test('receipt storage quota failure does not roll back a successfully saved recipe', async () => {
  const app = setup();
  app.hooks.storage = key => { if (key.startsWith('baby-bites-save-receipts:')) throw Error('quota'); };
  app.hooks.request = args => args.data.action === 'recordSave' ? {recorded: true} : undefined;
  const result = await app.social.addToCookbook(PUBLIC_ID);
  await flushTasks();
  assert.equal(result.added, true);
  assert.ok(app.store.getRecipe(result.recipeId));
  assert.equal(app.calls.filter(item => item.action === 'recordSave').length, 1);
});

test('cooksnap validates required photo, sentence and idempotency key before any request', () => {
  const app = setup();
  for (const patch of [{photoPath: ''}, {text: ''}, {text: 'x'.repeat(121)}, {text: 'hidden\u0000text'}, {requestId: '../bad'}]) {
    assert.throws(() => app.social.addCooksnap(PUBLIC_ID, {...cooksnapInput(), ...patch}), error => error.code === 'INVALID_COOKSNAP');
  }
  assert.deepEqual(app.calls, []);
});

test('an account switch while compression returns still cleans its temporary photo', async () => {
  const app = setup();
  const input = cooksnapInput();
  app.files.set(input.photoPath, PNG);
  app.hooks.imageInfo = () => ({width: 2000, height: 1000});
  app.hooks.compress = () => {
    const tempFilePath = 'wxfile://tmp/compress-late';
    app.files.set(tempFilePath, PNG);
    app.store.bindAccount(OTHER); app.store.bindAccount(OWNER);
    return {tempFilePath};
  };
  await assert.rejects(app.social.addCooksnap(PUBLIC_ID, input), error => error.code === 'ACCOUNT_CHANGED');
  assert.equal(app.files.has('wxfile://tmp/compress-late'), false);
  assert.equal(app.files.has(input.photoPath), true);
  assert.equal(app.calls.some(item => item.action === 'upload'), false);
});

test('a save receipt is never queued when the local cookbook write fails', async () => {
  const app = setup();
  app.hooks.request = args => { if (args.data.action === 'recipe') app.hooks.storage = () => { throw Error('disk full'); }; return undefined; };
  await assert.rejects(app.social.addToCookbook(PUBLIC_ID));
  await flushTasks();
  assert.equal(app.social.findImportedRecipe(PUBLIC_ID), null);
  assert.equal(app.calls.some(item => item.action === 'recordSave'), false);
  assert.equal(app.storage.has('baby-bites-save-receipts:' + OWNER), false);
});

test('family social reads include membership preconditions and preserve the original author link', async () => {
  const scope = {kind: 'family', id: 'f'.repeat(64), membershipId: 'e'.repeat(32)};
  const app = setup({scope});
  app.hooks.request = args => ({publication: {id: PUBLIC_ID, sourceRecipeId: args.data.sourceRecipeId,
    createdBy: OTHER, sourceUpdatedAt: 5, privateNote: 'must not reach UI'}});
  const result = await app.social.getFamilyRecipeLink('family-dish');
  assert.deepEqual(copy(result), {publication: {id: PUBLIC_ID, sourceRecipeId: 'family-dish', createdBy: OTHER, sourceUpdatedAt: 5}});
  assert.deepEqual(app.calls.find(c => c.action === 'familyRecipeLink'), {action: 'familyRecipeLink', sourceRecipeId: 'family-dish', expectedOwner: OWNER, expectedScope: scope, protocolVersion: 2});
});

test('family social identity rejects a stale membership and never sends the content request', async () => {
  const scope = {kind: 'family', id: 'f'.repeat(64), membershipId: 'e'.repeat(32)};
  const app = setup({scope});
  app.hooks.identity = () => ({owner: OWNER, scope: {...scope, membershipId: 'd'.repeat(32)}});
  await assert.rejects(app.social.getMine(), error => error.code === 'FAMILY_CHANGED');
  assert.equal(app.calls.some(c => c.action === 'mine'), false);
});

test('same actor leaving and returning to a family invalidates a pending public response', async () => {
  const scope = {kind: 'family', id: 'f'.repeat(64), membershipId: 'e'.repeat(32)};
  const app = setup({scope});
  app.hooks.request = () => {
    app.store.bindScope(OWNER, {kind: 'personal', id: OWNER}); app.store.bindScope(OWNER, scope);
    return {profile: {name: 'old family response'}, published: []};
  };
  await assert.rejects(app.social.getMine(), error => error.code === 'ACCOUNT_CHANGED');
});

test('share links read only existing public card fields while local changes and photos remain unsynchronized', async () => {
  const app = setup(), id = readyUserRecipe(app), publicId = publicIdFor(OWNER, id);
  app.store.saveRecipe({...app.store.getRecipe(id), name: '本地新菜名', photo: 'wxfile://usr/unsynced.png', note: 'SECRET'});
  const before = copy(app.store.getSyncSnapshot());
  app.hooks.sync = () => { throw Error('sharing must not wait for sync'); };
  app.setSyncState('pending');
  const response = {...publicRecipe(), id: publicId, name: '服务器上的旧公开菜名',
    photoURL: 'https://storage.example/public.jpg', note: 'SECRET', babyBirthDate: '2025-01-01'};
  app.hooks.request = args => { assert.equal(args.data.action, 'recipe'); return {recipe: response}; };
  const result = await app.social.getRecipeShareLink(id);
  assert.deepEqual(copy(result), {recipe: {id: publicId, name: response.name, photoURL: response.photoURL}});
  assert.deepEqual(app.calls.map(item => item.action), ['identity', 'recipe']);
  assert.equal(app.calls[1].recipeId, publicId);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|note|babyBirthDate|favorite|logs|localVersion/);
  assert.deepEqual(copy(app.store.getSyncSnapshot()), before);
  assert.equal(app.store.getSyncInfo().dirty, true);
  await app.social.getRecipeShareLink(id, {force: true});
  assert.deepEqual(app.calls.map(item => item.action), ['identity', 'recipe', 'recipe']);
});

test('sync revision changes never restart pending share-card reads or break same-identity request coalescing', async () => {
  for (const field of ['revision', 'publicationVersion']) {
    const app = setup(), id = readyUserRecipe(app), publicId = publicIdFor(OWNER, id);
    let release, attempts = 0;
    const response = {recipe: {...publicRecipe(), id: publicId, name: '本次已读取的公开菜名'}};
    app.hooks.request = args => {
      assert.equal(args.data.action, 'recipe');
      if (++attempts === 1) return new Promise(resolve => { release = resolve; });
      return {recipe: {...response.recipe, name: '不应自动重读'}};
    };
    const first = app.social.getRecipeShareLink(id), second = app.social.getRecipeShareLink(id);
    await flushTasks(); assert.equal(attempts, 1);
    const version = app.social.getReadVersion();
    app.emitSync({owner: OWNER, state: 'pending', [field]: 20});
    assert.ok(app.social.getReadVersion() > version);
    const third = app.social.getRecipeShareLink(id); await flushTasks();
    assert.equal(attempts, 1, field + ' changes must keep the original request');
    release(response);
    const results = await Promise.all([first, second, third]);
    results.forEach(result => assert.equal(result.recipe.name, response.recipe.name));
    assert.equal(attempts, 1, field + ' changes must not retry after the response');
    assert.equal(app.calls.some(item => item.action === 'sync'), false);
    await app.social.getRecipeShareLink(id, {force: true});
    assert.equal(attempts, 2, 'an explicit later read still fetches the current card');
  }
});

test('missing public links fail as read errors and explicit retries never trigger synchronization or publication', async () => {
  for (const code of ['NOT_FOUND', 'NOT_PUBLIC', 'RECIPE_NOT_FOUND']) {
    const app = setup(), id = readyUserRecipe(app), publicId = publicIdFor(OWNER, id);
    app.hooks.sync = () => { throw Error('sharing must not synchronize'); };
    app.hooks.request = args => { assert.equal(args.data.action, 'recipe'); return {error: {code}}; };
    await assert.rejects(app.social.getRecipeShareLink(id), error => error.code === code);
    assert.deepEqual(app.calls.map(item => item.action), ['identity', 'recipe']);
    app.hooks.request = () => ({recipe: {...publicRecipe(), id: publicId}});
    assert.equal((await app.social.getRecipeShareLink(id, {force: true})).recipe.id, publicId);
    assert.deepEqual(app.calls.map(item => item.action), ['identity', 'recipe', 'recipe']);
  }
});

test('ordinary content edits during identity or card reads do not invalidate an existing share link', async () => {
  for (const phase of ['identity', 'recipe']) {
    const app = setup(), id = readyUserRecipe(app), publicId = publicIdFor(OWNER, id);
    const edit = () => app.store.saveRecipe({...app.store.getRecipe(id), name: '等待时修改的名字',
      photo: 'wxfile://usr/new-photo.jpg', note: '新心得'});
    if (phase === 'identity') app.hooks.identity = () => { edit(); return {owner: OWNER, revision: 0, fileID: ''}; };
    app.hooks.request = args => {
      assert.equal(args.data.action, 'recipe');
      if (phase === 'recipe') edit();
      return {recipe: {...publicRecipe(), id: publicId, name: '已公开的名字'}};
    };
    const result = await app.social.getRecipeShareLink(id);
    assert.equal(result.recipe.name, '已公开的名字'); assert.equal(result.recipe.id, publicId);
    assert.equal(app.store.getRecipe(id).name, '等待时修改的名字');
    assert.deepEqual(app.calls.map(item => item.action), ['identity', 'recipe']);
  }
});

test('account switches and account ABA during share-link awaits cannot reuse the previous account response', async () => {
  for (const phase of ['identity', 'recipe']) for (const returnToOriginal of [false, true]) {
    const app = setup(), id = readyUserRecipe(app), publicId = publicIdFor(OWNER, id);
    const change = () => { app.store.bindAccount(OTHER); if (returnToOriginal) app.store.bindAccount(OWNER); };
    if (phase === 'identity') app.hooks.identity = () => { change(); return {owner: OWNER, revision: 0, fileID: ''}; };
    app.hooks.request = args => {
      if (phase === 'recipe') change();
      return {recipe: {...publicRecipe(), id: publicId}};
    };
    await assert.rejects(app.social.getRecipeShareLink(id), error => error.code === 'ACCOUNT_CHANGED', phase + ':' + returnToOriginal);
    assert.equal(app.calls.some(item => item.action === 'sync'), false);
  }
  const app = setup(), id = readyUserRecipe(app); app.setSyncOwner(OTHER);
  await assert.rejects(app.social.getRecipeShareLink(id), error => error.code === 'ACCOUNT_CHANGED');
  assert.deepEqual(app.calls.map(item => item.action), ['identity']);
});

test('saved recipe share links read the original publication without synchronizing or looking up a duplicate', async () => {
  const app = setup(), id = readyUserRecipe(app);
  app.store.saveRecipe({...app.store.getRecipe(id), name: '我调整后的本地菜名',
    source: {recipeId: PUBLIC_ID, profileId: PROFILE_ID, authorName: '原作者'}});
  app.hooks.request = args => {
    assert.equal(args.data.action, 'recipe'); assert.equal(args.data.recipeId, PUBLIC_ID);
    return {recipe: {...publicRecipe(), name: '原作者的菜名'}};
  };
  const result = await app.social.getRecipeShareLink(id);
  assert.deepEqual(copy(result), {recipe: {id: PUBLIC_ID, name: '原作者的菜名', photoURL: ''}});
  assert.deepEqual(app.calls.map(item => item.action), ['identity', 'recipe']);
  app.hooks.request = () => ({error: {code: 'NOT_FOUND'}});
  await assert.rejects(app.social.getRecipeShareLink(id), error => error.code === 'NOT_FOUND');
  assert.equal(app.calls.some(item => ['sync', 'publish', 'previewPublication', 'mine', 'familyRecipeLink'].includes(item.action)), false);
});

test('built-in and deleted local recipes fail before any share-card lookup', async () => {
  const app = setupEditedBuiltIn(), original = app.store.getState().recipes[0];
  app.store.saveRecipe({...original, name: '改过名字的内置菜'});
  await assert.rejects(app.social.getRecipeShareLink(original.id), error => error.code === 'BUILTIN_RECIPE');
  const id = readyUserRecipe(app); app.store.deleteRecipe(id);
  await assert.rejects(app.social.getRecipeShareLink(id), error => error.code === 'RECIPE_NOT_FOUND');
  assert.deepEqual(app.calls, []);
});

test('family members read the original creator card directly without checking publication freshness', async () => {
  const scope = {kind: 'family', id: 'f'.repeat(64), membershipId: 'e'.repeat(32)};
  const app = setup({scope}), id = readyUserRecipe(app), publicId = publicIdFor(OTHER, id);
  app.store.saveRecipe({...app.store.getRecipe(id), createdBy: OTHER, name: '家庭尚未同步的新名称'});
  app.hooks.sync = () => { throw Error('sharing must not synchronize'); };
  app.hooks.request = args => {
    assert.equal(args.data.action, 'recipe'); assert.equal(args.data.recipeId, publicId);
    return {recipe: {...publicRecipe(), id: publicId, name: '家人已公开的旧名称'}};
  };
  const result = await app.social.getRecipeShareLink(id);
  assert.equal(result.recipe.id, publicId); assert.equal(result.recipe.name, '家人已公开的旧名称');
  assert.deepEqual(app.calls.map(item => item.action), ['identity', 'recipe']);
  const request = app.calls[1];
  assert.deepEqual(request.expectedScope, scope); assert.equal(request.expectedOwner, OWNER); assert.equal(request.protocolVersion, 2);
  assert.equal(app.store.getRecipe(id).createdBy, OTHER); assert.equal(app.store.getSyncInfo().dirty, true);
});

test('family share links keep leave-and-rejoin protection and never guess missing creation attribution', async () => {
  const scope = {kind: 'family', id: 'f'.repeat(64), membershipId: 'e'.repeat(32)};
  for (const phase of ['identity', 'recipe']) {
    const app = setup({scope}), id = readyUserRecipe(app), publicId = publicIdFor(OWNER, id);
    app.store.saveRecipe({...app.store.getRecipe(id), createdBy: OWNER});
    const change = () => { app.store.bindScope(OWNER, {kind: 'personal', id: OWNER}); app.store.bindScope(OWNER, scope); };
    if (phase === 'identity') app.hooks.identity = () => { change(); return {owner: OWNER, scope, revision: 0, fileID: ''}; };
    app.hooks.request = () => { if (phase === 'recipe') change(); return {recipe: {...publicRecipe(), id: publicId}}; };
    await assert.rejects(app.social.getRecipeShareLink(id), error => error.code === 'ACCOUNT_CHANGED', phase);
    assert.equal(app.calls.some(item => item.action === 'sync'), false);
  }
  const app = setup({scope}), id = readyUserRecipe(app);
  await assert.rejects(app.social.getRecipeShareLink(id), error => error.code === 'PUBLICATION_PENDING');
  assert.deepEqual(app.calls, []);
});

test('sharing waits for account availability without starting a synchronization', async () => {
  const app = setup({unbound: true}), id = app.store.saveRecipe({...publicRecipe(), id: undefined});
  await assert.rejects(app.social.getRecipeShareLink(id), error => error.code === 'ACCOUNT_REQUIRED');
  assert.deepEqual(app.calls, []);
});

test('deletion or a changed original source during share reads cannot retain the old card', async () => {
  for (const phase of ['identity', 'recipe']) for (const change of ['delete', 'source']) {
    const app = setup(), id = readyUserRecipe(app), publicId = publicIdFor(OWNER, id);
    const update = () => {
      if (change === 'delete') app.store.deleteRecipe(id);
      else app.store.saveRecipe({...app.store.getRecipe(id),
        source: {recipeId: PUBLIC_ID, profileId: PROFILE_ID, authorName: '不同的原作者'}});
    };
    if (phase === 'identity') app.hooks.identity = () => { update(); return {owner: OWNER, revision: 0, fileID: ''}; };
    app.hooks.request = () => { if (phase === 'recipe') update(); return {recipe: {...publicRecipe(), id: publicId}}; };
    await assert.rejects(app.social.getRecipeShareLink(id), error => error.code === 'RECIPE_CHANGED', phase + ':' + change);
    assert.equal(app.calls.some(item => item.action === 'sync'), false);
  }
});

test('share links validate public response identities, names and signed photo URLs', async () => {
  for (const change of [recipe => { recipe.id = 'f'.repeat(64); }, recipe => { recipe.name = ''; },
    recipe => { recipe.name = 'x'.repeat(61); }, recipe => { recipe.photoURL = 'http://unsafe.example/photo'; }]) {
    const app = setup(), id = readyUserRecipe(app), recipe = {...publicRecipe(), id: publicIdFor(OWNER, id)}; change(recipe);
    app.hooks.request = () => ({recipe});
    await assert.rejects(app.social.getRecipeShareLink(id), error => error.code === 'INVALID_RECIPE');
  }
});

const publicMealDay = () => ({author: {id: PROFILE_ID, name: '分享的小厨房', exists: true}, date: '2026-11-24',
  meals: [{meal: 'breakfast', label: '早餐', recipe: {...publicRecipe(), kind: 'public'}}]});

test('public meal plans validate dates and IDs before requests and never cache deleted schedules', async () => {
  const app = setup();
  await assert.rejects(app.social.getMealPlan('bad', '2026-11-24'), /主页/);
  await assert.rejects(app.social.getMealPlan(PROFILE_ID, '2026-02-30'), /日期/);
  await assert.rejects(app.social.getProfileMealPlans(PROFILE_ID, 3001), /分页/);
  assert.equal(app.calls.length, 0);
  app.hooks.request = args => args.data.action === 'mealPlan' ? publicMealDay() : undefined;
  const first = await app.social.getMealPlan(PROFILE_ID, '2026-11-24');
  assert.equal(first.meals[0].recipe.id, PUBLIC_ID);
  app.hooks.request = args => args.data.action === 'mealPlan' ? {error: {code: 'NOT_FOUND'}} : undefined;
  await assert.rejects(app.social.getMealPlan(PROFILE_ID, '2026-11-24'), /移除|无法查看/);
  assert.equal(app.calls.filter(call => call.action === 'mealPlan').length, 2);
});

test('meal plan responses use public fields only and reject mismatched identity or dates', async () => {
  const app = setup();
  app.hooks.request = () => ({...publicMealDay(), nickname: '私人宝宝称呼', logs: ['private'],
    author: {...publicMealDay().author, owner: OWNER, babyBirthDate: '2025-01-01'},
    meals: [{...publicMealDay().meals[0], note: '私人备注', recipe: {...publicMealDay().meals[0].recipe, note: '私有心得', photo: 'wxfile://usr/private.jpg'}}]});
  const result = await app.social.getMealPlan(PROFILE_ID, '2026-11-24');
  assert.doesNotMatch(JSON.stringify(result), /私人|私有|babyBirthDate|wxfile/);
  app.hooks.request = () => ({...publicMealDay(), date: '2026-11-25'});
  await assert.rejects(app.social.getMealPlan(PROFILE_ID, '2026-11-24'), /餐单信息/);
  app.hooks.request = () => ({...publicMealDay(), author: {id: 'e'.repeat(32), name: '另一个主页'}});
  await assert.rejects(app.social.getMealPlan(PROFILE_ID, '2026-11-24'), /餐单信息/);
});

test('sharing a day synchronizes before requesting its public link and rejects concurrent local edits', async () => {
  const app = setup();
  const id = app.store.saveRecipe({...publicRecipe(), id: undefined});
  app.store.saveMealPlans([{date: '2026-11-24', meal: 'breakfast', recipeId: id}]);
  app.hooks.sync = () => {
    const info = app.store.getSyncInfo();
    app.store.applySyncedSnapshot(app.store.getSyncSnapshot(), {owner: OWNER, sequence: info.sequence, revision: info.revision + 1});
  };
  app.hooks.request = args => args.data.action === 'shareMealPlan' ? publicMealDay() : undefined;
  const result = await app.social.getMealPlanShareLink('2026-11-24');
  assert.equal(result.author.id, PROFILE_ID);
  assert.equal(typeof result.localVersion, 'string');
  assert.deepEqual(app.calls.slice(0, 2).map(call => call.action), ['sync', 'shareMealPlan']);
  assert.deepEqual(app.calls[1], {...PERSONAL, action: 'shareMealPlan', date: '2026-11-24'});
  app.hooks.request = args => {
    if (args.data.action !== 'shareMealPlan') return;
    app.store.removeMealPlan('meal-2026-11-24-breakfast');
    return publicMealDay();
  };
  await assert.rejects(app.social.getMealPlanShareLink('2026-11-24'), /已有更新/);
});

test('meal plan lists preserve unavailable recipes without exposing unvalidated rows', async () => {
  const app = setup();
  app.hooks.request = () => ({days: [{date: '2026-11-24', meals: [{meal: 'lunch', recipe: null}]}], nextOffset: null});
  const result = await app.social.getProfileMealPlans(PROFILE_ID);
  assert.equal(result.days[0].meals[0].label, '午餐');
  assert.equal(result.days[0].meals[0].recipe, null);
  app.hooks.request = () => ({days: [publicMealDay(), publicMealDay()], nextOffset: null});
  await assert.rejects(app.social.getProfileMealPlans(PROFILE_ID), /餐单信息/);
});

const AVATAR_PATH = 'wxfile://tmp/chosen-avatar.png';
const avatarInput = changes => ({name: ' 小厨房 ', bio: ' 家常辅食 ', avatarPath: AVATAR_PATH, ...changes});
const avatarSaved = () => ({avatarUpdated: true, profile: {id: PROFILE_ID, name: '小厨房', avatarURL: 'https://storage.example/public-avatar.png'}});

test('profile avatar save uploads a local photo only on save and sends only its owned cloud ID', async () => {
  const app = setup(); app.files.set(AVATAR_PATH, PNG);
  assert.deepEqual(app.calls, []);
  app.hooks.request = args => args.data.action === 'updateProfile' ? avatarSaved() : undefined;
  const before = app.social.getMineReadVersion();
  const result = await app.social.saveProfile(avatarInput());
  const upload = app.calls.find(item => item.action === 'upload');
  assert.match(upload.cloudPath, new RegExp('^users/' + OWNER + '/photos/avatar-[0-9]+-[0-9]+-[a-z0-9]+\\.png$'));
  assert.equal(upload.filePath, AVATAR_PATH);
  assert.deepEqual(app.calls.find(item => item.action === 'updateProfile'), {
    action: 'updateProfile', name: '小厨房', bio: '家常辅食', avatarFileID: 'cloud://social-test.bucket/' + upload.cloudPath, ...PERSONAL
  });
  assert.equal(result.profile.avatarURL, avatarSaved().profile.avatarURL);
  assert.ok(app.social.getMineReadVersion() > before);
  assert.equal(app.calls.filter(item => item.action === 'sync').length, 0);
  assert.ok(app.files.has(AVATAR_PATH));
});

test('omitting avatarPath preserves the current avatar and never forwards caller-supplied cloud IDs or URLs', async () => {
  const app = setup();
  await app.social.saveProfile({name: '小厨房', bio: '', avatarURL: 'https://other.example/avatar.jpg', avatarFileID: 'cloud://untrusted/other'});
  assert.deepEqual(app.calls, [{action: 'identity', protocolVersion: 2}, {action: 'updateProfile', name: '小厨房', bio: '', ...PERSONAL}]);
});

test('family profile avatars remain owned by the member while the request retains the active family scope', async () => {
  const scope = {kind: 'family', id: 'f'.repeat(64), membershipId: 'e'.repeat(32)};
  const app = setup({scope}); app.files.set(AVATAR_PATH, PNG);
  app.hooks.request = args => args.data.action === 'updateProfile' ? avatarSaved() : undefined;
  await app.social.saveProfile(avatarInput());
  const upload = app.calls.find(item => item.action === 'upload'), update = app.calls.find(item => item.action === 'updateProfile');
  assert.ok(upload.cloudPath.startsWith('users/' + OWNER + '/photos/avatar-'));
  assert.deepEqual(update.expectedScope, scope); assert.equal(update.expectedOwner, OWNER);
  assert.equal(app.calls.some(item => item.action === 'sync'), false);
});

test('compressed avatars are removed after upload success or failure while the selected photo remains retryable', async () => {
  for (const succeeds of [true, false]) {
    const app = setup(); app.files.set(AVATAR_PATH, PNG);
    app.hooks.imageInfo = args => args.src === AVATAR_PATH ? {width: 4000, height: 3000} : {width: 750, height: 562};
    if (!succeeds) app.hooks.upload = () => { throw Error('offline'); };
    app.hooks.request = args => args.data.action === 'updateProfile' ? avatarSaved() : undefined;
    if (succeeds) await app.social.saveProfile(avatarInput());
    else await assert.rejects(app.social.saveProfile(avatarInput()), error => error.code === 'PROFILE_AVATAR_UPLOAD_FAILED');
    assert.deepEqual(app.calls.find(item => item.action === 'compress'), {action: 'compress', width: 750, height: 562});
    assert.equal(app.files.has('wxfile://tmp/compressed-photo'), false); assert.ok(app.files.has(AVATAR_PATH));
  }
});

test('invalid avatar paths are rejected before identity, filesystem, upload or profile requests', () => {
  for (const avatarPath of ['', null, undefined, {}, 'cloud://social-test.bucket/users/avatar.png',
    'https://example.com/avatar.png', 'https://tmp.evil.example/avatar.png', '//remote/avatar.png', 'relative.png', 'wxfile://tmp/bad\npath']) {
    const app = setup();
    assert.throws(() => app.social.saveProfile(avatarInput({avatarPath})), error => error.code === 'INVALID_PROFILE_AVATAR');
    assert.deepEqual(app.calls, []);
  }
});

test('duplicate avatar saves share upload and mutation, and a failed save reuses the upload with changed profile text', async () => {
  const app = setup(); app.files.set(AVATAR_PATH, PNG);
  let release, attempts = 0;
  app.hooks.upload = args => new Promise(resolve => { release = () => resolve({fileID: 'cloud://social-test.bucket/' + args.cloudPath}); });
  app.hooks.request = args => {
    if (args.data.action !== 'updateProfile') return;
    if (++attempts === 1) throw Error('lost response');
    return avatarSaved();
  };
  const first = app.social.saveProfile(avatarInput()), duplicate = app.social.saveProfile(avatarInput());
  assert.equal(first, duplicate);
  const rejected = assert.rejects(first, error => error.code === 'NETWORK');
  await flushTasks(); assert.equal(app.calls.filter(item => item.action === 'upload').length, 1);
  release(); await rejected;
  assert.ok(app.files.has(AVATAR_PATH));
  await app.social.saveProfile(avatarInput({bio: '修改后的简介'}));
  assert.equal(app.calls.filter(item => item.action === 'upload').length, 1);
  const updates = app.calls.filter(item => item.action === 'updateProfile');
  assert.equal(updates.length, 2); assert.equal(updates[1].bio, '修改后的简介');
  assert.equal(updates[0].avatarFileID, updates[1].avatarFileID);
});

test('avatar saves require explicit backend confirmation and preserve the uploaded file for a supported retry', async () => {
  for (const response of [{ok: true}, {profile: avatarSaved().profile}, {avatarUpdated: true}, {avatarUpdated: 'true', profile: {}}]) {
    const app = setup(); app.files.set(AVATAR_PATH, PNG);
    app.hooks.request = args => args.data.action === 'updateProfile' ? response : undefined;
    await assert.rejects(app.social.saveProfile(avatarInput()), error => error.code === 'PROFILE_AVATAR_UPDATE_UNAVAILABLE');
    app.hooks.request = args => args.data.action === 'updateProfile' ? {avatarUpdated: true, profile: {id: PROFILE_ID, avatarURL: ''}} : undefined;
    const result = await app.social.saveProfile(avatarInput());
    assert.equal(result.avatarUpdated, true); assert.equal(result.profile.avatarURL, '');
    assert.equal(app.calls.filter(item => item.action === 'upload').length, 1);
  }
});

test('avatar upload failures and wrong upload ownership never submit a profile mutation', async () => {
  for (const failure of ['network', 'owner', 'path', 'environment']) {
    const app = setup(); app.files.set(AVATAR_PATH, PNG);
    app.hooks.upload = args => {
      if (failure === 'network') throw Error('upload unavailable');
      const id = 'cloud://' + (failure === 'environment' ? 'other-env' : 'social-test') + '.bucket/' +
        (failure === 'owner' ? args.cloudPath.replace(OWNER, OTHER) : failure === 'path' ? args.cloudPath + '-wrong' : args.cloudPath);
      return {fileID: id};
    };
    await assert.rejects(app.social.saveProfile(avatarInput()), error => error.code ===
      (failure === 'network' ? 'PROFILE_AVATAR_UPLOAD_FAILED' : 'INVALID_PROFILE_AVATAR'));
    assert.equal(app.calls.some(item => item.action === 'updateProfile'), false);
    assert.ok(app.files.has(AVATAR_PATH));
    delete app.hooks.upload;
    app.hooks.request = args => args.data.action === 'updateProfile' ? avatarSaved() : undefined;
    await app.social.saveProfile(avatarInput());
    assert.equal(app.calls.filter(item => item.action === 'upload').length, 2);
  }
});

test('avatar moderation failures keep the selected photo and map to actionable messages', async () => {
  for (const code of ['INVALID_PROFILE_AVATAR', 'PROFILE_AVATAR_REJECTED', 'PROFILE_AVATAR_MODERATION_UNAVAILABLE']) {
    const app = setup(); app.files.set(AVATAR_PATH, PNG);
    app.hooks.request = args => args.data.action === 'updateProfile' ? {error: {code, message: 'private moderation diagnostic'}} : undefined;
    await assert.rejects(app.social.saveProfile(avatarInput()), error => error.code === code && /头像/.test(error.message) && !/private/.test(error.message));
    assert.ok(app.files.has(AVATAR_PATH));
  }
});

test('account and family changes during each avatar await reject old results and do not submit after the change', async t => {
  for (const mode of ['account', 'account-aba', 'family', 'family-aba']) {
    for (const phase of ['identity', 'info', 'image', 'read', 'upload', 'response']) await t.test(mode + ':' + phase, async () => {
      const app = setup(); app.files.set(AVATAR_PATH, PNG);
      const change = () => {
        if (mode.startsWith('account')) { app.store.bindAccount(OTHER); if (mode === 'account-aba') app.store.bindAccount(OWNER); }
        else {
          app.store.bindScope(OWNER, {kind: 'family', id: 'f'.repeat(64), membershipId: 'e'.repeat(32)});
          if (mode === 'family-aba') app.store.bindScope(OWNER, {kind: 'personal', id: OWNER});
        }
      };
      if (phase === 'identity') app.hooks.identity = () => { change(); return {owner: OWNER, revision: 0}; };
      if (phase === 'info') app.hooks.info = change;
      if (phase === 'image') app.hooks.imageInfo = () => { change(); return {width: 640, height: 480}; };
      if (phase === 'read') app.hooks.read = change;
      if (phase === 'upload') app.hooks.upload = args => { change(); return {fileID: 'cloud://social-test.bucket/' + args.cloudPath}; };
      app.hooks.request = args => {
        if (args.data.action !== 'updateProfile') return;
        if (phase === 'response') change();
        return avatarSaved();
      };
      await assert.rejects(app.social.saveProfile(avatarInput()), error => error.code === 'ACCOUNT_CHANGED');
      assert.equal(app.calls.filter(item => item.action === 'updateProfile').length, phase === 'response' ? 1 : 0);
      assert.ok(app.files.has(AVATAR_PATH));
    });
  }
});

test('avatar upload retry metadata cannot cross an account or family ABA transition', async () => {
  for (const family of [false, true]) {
    const app = setup(); app.files.set(AVATAR_PATH, PNG);
    app.hooks.request = args => args.data.action === 'updateProfile' ? {error: {code: 'PROFILE_AVATAR_REJECTED'}} : undefined;
    await assert.rejects(app.social.saveProfile(avatarInput()));
    if (family) {
      app.store.bindScope(OWNER, {kind: 'family', id: 'f'.repeat(64), membershipId: 'e'.repeat(32)});
      app.store.bindScope(OWNER, {kind: 'personal', id: OWNER});
    } else { app.store.bindAccount(OTHER); app.store.bindAccount(OWNER); }
    app.hooks.request = args => args.data.action === 'updateProfile' ? avatarSaved() : undefined;
    await app.social.saveProfile(avatarInput());
    assert.equal(app.calls.filter(item => item.action === 'upload').length, 2);
  }
});

test('discover and feed read versions ignore private saves, cooksnaps and follow appropriately', async () => {
  const app = setup();
  app.hooks.request = args => {
    if (args.data.action === 'discover' || args.data.action === 'feed') return {recipes: [publicRecipe()], nextCursor: null};
    if (args.data.action === 'follow') return {following: true, followedBy: false};
    if (args.data.action === 'recordSave') return {recorded: true};
    if (args.data.action === 'recipe') return {recipe: publicRecipe()};
  };
  const firstDiscover = await app.social.getDiscover();
  const firstFeed = await app.social.getFeed();
  const discoverV0 = app.social.getDiscoverReadVersion();
  const feedV0 = app.social.getFeedReadVersion();
  assert.equal(app.social.getDiscoverReadVersion(firstDiscover), discoverV0);
  assert.equal(app.social.getFeedReadVersion(firstFeed), feedV0);

  // Private sync revision and saving another author's recipe do not advance discover or feed versions.
  app.emitSync({owner: OWNER, revision: app.store.getSyncInfo().revision + 1});
  await app.social.addToCookbook(PUBLIC_ID);
  assert.equal(app.social.getDiscoverReadVersion(), discoverV0);
  assert.equal(app.social.getFeedReadVersion(), feedV0);

  // Following advances feedReadVersion, but not discoverReadVersion.
  await app.social.setFollowing(PROFILE_ID, true);
  assert.equal(app.social.getDiscoverReadVersion(), discoverV0);
  assert.ok(app.social.getFeedReadVersion() > feedV0);

  // Own publication updates advance both discoverReadVersion and feedReadVersion.
  const feedV1 = app.social.getFeedReadVersion();
  app.emitSync({owner: OWNER, publicationVersion: 1});
  assert.ok(app.social.getDiscoverReadVersion() > discoverV0);
  assert.ok(app.social.getFeedReadVersion() > feedV1);
});

test('paginated discover loadMore reuses server-verified scope identity without extra sync identity preflights', async () => {
  const app = setup();
  app.hooks.request = args => {
    if (args.data.action === 'discover') {
      return {recipes: [publicRecipe()], nextCursor: args.data.cursor ? args.data.cursor + '-next' : 'cursor-1'};
    }
  };
  const page1 = await app.social.getDiscover();
  app.advance(20000);
  const page2 = await app.social.getDiscover({cursor: page1.nextCursor});
  app.advance(20000);
  const page3 = await app.social.getDiscover({cursor: page2.nextCursor});
  assert.ok(page3.nextCursor);
  assert.equal(app.calls.filter(item => item.action === 'identity').length, 1);
  assert.equal(app.calls.filter(item => item.action === 'discover').length, 3);
});
