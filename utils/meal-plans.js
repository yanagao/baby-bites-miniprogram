'use strict';

const {parseDate} = require('./calendar');

const MEALS = [
  {value: 'breakfast', label: '早餐', icon: 'sunny'},
  {value: 'lunch', label: '午餐', icon: 'sunny'},
  {value: 'dinner', label: '晚餐', icon: 'moon'}
];
const MAX_DISHES_PER_MEAL = 6;
const MAX_CUSTOM_DISH_LENGTH = 40;
const QUICK_CUSTOM_DISHES = ['水煮蛋', '蒸红薯', '蒸山药', '玉米', '西兰花', '蓝莓', '酸奶', '牛奶'];
const validMeal = value => MEALS.some(meal => meal.value === value);
const validPlanDate = value => typeof value === 'string' && value.slice(0, 4) >= '1000' && !!parseDate(value);
const planId = (date, meal) => validPlanDate(date) && validMeal(meal) ? 'meal-' + date + '-' + meal : '';
const validPlanId = value => {
  const match = typeof value === 'string' && /^meal-(\d{4}-\d{2}-\d{2})-(breakfast|lunch|dinner)$/.exec(value);
  return !!match && validPlanDate(match[1]);
};

const validCustomDishName = value => typeof value === 'string' && Boolean(value.trim()) &&
  value.trim().length <= MAX_CUSTOM_DISH_LENGTH && !/[\u0000-\u001f\u007f]/.test(value);

function normalizeCustomDishes(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) return null;
  const result = [];
  for (const item of list) {
    if (!validCustomDishName(item)) return null;
    const trimmed = item.trim();
    if (result.includes(trimmed)) return null;
    result.push(trimmed);
  }
  return result;
}

function planRecipeIds(plan) {
  if (!plan || typeof plan !== 'object') return [];
  if (Array.isArray(plan.recipeIds) && plan.recipeIds.length) return plan.recipeIds.slice();
  return typeof plan.recipeId === 'string' && plan.recipeId ? [plan.recipeId] : [];
}

function planCustomDishes(plan) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.customDishes)) return [];
  return plan.customDishes.filter(validCustomDishName).map(item => item.trim());
}

function sameRecipeIds(left, right) {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function shortHash(value) {
  const text = String(value || '');
  let h1 = 0xdeadbeef ^ text.length, h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

function dishCompletionLogId(id, recipeId, isPrimary) {
  if (isPrimary) return 'meal-log-' + id;
  return 'meal-dish-' + id + '-' + shortHash(recipeId);
}

function customDishCompletionLogId(id, customDish) {
  return 'meal-custom-' + id + '-' + shortHash(customDish);
}

const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function encodeWeekScene(profileId, start) {
  if (typeof profileId !== 'string' || !/^[a-f0-9]{32}$/.test(profileId) || !validPlanDate(start)) return '';
  let bits = 0, count = 0, out = '';
  for (let i = 0; i < 32; i += 2) {
    bits = (bits << 8) | parseInt(profileId.slice(i, i + 2), 16);
    count += 8;
    while (count >= 6) { count -= 6; out += B64U[(bits >> count) & 63]; }
  }
  if (count > 0) out += B64U[(bits << (6 - count)) & 63];
  return 'w' + out + start.replace(/-/g, '');
}

function decodeWeekScene(raw) {
  let value = typeof raw === 'string' ? raw : '';
  try { value = decodeURIComponent(value); } catch (_) { return null; }
  const match = /^w([A-Za-z0-9_-]{22})(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (!match) return null;
  let bits = 0, count = 0, hex = '';
  for (let i = 0; i < 22; i++) {
    const idx = B64U.indexOf(match[1][i]);
    if (idx < 0) return null;
    bits = (bits << 6) | idx;
    count += 6;
    if (count >= 8) { count -= 8; hex += ((bits >> count) & 255).toString(16).padStart(2, '0'); }
  }
  const start = match[2] + '-' + match[3] + '-' + match[4];
  if (hex.length !== 32 || !validPlanDate(start) || encodeWeekScene(hex, start) !== value) return null;
  return {profileId: hex, start};
}

const dishArtName = name => {
  const v = String(name || '');
  return v.includes('蛋') ? '鸡蛋' : v.includes('薯') ? '土豆' : v;
};

module.exports = {
  MEALS, MAX_DISHES_PER_MEAL, MAX_CUSTOM_DISH_LENGTH, QUICK_CUSTOM_DISHES,
  validMeal, validPlanDate, validPlanId, planId, validCustomDishName, normalizeCustomDishes,
  planRecipeIds, planCustomDishes, sameRecipeIds, dishCompletionLogId, customDishCompletionLogId, dishArtName,
  encodeWeekScene, decodeWeekScene
};
