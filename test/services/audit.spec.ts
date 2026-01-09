import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { Effect, Layer } from "effect";
import {
  AuditService,
  AuditServiceLive,
  AuditAction,
  AUDIT_DEFAULTS,
} from "../../src/services/audit";
import { JsonLoggerLive } from "../../src/services/logger";

describe("AuditService", () => {
  let consoleSpy: ReturnType<typeof spyOn>;
  let capturedLogs: string[] = [];

  beforeEach(() => {
    capturedLogs = [];
    consoleSpy = spyOn(console, "log").mockImplementation((msg: string) => {
      capturedLogs.push(msg);
    });
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  interface AuditLogEntry {
    timestamp: string;
    level: string;
    message: string;
    annotations?: {
      type?: string;
      action?: string;
      actor?: string;
      resource_id?: string;
      ip_address?: string;
      user_id?: string;
      prompt_preview?: string;
      previous_status?: string;
    };
  }

  const parseLogEntry = (logStr: string): AuditLogEntry => {
    return JSON.parse(logStr) as AuditLogEntry;
  };

  const auditLayer = AuditServiceLive.pipe(Layer.provide(JsonLoggerLive));

  describe("AuditAction constants", () => {
    test("exports correct action types", () => {
      expect(AuditAction.API_KEY_CREATED).toBe("API_KEY_CREATED");
      expect(AuditAction.JOB_SUBMITTED).toBe("JOB_SUBMITTED");
      expect(AuditAction.JOB_CANCELLED).toBe("JOB_CANCELLED");
    });
  });

  describe("AUDIT_DEFAULTS", () => {
    test("exports correct default values", () => {
      expect(AUDIT_DEFAULTS.maxPromptPreviewLength).toBe(100);
    });
  });

  describe("logApiKeyCreation", () => {
    test("logs API key creation with correct fields", async () => {
      const program = Effect.gen(function* () {
        const audit = yield* AuditService;
        yield* audit.logApiKeyCreation({
          apiKeyId: "key-123",
          actor: "system",
          userId: "user-456",
          ipAddress: "192.168.1.1",
        });
      }).pipe(Effect.provide(auditLayer));

      await Effect.runPromise(program);

      expect(capturedLogs.length).toBe(1);
      const entry = parseLogEntry(capturedLogs[0]!);

      expect(entry.message).toBe("[Audit] API_KEY_CREATED: key-123");
      expect(entry.annotations?.type).toBe("audit");
      expect(entry.annotations?.action).toBe(AuditAction.API_KEY_CREATED);
      expect(entry.annotations?.actor).toBe("system");
      expect(entry.annotations?.resource_id).toBe("key-123");
      expect(entry.annotations?.ip_address).toBe("192.168.1.1");
      expect(entry.annotations?.user_id).toBe("user-456");
    });

    test("handles null IP address", async () => {
      const program = Effect.gen(function* () {
        const audit = yield* AuditService;
        yield* audit.logApiKeyCreation({
          apiKeyId: "key-123",
          actor: "system",
          userId: "user-456",
          ipAddress: null,
        });
      }).pipe(Effect.provide(auditLayer));

      await Effect.runPromise(program);

      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.annotations?.ip_address).toBe("unknown");
    });

    test("handles missing IP address", async () => {
      const program = Effect.gen(function* () {
        const audit = yield* AuditService;
        yield* audit.logApiKeyCreation({
          apiKeyId: "key-123",
          actor: "system",
          userId: "user-456",
        });
      }).pipe(Effect.provide(auditLayer));

      await Effect.runPromise(program);

      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.annotations?.ip_address).toBe("unknown");
    });
  });

  describe("logJobSubmission", () => {
    test("logs job submission with correct fields", async () => {
      const program = Effect.gen(function* () {
        const audit = yield* AuditService;
        yield* audit.logJobSubmission({
          jobId: "job-789",
          actor: "apikey-123",
          ipAddress: "10.0.0.1",
          prompt: "Write a hello world program",
        });
      }).pipe(Effect.provide(auditLayer));

      await Effect.runPromise(program);

      expect(capturedLogs.length).toBe(1);
      const entry = parseLogEntry(capturedLogs[0]!);

      expect(entry.message).toBe("[Audit] JOB_SUBMITTED: job-789");
      expect(entry.annotations?.type).toBe("audit");
      expect(entry.annotations?.action).toBe(AuditAction.JOB_SUBMITTED);
      expect(entry.annotations?.actor).toBe("apikey-123");
      expect(entry.annotations?.resource_id).toBe("job-789");
      expect(entry.annotations?.ip_address).toBe("10.0.0.1");
      expect(entry.annotations?.prompt_preview).toBe("Write a hello world program");
    });

    test("truncates long prompts", async () => {
      const longPrompt = "x".repeat(200);

      const program = Effect.gen(function* () {
        const audit = yield* AuditService;
        yield* audit.logJobSubmission({
          jobId: "job-789",
          actor: "apikey-123",
          prompt: longPrompt,
        });
      }).pipe(Effect.provide(auditLayer));

      await Effect.runPromise(program);

      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.annotations?.prompt_preview).toBe("x".repeat(100) + "...");
    });

    test("omits prompt_preview when prompt not provided", async () => {
      const program = Effect.gen(function* () {
        const audit = yield* AuditService;
        yield* audit.logJobSubmission({
          jobId: "job-789",
          actor: "apikey-123",
        });
      }).pipe(Effect.provide(auditLayer));

      await Effect.runPromise(program);

      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.annotations?.prompt_preview).toBeUndefined();
    });

    test("handles null IP address", async () => {
      const program = Effect.gen(function* () {
        const audit = yield* AuditService;
        yield* audit.logJobSubmission({
          jobId: "job-789",
          actor: "apikey-123",
          ipAddress: null,
        });
      }).pipe(Effect.provide(auditLayer));

      await Effect.runPromise(program);

      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.annotations?.ip_address).toBe("unknown");
    });
  });

  describe("logJobCancellation", () => {
    test("logs job cancellation with correct fields", async () => {
      const program = Effect.gen(function* () {
        const audit = yield* AuditService;
        yield* audit.logJobCancellation({
          jobId: "job-999",
          actor: "apikey-456",
          ipAddress: "172.16.0.1",
          previousStatus: "RUNNING",
        });
      }).pipe(Effect.provide(auditLayer));

      await Effect.runPromise(program);

      expect(capturedLogs.length).toBe(1);
      const entry = parseLogEntry(capturedLogs[0]!);

      expect(entry.message).toBe("[Audit] JOB_CANCELLED: job-999");
      expect(entry.annotations?.type).toBe("audit");
      expect(entry.annotations?.action).toBe(AuditAction.JOB_CANCELLED);
      expect(entry.annotations?.actor).toBe("apikey-456");
      expect(entry.annotations?.resource_id).toBe("job-999");
      expect(entry.annotations?.ip_address).toBe("172.16.0.1");
      expect(entry.annotations?.previous_status).toBe("RUNNING");
    });

    test("logs QUEUED job cancellation", async () => {
      const program = Effect.gen(function* () {
        const audit = yield* AuditService;
        yield* audit.logJobCancellation({
          jobId: "job-888",
          actor: "apikey-456",
          previousStatus: "QUEUED",
        });
      }).pipe(Effect.provide(auditLayer));

      await Effect.runPromise(program);

      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.annotations?.previous_status).toBe("QUEUED");
    });

    test("handles null IP address", async () => {
      const program = Effect.gen(function* () {
        const audit = yield* AuditService;
        yield* audit.logJobCancellation({
          jobId: "job-999",
          actor: "apikey-456",
          ipAddress: null,
          previousStatus: "RUNNING",
        });
      }).pipe(Effect.provide(auditLayer));

      await Effect.runPromise(program);

      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.annotations?.ip_address).toBe("unknown");
    });
  });

  describe("timestamp format", () => {
    test("includes ISO8601 timestamp", async () => {
      const beforeTime = new Date();

      const program = Effect.gen(function* () {
        const audit = yield* AuditService;
        yield* audit.logJobSubmission({
          jobId: "job-123",
          actor: "apikey-123",
        });
      }).pipe(Effect.provide(auditLayer));

      await Effect.runPromise(program);

      const afterTime = new Date();
      const entry = parseLogEntry(capturedLogs[0]!);

      // Verify ISO8601 format
      const timestampRegex = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z$/;
      expect(entry.timestamp).toMatch(timestampRegex);

      // Verify timestamp is within the test window
      const logTime = new Date(entry.timestamp);
      expect(logTime.getTime()).toBeGreaterThanOrEqual(beforeTime.getTime());
      expect(logTime.getTime()).toBeLessThanOrEqual(afterTime.getTime());
    });
  });

  describe("service integration", () => {
    test("multiple audit events can be logged sequentially", async () => {
      const program = Effect.gen(function* () {
        const audit = yield* AuditService;
        yield* audit.logApiKeyCreation({
          apiKeyId: "key-1",
          actor: "system",
          userId: "user-1",
        });
        yield* audit.logJobSubmission({
          jobId: "job-1",
          actor: "key-1",
        });
        yield* audit.logJobCancellation({
          jobId: "job-1",
          actor: "key-1",
          previousStatus: "QUEUED",
        });
      }).pipe(Effect.provide(auditLayer));

      await Effect.runPromise(program);

      expect(capturedLogs.length).toBe(3);

      const entry1 = parseLogEntry(capturedLogs[0]!);
      const entry2 = parseLogEntry(capturedLogs[1]!);
      const entry3 = parseLogEntry(capturedLogs[2]!);

      expect(entry1.annotations?.action).toBe(AuditAction.API_KEY_CREATED);
      expect(entry2.annotations?.action).toBe(AuditAction.JOB_SUBMITTED);
      expect(entry3.annotations?.action).toBe(AuditAction.JOB_CANCELLED);
    });
  });
});
