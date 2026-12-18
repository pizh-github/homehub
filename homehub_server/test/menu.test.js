"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const sharp = require("sharp");
const { createTestDatabase } = require("./helpers");
const { addDays, localDateKey } = require("../src/domain");
const { MEAL_TYPES, MenuError, createMenuService } = require("../src/menu");

const ROOT = path.resolve(__dirname, "..");
const HOUSEHOLD = 1;

function zhDate(dateKey) {
  return `${Number(dateKey.slice(5, 7))}月${Number(dateKey.slice(8, 10))}日`;
}

function createUser(db, id, login, displayName) {
  db.prepare("INSERT INTO users (id, login, email, display_name, role) VALUES (?, ?, ?, ?, ?)")
    .run(id, login, `${login}@example.com`, displayName, "member");
}

function createService() {
  const db = createTestDatabase();
  const activities = [];
  const notifications = [];
  const service = createMenuService({
    db,
    timezone: "Asia/Shanghai",
    onActivity: async (payload) => activities.push(payload),
    notify: async (payload) => notifications.push(payload)
  });
  return { db, service, activities, notifications };
}

async function jpegBuffer(width = 900, height = 700) {
  return sharp({ create: { width, height, channels: 3, background: { r: 200, g: 100, b: 80 } } }).jpeg().toBuffer();
}

test("dish CRUD: create, list, keyword search, update, archive", async () => {
  const { service } = createService();
  const dish = await service.createDish(HOUSEHOLD, 1, { name: "红烧肉", category: "荤菜", description: "浓油赤酱" });
  assert.equal(dish.name, "红烧肉");
  assert.equal(dish.category, "荤菜");
  assert.equal(dish.archived, false);
  await service.createDish(HOUSEHOLD, 1, { name: "清炒时蔬", category: "素菜" });
  assert.equal(service.listDishes(HOUSEHOLD).length, 2);
  assert.equal(service.listDishes(HOUSEHOLD, { keyword: "红烧" }).length, 1);
  assert.equal(service.listDishes(HOUSEHOLD, { category: "素菜" })[0].name, "清炒时蔬");
  const updated = await service.updateDish(HOUSEHOLD, 1, dish.id, { description: "多放冰糖" });
  assert.equal(updated.description, "多放冰糖");
  await service.archiveDish(HOUSEHOLD, 1, dish.id);
  assert.equal(service.listDishes(HOUSEHOLD).length, 1);
  const all = service.listDishes(HOUSEHOLD, { includeArchived: true });
  assert.equal(all.length, 2);
  assert.equal(all.find((item) => item.id === dish.id).archived, true);
});

test("dish input validation", async () => {
  const { service } = createService();
  await assert.rejects(() => service.createDish(HOUSEHOLD, 1, { name: "" }), MenuError);
  await assert.rejects(() => service.createDish(HOUSEHOLD, 1, { name: "x".repeat(41) }), MenuError);
  await assert.rejects(() => service.createDish(HOUSEHOLD, 1, { name: "可乐鸡翅", category: "黑暗料理" }), MenuError);
  await assert.rejects(() => service.createDish(HOUSEHOLD, 1, { name: "汤", description: "x".repeat(201) }), MenuError);
});

test("dish image: save compresses to two variants, replace bumps version, remove clears", async () => {
  const { db, service } = createService();
  const dish = await service.createDish(HOUSEHOLD, 1, { name: "糖醋排骨", category: "荤菜" });
  const saved = await service.saveDishImage(HOUSEHOLD, 1, dish.id, await jpegBuffer());
  assert.equal(saved.imageVersion, 1);
  assert.ok(saved.imageId);
  const full = service.getImage(HOUSEHOLD, saved.imageId, "full");
  const thumb = service.getImage(HOUSEHOLD, saved.imageId, "thumb");
  assert.equal(full.mime, "image/jpeg");
  assert.ok(full.data.length > 0 && thumb.data.length > 0);
  const thumbMeta = await sharp(thumb.data).metadata();
  assert.equal(thumbMeta.width, 400);
  assert.match(full.etag, /^"[0-9a-f]{64}"$/);
  assert.throws(() => service.getImage(2, saved.imageId, "full"), (error) => error.statusCode === 404);
  const replaced = await service.saveDishImage(HOUSEHOLD, 1, dish.id, await jpegBuffer(1200, 800));
  assert.equal(replaced.imageVersion, 2);
  assert.notEqual(replaced.imageId, saved.imageId);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM menu_images").get().count, 1);
  await assert.rejects(() => service.saveDishImage(HOUSEHOLD, 1, dish.id, Buffer.from("not-an-image")), MenuError);
  const removed = await service.removeDishImage(HOUSEHOLD, 1, dish.id);
  assert.equal(removed.imageId, null);
  assert.equal(removed.imageVersion, 3);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM menu_images").get().count, 0);
});

