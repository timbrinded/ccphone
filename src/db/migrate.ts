import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import * as schema from "./schema";

/**
 * Run database migrations
 * @param dbPath - Path to the SQLite database file
 */
export function runMigrations(dbPath: string): void {
  const sqlite = new Database(dbPath, { create: true });
  const db = drizzle(sqlite, { schema });

  migrate(db, { migrationsFolder: "./src/db/migrations" });

  sqlite.close();
}

// CLI entry point
if (import.meta.main) {
  const dbPath = process.env.DB_PATH;
  if (!dbPath) {
    console.error("DB_PATH environment variable is required");
    process.exit(1);
  }

  console.log(`Running migrations on ${dbPath}...`);
  runMigrations(dbPath);
  console.log("Migrations complete!");
}
