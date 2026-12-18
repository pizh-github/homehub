"use strict";

const crypto = require("node:crypto");
const sharp = require("sharp");
const { addDays, daysBetween, localDateKey, parseDate } = require("./domain");

const MEAL_TYPES = ["breakfast", "lunch", "dinner", "supper"];
const MEAL_LABELS = { breakfast: "早餐", lunch: "午餐", dinner: "晚餐", supper: "夜宵" };
const DISH_CATEGORIES = ["荤菜", "素菜", "汤羹", "主食", "甜点", "其它"];
const MAX_DISH_NAME_CHARS = 40;
const MAX_DISH_DESCRIPTION_CHARS = 200;
const MAX_ORDER_NOTE_CHARS = 60;
const MAX_MEAL_TITLE_CHARS = 40;
const MAX_DISH_KEYWORD_CHARS = 40;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const FULL_IMAGE_EDGE = 1600;
const THUMB_IMAGE_EDGE = 400;
const MAX_CHEF_RANGE_DAYS = 366;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

class MenuError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "MenuError";
    this.statusCode = statusCode;
  }
}

function displayNameSql(alias = "u") {
  return `COALESCE(NULLIF(${alias}.display_name, ''), ${alias}.login)`;
}

function normalizeMealType(value) {
  const mealType = String(value || "").trim();
  if (!MEAL_TYPES.includes(mealType)) throw new MenuError(`mealType 必须是 ${MEAL_TYPES.join("/")}`);
  return mealType;
}

function normalizeDate(value, field) {
  const date = String(value || "").trim();
  if (!DATE_PATTERN.test(date)) throw new MenuError(`${field} 必须是 YYYY-MM-DD 格式的日期`);
  try {
    parseDate(date, field);
  } catch {
    throw new MenuError(`${field} 不是有效的日期`);
  }
  return date;
}

function normalizeDishName(value) {
  const name = String(value || "").trim();
  if (!name || name.length > MAX_DISH_NAME_CHARS) {
    throw new MenuError(`菜品名称必填且不超过 ${MAX_DISH_NAME_CHARS} 字`);
  }
  return name;
}

function normalizeDishCategory(value) {
  const category = String(value || "").trim() || "其它";
  if (!DISH_CATEGORIES.includes(category)) throw new MenuError(`分类必须是 ${DISH_CATEGORIES.join("/")}`);
  return category;
}

function normalizeText(value, field, maxChars) {
  const text = String(value || "").trim();
  if (text.length > maxChars) throw new MenuError(`${field} 不超过 ${maxChars} 字`);
  return text;
}

function mealLabel(mealType) {
  return MEAL_LABELS[mealType] || mealType;
}

function dateLabel(date) {
  const [, month, day] = date.split("-").map(Number);
  return `${month}月${day}日`;
}

function defaultMealTitle(date, mealType) {
  return `${dateLabel(date)} ${mealLabel(mealType)}`;
}

