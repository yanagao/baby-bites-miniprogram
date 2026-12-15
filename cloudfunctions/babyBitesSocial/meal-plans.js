'use strict';

const catalog = require('./meal-plan-catalog');
const ACTIONS = new Set(['profileMealPlans', 'mealPlan', 'shareMealPlan', 'weekMealPlan', 'shareWeekMealPlan', 'weekShareCode']);
const CODE_ENVIRONMENTS = ['develop', 'trial', 'release'];
const MEALS = [{meal: 'breakfast', label: '早餐'}, {meal: 'lunch', label: '午餐'}, {meal: 'dinner', label: '晚餐'}];
const PAGE_SIZE = 20;
const MAX_OFFSET = 3000;
const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const version = value => value && (value.updatedAt || value.createdAt || 0);
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number), date = new Date(Date.UTC(year, month - 1, day));
  return year >= 1000 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function shiftUTCDate(value, offset) {
  if (!validDate(value)) return '';
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + offset));
  if (date.getUTCFullYear() < 1000 || date.getUTCFullYear() > 9999) return '';
  return [
    String(date.getUTCFullYear()).padStart(4, '0'),
    String(date.getUTCMonth() + 1).padStart(2, '0'),
    String(date.getUTCDate()).padStart(2, '0')
  ].join('-');
}

function encodeWeekScene(profileId, start) {
  if (typeof profileId !== 'string' || !/^[a-f0-9]{32}$/.test(profileId) || !validDate(start)) return '';
  let bits = 0, count = 0, out = '';
  for (let i = 0; i < 32; i += 2) {
    bits = (bits << 8) | parseInt(profileId.slice(i, i + 2), 16);
    count += 8;
    while (count >= 6) { count -= 6; out += B64U[(bits >> count) & 63]; }
  }
  if (count > 0) out += B64U[(bits << (6 - count)) & 63];
  return 'w' + out + start.replace(/-/g, '');
}

const cleanCustomDishes = plan => Array.isArray(plan && plan.customDishes)
  ? plan.customDishes.filter(item => typeof item === 'string' && item.trim() && item.trim().length <= 40 && !/[\u0000-\u001f\u007f]/.test(item)).map(item => item.trim())
  : [];

