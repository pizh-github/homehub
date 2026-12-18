"use strict";

const z = require("zod/v4");

const dishFields = {
  name: z.string().min(1).max(40).describe("菜品名称，例如 红烧肉"),
  category: z.enum(["荤菜", "素菜", "汤羹", "主食", "甜点", "其它"]).optional().describe("菜品分类，省略时默认为 其它"),
  description: z.string().max(200).optional().describe("做法或口味备注，例如 少放糖、微辣")
};

const dishPatchFields = Object.fromEntries(
  Object.entries(dishFields).map(([key, value]) => [key, value.optional()])
);

const mealTypeEnum = z.enum(["breakfast", "lunch", "dinner", "supper"]).describe("餐次：breakfast=早餐，lunch=午餐，dinner=晚餐，supper=夜宵");
const positiveId = z.number().int().positive();
const dishIdBatch = z.array(positiveId).min(1).max(30);
const orderIdBatch = z.array(positiveId).min(1).max(30);

const inputShapes = {
  get_menu_day: {
    date: z.string().optional().describe("日期 YYYY-MM-DD，省略时为今天")
  },
  list_menu_dishes: {
    keyword: z.string().max(40).optional().describe("模糊匹配菜品名称或描述"),
    category: z.enum(["荤菜", "素菜", "汤羹", "主食", "甜点", "其它"]).optional().describe("精确匹配分类"),
    includeArchived: z.boolean().optional().describe("是否包含已删除的菜品，默认 false")
  },
  list_menu_chef_duties: {},
  create_menu_dish: dishFields,
  update_menu_dish: {
    id: positiveId.describe("list_menu_dishes 返回的准确菜品 ID"),
    patch: z.object(dishPatchFields).describe("部分更新对象，只填写确实要修改的字段，至少填写一项；省略的字段保持原值")
  },
  archive_menu_dish: {
    id: positiveId.describe("要删除的菜品 ID；历史点单仍保留菜品名，但删除后不能再点")
  },
  add_menu_orders: {
    dishIds: dishIdBatch.describe("要点的菜品 ID，1 到 30 道；先用 list_menu_dishes 按名称找到准确 ID，不要臆造"),
    mealType: mealTypeEnum,
    date: z.string().optional().describe("用餐日期 YYYY-MM-DD，省略时为今天")
  },
  remove_menu_orders: {
    orderIds: orderIdBatch.describe("要取消的点单 ID，来自 get_menu_day 返回的 items[].orderId")
  },
  update_menu_order_note: {
    orderId: positiveId.describe("自己的点单 ID"),
    note: z.string().max(60).optional().describe("备注内容，例如 少辣；传空字符串清除备注")
  },
  set_menu_meal_title: {
    date: z.string().describe("日期 YYYY-MM-DD"),
    mealType: mealTypeEnum,
    title: z.string().max(40).optional().describe("自定义菜单标题；传空字符串恢复默认标题")
  },
  set_menu_chef_duties: {
    startDate: z.string().describe("开始日期 YYYY-MM-DD，不能早于今天"),
    endDate: z.string().describe("结束日期 YYYY-MM-DD，与开始日期相隔最长 366 天"),
    mealTypes: z.array(mealTypeEnum).min(1).describe("认领的餐次列表，可一次认领多餐")
  },
  cancel_menu_chef_duty: {
    dutyId: positiveId.describe("list_menu_chef_duties 返回的准确当值 ID；只能取消自己的当值")
  }
};

const toolSpecs = [
  {
    name: "get_menu_day",
    description: "查看某天点菜板：早餐/午餐/晚餐/夜宵四个餐次的自定义标题、当值大厨和已点菜品（含点单 ID、点单人、备注）。默认今天。",
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "list_menu_dishes",
    description: "列出当前家庭的菜品库，返回准确菜品 ID、分类、描述与是否已删除。支持按关键词和分类筛选；点菜或改菜前先用它确认 ID。",
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "list_menu_chef_duties",
    description: "列出当前用户尚未结束的大厨当值，返回当值 ID、起止日期和餐次。",
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "create_menu_dish",
    description: "向家庭菜品库新增一道菜。名称必填，分类省略时为其它；新增后即可用它点菜。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "update_menu_dish",
    description: "按准确 ID 部分更新菜品。参数格式为 { id, patch }，patch 只填写确实要修改的字段，至少填写一项；不要把 id 放进 patch。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "archive_menu_dish",
    description: "从家庭菜品库删除一道菜（软删除并记入家庭动态）。已点过的历史点单不受影响，但删除后不能再点。",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "add_menu_orders",
    description: "为当前用户点菜：把 1 到 30 道菜加入某天某一餐的点单。mealType 必填；date 省略时为今天。已经点过的菜自动跳过；全部点过时返回错误。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "remove_menu_orders",
    description: "按点单 ID 批量取消点菜，可移除家庭内任何成员的点单（包括他人点的，动态会注明）。先用 get_menu_day 找到准确 orderId。",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "update_menu_order_note",
    description: "修改自己某条点单的备注（60 字以内），例如 少辣、多放米饭；传空字符串清除备注。不能修改他人点单的备注。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "set_menu_meal_title",
    description: "给某天某一餐的菜单起自定义标题（40 字以内），例如 生日家宴；传空字符串恢复默认标题。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "set_menu_chef_duties",
    description: "为当前用户认领某段日期的大厨当值。开始日期不能早于今天，区间最长 366 天；mealTypes 可一次认领多个餐次。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "cancel_menu_chef_duty",
    description: "取消自己的一条大厨当值，只能取消自己的。",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  }
].map((tool) => ({ ...tool, inputSchema: inputShapes[tool.name] }));

function jsonParameters(inputSchema) {
  const schema = z.toJSONSchema(z.object(inputSchema));
  delete schema.$schema;
  return schema;
}

const agentToolDefinitions = toolSpecs.map(({ name, description, inputSchema }) => ({
  name,
  description,
  parameters: jsonParameters(inputSchema)
}));

module.exports = { agentToolDefinitions, inputShapes, toolSpecs };