function createMenuService({ db, timezone = "Asia/Shanghai", onActivity = () => {}, notify = () => {} }) {
  function today() {
    return localDateKey(timezone);
  }

  async function recordActivity(payload) {
    try {
      await onActivity(payload);
    } catch (error) {
      // 家庭动态记录失败不影响点菜主流程，但留下日志便于排查
      console.warn("menu activity record failed:", error?.message || error);
    }
  }

  async function safeNotify(payload) {
    try {
      await notify(payload);
    } catch {
      // 推送失败不影响点菜主流程
    }
  }

  function dishRow(householdId, dishId) {
    const row = db.prepare("SELECT * FROM menu_dishes WHERE household_id = ? AND id = ?").get(Number(householdId), Number(dishId));
    if (!row) throw new MenuError("菜品不存在", 404);
    return row;
  }

  function decorateDish(row) {
    return {
      id: row.id,
      name: row.name,
      category: row.category,
      description: row.description,
      imageId: row.image_id,
      imageVersion: row.image_version,
      archived: Boolean(row.archived),
      createdByUserId: row.created_by_user_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function listDishes(householdId, filters = {}) {
    const keyword = String(filters.keyword || "").trim().slice(0, MAX_DISH_KEYWORD_CHARS);
    const categoryRaw = String(filters.category || "").trim();
    let category = "";
    if (categoryRaw) {
      if (!DISH_CATEGORIES.includes(categoryRaw)) throw new MenuError(`分类必须是 ${DISH_CATEGORIES.join("/")}`);
      category = categoryRaw;
    }
    const includeArchived = Boolean(filters.includeArchived);
    const conditions = ["household_id = ?"];
    const params = [Number(householdId)];
    if (!includeArchived) conditions.push("archived = 0");
    if (category) {
      conditions.push("category = ?");
      params.push(category);
    }
    if (keyword) {
      conditions.push("(name LIKE ? OR description LIKE ?)");
      const escaped = keyword.replace(/[\\%_]/g, "\\$&");
      params.push(`%${escaped}%`, `%${escaped}%`);
    }
    const rows = db.prepare(
      `SELECT * FROM menu_dishes WHERE ${conditions.join(" AND ")} ORDER BY id DESC`
    ).all(...params);
    return rows.map(decorateDish);
  }

  async function createDish(householdId, userId, input = {}) {
    const name = normalizeDishName(input.name);
    const category = normalizeDishCategory(input.category);
    const description = normalizeText(input.description, "描述", MAX_DISH_DESCRIPTION_CHARS);
    const now = new Date().toISOString();
    const created = db.prepare(`
      INSERT INTO menu_dishes (household_id, created_by_user_id, name, category, description, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(Number(householdId), userId === null || userId === undefined ? null : Number(userId), name, category, description, now, now);
    const dish = decorateDish(dishRow(householdId, Number(created.lastInsertRowid)));
    await recordActivity({
      householdId,
      actorUserId: userId ?? null,
      type: "menu_dish_created",
      title: `添加了菜品「${dish.name}」`,
      detail: dish.category,
      metadata: { dishId: dish.id, dishName: dish.name }
    });
    return dish;
  }

  async function updateDish(householdId, userId, dishId, input = {}) {
    const row = dishRow(householdId, dishId);
    const name = input.name === undefined ? row.name : normalizeDishName(input.name);
    const category = input.category === undefined ? row.category : normalizeDishCategory(input.category);
    const description = input.description === undefined ? row.description : normalizeText(input.description, "描述", MAX_DISH_DESCRIPTION_CHARS);
    db.prepare("UPDATE menu_dishes SET name = ?, category = ?, description = ?, updated_at = ? WHERE id = ?")
      .run(name, category, description, new Date().toISOString(), row.id);
    const dish = decorateDish(dishRow(householdId, dishId));
    await recordActivity({
      householdId,
      actorUserId: userId ?? null,
      type: "menu_dish_updated",
      title: `更新了菜品「${dish.name}」`,
      detail: dish.category,
      metadata: { dishId: dish.id, dishName: dish.name }
    });
    return dish;
  }

  async function archiveDish(householdId, userId, dishId) {
    const row = dishRow(householdId, dishId);
    db.prepare("UPDATE menu_dishes SET archived = 1, updated_at = ? WHERE id = ?").run(new Date().toISOString(), row.id);
    await recordActivity({
      householdId,
      actorUserId: userId ?? null,
      type: "menu_dish_archived",
      title: `删除了菜品「${row.name}」`,
      metadata: { dishId: row.id, dishName: row.name }
    });
    return { ok: true };
  }

  async function saveDishImage(householdId, userId, dishId, buffer) {
    const dish = dishRow(householdId, dishId);
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new MenuError("图片内容不能为空");
    if (buffer.length > MAX_IMAGE_BYTES) throw new MenuError("图片不能超过 8MB", 413);
    let full;
    let thumb;
    try {
      full = await sharp(buffer).rotate().resize(FULL_IMAGE_EDGE, FULL_IMAGE_EDGE, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
      thumb = await sharp(buffer).rotate().resize(THUMB_IMAGE_EDGE, THUMB_IMAGE_EDGE, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
    } catch {
      throw new MenuError("不是支持的图片格式");
    }
    const sha256 = crypto.createHash("sha256").update(full).digest("hex");
    const now = new Date().toISOString();
    db.exec("BEGIN");
    try {
      const inserted = db.prepare(`
        INSERT INTO menu_images (household_id, mime_type, byte_size, sha256, full_data, thumb_data, created_at)
        VALUES (?, 'image/jpeg', ?, ?, ?, ?, ?)
      `).run(Number(householdId), full.length, sha256, full, thumb, now);
      const imageId = Number(inserted.lastInsertRowid);
      if (dish.image_id) db.prepare("DELETE FROM menu_images WHERE id = ?").run(dish.image_id);
      db.prepare("UPDATE menu_dishes SET image_id = ?, image_version = image_version + 1, updated_at = ? WHERE id = ?")
        .run(imageId, now, dish.id);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return decorateDish(dishRow(householdId, dishId));
  }

  async function removeDishImage(householdId, userId, dishId) {
    const dish = dishRow(householdId, dishId);
    if (!dish.image_id) return decorateDish(dish);
    db.exec("BEGIN");
    try {
      db.prepare("DELETE FROM menu_images WHERE id = ?").run(dish.image_id);
      db.prepare("UPDATE menu_dishes SET image_id = NULL, image_version = image_version + 1, updated_at = ? WHERE id = ?")
        .run(new Date().toISOString(), dish.id);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return decorateDish(dishRow(householdId, dishId));
  }

  function getImage(householdId, imageId, variant = "full") {
    const row = db.prepare("SELECT * FROM menu_images WHERE household_id = ? AND id = ?").get(Number(householdId), Number(imageId));
    if (!row) throw new MenuError("图片不存在", 404);
    const data = variant === "thumb" ? row.thumb_data : row.full_data;
    const etag = `"${crypto.createHash("sha256").update(data).digest("hex")}"`;
    return { mime: row.mime_type || "image/jpeg", data, etag };
  }

  function chefsFor(householdId, date, mealType) {
    const rows = db.prepare(`
      SELECT DISTINCT u.id, ${displayNameSql()} AS display_name
      FROM menu_chef_duties c
      JOIN users u ON u.id = c.user_id
      WHERE c.household_id = ? AND c.meal_type = ? AND c.start_date <= ? AND c.end_date >= ?
      ORDER BY u.id
    `).all(Number(householdId), mealType, date, date);
    return rows.map((row) => ({ userId: row.id, displayName: row.display_name }));
  }

  function mealRow(householdId, date, mealType) {
    return db.prepare("SELECT * FROM menu_meals WHERE household_id = ? AND meal_date = ? AND meal_type = ?")
      .get(Number(householdId), date, mealType);
  }

  function orderGroupsFor(householdId, date, mealType) {
    const rows = db.prepare(`
      SELECT mo.id, mo.note, mo.created_at, mo.requested_by_user_id, ${displayNameSql()} AS display_name,
        d.id AS dish_id, d.name AS dish_name, d.category AS dish_category, d.image_id, d.image_version, d.archived AS dish_archived
      FROM menu_orders mo
      JOIN users u ON u.id = mo.requested_by_user_id
      JOIN menu_dishes d ON d.id = mo.dish_id
      WHERE mo.household_id = ? AND mo.order_date = ? AND mo.meal_type = ?
      ORDER BY mo.created_at, mo.id
    `).all(Number(householdId), date, mealType);
    const groups = [];
    const byDish = new Map();
    for (const row of rows) {
      let group = byDish.get(row.dish_id);
      if (!group) {
        group = {
          dishId: row.dish_id,
          name: row.dish_name,
          category: row.dish_category,
          imageId: row.image_id,
          imageVersion: row.image_version,
          dishArchived: Boolean(row.dish_archived),
          count: 0,
          items: []
        };
        byDish.set(row.dish_id, group);
        groups.push(group);
      }
      group.count += 1;
      group.items.push({
        orderId: row.id,
        userId: row.requested_by_user_id,
        displayName: row.display_name,
        note: row.note,
        createdAt: row.created_at
      });
    }
    return groups;
  }

  function getDay(householdId, dateInput) {
    const date = dateInput ? normalizeDate(dateInput, "date") : today();
    return {
      date,
      today: today(),
      meals: MEAL_TYPES.map((mealType) => {
        const custom = mealRow(householdId, date, mealType);
        return {
          mealType,
          label: mealLabel(mealType),
          title: custom && custom.title ? custom.title : defaultMealTitle(date, mealType),
          customTitle: Boolean(custom && custom.title),
          chefs: chefsFor(householdId, date, mealType),
          orders: orderGroupsFor(householdId, date, mealType)
        };
      })
    };
  }

  async function setMealTitle(householdId, userId, date, mealType, titleInput) {
    normalizeDate(date, "date");
    normalizeMealType(mealType);
    const title = normalizeText(titleInput, "菜单标题", MAX_MEAL_TITLE_CHARS);
    const existing = mealRow(householdId, date, mealType);
    if (!title) {
      if (existing) db.prepare("DELETE FROM menu_meals WHERE id = ?").run(existing.id);
      await recordActivity({
        householdId,
        actorUserId: userId ?? null,
        type: "menu_meal_title_updated",
        title: `将 ${dateLabel(date)} ${mealLabel(mealType)} 菜单标题恢复为默认`,
        metadata: { mealDate: date, mealType }
      });
      return { title: defaultMealTitle(date, mealType), customTitle: false };
    }
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO menu_meals (household_id, meal_date, meal_type, title, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(household_id, meal_date, meal_type) DO UPDATE SET title = excluded.title
    `).run(Number(householdId), date, mealType, title, now);
    await recordActivity({
      householdId,
      actorUserId: userId ?? null,
      type: "menu_meal_title_updated",
      title: `把 ${dateLabel(date)} ${mealLabel(mealType)} 菜单命名为「${title}」`,
      metadata: { mealDate: date, mealType, title }
    });
    return { title, customTitle: true };
  }

  function userDisplayName(userId) {
    const row = db.prepare(`SELECT ${displayNameSql()} AS display_name FROM users u WHERE u.id = ?`).get(Number(userId));
    return row ? row.display_name : "";
  }

  async function addOrder(householdId, userId, input = {}) {
    const date = normalizeDate(input.date || today(), "date");
    const mealType = normalizeMealType(input.mealType);
    const rawIds = Array.isArray(input.dishIds) ? input.dishIds : input.dishId !== undefined ? [input.dishId] : [];
    if (!rawIds.length) throw new MenuError("至少选择一道菜");
    if (rawIds.length > 30) throw new MenuError("一次最多提交 30 道菜");
    const requestedIds = rawIds.map(Number);
    if (requestedIds.some((id) => !Number.isInteger(id) || id <= 0)) throw new MenuError("dishIds 必须是正整数");
    const dishIds = [...new Set(requestedIds)];
    const dishes = dishIds.map((id) => dishRow(householdId, id));
    const archived = dishes.find((dish) => dish.archived);
    if (archived) throw new MenuError(`「${archived.name}」已从菜品库删除，不能点单`);
    const existingIds = new Set(
      db.prepare(`
        SELECT dish_id FROM menu_orders
        WHERE household_id = ? AND order_date = ? AND meal_type = ? AND requested_by_user_id = ?
      `).all(Number(householdId), date, mealType, Number(userId)).map((row) => row.dish_id)
    );
    const toAdd = dishes.filter((dish) => !existingIds.has(dish.id));
    if (!toAdd.length) throw new MenuError("所选菜品在这一餐已经点过了");
    const requesterName = userDisplayName(userId);
    const now = new Date().toISOString();
    const insert = db.prepare(`
      INSERT INTO menu_orders (household_id, order_date, meal_type, dish_id, requested_by_user_id, note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, '', ?, ?)
    `);
    const orderIds = [];
    db.exec("BEGIN");
    try {
      for (const dish of toAdd) {
        const inserted = insert.run(Number(householdId), date, mealType, dish.id, Number(userId), now, now);
        orderIds.push(Number(inserted.lastInsertRowid));
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      if (String(error?.message || "").includes("UNIQUE")) {
        throw new MenuError("所选菜品在这一餐已经点过了");
      }
      throw error;
    }
    const names = toAdd.map((dish) => dish.name);
    const joinedNames = names.join("、");
    await recordActivity({
      householdId,
      actorUserId: userId ?? null,
      type: "menu_order_added",
      title: toAdd.length === 1
        ? `${requesterName} 在 ${dateLabel(date)} ${mealLabel(mealType)} 点了「${names[0]}」`
        : `${requesterName} 在 ${dateLabel(date)} ${mealLabel(mealType)} 点了：${joinedNames}`,
      metadata: { orderIds, dishIds: toAdd.map((dish) => dish.id), dishNames: names, mealDate: date, mealType }
    });
    const chefUserIds = chefsFor(householdId, date, mealType)
      .map((chef) => chef.userId)
      .filter((id) => id !== Number(userId));
    if (chefUserIds.length) {
      await safeNotify({
        userIds: chefUserIds,
        title: `${dateLabel(date)} ${mealLabel(mealType)} · ${requesterName}点了 ${names.length} 道菜`,
        content: `${requesterName}点了：${joinedNames}`
      });
    }
    return { ok: true, orderIds, count: toAdd.length };
  }

  function orderRowDetail(householdId, orderId) {
    const row = db.prepare(`
      SELECT mo.*, d.name AS dish_name, ${displayNameSql("req")} AS requester_name
      FROM menu_orders mo
      JOIN menu_dishes d ON d.id = mo.dish_id
      JOIN users req ON req.id = mo.requested_by_user_id
      WHERE mo.household_id = ? AND mo.id = ?
    `).get(Number(householdId), Number(orderId));
    if (!row) throw new MenuError("点单不存在", 404);
    return row;
  }

  async function updateOrderNote(householdId, userId, orderId, noteInput) {
    const row = orderRowDetail(householdId, orderId);
    if (row.requested_by_user_id !== Number(userId)) throw new MenuError("只能修改自己点单的备注", 403);
    const note = normalizeText(noteInput, "备注", MAX_ORDER_NOTE_CHARS);
    db.prepare("UPDATE menu_orders SET note = ?, updated_at = ? WHERE id = ?").run(note, new Date().toISOString(), row.id);
    return { ok: true };
  }

  async function deleteOrder(householdId, userId, orderId) {
    const row = orderRowDetail(householdId, orderId);
    const actorName = userDisplayName(userId);
    db.prepare("DELETE FROM menu_orders WHERE id = ?").run(row.id);
    await recordActivity({
      householdId,
      actorUserId: userId ?? null,
      type: "menu_order_removed",
      title: `${actorName} 在 ${dateLabel(row.order_date)} ${mealLabel(row.meal_type)} 移除了「${row.dish_name}」`,
      detail: row.requested_by_user_id === Number(userId) ? "" : `原由 ${row.requester_name} 点的`,
      metadata: { dishId: row.dish_id, dishName: row.dish_name, mealDate: row.order_date, mealType: row.meal_type }
    });
    const targets = chefsFor(householdId, row.order_date, row.meal_type)
      .map((chef) => chef.userId);
    const actorIsRequester = row.requested_by_user_id === Number(userId);
    if (!actorIsRequester) targets.push(row.requested_by_user_id);
    const uniqueTargets = [...new Set(targets.filter((id) => id !== Number(userId)))];
    if (uniqueTargets.length) {
      await safeNotify({
        userIds: uniqueTargets,
        title: actorIsRequester
          ? `${dateLabel(row.order_date)} ${mealLabel(row.meal_type)} · ${actorName}取消了 1 道菜`
          : `${dateLabel(row.order_date)} ${mealLabel(row.meal_type)} · ${actorName}删了 1 道菜`,
        content: actorIsRequester
          ? `${actorName}取消了：${row.dish_name}`
          : `${actorName}移除了：${row.dish_name}（原由 ${row.requester_name} 点的）`
      });
    }
    return { ok: true };
  }

  async function setChefDuties(householdId, userId, input = {}) {
    const startDate = normalizeDate(input.startDate, "startDate");
    const endDate = normalizeDate(input.endDate, "endDate");
    if (endDate < startDate) throw new MenuError("结束日期不能早于开始日期");
    if (startDate < today()) throw new MenuError("开始日期不能早于今天");
    if (daysBetween(startDate, endDate) + 1 > MAX_CHEF_RANGE_DAYS) {
      throw new MenuError(`当值区间最长 ${MAX_CHEF_RANGE_DAYS} 天`);
    }
    const mealTypes = [...new Set((Array.isArray(input.mealTypes) ? input.mealTypes : [input.mealType])
      .map((value) => normalizeMealType(value)))];
    if (!mealTypes.length) throw new MenuError("至少选择一个餐次");
    const now = new Date().toISOString();
    const created = [];
    const insert = db.prepare(`
      INSERT INTO menu_chef_duties (household_id, user_id, start_date, end_date, meal_type, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(household_id, user_id, meal_type, start_date, end_date) DO NOTHING
    `);
    for (const mealType of mealTypes) {
      const result = insert.run(Number(householdId), Number(userId), startDate, endDate, mealType, now);
      if (result.changes > 0) created.push(mealType);
    }
    const rangeText = startDate === endDate
      ? dateLabel(startDate)
      : `${dateLabel(startDate)} 至 ${dateLabel(endDate)}`;
    await recordActivity({
      householdId,
      actorUserId: userId ?? null,
      type: "menu_chef_duty_set",
      title: `${userDisplayName(userId)} 认领了 ${rangeText} 的${mealTypes.map(mealLabel).join("、")}大厨`,
      metadata: { startDate, endDate, mealTypes }
    });
    return { ok: true, created, duties: myChefDuties(userId) };
  }

  function myChefDuties(userId) {
    const rows = db.prepare(`
      SELECT * FROM menu_chef_duties
      WHERE user_id = ? AND end_date >= ?
      ORDER BY start_date, meal_type
    `).all(Number(userId), today());
    return rows.map((row) => ({
      id: row.id,
      startDate: row.start_date,
      endDate: row.end_date,
      mealType: row.meal_type,
      mealLabel: mealLabel(row.meal_type)
    }));
  }

  async function cancelChefDuty(householdId, userId, dutyId) {
    const row = db.prepare("SELECT * FROM menu_chef_duties WHERE household_id = ? AND id = ?")
      .get(Number(householdId), Number(dutyId));
    if (!row) throw new MenuError("当值记录不存在", 404);
    if (row.user_id !== Number(userId)) throw new MenuError("只能取消自己的当值", 403);
    db.prepare("DELETE FROM menu_chef_duties WHERE id = ?").run(row.id);
    const rangeText = row.start_date === row.end_date
      ? dateLabel(row.start_date)
      : `${dateLabel(row.start_date)} 至 ${dateLabel(row.end_date)}`;
    await recordActivity({
      householdId,
      actorUserId: userId ?? null,
      type: "menu_chef_duty_cancelled",
      title: `${userDisplayName(userId)} 取消了 ${rangeText} 的${mealLabel(row.meal_type)}大厨`,
      metadata: { startDate: row.start_date, endDate: row.end_date, mealType: row.meal_type }
    });
    return { ok: true };
  }

  return {
    addOrder,
    archiveDish,
    cancelChefDuty,
    createDish,
    deleteOrder,
    getDay,
    getImage,
    listDishes,
    myChefDuties,
    removeDishImage,
    saveDishImage,
    setChefDuties,
    setMealTitle,
    updateDish,
    updateOrderNote
  };
}

module.exports = {
  DISH_CATEGORIES,
  MAX_CHEF_RANGE_DAYS,
  MAX_IMAGE_BYTES,
  MEAL_LABELS,
  MEAL_TYPES,
  MenuError,
  createMenuService
};