function createMealPlans({cloud, get, collection, profile, profileIdFor, recipeIdFor, isPublished, renderRecipe, committedSnapshot,
  activeRecipe, scopeKey, isProfileId, pageOffset, reject, assertCommitted, ensureProfile,
  unique, codeExtension, rejectCodeUnavailable, photoTTL = 300}) {
  return async function handle(event, {owner, env, isBuiltin, assertScope, expectedScope, renderProfile}) {
    if (event.action === 'weekShareCode') {
      if (event.profileId !== undefined || !validDate(event.start) || !CODE_ENVIRONMENTS.includes(event.envVersion)) {
        reject('餐单日期或小程序版本不正确，请重试。', 'INVALID_REQUEST');
      }
      const end = shiftUTCDate(event.start, 6);
      if (!end) reject('餐单日期不正确。', 'INVALID_REQUEST');
      const {snapshot, account} = await committedSnapshot(owner, env, true, undefined, expectedScope, false);
      const deleted = new Map(((snapshot && snapshot.deleted && snapshot.deleted.mealPlans) || []).map(plan => [plan.id, plan.updatedAt]));
      const hasCommittedWeek = ((snapshot && snapshot.data && snapshot.data.mealPlans) || []).some(plan =>
        plan.date >= event.start && plan.date <= end && !(deleted.has(plan.id) && deleted.get(plan.id) >= version(plan)));
      await assertScope();
      const author = await ensureProfile(owner, account);
      if (!author) reject('这个主页暂时不可用。', 'NOT_FOUND');

      const cacheKey = hasCommittedWeek ? `${event.envVersion}_${event.start}` : '';
      const cachedID = cacheKey && author.weekCodes && typeof author.weekCodes === 'object' ? author.weekCodes[cacheKey] : '';
      if (typeof cachedID === 'string' && cachedID.startsWith(`cloud://${env}.`) &&
        cachedID.includes(`/social/${author._id}/week-codes/${event.envVersion}/${event.start}-`)) {
        try {
          const cachedRes = await cloud.getTempFileURL({fileList: [{fileID: cachedID, maxAge: photoTTL}]});
          const cachedFile = cachedRes && cachedRes.fileList && cachedRes.fileList[0];
          if (cachedFile && cachedFile.fileID === cachedID && (cachedFile.status == null || cachedFile.status === 0) &&
            typeof cachedFile.tempFileURL === 'string' && /^https:\/\//.test(cachedFile.tempFileURL)) {
            await assertCommitted(owner, account, false);
            return {
              profileId: author._id,
              authorName: author.name,
              start: event.start,
              end,
              hasCommittedWeek,
              envVersion: event.envVersion,
              codeURL: cachedFile.tempFileURL
            };
          }
        } catch (_) {}
      }

      const generateCode = async (page, scene) => {
        const res = await cloud.openapi.wxacode.getUnlimited({
          scene,
          page,
          envVersion: event.envVersion,
          checkPath: event.envVersion === 'release',
          width: 430
        });
        if (res && res.errCode != null && res.errCode !== 0) {
          const err = new Error(res.errMsg || 'wxacode failed');
          err.errCode = res.errCode;
          throw err;
        }
        return res;
      };

      let usedFallbackPage = false;
      let generated;
      const primaryPage = hasCommittedWeek ? 'pages/public-meal-plan/index' : 'pages/profile/index';
      const primaryScene = hasCommittedWeek ? encodeWeekScene(author._id, event.start) : author._id;
      try {
        generated = await generateCode(primaryPage, primaryScene);
      } catch (firstError) {
        if (hasCommittedWeek && Number(firstError && firstError.errCode) === 41030) {
          try {
            usedFallbackPage = true;
            generated = await generateCode('pages/profile/index', author._id);
          } catch (secondError) {
            rejectCodeUnavailable(secondError, event.envVersion);
          }
        } else {
          rejectCodeUnavailable(firstError, event.envVersion);
        }
      }

      const bytes = generated && generated.buffer;
      const extension = codeExtension(bytes);
      const suffix = unique();
      if (!/^[A-Za-z0-9_-]{1,160}$/.test(suffix)) throw new Error('Invalid random token');
      let uploaded;
      try {
        uploaded = await cloud.uploadFile({
          cloudPath: `social/${author._id}/week-codes/${event.envVersion}/${event.start}-${suffix}.${extension}`,
          fileContent: bytes
        });
      } catch (_) {
        reject('暂时无法保存小程序码，请稍后重试。', 'SHARE_CODE_FAILED');
      }
      const fileID = uploaded && uploaded.fileID;
      if (typeof fileID !== 'string' || !fileID.startsWith(`cloud://${env}.`)) {
        reject('小程序码暂时无法保存，请稍后重试。', 'STORAGE_FAILED');
      }
      let response;
      try { response = await cloud.getTempFileURL({fileList: [{fileID, maxAge: photoTTL}]}); }
      catch (_) { reject('暂时无法读取小程序码，请稍后重试。', 'SHARE_CODE_FAILED'); }
      const file = response && response.fileList && response.fileList[0];
      if (!file || file.fileID !== fileID || (file.status != null && file.status !== 0) ||
        typeof file.tempFileURL !== 'string' || !/^https:\/\//.test(file.tempFileURL)) {
        reject('小程序码暂时无法读取，请稍后重试。', 'STORAGE_FAILED');
      }
      if (cacheKey && !usedFallbackPage && typeof collection === 'function') {
        try {
          const prevCodes = author.weekCodes && typeof author.weekCodes === 'object' ? author.weekCodes : {};
          const entries = Object.entries(prevCodes).filter(([k, v]) => typeof v === 'string').slice(-15);
          const nextWeekCodes = Object.fromEntries(entries.concat([[cacheKey, fileID]]));
          await collection('profiles').doc(author._id).update({data: {weekCodes: nextWeekCodes}});
        } catch (_) {}
      }
      await assertCommitted(owner, account, false);
      return {
        profileId: author._id,
        authorName: author.name,
        start: event.start,
        end,
        hasCommittedWeek,
        envVersion: event.envVersion,
        codeURL: file.tempFileURL
      };
    }

    const isWeek = event.action === 'weekMealPlan' || event.action === 'shareWeekMealPlan';
    const sharing = event.action === 'shareMealPlan' || event.action === 'shareWeekMealPlan';
    const listing = event.action === 'profileMealPlans';
    if (sharing ? event.profileId !== undefined : !isProfileId(event.profileId)) reject('主页链接不正确。', 'INVALID_REQUEST');
    const offset = listing ? pageOffset(event.offset, MAX_OFFSET) : 0;
    let weekEnd = '';
    if (isWeek) {
      if (!validDate(event.start)) reject('餐单日期不正确。', 'INVALID_REQUEST');
      weekEnd = shiftUTCDate(event.start, 6);
      if (!weekEnd) reject('餐单日期不正确。', 'INVALID_REQUEST');
    } else if (!listing && !validDate(event.date)) {
      reject('餐单日期不正确。', 'INVALID_REQUEST');
    }

    let author = sharing ? null : await profile(event.profileId);
    if (!sharing && !author) reject('这个主页暂时不可用。', 'NOT_FOUND');
    const targetOwner = sharing ? owner : author.owner;
    const {snapshot, account} = await committedSnapshot(targetOwner, env, true, undefined,
      sharing ? expectedScope : undefined, !sharing);
    const deleted = new Map((snapshot.deleted.mealPlans || []).map(plan => [plan.id, plan.updatedAt]));
    const days = new Map();
    for (const plan of snapshot.data.mealPlans || []) {
      if (deleted.has(plan.id) && deleted.get(plan.id) >= version(plan)) continue;
      if (isWeek) {
        if (plan.date < event.start || plan.date > weekEnd) continue;
      } else if (!listing && plan.date !== event.date) {
        continue;
      }
      if (!days.has(plan.date)) days.set(plan.date, new Map());
      days.get(plan.date).set(plan.meal, plan);
    }
    const dates = [...days.keys()].sort();
    if (!isWeek) dates.reverse();
    if (!listing && !dates.length) reject(isWeek ? '这一周还没有已确认的食谱。' : '这一天还没有已确认的餐单。', 'NOT_FOUND');
    const selected = listing ? dates.slice(offset, offset + PAGE_SIZE) : dates;
    const scope = account && account.__scope;
    const family = scope && scope.kind === 'family';
    const summaries = new Map();

    async function summary(recipe) {
      if (!recipe) return null;
      if (hasOwn(catalog, recipe.id)) return {...catalog[recipe.id], photoURL: '', kind: 'builtin'};
      if (await isBuiltin(recipe)) return null;
      let publication, publicationAuthor;
      if (recipe.source) {
        const stableCopy = /^shared-([a-f0-9]{64})$/.exec(recipe.id);
        if (stableCopy && stableCopy[1] !== recipe.source.recipeId) return null;
        publication = await get('recipes', recipe.source.recipeId);
        publicationAuthor = await profile(recipe.source.profileId);
        if (!publication || publication.profileId !== recipe.source.profileId) return null;
      } else {
        if (family && account.attributionV1Revision !== account.revision) return null;
        const creator = family ? recipe.createdBy : targetOwner;
        if (typeof creator !== 'string' || !/^[a-f0-9]{64}$/.test(creator)) return null;
        publication = await get('recipes', recipeIdFor(creator, recipe.id));
        publicationAuthor = await profile(profileIdFor(creator));
        if (!publication || publication.sourceRecipeId !== recipe.id ||
          (publication.publicationScope || 'personal') !== scopeKey(scope)) return null;
      }
      if (!isPublished(publication, publicationAuthor)) return null;
      const rendered = await renderRecipe(publication, env, publicationAuthor, isBuiltin);
      return rendered ? {id: rendered.id, name: rendered.name, minutes: rendered.minutes,
        texture: rendered.texture, imageKey: rendered.imageKey, photoURL: rendered.photoURL, kind: 'public'} : null;
    }

    const planDishes = plan => Array.isArray(plan.recipeIds) && plan.recipeIds.length
      ? plan.recipeIds : (plan.recipeId ? [plan.recipeId] : []);
    const ids = [...new Set(selected.flatMap(date => [...days.get(date).values()].flatMap(planDishes)))];
    for (let index = 0; index < ids.length; index += 5) {
      await Promise.all(ids.slice(index, index + 5).map(async id => {
        summaries.set(id, await summary(activeRecipe(snapshot, id)));
      }));
    }
    const rendered = selected.map(date => ({date, meals: MEALS.filter(({meal}) => days.get(date).has(meal)).map(({meal, label}) => {
      const plan = days.get(date).get(meal);
      const dishIds = planDishes(plan);
      const customDishes = cleanCustomDishes(plan);
      const recipes = dishIds.length ? dishIds.map(id => summaries.get(id) || null) : [];
      return {
        meal,
        label,
        recipe: recipes[0] || null,
        ...(recipes.length > 1 ? {recipes} : {}),
        ...(customDishes.length ? {customDishes} : {})
      };
    })}));

    await assertScope();
    if (sharing) author = await ensureProfile(owner, account);
    else author = await profile(author._id);
    if (!author) reject('这个主页暂时不可用。', 'NOT_FOUND');
    const authorView = listing ? null : await renderProfile(author);
    await assertCommitted(targetOwner, account, !sharing);
    if (listing) return {days: rendered, nextOffset: offset + PAGE_SIZE < dates.length ? offset + PAGE_SIZE : null};
    if (isWeek) return {author: authorView, start: event.start, end: weekEnd, days: rendered};
    return {author: authorView, date: event.date, meals: rendered[0].meals};
  };
}

module.exports = {ACTIONS, createMealPlans, encodeWeekScene};
