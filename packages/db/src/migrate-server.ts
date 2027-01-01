import { fileURLToPath } from "node:url";
import { applySqlMigrationsToDatabase } from "./migrate-sql.js";

/**
 * The first step of an installed server's start command. `prisma migrate deploy` keeps the first
 * statements of a migration that fails, and then no version starts anymore, not even the one from
 * before the update.
 */
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is not set.");
const { applied } = await applySqlMigrationsToDatabase({
  connectionString,
  migrationsDir: fileURLToPath(new URL("../prisma/migrations/", import.meta.url)),
  onUnknownHistory: (names) =>
    process.stdout.write(`Not the migrations of this version: ${names.join(", ")}\n`),
});
process.stdout.write(`Database migrations applied: ${applied.length}\n`);
