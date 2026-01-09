import { describe, test, expect } from "bun:test";
import { Effect, Either } from "effect";
import { decodeApiKey, decodeApiKeySync } from "../../src/schemas/api-key";

describe("ApiKey Schema", () => {
  // Valid 32-character alphanumeric key
  const validKey = "abcdefghijklmnopqrstuvwxyz123456";

  // Valid 64-character key (longer than minimum)
  const validLongKey =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ab";

  // Invalid: only 20 characters
  const shortKey = "abcdefghij1234567890";

  // Invalid: contains special characters
  const specialCharsKey = "abcdefghijklmnopqrstuvwxyz!@#$%^";

  // Invalid: contains spaces
  const spacesKey = "abcdefghijklmnopqrstuvwxyz      ";

  test("decodes valid 32-char alphanumeric key successfully", async () => {
    const result = await Effect.runPromise(
      Effect.either(decodeApiKey(validKey))
    );

    expect(Either.isRight(result)).toBe(true);
    if (Either.isRight(result)) {
      // Compare string values - the branded type wraps the same string
      expect(String(result.right)).toBe(validKey);
    }
  });

  test("decodes valid key longer than 32 chars successfully", async () => {
    const result = await Effect.runPromise(
      Effect.either(decodeApiKey(validLongKey))
    );

    expect(Either.isRight(result)).toBe(true);
    if (Either.isRight(result)) {
      // Compare string values - the branded type wraps the same string
      expect(String(result.right)).toBe(validLongKey);
    }
  });

  test("fails for key shorter than 32 characters", async () => {
    const result = await Effect.runPromise(
      Effect.either(decodeApiKey(shortKey))
    );

    expect(Either.isLeft(result)).toBe(true);
    if (Either.isLeft(result)) {
      // ParseError is thrown for invalid input
      expect(result.left._tag).toBe("ParseError");
    }
  });

  test("fails for key with special characters", async () => {
    const result = await Effect.runPromise(
      Effect.either(decodeApiKey(specialCharsKey))
    );

    expect(Either.isLeft(result)).toBe(true);
    if (Either.isLeft(result)) {
      expect(result.left._tag).toBe("ParseError");
    }
  });

  test("fails for key with spaces", async () => {
    const result = await Effect.runPromise(
      Effect.either(decodeApiKey(spacesKey))
    );

    expect(Either.isLeft(result)).toBe(true);
    if (Either.isLeft(result)) {
      expect(result.left._tag).toBe("ParseError");
    }
  });

  test("sync decode works for valid key", () => {
    const result = decodeApiKeySync(validKey);
    // Compare string values - the branded type wraps the same string
    expect(String(result)).toBe(validKey);
  });

  test("sync decode throws for invalid key", () => {
    expect(() => decodeApiKeySync(shortKey)).toThrow();
  });

  test("fails for non-string input", async () => {
    const result = await Effect.runPromise(Effect.either(decodeApiKey(12345)));

    expect(Either.isLeft(result)).toBe(true);
    if (Either.isLeft(result)) {
      expect(result.left._tag).toBe("ParseError");
    }
  });

  test("fails for null input", async () => {
    const result = await Effect.runPromise(Effect.either(decodeApiKey(null)));

    expect(Either.isLeft(result)).toBe(true);
  });

  test("fails for undefined input", async () => {
    const result = await Effect.runPromise(
      Effect.either(decodeApiKey(undefined))
    );

    expect(Either.isLeft(result)).toBe(true);
  });
});
