import { describe, expect, it, mock, beforeEach, afterEach } from "bun:test";
import { Effect, Layer } from "effect";
import {
  WebhookService,
  WebhookServiceLive,
  WEBHOOK_MAX_RETRIES,
  type WebhookPayload,
} from "../../src/services/webhook";
import type { JobRecord } from "../../src/db/schema";
import { JobStatus } from "../../src/schemas/job";

/**
 * Create a mock job record for testing
 */
const createMockJob = (
  overrides: Partial<JobRecord> = {}
): JobRecord => ({
  id: "test-job-id",
  status: JobStatus.COMPLETED,
  prompt: "Test prompt",
  timeoutSeconds: 300,
  callbackUrl: "https://example.com/webhook",
  apiKeyId: "test-api-key-id",
  createdAt: 1700000000000,
  startedAt: 1700000001000,
  completedAt: 1700000002000,
  error: null,
  result: "Job completed successfully",
  ...overrides,
});

describe("WebhookService", () => {
  const originalFetch = globalThis.fetch;
  let fetchMock: ReturnType<typeof mock>;
  let fetchCalls: Array<{ url: string; options: RequestInit }>;

  beforeEach(() => {
    fetchCalls = [];
    fetchMock = mock((url: string, options: RequestInit) => {
      fetchCalls.push({ url, options });
      return Promise.resolve(new Response("OK", { status: 200 }));
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe("notifyJobCompletion", () => {
    it("sends POST request to callback URL for completed job", async () => {
      const job = createMockJob();

      const program = Effect.gen(function* () {
        const webhook = yield* WebhookService;
        return yield* webhook.notifyJobCompletion(job);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(WebhookServiceLive))
      );

      expect(result.delivered).toBe(true);
      expect(result.attempts).toBe(1);
      expect(fetchCalls.length).toBe(1);
      expect(fetchCalls[0]!.url).toBe("https://example.com/webhook");
      expect(fetchCalls[0]!.options.method).toBe("POST");
      expect(fetchCalls[0]!.options.headers).toEqual({
        "Content-Type": "application/json",
        "User-Agent": "CCPhone-Webhook/1.0",
      });

      const payload = JSON.parse(fetchCalls[0]!.options.body as string) as WebhookPayload;
      expect(payload.job_id).toBe("test-job-id");
      expect(payload.status).toBe(JobStatus.COMPLETED);
      expect(payload.result).toBe("Job completed successfully");
      expect(payload.completed_at).toBe(1700000002000);
    });

    it("includes error in payload for failed job", async () => {
      const job = createMockJob({
        status: JobStatus.FAILED,
        result: null,
        error: "Execution failed: memory limit exceeded",
      });

      const program = Effect.gen(function* () {
        const webhook = yield* WebhookService;
        return yield* webhook.notifyJobCompletion(job);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(WebhookServiceLive))
      );

      expect(result.delivered).toBe(true);
      expect(fetchCalls.length).toBe(1);

      const payload = JSON.parse(fetchCalls[0]!.options.body as string) as WebhookPayload;
      expect(payload.job_id).toBe("test-job-id");
      expect(payload.status).toBe(JobStatus.FAILED);
      expect(payload.error).toBe("Execution failed: memory limit exceeded");
      expect(payload.result).toBeUndefined();
    });

    it("includes error in payload for timed out job", async () => {
      const job = createMockJob({
        status: JobStatus.TIMED_OUT,
        result: null,
        error: "Job exceeded timeout of 300 seconds",
      });

      const program = Effect.gen(function* () {
        const webhook = yield* WebhookService;
        return yield* webhook.notifyJobCompletion(job);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(WebhookServiceLive))
      );

      expect(result.delivered).toBe(true);

      const payload = JSON.parse(fetchCalls[0]!.options.body as string) as WebhookPayload;
      expect(payload.status).toBe(JobStatus.TIMED_OUT);
      expect(payload.error).toBe("Job exceeded timeout of 300 seconds");
    });

    it("does not send webhook when job has no callback_url", async () => {
      const job = createMockJob({
        callbackUrl: null,
      });

      const program = Effect.gen(function* () {
        const webhook = yield* WebhookService;
        return yield* webhook.notifyJobCompletion(job);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(WebhookServiceLive))
      );

      expect(result.delivered).toBe(false);
      expect(result.attempts).toBe(0);
      expect(fetchCalls.length).toBe(0);
    });

    it("retries on failure and returns success if eventually succeeds", async () => {
      let callCount = 0;
      globalThis.fetch = mock((url: string, options: RequestInit) => {
        fetchCalls.push({ url, options });
        callCount++;
        // Fail first 2 times, succeed on 3rd
        if (callCount < 3) {
          return Promise.resolve(
            new Response("Service Unavailable", { status: 503 })
          );
        }
        return Promise.resolve(new Response("OK", { status: 200 }));
      }) as unknown as typeof fetch;

      const job = createMockJob();

      const program = Effect.gen(function* () {
        const webhook = yield* WebhookService;
        return yield* webhook.notifyJobCompletion(job);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(WebhookServiceLive))
      );

      expect(result.delivered).toBe(true);
      expect(result.attempts).toBe(3);
      expect(fetchCalls.length).toBe(3);
    });

    it("returns failure after max retries exhausted", async () => {
      // Always fail
      globalThis.fetch = mock((url: string, options: RequestInit) => {
        fetchCalls.push({ url, options });
        return Promise.resolve(
          new Response("Internal Server Error", { status: 500 })
        );
      }) as unknown as typeof fetch;

      const job = createMockJob();

      const program = Effect.gen(function* () {
        const webhook = yield* WebhookService;
        return yield* webhook.notifyJobCompletion(job);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(WebhookServiceLive))
      );

      expect(result.delivered).toBe(false);
      expect(result.attempts).toBe(WEBHOOK_MAX_RETRIES);
      expect(result.lastError).toContain("500");
      expect(fetchCalls.length).toBe(WEBHOOK_MAX_RETRIES);
    });

    it("retries on network errors", async () => {
      let callCount = 0;
      globalThis.fetch = mock((url: string, options: RequestInit) => {
        fetchCalls.push({ url, options });
        callCount++;
        // Fail first 2 times with network error, succeed on 3rd
        if (callCount < 3) {
          return Promise.reject(new Error("Network error"));
        }
        return Promise.resolve(new Response("OK", { status: 200 }));
      }) as unknown as typeof fetch;

      const job = createMockJob();

      const program = Effect.gen(function* () {
        const webhook = yield* WebhookService;
        return yield* webhook.notifyJobCompletion(job);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(WebhookServiceLive))
      );

      expect(result.delivered).toBe(true);
      expect(result.attempts).toBe(3);
    });

    it("payload for cancelled job does not include result or error", async () => {
      const job = createMockJob({
        status: JobStatus.CANCELLED,
        result: null,
        error: null,
      });

      const program = Effect.gen(function* () {
        const webhook = yield* WebhookService;
        return yield* webhook.notifyJobCompletion(job);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(WebhookServiceLive))
      );

      expect(result.delivered).toBe(true);

      const payload = JSON.parse(fetchCalls[0]!.options.body as string) as WebhookPayload;
      expect(payload.status).toBe(JobStatus.CANCELLED);
      expect(payload.result).toBeUndefined();
      expect(payload.error).toBeUndefined();
    });

    it("uses completed_at from job record in payload", async () => {
      const job = createMockJob({
        completedAt: 1699999999999,
      });

      const program = Effect.gen(function* () {
        const webhook = yield* WebhookService;
        return yield* webhook.notifyJobCompletion(job);
      });

      await Effect.runPromise(
        program.pipe(Effect.provide(WebhookServiceLive))
      );

      const payload = JSON.parse(fetchCalls[0]!.options.body as string) as WebhookPayload;
      expect(payload.completed_at).toBe(1699999999999);
    });

    it("uses current time if completed_at is null", async () => {
      const beforeTime = Date.now();

      const job = createMockJob({
        completedAt: null,
      });

      const program = Effect.gen(function* () {
        const webhook = yield* WebhookService;
        return yield* webhook.notifyJobCompletion(job);
      });

      await Effect.runPromise(
        program.pipe(Effect.provide(WebhookServiceLive))
      );

      const afterTime = Date.now();

      const payload = JSON.parse(fetchCalls[0]!.options.body as string) as WebhookPayload;
      expect(payload.completed_at).toBeGreaterThanOrEqual(beforeTime);
      expect(payload.completed_at).toBeLessThanOrEqual(afterTime);
    });
  });
});
