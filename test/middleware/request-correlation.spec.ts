import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { Effect } from "effect";
import {
  extractOrGenerateCorrelationId,
  withRequestCorrelation,
  correlatedRequest,
  CORRELATION_ID_HEADER,
} from "../../src/middleware/request-correlation";
import {
  getCorrelationId,
  JsonLoggerLive,
  type JsonLogEntry,
} from "../../src/services/logger";

describe("Request Correlation Middleware", () => {
  describe("CORRELATION_ID_HEADER", () => {
    test("exports correct header name", () => {
      expect(CORRELATION_ID_HEADER).toBe("X-Correlation-ID");
    });
  });

  describe("extractOrGenerateCorrelationId", () => {
    test("returns existing correlation ID from headers", () => {
      const headers = new Headers();
      headers.set(CORRELATION_ID_HEADER, "existing-id-123");

      const result = extractOrGenerateCorrelationId(headers);
      expect(result).toBe("existing-id-123");
    });

    test("generates new UUID when header is missing", () => {
      const headers = new Headers();

      const result = extractOrGenerateCorrelationId(headers);

      // Should be a valid UUID v4
      const uuidRegex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      expect(result).toMatch(uuidRegex);
    });

    test("generates new UUID when header is empty string", () => {
      const headers = new Headers();
      headers.set(CORRELATION_ID_HEADER, "");

      const result = extractOrGenerateCorrelationId(headers);

      const uuidRegex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      expect(result).toMatch(uuidRegex);
    });

    test("returns different UUIDs on multiple calls without header", () => {
      const ids = new Set<string>();
      for (let i = 0; i < 10; i++) {
        const headers = new Headers();
        ids.add(extractOrGenerateCorrelationId(headers));
      }
      expect(ids.size).toBe(10);
    });
  });

  describe("withRequestCorrelation", () => {
    test("sets correlation ID in effect context from header", async () => {
      const headers = new Headers();
      headers.set(CORRELATION_ID_HEADER, "header-correlation-id");

      const program = withRequestCorrelation(
        headers,
        Effect.gen(function* () {
          return yield* getCorrelationId;
        })
      );

      const result = await Effect.runPromise(program);
      expect(result).toBe("header-correlation-id");
    });

    test("generates correlation ID when header missing", async () => {
      const headers = new Headers();

      const program = withRequestCorrelation(
        headers,
        Effect.gen(function* () {
          return yield* getCorrelationId;
        })
      );

      const result = await Effect.runPromise(program);

      const uuidRegex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      expect(result).toMatch(uuidRegex);
    });

    test("propagates correlation ID through nested effects", async () => {
      const headers = new Headers();
      headers.set(CORRELATION_ID_HEADER, "nested-id");

      const innerEffect = Effect.gen(function* () {
        return yield* getCorrelationId;
      });

      const program = withRequestCorrelation(
        headers,
        Effect.gen(function* () {
          const outer = yield* getCorrelationId;
          const inner = yield* innerEffect;
          return { outer, inner };
        })
      );

      const result = await Effect.runPromise(program);
      expect(result.outer).toBe("nested-id");
      expect(result.inner).toBe("nested-id");
    });
  });

  describe("correlatedRequest", () => {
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

    test("annotates logs with correlation_id from header", async () => {
      const headers = new Headers();
      headers.set(CORRELATION_ID_HEADER, "log-annotation-id");

      const program = correlatedRequest(
        headers,
        Effect.log("Test log message")
      ).pipe(Effect.provide(JsonLoggerLive));

      await Effect.runPromise(program);

      expect(capturedLogs.length).toBe(1);
      const entry = JSON.parse(capturedLogs[0]!) as JsonLogEntry;
      expect(entry.correlation_id).toBe("log-annotation-id");
    });

    test("annotates logs with generated correlation_id when header missing", async () => {
      const headers = new Headers();

      const program = correlatedRequest(
        headers,
        Effect.log("Generated ID log")
      ).pipe(Effect.provide(JsonLoggerLive));

      await Effect.runPromise(program);

      const entry = JSON.parse(capturedLogs[0]!) as JsonLogEntry;

      const uuidRegex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      expect(entry.correlation_id).toMatch(uuidRegex);
    });

    test("uses same correlation_id for all logs in request", async () => {
      const headers = new Headers();
      headers.set(CORRELATION_ID_HEADER, "multi-log-id");

      const program = correlatedRequest(
        headers,
        Effect.gen(function* () {
          yield* Effect.log("First log");
          yield* Effect.log("Second log");
          yield* Effect.log("Third log");
        })
      ).pipe(Effect.provide(JsonLoggerLive));

      await Effect.runPromise(program);

      expect(capturedLogs.length).toBe(3);

      const entries = capturedLogs.map(
        (log) => JSON.parse(log) as JsonLogEntry
      );
      expect(entries[0]!.correlation_id).toBe("multi-log-id");
      expect(entries[1]!.correlation_id).toBe("multi-log-id");
      expect(entries[2]!.correlation_id).toBe("multi-log-id");
    });

    test("sets correlation ID accessible via getCorrelationId", async () => {
      const headers = new Headers();
      headers.set(CORRELATION_ID_HEADER, "accessible-id");

      const program = correlatedRequest(
        headers,
        Effect.gen(function* () {
          return yield* getCorrelationId;
        })
      );

      const result = await Effect.runPromise(program);
      expect(result).toBe("accessible-id");
    });
  });
});
