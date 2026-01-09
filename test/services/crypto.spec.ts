import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { AppConfig, AppConfigLive } from "../../src/config";
import { CryptoService, CryptoServiceLive } from "../../src/services/crypto";
import { decodeApiKeySync } from "../../src/schemas/api-key";

// Test layer that provides both AppConfig and CryptoService
const TestLayer = CryptoServiceLive.pipe(Layer.provide(AppConfigLive));

// Helper to run effects with the test layer
const runTest = <A, E>(effect: Effect.Effect<A, E, CryptoService>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestLayer)));

// Valid test API key (32+ alphanumeric chars)
const testApiKey = decodeApiKeySync("abcdefghijklmnopqrstuvwxyz123456");

describe("CryptoService", () => {
  // Save and restore environment
  const originalDbPath = process.env.DB_PATH;

  // Ensure DB_PATH is set for tests
  process.env.DB_PATH = "./test-crypto.db";

  describe("hashApiKey", () => {
    it("returns different hash each time due to random salt", async () => {
      const program = Effect.gen(function* () {
        const crypto = yield* CryptoService;

        const hash1 = yield* crypto.hashApiKey(testApiKey);
        const hash2 = yield* crypto.hashApiKey(testApiKey);

        return { hash1, hash2 };
      });

      const { hash1, hash2 } = await runTest(program);

      // Both hashes should be non-empty strings
      expect(hash1).toBeTypeOf("string");
      expect(hash2).toBeTypeOf("string");
      expect(hash1.length).toBeGreaterThan(0);
      expect(hash2.length).toBeGreaterThan(0);

      // Hashes should be different due to random salt
      expect(hash1).not.toBe(hash2);

      // Both should be valid Argon2id hashes (PHC format)
      expect(hash1).toStartWith("$argon2id$");
      expect(hash2).toStartWith("$argon2id$");
    });

    it("produces valid Argon2id hash format", async () => {
      const program = Effect.gen(function* () {
        const crypto = yield* CryptoService;
        return yield* crypto.hashApiKey(testApiKey);
      });

      const hash = await runTest(program);

      // PHC format: $argon2id$v=19$m=...,t=...,p=...$salt$hash
      expect(hash).toMatch(/^\$argon2id\$v=\d+\$m=\d+,t=\d+,p=\d+\$.+\$.+$/);
    });
  });

  describe("verifyApiKey", () => {
    it("returns true for correct key", async () => {
      const program = Effect.gen(function* () {
        const crypto = yield* CryptoService;

        const hash = yield* crypto.hashApiKey(testApiKey);
        const isValid = yield* crypto.verifyApiKey(testApiKey, hash);

        return isValid;
      });

      const isValid = await runTest(program);
      expect(isValid).toBe(true);
    });

    it("returns false for incorrect key", async () => {
      const wrongApiKey = decodeApiKeySync(
        "XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"
      );

      const program = Effect.gen(function* () {
        const crypto = yield* CryptoService;

        // Hash the original key
        const hash = yield* crypto.hashApiKey(testApiKey);

        // Try to verify with a different key
        const isValid = yield* crypto.verifyApiKey(wrongApiKey, hash);

        return isValid;
      });

      const isValid = await runTest(program);
      expect(isValid).toBe(false);
    });

    it("returns false for tampered hash", async () => {
      const program = Effect.gen(function* () {
        const crypto = yield* CryptoService;

        const hash = yield* crypto.hashApiKey(testApiKey);

        // Tamper with the hash (change last character)
        const tamperedHash = hash.slice(0, -1) + "X";

        const isValid = yield* crypto.verifyApiKey(testApiKey, tamperedHash);

        return isValid;
      });

      const isValid = await runTest(program);
      expect(isValid).toBe(false);
    });
  });

  describe("configuration", () => {
    it("uses apiKeyHashRounds from AppConfig", async () => {
      // Set custom hash rounds
      const originalRounds = process.env.API_KEY_HASH_ROUNDS;
      process.env.API_KEY_HASH_ROUNDS = "2";

      try {
        // Create a fresh layer to pick up new config
        const freshLayer = CryptoServiceLive.pipe(Layer.provide(AppConfigLive));

        const program = Effect.gen(function* () {
          const crypto = yield* CryptoService;
          return yield* crypto.hashApiKey(testApiKey);
        });

        const hash = await Effect.runPromise(
          program.pipe(Effect.provide(freshLayer))
        );

        // Verify hash contains t=2 (timeCost=2)
        expect(hash).toContain("t=2");
      } finally {
        if (originalRounds !== undefined) {
          process.env.API_KEY_HASH_ROUNDS = originalRounds;
        } else {
          delete process.env.API_KEY_HASH_ROUNDS;
        }
      }
    });
  });

  // Cleanup
  if (originalDbPath !== undefined) {
    process.env.DB_PATH = originalDbPath;
  }
});
