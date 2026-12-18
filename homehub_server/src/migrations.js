"use strict";

function migrateFoodItemFields(db) {
  const columns = new Set(db.prepare("PRAGMA table_info(food_items)").all().map((column) => column.name));
  if (!columns.has("location_text")) {
    db.exec("ALTER TABLE food_items ADD COLUMN location_text TEXT NOT NULL DEFAULT ''");
  }
}

function migrateFitnessTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fitness_exercises (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'anaerobic' CHECK (type IN ('anaerobic','aerobic')),
      sets INTEGER NOT NULL DEFAULT 3 CHECK (sets >= 1 AND sets <= 20),
      reps INTEGER NOT NULL DEFAULT 12 CHECK (reps >= 1 AND reps <= 500),
      weight_kg REAL NOT NULL DEFAULT 0 CHECK (weight_kg >= 0),
      weight_mode TEXT NOT NULL DEFAULT 'total' CHECK (weight_mode IN ('single','total')),
      default_duration_min REAL NOT NULL DEFAULT 30 CHECK (default_duration_min >= 0),
      default_distance_km REAL NOT NULL DEFAULT 5 CHECK (default_distance_km >= 0),
      default_incline REAL NOT NULL DEFAULT 0 CHECK (default_incline >= 0),
      priority_weight REAL NOT NULL DEFAULT 1 CHECK (priority_weight IN (0.5, 1, 1.5, 2)),
      selection_count INTEGER NOT NULL DEFAULT 0 CHECK (selection_count >= 0),
      last_selected_date TEXT,
      archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_fitness_exercises_user ON fitness_exercises(user_id, archived, sort_order);
    CREATE TABLE IF NOT EXISTS fitness_settings (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      daily_weight_target REAL NOT NULL DEFAULT 5 CHECK (daily_weight_target >= 0.5),
      remind_after_days INTEGER NOT NULL DEFAULT 3 CHECK (remind_after_days >= 1 AND remind_after_days <= 365),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS fitness_workout_days (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workout_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','active','completed')),
      selected_exercises_json TEXT,
      started_at TEXT,
      completed_at TEXT,
      UNIQUE(user_id, workout_date)
    );
    CREATE INDEX IF NOT EXISTS idx_fitness_workout_days_user ON fitness_workout_days(user_id, workout_date);
    CREATE TABLE IF NOT EXISTS fitness_set_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workout_day_id INTEGER NOT NULL REFERENCES fitness_workout_days(id) ON DELETE CASCADE,
      exercise_id INTEGER,
      set_index INTEGER NOT NULL CHECK (set_index >= 0),
      completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
      completed_at TEXT,
      UNIQUE(workout_day_id, exercise_id, set_index)
    );
    CREATE TABLE IF NOT EXISTS fitness_aerobic_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workout_day_id INTEGER NOT NULL REFERENCES fitness_workout_days(id) ON DELETE CASCADE,
      exercise_id INTEGER,
      completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
      duration_min REAL NOT NULL DEFAULT 0 CHECK (duration_min >= 0),
      distance_km REAL NOT NULL DEFAULT 0 CHECK (distance_km >= 0),
      incline REAL NOT NULL DEFAULT 0 CHECK (incline >= 0),
      avg_heart_rate INTEGER NOT NULL DEFAULT 0 CHECK (avg_heart_rate >= 0 AND avg_heart_rate <= 250),
      note TEXT NOT NULL DEFAULT '',
      completed_at TEXT,
      UNIQUE(workout_day_id, exercise_id)
    );
  `);
  migrateFitnessExerciseColumns(db);
  migrateFitnessAerobicColumns(db);
}

function migrateFitnessExerciseColumns(db) {
  const columns = new Set(db.prepare("PRAGMA table_info(fitness_exercises)").all().map((column) => column.name));
  if (!columns.has("type")) {
    db.exec("ALTER TABLE fitness_exercises ADD COLUMN type TEXT NOT NULL DEFAULT 'anaerobic' CHECK (type IN ('anaerobic','aerobic'))");
  }
  if (!columns.has("default_duration_min")) {
    db.exec("ALTER TABLE fitness_exercises ADD COLUMN default_duration_min REAL NOT NULL DEFAULT 30 CHECK (default_duration_min >= 0)");
  }
  if (!columns.has("default_distance_km")) {
    db.exec("ALTER TABLE fitness_exercises ADD COLUMN default_distance_km REAL NOT NULL DEFAULT 5 CHECK (default_distance_km >= 0)");
  }
  if (!columns.has("default_incline")) {
    db.exec("ALTER TABLE fitness_exercises ADD COLUMN default_incline REAL NOT NULL DEFAULT 0 CHECK (default_incline >= 0)");
  }
}

function migrateFitnessAerobicColumns(db) {
  const columns = new Set(db.prepare("PRAGMA table_info(fitness_aerobic_results)").all().map((column) => column.name));
  if (!columns.has("avg_heart_rate")) {
    db.exec("ALTER TABLE fitness_aerobic_results ADD COLUMN avg_heart_rate INTEGER NOT NULL DEFAULT 0 CHECK (avg_heart_rate >= 0 AND avg_heart_rate <= 250)");
  }
  if (!columns.has("note")) {
    db.exec("ALTER TABLE fitness_aerobic_results ADD COLUMN note TEXT NOT NULL DEFAULT ''");
  }
}

function migrateDeviceScheduleFields(db) {
  const columns = new Set(db.prepare("PRAGMA table_info(devices)").all().map((column) => column.name));
  // The server is authoritative for check_interval_minutes: the device reports its
  // value on every request and gets the stored value back when they differ.
  const additions = [
    ["smart_schedule_enabled", "INTEGER NOT NULL DEFAULT 0"],
    ["busy_start_minute", "INTEGER NOT NULL DEFAULT 420"],
    ["busy_end_minute", "INTEGER NOT NULL DEFAULT 1380"],
    ["busy_interval_seconds", "INTEGER NOT NULL DEFAULT 1800"],
    ["idle_interval_seconds", "INTEGER NOT NULL DEFAULT 0"],
    ["check_interval_minutes", "INTEGER NOT NULL DEFAULT 30"]
  ];
  for (const [name, ddl] of additions) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE devices ADD COLUMN ${name} ${ddl}`);
    }
  }
}

function migrateElectricityTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS household_electricity_settings (
      household_id INTEGER PRIMARY KEY REFERENCES households(id) ON DELETE CASCADE,
      updated_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      phone_encrypted TEXT NOT NULL,
      phone_hint TEXT NOT NULL DEFAULT '',
      password_encrypted TEXT NOT NULL,
      months INTEGER NOT NULL DEFAULT 2 CHECK (months >= 1 AND months <= 3),
      pricing_json TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      needs_sms INTEGER NOT NULL DEFAULT 0 CHECK (needs_sms IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS household_electricity_snapshots (
      household_id INTEGER PRIMARY KEY REFERENCES households(id) ON DELETE CASCADE,
      payload_json TEXT NOT NULL DEFAULT '{}',
      fetched_at TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'idle',
      error TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
  `);
  migrateElectricityPricingColumn(db);
}

function migrateElectricityPricingColumn(db) {
  const columns = new Set(
    db.prepare("PRAGMA table_info(household_electricity_settings)").all().map((column) => column.name)
  );
  if (!columns.has("pricing_json")) {
    db.exec("ALTER TABLE household_electricity_settings ADD COLUMN pricing_json TEXT NOT NULL DEFAULT '{}'");
  }
}

function migratePushChannelTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_push_channels (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      push_url TEXT NOT NULL DEFAULT '',
      token_encrypted TEXT NOT NULL DEFAULT '',
      token_hint TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

function migrateMenuTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS menu_images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
      mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
      byte_size INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT NOT NULL DEFAULT '',
      full_data BLOB NOT NULL,
      thumb_data BLOB NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS menu_dishes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
      created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '其它',
      description TEXT NOT NULL DEFAULT '',
      image_id INTEGER REFERENCES menu_images(id) ON DELETE SET NULL,
      image_version INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_menu_dishes_household ON menu_dishes(household_id, archived);
    CREATE TABLE IF NOT EXISTS menu_meals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
      meal_date TEXT NOT NULL,
      meal_type TEXT NOT NULL CHECK (meal_type IN ('breakfast','lunch','dinner','supper')),
      title TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      UNIQUE(household_id, meal_date, meal_type)
    );
    CREATE TABLE IF NOT EXISTS menu_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
      order_date TEXT NOT NULL,
      meal_type TEXT NOT NULL CHECK (meal_type IN ('breakfast','lunch','dinner','supper')),
      dish_id INTEGER NOT NULL REFERENCES menu_dishes(id) ON DELETE CASCADE,
      requested_by_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(order_date, meal_type, dish_id, requested_by_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_menu_orders_household ON menu_orders(household_id, order_date, meal_type);
    CREATE TABLE IF NOT EXISTS menu_chef_duties (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      meal_type TEXT NOT NULL CHECK (meal_type IN ('breakfast','lunch','dinner','supper')),
      created_at TEXT NOT NULL,
      UNIQUE(household_id, user_id, meal_type, start_date, end_date)
    );
    CREATE INDEX IF NOT EXISTS idx_menu_chef_duties_household ON menu_chef_duties(household_id, start_date, end_date);
  `);
}

module.exports = {
  migrateDeviceScheduleFields,
  migrateElectricityTables,
  migrateFitnessTables,
  migrateFoodItemFields,
  migrateMenuTables,
  migratePushChannelTable
};
