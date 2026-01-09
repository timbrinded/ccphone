import { describe, test, expect } from "bun:test";
import { Effect, Exit } from "effect";
import {
  JobSchema,
  JobIdSchema,
  JobStatusSchema,
  JobStatus,
  JobCreateSchema,
  decodeJob,
  decodeJobSync,
  decodeJobCreate,
  type Job,
  type JobId,
} from "../../src/schemas/job";
import { Schema } from "effect";

describe("JobIdSchema", () => {
  const decodeJobId = Schema.decodeUnknownSync(JobIdSchema);

  test("valid UUID v4 is accepted", () => {
    const validUuid = "550e8400-e29b-41d4-a716-446655440000";
    const result = decodeJobId(validUuid);
    expect(String(result)).toBe(validUuid);
  });

  test("lowercase UUID is accepted", () => {
    const uuid = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
    const result = decodeJobId(uuid);
    expect(String(result)).toBe(uuid);
  });

  test("uppercase UUID is accepted", () => {
    const uuid = "A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D";
    const result = decodeJobId(uuid);
    expect(uuid.toLowerCase()).toBe(String(result).toLowerCase());
  });

  test("invalid UUID format fails", () => {
    expect(() => decodeJobId("not-a-uuid")).toThrow();
  });

  test("UUID without hyphens fails", () => {
    expect(() => decodeJobId("550e8400e29b41d4a716446655440000")).toThrow();
  });

  test("UUID v1 format fails (wrong version digit)", () => {
    // v1 has "1" in position 14
    expect(() =>
      decodeJobId("550e8400-e29b-11d4-a716-446655440000")
    ).toThrow();
  });

  test("empty string fails", () => {
    expect(() => decodeJobId("")).toThrow();
  });

  test("non-string fails", () => {
    expect(() => decodeJobId(12345)).toThrow();
  });
});

describe("JobStatusSchema", () => {
  const decodeStatus = Schema.decodeUnknownSync(JobStatusSchema);

  test("QUEUED status is valid", () => {
    expect(decodeStatus("QUEUED")).toBe("QUEUED");
  });

  test("RUNNING status is valid", () => {
    expect(decodeStatus("RUNNING")).toBe("RUNNING");
  });

  test("COMPLETED status is valid", () => {
    expect(decodeStatus("COMPLETED")).toBe("COMPLETED");
  });

  test("FAILED status is valid", () => {
    expect(decodeStatus("FAILED")).toBe("FAILED");
  });

  test("CANCELLED status is valid", () => {
    expect(decodeStatus("CANCELLED")).toBe("CANCELLED");
  });

  test("TIMED_OUT status is valid", () => {
    expect(decodeStatus("TIMED_OUT")).toBe("TIMED_OUT");
  });

  test("lowercase status fails", () => {
    expect(() => decodeStatus("queued")).toThrow();
  });

  test("invalid status fails", () => {
    expect(() => decodeStatus("PENDING")).toThrow();
  });

  test("empty string fails", () => {
    expect(() => decodeStatus("")).toThrow();
  });
});

describe("JobStatus constants", () => {
  test("JobStatus object has all statuses", () => {
    expect(JobStatus.QUEUED).toBe("QUEUED");
    expect(JobStatus.RUNNING).toBe("RUNNING");
    expect(JobStatus.COMPLETED).toBe("COMPLETED");
    expect(JobStatus.FAILED).toBe("FAILED");
    expect(JobStatus.CANCELLED).toBe("CANCELLED");
    expect(JobStatus.TIMED_OUT).toBe("TIMED_OUT");
  });
});

