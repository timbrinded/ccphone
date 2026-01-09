import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { Effect, Layer } from "effect";
import {
  JsonLogger,
  JsonLoggerLive,
  LoggerService,
  LoggerServiceLive,
  CorrelationId,
  generateCorrelationId,
  withCorrelationId,
  getCorrelationId,
  LOGGER_DEFAULTS,
  type JsonLogEntry,
} from "../../src/services/logger";

describe("Logger Service", () => {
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

  const parseLogEntry = (logStr: string): JsonLogEntry => {
    return JSON.parse(logStr) as JsonLogEntry;
  };

  describe("JsonLogger", () => {
    test("outputs logs in JSON format", async () => {
      const program = Effect.log("Test message").pipe(
        Effect.provide(JsonLoggerLive)
      );

      await Effect.runPromise(program);

      expect(capturedLogs.length).toBe(1);

      // Verify it's valid JSON
      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry).toBeDefined();
      expect(entry.message).toBe("Test message");
    });

    test("includes timestamp in ISO8601 format", async () => {
      const program = Effect.log("Timestamp test").pipe(
        Effect.provide(JsonLoggerLive)
      );

      await Effect.runPromise(program);

      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.timestamp).toBeDefined();

      // Verify ISO8601 format (e.g., "2024-01-15T10:30:00.000Z")
      const timestampRegex = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z$/;
      expect(entry.timestamp).toMatch(timestampRegex);

      // Verify it's a valid date
      const parsed = new Date(entry.timestamp);
      expect(parsed.getTime()).not.toBeNaN();
    });

    test("includes log level", async () => {
      const program = Effect.gen(function* () {
        yield* Effect.log("Info level");
        yield* Effect.logWarning("Warning level");
        yield* Effect.logError("Error level");
      }).pipe(Effect.provide(JsonLoggerLive));

      await Effect.runPromise(program);

      expect(capturedLogs.length).toBe(3);

      const infoEntry = parseLogEntry(capturedLogs[0]!);
      const warnEntry = parseLogEntry(capturedLogs[1]!);
      const errorEntry = parseLogEntry(capturedLogs[2]!);

      expect(infoEntry.level).toBe("INFO");
      expect(warnEntry.level).toBe("WARN");
      expect(errorEntry.level).toBe("ERROR");
    });

    test("includes correlation_id from annotations", async () => {
      const correlationId = "test-correlation-123";

      const program = Effect.annotateLogs(
        Effect.log("Correlated message"),
        { correlation_id: correlationId }
      ).pipe(Effect.provide(JsonLoggerLive));

      await Effect.runPromise(program);

      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.correlation_id).toBe(correlationId);
    });

    test("includes additional annotations", async () => {
      const program = Effect.annotateLogs(
        Effect.log("Annotated message"),
        {
          correlation_id: "abc-123",
          user_id: "user-456",
          request_path: "/api/v1/jobs",
        }
      ).pipe(Effect.provide(JsonLoggerLive));

      await Effect.runPromise(program);

      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.correlation_id).toBe("abc-123");
      expect(entry.annotations).toBeDefined();
      expect(entry.annotations?.user_id).toBe("user-456");
      expect(entry.annotations?.request_path).toBe("/api/v1/jobs");
    });

    test("includes fiber_id", async () => {
      const program = Effect.log("Fiber test").pipe(
        Effect.provide(JsonLoggerLive)
      );

      await Effect.runPromise(program);

      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.fiber_id).toBeDefined();
      expect(typeof entry.fiber_id).toBe("string");
    });
  });

  describe("Correlation ID Functions", () => {
    test("generateCorrelationId returns UUID format", () => {
      const id = generateCorrelationId();

      // UUID v4 format: xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx
      const uuidRegex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      expect(id).toMatch(uuidRegex);
    });

    test("generateCorrelationId returns unique values", () => {
      const ids = new Set<string>();
      for (let i = 0; i < 100; i++) {
        ids.add(generateCorrelationId());
      }
      expect(ids.size).toBe(100);
    });

    test("withCorrelationId sets correlation ID in fiber context", async () => {
      const testId = "my-test-correlation-id";

      const program = withCorrelationId(
        testId,
        Effect.gen(function* () {
          const retrievedId = yield* getCorrelationId;
          return retrievedId;
        })
      );

      const result = await Effect.runPromise(program);
      expect(result).toBe(testId);
    });

    test("correlation ID propagates to nested effects", async () => {
      const testId = "nested-correlation-id";
      const nestedIds: (string | undefined)[] = [];

      const innerEffect = Effect.gen(function* () {
        const id = yield* getCorrelationId;
        nestedIds.push(id);
        return id;
      });

      const program = withCorrelationId(
        testId,
        Effect.gen(function* () {
          const id1 = yield* getCorrelationId;
          nestedIds.push(id1);
          yield* innerEffect;
          const id2 = yield* getCorrelationId;
          nestedIds.push(id2);
        })
      );

      await Effect.runPromise(program);

      expect(nestedIds).toEqual([testId, testId, testId]);
    });

    test("getCorrelationId returns undefined when not set", async () => {
      const result = await Effect.runPromise(getCorrelationId);
      expect(result).toBeUndefined();
    });
  });

  describe("LoggerService", () => {
    const loggerLayer = LoggerServiceLive.pipe(
      Layer.provide(JsonLoggerLive)
    );

    test("info logs with correlation_id", async () => {
      const program = Effect.gen(function* () {
        const logger = yield* LoggerService;
        yield* logger.info("Info message");
      }).pipe(
        (eff) => withCorrelationId("info-test-id", eff),
        Effect.provide(loggerLayer)
      );

      await Effect.runPromise(program);

      expect(capturedLogs.length).toBe(1);
      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.level).toBe("INFO");
      expect(entry.message).toBe("Info message");
      expect(entry.correlation_id).toBe("info-test-id");
    });

    test("warn logs with correlation_id", async () => {
      const program = Effect.gen(function* () {
        const logger = yield* LoggerService;
        yield* logger.warn("Warning message");
      }).pipe(
        (eff) => withCorrelationId("warn-test-id", eff),
        Effect.provide(loggerLayer)
      );

      await Effect.runPromise(program);

      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.level).toBe("WARN");
      expect(entry.correlation_id).toBe("warn-test-id");
    });

    test("error logs with correlation_id", async () => {
      const program = Effect.gen(function* () {
        const logger = yield* LoggerService;
        yield* logger.error("Error message");
      }).pipe(
        (eff) => withCorrelationId("error-test-id", eff),
        Effect.provide(loggerLayer)
      );

      await Effect.runPromise(program);

      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.level).toBe("ERROR");
      expect(entry.correlation_id).toBe("error-test-id");
    });

    test("supports extra annotations", async () => {
      const program = Effect.gen(function* () {
        const logger = yield* LoggerService;
        yield* logger.info("Extra info", { job_id: "job-123", duration_ms: 500 });
      }).pipe(
        (eff) => withCorrelationId("extra-test-id", eff),
        Effect.provide(loggerLayer)
      );

      await Effect.runPromise(program);

      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.correlation_id).toBe("extra-test-id");
      expect(entry.annotations?.job_id).toBe("job-123");
      expect(entry.annotations?.duration_ms).toBe(500);
    });

    test("uses 'none' when correlation_id not set", async () => {
      const program = Effect.gen(function* () {
        const logger = yield* LoggerService;
        yield* logger.info("No correlation");
      }).pipe(Effect.provide(loggerLayer));

      await Effect.runPromise(program);

      const entry = parseLogEntry(capturedLogs[0]!);
      expect(entry.correlation_id).toBe("none");
    });
  });

  describe("Configuration", () => {
    test("LOGGER_DEFAULTS exports correct values", () => {
      expect(LOGGER_DEFAULTS.defaultLevel).toBe("INFO");
      expect(LOGGER_DEFAULTS.includeFiberId).toBe(true);
    });
  });
});
