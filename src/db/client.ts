import { Database } from "bun:sqlite";
import { drizzle, BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { Context, Effect, Layer } from "effect";
import { AppConfig } from "../config";
import * as schema from "./schema";

// Type for the database client with schema
export type DbClient = BunSQLiteDatabase<typeof schema>;

/**
 * Database service tag for dependency injection
 * Provides a Drizzle ORM client backed by bun:sqlite
 */
export class Db extends Context.Tag("Db")<Db, DbClient>() {}

/**
 * Layer that creates the database connection from AppConfig
 * The underlying SQLite database file is created if it doesn't exist
 */
export const DbLive = Layer.effect(
  Db,
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const sqlite = new Database(config.dbPath, { create: true });

    // Enable WAL mode for better concurrent read performance
    sqlite.exec("PRAGMA journal_mode = WAL;");

    return drizzle(sqlite, { schema });
  })
);
