import { Context, Effect, Layer } from "effect";
import { AppConfig } from "../config";
import type { ApiKey } from "../schemas/api-key";

/**
 * CryptoService provides secure API key hashing and verification
 * using Bun's built-in Argon2id implementation.
 *
 * The service uses configurable "rounds" (timeCost in Argon2 terms)
 * from AppConfig.apiKeyHashRounds.
 */

// Error types for crypto operations
export class CryptoHashError {
  readonly _tag = "CryptoHashError";
  constructor(readonly message: string) {}
}

export class CryptoVerifyError {
  readonly _tag = "CryptoVerifyError";
  constructor(readonly message: string) {}
}

// Service interface
export interface CryptoServiceInterface {
  /**
   * Hash an API key using Argon2id.
   * Returns a different hash each time due to random salt.
   */
  readonly hashApiKey: (
    apiKey: ApiKey
  ) => Effect.Effect<string, CryptoHashError>;

  /**
   * Verify an API key against a stored hash.
   * Returns true if the key matches, false otherwise.
   */
  readonly verifyApiKey: (
    apiKey: ApiKey,
    hash: string
  ) => Effect.Effect<boolean, CryptoVerifyError>;
}

// Service tag for dependency injection
export class CryptoService extends Context.Tag("CryptoService")<
  CryptoService,
  CryptoServiceInterface
>() {}

// Live implementation using Bun.password
export const CryptoServiceLive = Layer.effect(
  CryptoService,
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const timeCost = config.apiKeyHashRounds;

    return {
      hashApiKey: (apiKey: ApiKey) =>
        Effect.tryPromise({
          try: () =>
            Bun.password.hash(apiKey, {
              algorithm: "argon2id",
              timeCost,
            }),
          catch: (error) =>
            new CryptoHashError(
              error instanceof Error ? error.message : "Failed to hash API key"
            ),
        }),

      verifyApiKey: (apiKey: ApiKey, hash: string) =>
        Effect.tryPromise({
          try: async () => {
            try {
              return await Bun.password.verify(apiKey, hash);
            } catch {
              // Invalid/tampered hashes throw - treat as verification failure
              return false;
            }
          },
          catch: (error) =>
            new CryptoVerifyError(
              error instanceof Error
                ? error.message
                : "Failed to verify API key"
            ),
        }),
    };
  })
);