test("orders aggregate by dish across members and getDay returns four meals", async () => {
  const { service } = createService();
  const today = localDateKey("Asia/Shanghai");
  const braised = await service.createDish(HOUSEHOLD, 1, { name: "红烧肉", category: "荤菜" });
  const vegetables = await service.createDish(HOUSEHOLD, 1, { name: "清炒时蔬", category: "素菜" });
  await service.addOrder(HOUSEHOLD, 1, { dishId: braised.id, date: today, mealType: "dinner" });
  await service.addOrder(HOUSEHOLD, 2, { dishId: braised.id, date: today, mealType: "dinner" });
  await service.addOrder(HOUSEHOLD, 2, { dishId: vegetables.id, date: today, mealType: "dinner" });
  const day = service.getDay(HOUSEHOLD, today);
  assert.equal(day.meals.length, MEAL_TYPES.length);
  const dinner = day.meals.find((meal) => meal.mealType === "dinner");
  assert.equal(dinner.title, `${Number(today.slice(5, 7))}月${Number(today.slice(8, 10))}日 晚餐`);
  assert.equal(dinner.orders.length, 2);
  const braisedGroup = dinner.orders.find((group) => group.name === "红烧肉");
  assert.equal(braisedGroup.count, 2);
  assert.deepEqual(braisedGroup.items.map((item) => item.displayName), ["One", "Two"]);
  assert.equal(dinner.orders.find((group) => group.name === "清炒时蔬").count, 1);
  const breakfast = day.meals.find((meal) => meal.mealType === "breakfast");
  assert.equal(breakfast.orders.length, 0);
});

test("order validation: duplicates, archived dish, bad inputs", async () => {
  const { service } = createService();
  const today = localDateKey("Asia/Shanghai");
  const dish = await service.createDish(HOUSEHOLD, 1, { name: "可乐鸡翅" });
  await service.addOrder(HOUSEHOLD, 1, { dishId: dish.id, date: today, mealType: "dinner" });
  await assert.rejects(
    () => service.addOrder(HOUSEHOLD, 1, { dishId: dish.id, date: today, mealType: "dinner" }),
    (error) => error instanceof MenuError && /点过/.test(error.message)
  );
  await assert.rejects(() => service.addOrder(HOUSEHOLD, 1, { dishIds: [], date: today, mealType: "dinner" }), MenuError);
  await assert.rejects(() => service.addOrder(HOUSEHOLD, 1, { dishIds: ["abc"], date: today, mealType: "dinner" }), MenuError);
  await assert.rejects(() => service.addOrder(HOUSEHOLD, 1, { dishId: dish.id, date: today, mealType: "宵夜" }), MenuError);
  await service.archiveDish(HOUSEHOLD, 1, dish.id);
  const other = await service.createDish(HOUSEHOLD, 1, { name: "拍黄瓜" });
  await assert.rejects(
    () => service.addOrder(HOUSEHOLD, 2, { dishIds: [other.id, dish.id], date: today, mealType: "lunch" }),
    (error) => error instanceof MenuError && /已从菜品库删除/.test(error.message)
  );
});

