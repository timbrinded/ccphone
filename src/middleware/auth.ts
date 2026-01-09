import { Context, Effect, Layer, Option } from "effect";
import { ApiKeyRepository } from "../repositories/api-key";
import { CryptoService } from "../services/crypto";
import { decodeApiKey, type ApiKey } from "../schemas/api-key";
import type { ApiKeyRecord } from "../db/schema";

/**
 * Error types for authentication operations
 */
export class AuthError {
  readonly _tag = "AuthError";
  constructor(
    readonly code: "MISSING_HEADER" | "INVALID_FORMAT" | "INVALID_KEY",
    readonly message: string
  ) {}
}

/**
 * Context attached to authenticated requests
 * Contains the verified API key record for downstream use
 */
export interface ApiKeyContext {
  readonly apiKeyRecord: ApiKeyRecord;
}

/**
 * Service tag for accessing authenticated context in request handlers
 */
export class AuthContext extends Context.Tag("AuthContext")<
  AuthContext,
  ApiKeyContext
>() {}

/**
 * Authentication middleware service interface
 */
export interface AuthMiddlewareInterface {
  /**
   * Authenticate a request using the Authorization header.
   * Extracts Bearer token, validates against stored API keys,
   * and returns the authenticated context on success.
   */
  readonly authenticate: (
    authorizationHeader: string | null | undefined
  ) => Effect.Effect<ApiKeyContext, AuthError>;
}

/**
 * Service tag for dependency injection
 */
export class AuthMiddleware extends Context.Tag("AuthMiddleware")<
  AuthMiddleware,
  AuthMiddlewareInterface
>() {}

/**
 * Extract Bearer token from Authorization header
 */
const extractBearerToken = (
  header: string | null | undefined
): Effect.Effect<string, AuthError> => {
  if (!header) {
    return Effect.fail(
      new AuthError("MISSING_HEADER", "Authorization header is required")
    );
  }

  const parts = header.split(" ");
  if (parts.length !== 2 || parts[0]?.toLowerCase() !== "bearer") {
    return Effect.fail(
      new AuthError(
        "INVALID_FORMAT",
        "Authorization header must be in format: Bearer <token>"
      )
    );
  }

  const token = parts[1];
  if (!token) {
    return Effect.fail(
      new AuthError("INVALID_FORMAT", "Bearer token is empty")
    );
  }

  return Effect.succeed(token);
};

/**
 * Live implementation of AuthMiddleware
 * Iterates all stored key hashes and verifies against the provided key
 */
export const AuthMiddlewareLive = Layer.effect(
  AuthMiddleware,
  Effect.gen(function* () {
    const repo = yield* ApiKeyRepository;
    const crypto = yield* CryptoService;

    return {
      authenticate: (authorizationHeader: string | null | undefined) =>
        Effect.gen(function* () {
          // Extract Bearer token from header
          const token = yield* extractBearerToken(authorizationHeader);

          // Validate token format as ApiKey
          const apiKeyResult = yield* Effect.either(decodeApiKey(token));
          if (apiKeyResult._tag === "Left") {
            return yield* Effect.fail(
              new AuthError("INVALID_KEY", "Invalid API key format")
            );
          }
          const apiKey: ApiKey = apiKeyResult.right;

          // Get all active keys and verify against each
          // We need to iterate because Argon2 hashes include random salts
          const matchedKey = yield* findMatchingKey(repo, crypto, apiKey);

          if (Option.isNone(matchedKey)) {
            return yield* Effect.fail(
              new AuthError("INVALID_KEY", "Invalid API key")
            );
          }

          // Update last used timestamp (fire and forget, don't block on it)
          yield* repo
            .updateLastUsed(matchedKey.value.id)
            .pipe(Effect.catchAll(() => Effect.void));

          return { apiKeyRecord: matchedKey.value };
        }),
    };
  })
);

/**
 * Find an API key record that matches the provided key by verifying
 * against all stored hashes. Returns the first match found.
 */
const findMatchingKey = (
  repo: Context.Tag.Service<typeof ApiKeyRepository>,
  crypto: Context.Tag.Service<typeof CryptoService>,
  apiKey: ApiKey
): Effect.Effect<
  Option.Option<ApiKeyRecord>,
  AuthError
> =>
  Effect.gen(function* () {
    // Get all active keys from repository
    // Note: This iterates all keys which is O(n) but necessary for secure verification
    // For production scale, consider caching or pagination
    const allKeysResult = yield* repo.findAllActive().pipe(
      Effect.mapError(
        (e) => new AuthError("INVALID_KEY", `Database error: ${e.message}`)
      )
    );

    // Verify against each key hash until we find a match
    for (const record of allKeysResult) {
      const isValid = yield* crypto.verifyApiKey(apiKey, record.keyHash).pipe(
        Effect.catchAll(() => Effect.succeed(false))
      );

      if (isValid) {
        return Option.some(record);
      }
    }

    return Option.none();
  });
