import { Effect, Layer } from "effect";
import { AppConfig, AppConfigLive } from "../config";
import { Db, DbLive } from "../db/client";
import { runMigrations } from "../db/migrate";
import { ApiKeyRepository, ApiKeyRepositoryLive } from "../repositories/api-key";
import { CryptoService, CryptoServiceLive } from "../services/crypto";
import type { ApiKey } from "../schemas/api-key";

/**
 * API Key Generation CLI
 *
 * Generates a cryptographically random 32-character alphanumeric API key,
 * hashes it using Argon2id, stores the hash in the database, and outputs
 * the plain key to stdout (shown only once).
 *
 * Usage:
 *   DB_PATH=./app.db bun src/cli/generate-key.ts [--user-id <user_id>] [--rate-limit <rate_limit>]
 */

// Constants
const API_KEY_LENGTH = 32;
const ALPHANUMERIC_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/**
 * Generate a cryptographically random alphanumeric string
 */
export function generateSecureApiKey(length: number = API_KEY_LENGTH): string {
  const randomBytes = new Uint8Array(length);
  crypto.getRandomValues(randomBytes);

  let result = "";
  for (let i = 0; i < length; i++) {
    // Use modulo to map random byte to alphanumeric character
    // Note: This has slight bias but acceptable for API keys
    // 256 % 62 = 8, so chars 0-7 are ~1.6% more likely than 8-61
    result += ALPHANUMERIC_CHARS[randomBytes[i]! % ALPHANUMERIC_CHARS.length];
  }

  return result;
}

/**
 * Parse command line arguments
 */
function parseArgs(): { userId: string; rateLimit?: number } {
  const args = process.argv.slice(2);
  let userId = "default";
  let rateLimit: number | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--user-id" && args[i + 1]) {
      userId = args[i + 1]!;
      i++;
    } else if (arg === "--rate-limit" && args[i + 1]) {
      const parsed = parseInt(args[i + 1]!, 10);
      if (!isNaN(parsed) && parsed > 0) {
        rateLimit = parsed;
      }
      i++;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`
API Key Generation CLI

Usage:
  DB_PATH=./app.db bun src/cli/generate-key.ts [options]

Options:
  --user-id <id>       User ID to associate with the key (default: "default")
  --rate-limit <num>   Rate limit for the key in requests/minute (default: 60)
  --help, -h           Show this help message

Example:
  DB_PATH=./app.db bun src/cli/generate-key.ts --user-id user123 --rate-limit 100

The generated API key will be shown only once. Store it securely.
`);
      process.exit(0);
    }
  }

  return { userId, rateLimit };
}

/**
 * Generate and store an API key
 * Returns the plain API key (shown only once)
 */
export const generateAndStoreApiKey = (
  userId: string,
  rateLimit?: number
): Effect.Effect<
  { apiKey: string; apiKeyId: string },
  Error,
  ApiKeyRepository | CryptoService
> =>
  Effect.gen(function* () {
    const crypto = yield* CryptoService;
    const repo = yield* ApiKeyRepository;

    // Generate the plain API key
    const plainKey = generateSecureApiKey();

    // Hash the key
    const keyHash = yield* crypto.hashApiKey(plainKey as ApiKey);

    // Store in database
    const record = yield* repo.create({
      keyHash,
      userId,
      rateLimit,
    });

    return {
      apiKey: plainKey,
      apiKeyId: record.id,
    };
  }).pipe(
    Effect.mapError(
      (e) => new Error(`Failed to generate API key: ${String(e)}`)
    )
  );

// Layer composition for CLI
const CliLayer = Layer.mergeAll(
  CryptoServiceLive.pipe(Layer.provide(AppConfigLive)),
  ApiKeyRepositoryLive.pipe(
    Layer.provide(DbLive.pipe(Layer.provide(AppConfigLive)))
  )
);

// CLI entry point
if (import.meta.main) {
  const dbPath = process.env.DB_PATH;
  if (!dbPath) {
    console.error("Error: DB_PATH environment variable is required");
    console.error("\nUsage: DB_PATH=./app.db bun src/cli/generate-key.ts");
    process.exit(1);
  }

  const { userId, rateLimit } = parseArgs();

  // Run migrations first to ensure schema exists
  console.error("[CLI] Running database migrations...");
  runMigrations(dbPath);
  console.error("[CLI] Migrations complete");

  // Generate and store the API key
  console.error(`[CLI] Generating API key for user: ${userId}`);
  if (rateLimit) {
    console.error(`[CLI] Rate limit: ${rateLimit} requests/minute`);
  }

  const program = generateAndStoreApiKey(userId, rateLimit).pipe(
    Effect.provide(CliLayer),
    Effect.tapError((e) => Effect.sync(() => console.error(`[CLI] Error: ${e.message}`))),
    Effect.tap(({ apiKey, apiKeyId }) =>
      Effect.sync(() => {
        console.error("[CLI] API key generated successfully");
        console.error(`[CLI] Key ID: ${apiKeyId}`);
        console.error("[CLI] Store this key securely - it will only be shown once:");
        console.error("");
        console.error(apiKey);
        // Also to stdout for programmatic capture
        console.log(apiKey);
      })
    )
  );

  Effect.runPromise(program)
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}