test("note updates: own order allowed, others forbidden", async () => {
  const { service } = createService();
  const today = localDateKey("Asia/Shanghai");
  const dish = await service.createDish(HOUSEHOLD, 1, { name: "麻婆豆腐" });
  const { orderIds: [orderId] } = await service.addOrder(HOUSEHOLD, 1, { dishId: dish.id, date: today, mealType: "dinner" });
  await service.updateOrderNote(HOUSEHOLD, 1, orderId, "微辣多麻");
  const dinner = service.getDay(HOUSEHOLD, today).meals.find((meal) => meal.mealType === "dinner");
  assert.equal(dinner.orders[0].items[0].note, "微辣多麻");
  await assert.rejects(
    () => service.updateOrderNote(HOUSEHOLD, 2, orderId, "改备注"),
    (error) => error.statusCode === 403
  );
});

test("adding an order notifies on-duty chefs but not the actor", async () => {
  const { db, service, notifications } = createService();
  createUser(db, 3, "three", "Three");
  const today = localDateKey("Asia/Shanghai");
  await service.setChefDuties(HOUSEHOLD, 2, { startDate: today, endDate: today, mealTypes: ["dinner"] });
  const dish = await service.createDish(HOUSEHOLD, 1, { name: "水煮鱼" });
  await service.addOrder(HOUSEHOLD, 1, { dishId: dish.id, date: today, mealType: "dinner" });
  assert.equal(notifications.length, 1);
  assert.deepEqual(notifications[0].userIds, [2]);
  assert.equal(notifications[0].title, `${zhDate(today)} 晚餐 · One点了 1 道菜`);
  assert.equal(notifications[0].content, "One点了：水煮鱼");
  notifications.length = 0;
  await service.addOrder(HOUSEHOLD, 2, { dishId: dish.id, date: today, mealType: "dinner" });
  assert.equal(notifications.length, 0);
});

test("submitting several dishes at once notifies once with a summary, adding more notifies again", async () => {
  const { service, notifications, activities } = createService();
  const today = localDateKey("Asia/Shanghai");
  await service.setChefDuties(HOUSEHOLD, 2, { startDate: today, endDate: today, mealTypes: ["dinner"] });
  const braised = await service.createDish(HOUSEHOLD, 1, { name: "红烧肉", category: "荤菜" });
  const vegetables = await service.createDish(HOUSEHOLD, 1, { name: "清炒时蔬", category: "素菜" });
  const soup = await service.createDish(HOUSEHOLD, 1, { name: "番茄蛋汤", category: "汤羹" });
  notifications.length = 0;
  activities.length = 0;
  const result = await service.addOrder(HOUSEHOLD, 1, {
    dishIds: [braised.id, vegetables.id, soup.id],
    date: today,
    mealType: "dinner"
  });
  assert.equal(result.count, 3);
  assert.equal(result.orderIds.length, 3);
  assert.equal(notifications.length, 1);
  assert.deepEqual(notifications[0].userIds, [2]);
  assert.equal(notifications[0].title, `${zhDate(today)} 晚餐 · One点了 3 道菜`);
  assert.equal(notifications[0].content, "One点了：红烧肉、清炒时蔬、番茄蛋汤");
  const added = activities.filter((item) => item.type === "menu_order_added");
  assert.equal(added.length, 1);
  assert.ok(added[0].title.includes("红烧肉、清炒时蔬、番茄蛋汤"));

  const fungus = await service.createDish(HOUSEHOLD, 1, { name: "凉拌木耳", category: "素菜" });
  const second = await service.addOrder(HOUSEHOLD, 1, {
    dishIds: [braised.id, fungus.id],
    date: today,
    mealType: "dinner"
  });
  assert.equal(second.count, 1);
  assert.equal(notifications.length, 2);
  assert.equal(notifications[1].title, `${zhDate(today)} 晚餐 · One点了 1 道菜`);
  assert.equal(notifications[1].content, "One点了：凉拌木耳");
});