describe("JobSchema", () => {
  // Helper to create valid job data for testing
  // Using a function so timestamps are fresh for each test
  const createValidJob = () => ({
    id: "550e8400-e29b-41d4-a716-446655440000",
    status: "QUEUED" as const,
    prompt: "Write a hello world program",
    timeout_seconds: 300,
    callback_url: null,
    api_key_id: "key-123",
    created_at: Date.now(),
    started_at: null,
    completed_at: null,
    error: null,
    result: null,
  });

  test("valid job object is decoded successfully", () => {
    const validJob = createValidJob();
    const result = decodeJobSync(validJob as unknown);
    expect(String(result.id)).toBe(validJob.id);
    expect(result.status).toBe(validJob.status);
    expect(result.prompt).toBe(validJob.prompt);
  });

  test("job with all fields populated is valid", () => {
    const completedJob = {
      ...createValidJob(),
      status: "COMPLETED" as const,
      callback_url: "https://example.com/webhook",
      started_at: Date.now(),
      completed_at: Date.now() + 5000,
      result: '{"output": "Hello, World!"}',
    };
    const result = decodeJobSync(completedJob as unknown);
    expect(result.status).toBe("COMPLETED");
    expect(result.result).toBe(completedJob.result);
  });

  test("job with error field is valid", () => {
    const failedJob = {
      ...createValidJob(),
      status: "FAILED" as const,
      started_at: Date.now(),
      completed_at: Date.now() + 1000,
      error: "Container OOM killed",
    };
    const result = decodeJobSync(failedJob as unknown);
    expect(result.status).toBe("FAILED");
    expect(result.error).toBe(failedJob.error);
  });

  test("invalid status fails", () => {
    const invalidJob = { ...createValidJob(), status: "INVALID" };
    expect(() => decodeJobSync(invalidJob as unknown)).toThrow();
  });

  test("invalid job id fails", () => {
    const invalidJob = { ...createValidJob(), id: "not-a-uuid" };
    expect(() => decodeJobSync(invalidJob as unknown)).toThrow();
  });

  test("missing required field fails", () => {
    const { prompt: _, ...jobWithoutPrompt } = createValidJob();
    expect(() => decodeJobSync(jobWithoutPrompt as unknown)).toThrow();
  });

  test("invalid callback_url (http) fails", () => {
    const jobWithHttpUrl = {
      ...createValidJob(),
      callback_url: "http://example.com/webhook",
    };
    expect(() => decodeJobSync(jobWithHttpUrl as unknown)).toThrow();
  });

  test("valid https callback_url is accepted", () => {
    const jobWithHttpsUrl = {
      ...createValidJob(),
      callback_url: "https://example.com/webhook?job=123",
    };
    const result = decodeJobSync(jobWithHttpsUrl as unknown);
    expect(String(result.callback_url)).toBe(jobWithHttpsUrl.callback_url);
  });

  test("non-integer timeout_seconds fails", () => {
    const jobWithFloatTimeout = { ...createValidJob(), timeout_seconds: 300.5 };
    expect(() => decodeJobSync(jobWithFloatTimeout as unknown)).toThrow();
  });

  test("non-integer created_at fails", () => {
    const jobWithFloatTimestamp = { ...createValidJob(), created_at: 123.456 };
    expect(() => decodeJobSync(jobWithFloatTimestamp as unknown)).toThrow();
  });
});

describe("JobCreateSchema", () => {
  const createValidInput = () => ({
    prompt: "Generate a fibonacci function",
    timeout_seconds: 120,
    callback_url: null,
    api_key_id: "key-456",
  });

  const decodeCreate = Schema.decodeUnknownSync(JobCreateSchema);

  test("valid create input is accepted", () => {
    const validCreate = createValidInput();
    const result = decodeCreate(validCreate as unknown);
    expect(result.prompt).toBe(validCreate.prompt);
    expect(result.timeout_seconds).toBe(validCreate.timeout_seconds);
  });

  test("create with callback_url is valid", () => {
    const createWithCallback = {
      ...createValidInput(),
      callback_url: "https://hooks.example.com/notify",
    };
    const result = decodeCreate(createWithCallback as unknown);
    expect(String(result.callback_url)).toBe(createWithCallback.callback_url);
  });

  test("empty prompt fails", () => {
    const createWithEmptyPrompt = { ...createValidInput(), prompt: "" };
    expect(() => decodeCreate(createWithEmptyPrompt as unknown)).toThrow();
  });

  test("missing prompt fails", () => {
    const { prompt: _, ...createWithoutPrompt } = createValidInput();
    expect(() => decodeCreate(createWithoutPrompt as unknown)).toThrow();
  });

  test("missing api_key_id fails", () => {
    const { api_key_id: _, ...createWithoutApiKey } = createValidInput();
    expect(() => decodeCreate(createWithoutApiKey as unknown)).toThrow();
  });
});

describe("decodeJob (Effect-based)", () => {
  test("returns Effect success for valid job", async () => {
    const validJob = {
      id: "550e8400-e29b-41d4-a716-446655440000",
      status: "QUEUED" as const,
      prompt: "Test prompt",
      timeout_seconds: 60,
      callback_url: null,
      api_key_id: "key-789",
      created_at: Date.now(),
      started_at: null,
      completed_at: null,
      error: null,
      result: null,
    };

    const result = await Effect.runPromise(decodeJob(validJob as unknown));
    expect(String(result.id)).toBe(validJob.id);
  });

  test("returns Effect failure for invalid job", async () => {
    const invalidJob = { status: "INVALID" };
    const exit = await Effect.runPromiseExit(decodeJob(invalidJob as unknown));
    expect(Exit.isFailure(exit)).toBe(true);
  });
});
