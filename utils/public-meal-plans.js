'use strict';

const {MEALS, MAX_DISHES_PER_MEAL, validPlanDate, normalizeCustomDishes, planRecipeIds} = require('./meal-plans');
const {shiftDate} = require('./calendar');
const {getBuiltInRecipe} = require('./recipe-origin');
const {withCover} = require('./recipe-covers');
const {isSafeAvatarURL} = require('./profile-avatar');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
function invalid() { const error = Error('餐单信息暂时无法读取，请重试。'); error.code = 'INVALID_MEAL_PLAN'; throw error; }

function normalizeSummary(r) {
  if (r === null) return null;
  if (!object(r) || !['public', 'builtin'].includes(r.kind) ||
    (r.kind === 'public' ? !/^[a-f0-9]{64}$/.test(r.id) : !getBuiltInRecipe(r.id)) ||
    !text(r.name, 60) || !text(r.texture, 40) || !Number.isFinite(r.minutes) || r.minutes < 1 || r.minutes > 480 ||
    (r.imageKey != null && (typeof r.imageKey !== 'string' || r.imageKey.length > 100)) ||
    (r.photoURL && (typeof r.photoURL !== 'string' || r.photoURL.length > 8000 || !/^https:\/\//.test(r.photoURL)))) invalid();
  return withCover({id: r.id, kind: r.kind, name: r.name, texture: r.texture, minutes: r.minutes,
    imageKey: r.imageKey || '', photoURL: r.photoURL || ''});
}

function normalizeDay(value) {
  if (!object(value) || !validPlanDate(value.date) || !Array.isArray(value.meals) || !value.meals.length || value.meals.length > 3) invalid();
  const meals = new Map();
  value.meals.forEach(item => {
    const meal = object(item) && MEALS.find(meal => meal.value === item.meal);
    if (!meal || meals.has(item.meal) || item.recipe === undefined) invalid();
    const recipe = normalizeSummary(item.recipe);
    const customDishes = item.customDishes === undefined ? [] : normalizeCustomDishes(item.customDishes);
    if (!customDishes || (item.customDishes !== undefined && !customDishes.length)) invalid();
    let recipes;
    if (item.recipes !== undefined) {
      if (!Array.isArray(item.recipes) || !item.recipes.length || item.recipes.length > MAX_DISHES_PER_MEAL) invalid();
      recipes = item.recipes.map(normalizeSummary);
      const first = recipes[0];
      if ((first === null) !== (recipe === null) || first && (first.id !== recipe.id || first.kind !== recipe.kind)) invalid();
    }
    const cookbookLen = recipes ? recipes.length : (recipe || !customDishes.length ? 1 : 0);
    if (cookbookLen + customDishes.length > MAX_DISHES_PER_MEAL) invalid();
    meals.set(item.meal, {meal: item.meal, label: meal.label, recipe,
      ...(recipes && recipes.length > 1 ? {recipes} : {}),
      ...(customDishes.length ? {customDishes} : {})});
  });
  return {date: value.date, meals: MEALS.filter(meal => meals.has(meal.value)).map(meal => meals.get(meal.value))};
}

function normalizeAuthor(author, expectedProfileId) {
  if (!object(author) || author.exists !== true || !/^[a-f0-9]{32}$/.test(author.id) ||
    expectedProfileId && author.id !== expectedProfileId || !text(author.name, 20)) invalid();
  return {id: author.id, name: author.name, exists: true,
    ...(isSafeAvatarURL(author.avatarURL) ? {avatarURL: author.avatarURL} : {})};
}

function normalizeMealPlan(value, expectedProfileId, expectedDate) {
  const day = normalizeDay(value), author = normalizeAuthor(value.author, expectedProfileId);
  if (expectedDate && day.date !== expectedDate) invalid();
  return {...day, author};
}

function normalizeWeekMealPlan(value, expectedProfileId, expectedStart) {
  if (!object(value) || !validPlanDate(value.start) || (expectedStart && value.start !== expectedStart)) invalid();
  const end = shiftDate(value.start, 6);
  if (!end || value.end !== end || !Array.isArray(value.days) || !value.days.length || value.days.length > 7) invalid();
  const author = normalizeAuthor(value.author, expectedProfileId);
  const days = value.days.map(normalizeDay);
  if (days.some((day, idx) => day.date < value.start || day.date > end || (idx && day.date <= days[idx - 1].date))) invalid();
  return {author, start: value.start, end, days};
}

function normalizeDays(value, offset) {
  if (!object(value) || !Array.isArray(value.days) || value.days.length > 20 ||
    value.nextOffset !== null && (!Number.isSafeInteger(value.nextOffset) || value.nextOffset <= offset || value.nextOffset > 3000)) invalid();
  const days = value.days.map(normalizeDay);
  if (days.some((day, index) => index && day.date >= days[index - 1].date)) invalid();
  return {days, nextOffset: value.nextOffset};
}

function dayVersion(state, date) {
  const plans = (state.mealPlans || []).filter(plan => plan.date === date).slice().sort((a, b) => a.id.localeCompare(b.id));
  return JSON.stringify(plans.map(plan => ({plan,
    recipes: planRecipeIds(plan).map(id => state.recipes.find(recipe => recipe.id === id) || null)})));
}

function weekVersion(state, start) {
  const end = shiftDate(start, 6);
  const plans = (state.mealPlans || []).filter(plan => plan.date >= start && plan.date <= end).slice().sort((a, b) => a.id.localeCompare(b.id));
  return JSON.stringify(plans.map(plan => ({plan,
    recipes: planRecipeIds(plan).map(id => state.recipes.find(recipe => recipe.id === id) || null)})));
}

module.exports = {normalizeMealPlan, normalizeWeekMealPlan, normalizeDays, dayVersion, weekVersion, shiftDate};
