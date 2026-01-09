import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { sql } from "drizzle-orm";
import * as schema from "../../src/db/schema";
import { jobs, apiKeys, type NewJobRecord, type NewApiKeyRecord } from "../../src/db/schema";
import { unlinkSync, existsSync } from "node:fs";

const TEST_DB_PATH = "./test-jobs-schema.db";

describe("Database Schema - jobs table", () => {
  let sqlite: Database;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let testApiKeyId: string;

  beforeAll(async () => {
    // Clean up any existing test database
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }

    // Create fresh database and run migrations
    sqlite = new Database(TEST_DB_PATH, { create: true });
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    // Create a test API key for foreign key relationship
    testApiKeyId = "test-api-key-for-jobs";
    const apiKeyRecord: NewApiKeyRecord = {
      id: testApiKeyId,
      keyHash: "$argon2id$v=19$m=65536,t=3,p=4$salt$hash",
      userId: "test-user",
      createdAt: new Date(),
    };
    await db.insert(apiKeys).values(apiKeyRecord);
  });

  afterAll(() => {
    sqlite.close();
    // Clean up test database
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }
  });

  it("creates jobs table via migration", () => {
    // Query sqlite_master to verify table exists
    const result = sqlite
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='jobs'"
      )
      .get();

    expect(result).not.toBeNull();
    expect(result?.name).toBe("jobs");
  });

  it("has correct column definitions", () => {
    // Get table info from SQLite
    const columns = sqlite
      .query<{ name: string; type: string; notnull: number; pk: number }, []>(
        "PRAGMA table_info(jobs)"
      )
      .all();

    const columnMap = new Map(columns.map((c) => [c.name, c]));

    // Verify id column (primary key)
    expect(columnMap.get("id")).toMatchObject({
      name: "id",
      type: "TEXT",
      notnull: 1,
      pk: 1,
    });

    // Verify status column
    expect(columnMap.get("status")).toMatchObject({
      name: "status",
      type: "TEXT",
      notnull: 1,
    });

    // Verify prompt column
    expect(columnMap.get("prompt")).toMatchObject({
      name: "prompt",
      type: "TEXT",
      notnull: 1,
    });

    // Verify timeout_seconds column
    expect(columnMap.get("timeout_seconds")).toMatchObject({
      name: "timeout_seconds",
      type: "INTEGER",
      notnull: 1,
    });

    // Verify callback_url column (nullable)
    expect(columnMap.get("callback_url")).toMatchObject({
      name: "callback_url",
      type: "TEXT",
      notnull: 0,
    });

    // Verify api_key_id column (foreign key)
    expect(columnMap.get("api_key_id")).toMatchObject({
      name: "api_key_id",
      type: "TEXT",
      notnull: 1,
    });

    // Verify created_at column
    expect(columnMap.get("created_at")).toMatchObject({
      name: "created_at",
      type: "INTEGER",
      notnull: 1,
    });

    // Verify started_at column (nullable)
    expect(columnMap.get("started_at")).toMatchObject({
      name: "started_at",
      type: "INTEGER",
      notnull: 0,
    });

    // Verify completed_at column (nullable)
    expect(columnMap.get("completed_at")).toMatchObject({
      name: "completed_at",
      type: "INTEGER",
      notnull: 0,
    });

    // Verify error column (nullable)
    expect(columnMap.get("error")).toMatchObject({
      name: "error",
      type: "TEXT",
      notnull: 0,
    });

    // Verify result column (nullable)
    expect(columnMap.get("result")).toMatchObject({
      name: "result",
      type: "TEXT",
      notnull: 0,
    });
  });

  it("has foreign key constraint to api_keys table", () => {
    // Check foreign key info
    const fks = sqlite
      .query<{ table: string; from: string; to: string }, []>(
        "PRAGMA foreign_key_list(jobs)"
      )
      .all();

    expect(fks).toHaveLength(1);
    expect(fks[0]).toMatchObject({
      table: "api_keys",
      from: "api_key_id",
      to: "id",
    });
  });

  it("has indexes for efficient queries", () => {
    // Get index list for jobs table
    const indexes = sqlite
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='jobs' AND name NOT LIKE 'sqlite_%'"
      )
      .all();

    const indexNames = indexes.map((idx) => idx.name);

    // Verify expected indexes exist
    expect(indexNames).toContain("jobs_api_key_id_idx");
    expect(indexNames).toContain("jobs_status_idx");
    expect(indexNames).toContain("jobs_status_created_at_idx");
  });

  it("can insert and query job records", async () => {
    const now = Date.now();
    const testJob: NewJobRecord = {
      id: "job-uuid-12345",
      status: "QUEUED",
      prompt: "What is 2 + 2?",
      timeoutSeconds: 60,
      callbackUrl: null,
      apiKeyId: testApiKeyId,
      createdAt: now,
      startedAt: null,
      completedAt: null,
      error: null,
      result: null,
    };

    // Insert the record
    await db.insert(jobs).values(testJob);

    // Query it back
    const result = await db
      .select()
      .from(jobs)
      .where(sql`${jobs.id} = ${testJob.id}`);

    expect(result).toHaveLength(1);
    const row = result[0]!;
    expect(row.id).toBe(testJob.id);
    expect(row.status).toBe("QUEUED");
    expect(row.prompt).toBe("What is 2 + 2?");
    expect(row.timeoutSeconds).toBe(60);
    expect(row.callbackUrl).toBeNull();
    expect(row.apiKeyId).toBe(testApiKeyId);
    expect(row.createdAt).toBe(now);
    expect(row.startedAt).toBeNull();
    expect(row.completedAt).toBeNull();
    expect(row.error).toBeNull();
    expect(row.result).toBeNull();
  });

  it("can insert job with all optional fields populated", async () => {
    const now = Date.now();
    const testJob: NewJobRecord = {
      id: "job-uuid-full",
      status: "COMPLETED",
      prompt: "Explain quantum computing",
      timeoutSeconds: 300,
      callbackUrl: "https://example.com/webhook",
      apiKeyId: testApiKeyId,
      createdAt: now - 60000, // 1 minute ago
      startedAt: now - 30000, // 30 seconds ago
      completedAt: now,
      error: null,
      result: '{"output": "Quantum computing explanation..."}',
    };

    await db.insert(jobs).values(testJob);

    const result = await db
      .select()
      .from(jobs)
      .where(sql`${jobs.id} = ${testJob.id}`);

    expect(result).toHaveLength(1);
    const row = result[0]!;
    expect(row.callbackUrl).toBe("https://example.com/webhook");
    expect(row.startedAt).toBe(now - 30000);
    expect(row.completedAt).toBe(now);
    expect(row.result).toBe('{"output": "Quantum computing explanation..."}');
  });

  it("can insert failed job with error field", async () => {
    const now = Date.now();
    const testJob: NewJobRecord = {
      id: "job-uuid-failed",
      status: "FAILED",
      prompt: "Invalid prompt",
      timeoutSeconds: 60,
      callbackUrl: null,
      apiKeyId: testApiKeyId,
      createdAt: now - 10000,
      startedAt: now - 5000,
      completedAt: now,
      error: "Container execution failed: OOM killed",
      result: null,
    };

    await db.insert(jobs).values(testJob);

    const result = await db
      .select()
      .from(jobs)
      .where(sql`${jobs.id} = ${testJob.id}`);

    expect(result).toHaveLength(1);
    const row = result[0]!;
    expect(row.status).toBe("FAILED");
    expect(row.error).toBe("Container execution failed: OOM killed");
    expect(row.result).toBeNull();
  });

  it("enforces NOT NULL constraints", () => {
    // Try to insert a record without required fields
    expect(() => {
      sqlite.exec(`
        INSERT INTO jobs (id, status, prompt)
        VALUES ('test-null', 'QUEUED', 'test')
      `);
    }).toThrow();
  });

  it("enforces foreign key constraint", () => {
    // Enable foreign key enforcement
    sqlite.exec("PRAGMA foreign_keys = ON");

    // Try to insert a job with non-existent api_key_id
    expect(() => {
      sqlite.exec(`
        INSERT INTO jobs (id, status, prompt, timeout_seconds, api_key_id, created_at)
        VALUES ('test-fk', 'QUEUED', 'test', 60, 'non-existent-key', ${Date.now()})
      `);
    }).toThrow();
  });

  it("supports all job statuses", async () => {
    const statuses = ["QUEUED", "RUNNING", "COMPLETED", "FAILED", "CANCELLED", "TIMED_OUT"];
    const now = Date.now();

    for (const status of statuses) {
      const testJob: NewJobRecord = {
        id: `job-status-${status.toLowerCase()}`,
        status,
        prompt: `Test ${status}`,
        timeoutSeconds: 60,
        callbackUrl: null,
        apiKeyId: testApiKeyId,
        createdAt: now,
        startedAt: null,
        completedAt: null,
        error: null,
        result: null,
      };

      await db.insert(jobs).values(testJob);

      const result = await db
        .select()
        .from(jobs)
        .where(sql`${jobs.id} = ${testJob.id}`);

      expect(result[0]!.status).toBe(status);
    }
  });

  it("can query jobs by api_key_id using index", async () => {
    // Insert multiple jobs for the test API key
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      await db.insert(jobs).values({
        id: `job-list-${i}`,
        status: "QUEUED",
        prompt: `Job ${i}`,
        timeoutSeconds: 60,
        callbackUrl: null,
        apiKeyId: testApiKeyId,
        createdAt: now + i,
        startedAt: null,
        completedAt: null,
        error: null,
        result: null,
      });
    }

    // Query jobs by api_key_id
    const result = await db
      .select()
      .from(jobs)
      .where(sql`${jobs.apiKeyId} = ${testApiKeyId}`);

    // Should include all jobs for this API key (including previous tests)
    expect(result.length).toBeGreaterThanOrEqual(3);
  });

  it("can query queued jobs ordered by created_at for FIFO queue", async () => {
    // This tests the composite index for queue polling
    const queuedJobs = await db
      .select()
      .from(jobs)
      .where(sql`${jobs.status} = 'QUEUED'`)
      .orderBy(sql`${jobs.createdAt} ASC`);

    expect(queuedJobs.length).toBeGreaterThan(0);

    // Verify jobs are in ascending order by created_at
    for (let i = 1; i < queuedJobs.length; i++) {
      expect(queuedJobs[i]!.createdAt).toBeGreaterThanOrEqual(queuedJobs[i - 1]!.createdAt);
    }
  });
});
