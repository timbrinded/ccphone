import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { sql } from "drizzle-orm";
import * as schema from "../../src/db/schema";
import { apiKeys, type NewApiKeyRecord } from "../../src/db/schema";
import { unlinkSync, existsSync } from "node:fs";

const TEST_DB_PATH = "./test-schema.db";

describe("Database Schema - api_keys table", () => {
  let sqlite: Database;
  let db: ReturnType<typeof drizzle<typeof schema>>;

  beforeAll(() => {
    // Clean up any existing test database
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }

    // Create fresh database and run migrations
    sqlite = new Database(TEST_DB_PATH, { create: true });
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "./src/db/migrations" });
  });

  afterAll(() => {
    sqlite.close();
    // Clean up test database
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }
  });

  it("creates api_keys table via migration", () => {
    // Query sqlite_master to verify table exists
    const result = sqlite
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='api_keys'"
      )
      .get();

    expect(result).not.toBeNull();
    expect(result?.name).toBe("api_keys");
  });

  it("has correct column definitions", () => {
    // Get table info from SQLite
    const columns = sqlite
      .query<{ name: string; type: string; notnull: number; pk: number }, []>(
        "PRAGMA table_info(api_keys)"
      )
      .all();

    const columnMap = new Map(columns.map((c) => [c.name, c]));

    // Verify id column
    expect(columnMap.get("id")).toMatchObject({
      name: "id",
      type: "TEXT",
      notnull: 1,
      pk: 1,
    });

    // Verify key_hash column
    expect(columnMap.get("key_hash")).toMatchObject({
      name: "key_hash",
      type: "TEXT",
      notnull: 1,
    });

    // Verify user_id column
    expect(columnMap.get("user_id")).toMatchObject({
      name: "user_id",
      type: "TEXT",
      notnull: 1,
    });

    // Verify created_at column
    expect(columnMap.get("created_at")).toMatchObject({
      name: "created_at",
      type: "INTEGER",
      notnull: 1,
    });

    // Verify last_used_at column (nullable)
    expect(columnMap.get("last_used_at")).toMatchObject({
      name: "last_used_at",
      type: "INTEGER",
      notnull: 0,
    });

    // Verify rate_limit column
    expect(columnMap.get("rate_limit")).toMatchObject({
      name: "rate_limit",
      type: "INTEGER",
      notnull: 1,
    });

    // Verify is_active column
    expect(columnMap.get("is_active")).toMatchObject({
      name: "is_active",
      type: "INTEGER",
      notnull: 1,
    });
  });

  it("can insert and query api_key records", async () => {
    const now = new Date();
    const testRecord: NewApiKeyRecord = {
      id: "test-uuid-12345",
      keyHash: "$argon2id$v=19$m=65536,t=3,p=4$salt$hash",
      userId: "user-001",
      createdAt: now,
      lastUsedAt: null,
      rateLimit: 100,
      isActive: true,
    };

    // Insert the record
    await db.insert(apiKeys).values(testRecord);

    // Query it back
    const result = await db
      .select()
      .from(apiKeys)
      .where(sql`${apiKeys.id} = ${testRecord.id}`);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe(testRecord.id);
    expect(result[0].keyHash).toBe(testRecord.keyHash);
    expect(result[0].userId).toBe(testRecord.userId);
    expect(result[0].rateLimit).toBe(100);
    expect(result[0].isActive).toBe(true);
    expect(result[0].lastUsedAt).toBeNull();
  });

  it("enforces NOT NULL constraints", () => {
    // Try to insert a record without required fields
    expect(() => {
      sqlite.exec(`
        INSERT INTO api_keys (id, key_hash)
        VALUES ('test-null', 'somehash')
      `);
    }).toThrow();
  });

  it("defaults rate_limit to 60 when not specified", async () => {
    const testRecord: NewApiKeyRecord = {
      id: "test-default-rate-limit",
      keyHash: "$argon2id$v=19$m=65536,t=3,p=4$salt2$hash2",
      userId: "user-002",
      createdAt: new Date(),
    };

    await db.insert(apiKeys).values(testRecord);

    const result = await db
      .select()
      .from(apiKeys)
      .where(sql`${apiKeys.id} = ${testRecord.id}`);

    expect(result[0].rateLimit).toBe(60);
  });

  it("defaults is_active to true when not specified", async () => {
    const testRecord: NewApiKeyRecord = {
      id: "test-default-active",
      keyHash: "$argon2id$v=19$m=65536,t=3,p=4$salt3$hash3",
      userId: "user-003",
      createdAt: new Date(),
    };

    await db.insert(apiKeys).values(testRecord);

    const result = await db
      .select()
      .from(apiKeys)
      .where(sql`${apiKeys.id} = ${testRecord.id}`);

    expect(result[0].isActive).toBe(true);
  });
});