test("deleting an order notifies chefs and the original requester, excluding the actor", async () => {
  const { db, service, notifications, activities } = createService();
  createUser(db, 3, "three", "Three");
  const today = localDateKey("Asia/Shanghai");
  await service.setChefDuties(HOUSEHOLD, 2, { startDate: today, endDate: today, mealTypes: ["dinner"] });
  const dish = await service.createDish(HOUSEHOLD, 1, { name: "宫保鸡丁" });
  const { orderIds: [orderId] } = await service.addOrder(HOUSEHOLD, 1, { dishId: dish.id, date: today, mealType: "dinner" });
  notifications.length = 0;
  await service.deleteOrder(HOUSEHOLD, 3, orderId);
  assert.deepEqual(notifications[0].userIds, [2, 1]);
  assert.equal(notifications[0].title, `${zhDate(today)} 晚餐 · Three删了 1 道菜`);
  assert.equal(notifications[0].content, "Three移除了：宫保鸡丁（原由 One 点的）");
  assert.ok(activities.some((item) => item.type === "menu_order_removed" && item.detail.includes("原由 One 点的")));
  notifications.length = 0;
  const { orderIds: [second] } = await service.addOrder(HOUSEHOLD, 1, { dishId: dish.id, date: today, mealType: "dinner" });
  assert.deepEqual(notifications[0].userIds, [2]);
  notifications.length = 0;
  await service.deleteOrder(HOUSEHOLD, 1, second);
  assert.deepEqual(notifications[0].userIds, [2]);
  assert.equal(notifications[0].title, `${zhDate(today)} 晚餐 · One取消了 1 道菜`);
  assert.equal(notifications[0].content, "One取消了：宫保鸡丁");
  notifications.length = 0;
  const future = addDays(today, 40);
  const { orderIds: [third] } = await service.addOrder(HOUSEHOLD, 1, { dishId: dish.id, date: future, mealType: "dinner" });
  await service.deleteOrder(HOUSEHOLD, 1, third);
  assert.equal(notifications.length, 0);
  await assert.rejects(() => service.deleteOrder(HOUSEHOLD, 1, third), (error) => error.statusCode === 404);
});

test("chef duties: date ranges, multiple chefs, multiple meals, idempotent claims", async () => {
  const { db, service } = createService();
  createUser(db, 3, "three", "Three");
  const today = localDateKey("Asia/Shanghai");
  const end = `${today.slice(0, 4)}-12-31`;
  await service.setChefDuties(HOUSEHOLD, 2, { startDate: today, endDate: end, mealTypes: ["dinner", "lunch"] });
  await service.setChefDuties(HOUSEHOLD, 3, { startDate: today, endDate: today, mealTypes: ["dinner"] });
  const dinner = service.getDay(HOUSEHOLD, today).meals.find((meal) => meal.mealType === "dinner");
  assert.deepEqual(dinner.chefs.map((chef) => chef.userId), [2, 3]);
  const lunch = service.getDay(HOUSEHOLD, today).meals.find((meal) => meal.mealType === "lunch");
  assert.deepEqual(lunch.chefs.map((chef) => chef.userId), [2]);
  const atEnd = service.getDay(HOUSEHOLD, end).meals.find((meal) => meal.mealType === "dinner");
  assert.deepEqual(atEnd.chefs.map((chef) => chef.userId), [2]);
  const nextYear = `${Number(today.slice(0, 4)) + 1}-01-05`;
  const nextYearDinner = service.getDay(HOUSEHOLD, nextYear).meals.find((meal) => meal.mealType === "dinner");
  assert.equal(nextYearDinner.chefs.length, 0);
  const repeat = await service.setChefDuties(HOUSEHOLD, 2, { startDate: today, endDate: end, mealTypes: ["dinner"] });
  assert.deepEqual(repeat.created, []);
  const mine = service.myChefDuties(2);
  assert.equal(mine.length, 2);
  await assert.rejects(
    () => service.setChefDuties(HOUSEHOLD, 2, { startDate: end, endDate: today, mealTypes: ["dinner"] }),
    MenuError
  );
  await assert.rejects(
    () => service.setChefDuties(HOUSEHOLD, 2, {
      startDate: today,
      endDate: `${Number(today.slice(0, 4)) + 2}-01-01`,
      mealTypes: ["dinner"]
    }),
    (error) => error instanceof MenuError && /最长/.test(error.message)
  );
  await assert.rejects(
    () => service.setChefDuties(HOUSEHOLD, 2, { startDate: "2020-01-01", endDate: today, mealTypes: ["dinner"] }),
    (error) => error instanceof MenuError && /早于今天/.test(error.message)
  );
});

