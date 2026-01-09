import { describe, test, expect } from "bun:test";
import { Effect, Either } from "effect";
import {
  decodeJobInput,
  decodeJobInputSync,
  JOB_INPUT_LIMITS,
} from "../../src/schemas/job-input";

describe("JobInput Schema", () => {
  describe("prompt validation", () => {
    test("accepts valid prompt", async () => {
      const result = await Effect.runPromise(
        Effect.either(decodeJobInput({ prompt: "Hello, world!" }))
      );

      expect(Either.isRight(result)).toBe(true);
      if (Either.isRight(result)) {
        expect(result.right.prompt).toBe("Hello, world!");
      }
    });

    test("accepts prompt at max length", async () => {
      const maxLengthPrompt = "a".repeat(JOB_INPUT_LIMITS.MAX_PROMPT_LENGTH);
      const result = await Effect.runPromise(
        Effect.either(decodeJobInput({ prompt: maxLengthPrompt }))
      );

      expect(Either.isRight(result)).toBe(true);
      if (Either.isRight(result)) {
        expect(result.right.prompt.length).toBe(
          JOB_INPUT_LIMITS.MAX_PROMPT_LENGTH
        );
      }
    });

    test("fails for prompt exceeding max length", async () => {
      const tooLongPrompt = "a".repeat(
        JOB_INPUT_LIMITS.MAX_PROMPT_LENGTH + 1
      );
      const result = await Effect.runPromise(
        Effect.either(decodeJobInput({ prompt: tooLongPrompt }))
      );

      expect(Either.isLeft(result)).toBe(true);
      if (Either.isLeft(result)) {
        expect(result.left._tag).toBe("ParseError");
      }
    });

    test("fails for empty prompt", async () => {
      const result = await Effect.runPromise(
        Effect.either(decodeJobInput({ prompt: "" }))
      );

      expect(Either.isLeft(result)).toBe(true);
      if (Either.isLeft(result)) {
        expect(result.left._tag).toBe("ParseError");
      }
    });

    test("fails for missing prompt", async () => {
      const result = await Effect.runPromise(
        Effect.either(decodeJobInput({}))
      );

      expect(Either.isLeft(result)).toBe(true);
    });
  });

  describe("timeout_seconds validation", () => {
    test("accepts valid timeout within range", async () => {
      const result = await Effect.runPromise(
        Effect.either(
          decodeJobInput({ prompt: "test", timeout_seconds: 60 })
        )
      );

      expect(Either.isRight(result)).toBe(true);
      if (Either.isRight(result)) {
        expect(result.right.timeout_seconds).toBe(60);
      }
    });

    test("accepts minimum timeout value", async () => {
      const result = await Effect.runPromise(
        Effect.either(
          decodeJobInput({
            prompt: "test",
            timeout_seconds: JOB_INPUT_LIMITS.MIN_TIMEOUT_SECONDS,
          })
        )
      );

      expect(Either.isRight(result)).toBe(true);
      if (Either.isRight(result)) {
        expect(result.right.timeout_seconds).toBe(
          JOB_INPUT_LIMITS.MIN_TIMEOUT_SECONDS
        );
      }
    });

    test("accepts maximum timeout value", async () => {
      const result = await Effect.runPromise(
        Effect.either(
          decodeJobInput({
            prompt: "test",
            timeout_seconds: JOB_INPUT_LIMITS.MAX_TIMEOUT_SECONDS,
          })
        )
      );

      expect(Either.isRight(result)).toBe(true);
      if (Either.isRight(result)) {
        expect(result.right.timeout_seconds).toBe(
          JOB_INPUT_LIMITS.MAX_TIMEOUT_SECONDS
        );
      }
    });

    test("fails for timeout below minimum (5 seconds)", async () => {
      const result = await Effect.runPromise(
        Effect.either(decodeJobInput({ prompt: "test", timeout_seconds: 5 }))
      );

      expect(Either.isLeft(result)).toBe(true);
      if (Either.isLeft(result)) {
        expect(result.left._tag).toBe("ParseError");
      }
    });

    test("fails for timeout above maximum", async () => {
      const result = await Effect.runPromise(
        Effect.either(
          decodeJobInput({
            prompt: "test",
            timeout_seconds: JOB_INPUT_LIMITS.MAX_TIMEOUT_SECONDS + 1,
          })
        )
      );

      expect(Either.isLeft(result)).toBe(true);
      if (Either.isLeft(result)) {
        expect(result.left._tag).toBe("ParseError");
      }
    });

    test("timeout_seconds is optional", async () => {
      const result = await Effect.runPromise(
        Effect.either(decodeJobInput({ prompt: "test" }))
      );

      expect(Either.isRight(result)).toBe(true);
      if (Either.isRight(result)) {
        expect(result.right.timeout_seconds).toBeUndefined();
      }
    });

    test("fails for non-integer timeout", async () => {
      const result = await Effect.runPromise(
        Effect.either(
          decodeJobInput({ prompt: "test", timeout_seconds: 60.5 })
        )
      );

      expect(Either.isLeft(result)).toBe(true);
      if (Either.isLeft(result)) {
        expect(result.left._tag).toBe("ParseError");
      }
    });
  });

  describe("callback_url validation", () => {
    test("accepts valid HTTPS URL", async () => {
      const result = await Effect.runPromise(
        Effect.either(
          decodeJobInput({
            prompt: "test",
            callback_url: "https://example.com/webhook",
          })
        )
      );

      expect(Either.isRight(result)).toBe(true);
      if (Either.isRight(result)) {
        expect(String(result.right.callback_url)).toBe(
          "https://example.com/webhook"
        );
      }
    });

    test("accepts HTTPS URL with port", async () => {
      const result = await Effect.runPromise(
        Effect.either(
          decodeJobInput({
            prompt: "test",
            callback_url: "https://example.com:8443/webhook",
          })
        )
      );

      expect(Either.isRight(result)).toBe(true);
    });

    test("accepts HTTPS URL with query params", async () => {
      const result = await Effect.runPromise(
        Effect.either(
          decodeJobInput({
            prompt: "test",
            callback_url: "https://example.com/webhook?token=abc&id=123",
          })
        )
      );

      expect(Either.isRight(result)).toBe(true);
    });

    test("fails for HTTP URL (must be HTTPS)", async () => {
      const result = await Effect.runPromise(
        Effect.either(
          decodeJobInput({
            prompt: "test",
            callback_url: "http://example.com/webhook",
          })
        )
      );

      expect(Either.isLeft(result)).toBe(true);
      if (Either.isLeft(result)) {
        expect(result.left._tag).toBe("ParseError");
      }
    });

    test("fails for invalid URL format", async () => {
      const result = await Effect.runPromise(
        Effect.either(
          decodeJobInput({
            prompt: "test",
            callback_url: "not-a-valid-url",
          })
        )
      );

      expect(Either.isLeft(result)).toBe(true);
      if (Either.isLeft(result)) {
        expect(result.left._tag).toBe("ParseError");
      }
    });

    test("fails for FTP URL", async () => {
      const result = await Effect.runPromise(
        Effect.either(
          decodeJobInput({
            prompt: "test",
            callback_url: "ftp://example.com/file",
          })
        )
      );

      expect(Either.isLeft(result)).toBe(true);
    });

    test("callback_url is optional", async () => {
      const result = await Effect.runPromise(
        Effect.either(decodeJobInput({ prompt: "test" }))
      );

      expect(Either.isRight(result)).toBe(true);
      if (Either.isRight(result)) {
        expect(result.right.callback_url).toBeUndefined();
      }
    });
  });

  describe("complete validation", () => {
    test("accepts valid input with all fields", async () => {
      const input = {
        prompt: "Generate a hello world function",
        timeout_seconds: 120,
        callback_url: "https://api.example.com/job-complete",
      };

      const result = await Effect.runPromise(
        Effect.either(decodeJobInput(input))
      );

      expect(Either.isRight(result)).toBe(true);
      if (Either.isRight(result)) {
        expect(result.right.prompt).toBe(input.prompt);
        expect(result.right.timeout_seconds).toBe(input.timeout_seconds);
        expect(String(result.right.callback_url)).toBe(input.callback_url);
      }
    });

    test("sync decode works for valid input", () => {
      const input = { prompt: "test prompt" };
      const result = decodeJobInputSync(input);

      expect(result.prompt).toBe("test prompt");
    });

    test("sync decode throws for invalid input", () => {
      expect(() => decodeJobInputSync({ prompt: "" })).toThrow();
    });
  });
});