test("chef duty cancellation: own only", async () => {
  const { service } = createService();
  const today = localDateKey("Asia/Shanghai");
  const { duties } = await service.setChefDuties(HOUSEHOLD, 2, { startDate: today, endDate: today, mealTypes: ["dinner"] });
  await assert.rejects(
    () => service.cancelChefDuty(HOUSEHOLD, 1, duties[0].id),
    (error) => error.statusCode === 403
  );
  await service.cancelChefDuty(HOUSEHOLD, 2, duties[0].id);
  assert.equal(service.myChefDuties(2).length, 0);
});

test("meal title: custom title and revert to default", async () => {
  const { service, activities } = createService();
  const today = localDateKey("Asia/Shanghai");
  const custom = await service.setMealTitle(HOUSEHOLD, 1, today, "dinner", "周末家宴");
  assert.equal(custom.title, "周末家宴");
  assert.equal(custom.customTitle, true);
  const dinner = service.getDay(HOUSEHOLD, today).meals.find((meal) => meal.mealType === "dinner");
  assert.equal(dinner.title, "周末家宴");
  assert.equal(dinner.customTitle, true);
  const reverted = await service.setMealTitle(HOUSEHOLD, 1, today, "dinner", "");
  assert.equal(reverted.customTitle, false);
  assert.match(reverted.title, /晚餐$/);
  assert.ok(activities.some((item) => item.type === "menu_meal_title_updated"));
});

test("menu events are recorded as household activities", async () => {
  const { service, activities } = createService();
  const today = localDateKey("Asia/Shanghai");
  const dish = await service.createDish(HOUSEHOLD, 1, { name: "凉拌黄瓜", category: "素菜" });
  const { orderIds: [orderId] } = await service.addOrder(HOUSEHOLD, 2, { dishId: dish.id, date: today, mealType: "dinner" });
  await service.deleteOrder(HOUSEHOLD, 2, orderId);
  const types = activities.map((item) => item.type);
  assert.ok(types.includes("menu_dish_created"));
  assert.ok(types.includes("menu_order_added"));
  assert.ok(types.includes("menu_order_removed"));
  assert.equal(activities[0].householdId, HOUSEHOLD);
  assert.equal(activities[0].actorUserId, 1);
});

test("menu surfaces are wired into navigation, static files and checks", () => {
  const html = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  assert.match(html, /data-view-target="menu"/);
  assert.match(html, /data-view-panel="menu"/);
  assert.match(html, /src="\/menu\.js\?v=/);
  assert.match(html, /id="menuPickerSubmit"/);

  const server = fs.readFileSync(path.join(ROOT, "src", "server.js"), "utf8");
  assert.match(server, /url\.pathname === "\/menu\.js"/);
  assert.match(server, /\/api\/menu\/day/);
  assert.match(server, /menu\\\/images/);

  const app = fs.readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  assert.match(app, /"overview", "activities", "foods", "menu", "devices", "display", "agent", "users", "fitness", "door-sign"/);
  assert.match(app, /if \(target === "menu"\) window\.MenuUI/);

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.match(pkg.scripts.check, /src\/menu\.js/);
  assert.match(pkg.scripts.check, /public\/menu\.js/);
});

test("menu view has a narrow mobile layout consistent with other views", () => {
  const css = fs.readFileSync(path.join(ROOT, "public", "styles.css"), "utf8");
  assert.match(css, /\.menu-overlay \{ place-items: end center; padding: 0; \}/);
  assert.match(css, /\.menu-dialog \{[\s\S]*border-radius: 24px 24px 0 0;/);
  assert.match(css, /\.menu-order-delete \{ width: 40px; height: 40px;/);
  assert.match(css, /\.menu-dish-grid, \.menu-picker-grid \{ grid-template-columns: repeat\(auto-fill, minmax\(96px, 1fr\)\)/);
  assert.match(css, /\.menu-chef-summary \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(css, /\.menu-dish-form textarea \{[\s\S]*font: inherit;/);
});
