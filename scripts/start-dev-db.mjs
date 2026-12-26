/**
 * Local development PostgreSQL via `embedded-postgres` (real PostgreSQL
 * binaries downloaded by npm — no Docker, no system install).
 *
 * Usage:
 *   npm run db:up        — start (foreground; Ctrl+C stops)
 *   node scripts/start-dev-db.mjs --detach — start detached (background)
 *
 * Creates the `the_good_dentist` database on first run. Data lives under
 * `.pgdata-local/` (git-ignored); delete that folder to reset.
 *
 * Connection (matches .env.example / local .env):
 *   postgres://postgres:postgres@localhost:55432/the_good_dentist
 */

import EmbeddedPostgres from "embedded-postgres";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = path.join(root, ".pgdata-local");
const port = Number(process.env.DEV_DB_PORT ?? 55432);
const DB_NAME = "the_good_dentist";

const pg = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: "postgres",
  password: "postgres",
  port,
  persistent: true,
});

/**
 * Create `the_good_dentist` as UTF8 if missing; warn (never drop!) if an
 * existing database has a different encoding.
 *
 * The cluster's default encoding follows template1, which on Windows is
 * WIN1252 — storing emoji or Devanagari text then fails with PostgreSQL
 * error 22P05. `TEMPLATE template0 ENCODING 'UTF8'` pins UTF8 regardless
 * of the platform default.
 */
async function ensureUtf8Database() {
  const client = pg.getPgClient("postgres");
  await client.connect();
  try {
    const existing = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [DB_NAME]);
    if (existing.rowCount === 0) {
      await client.query(`CREATE DATABASE "${DB_NAME}" TEMPLATE template0 ENCODING 'UTF8'`);
      console.log(`created ${DB_NAME} with UTF8 encoding`);
      return;
    }
    const enc = await client.query(
      "SELECT pg_encoding_to_char(encoding) AS enc FROM pg_database WHERE datname = $1",
      [DB_NAME],
    );
    const encoding = enc.rows[0]?.enc;
    if (encoding !== "UTF8") {
      console.warn(
        `WARNING: ${DB_NAME} is ${encoding}, not UTF8 — emoji/Devanagari text will be rejected ` +
          `(PostgreSQL 22P05). Recreate it with: DROP DATABASE ${DB_NAME}; ` +
          `CREATE DATABASE ${DB_NAME} TEMPLATE template0 ENCODING 'UTF8'; then re-run ` +
          `"npm run db:deploy && npm run db:seed".`,
      );
    }
  } finally {
    await client.end();
  }
}

async function main() {
  if (!fs.existsSync(dataDir)) {
    await pg.initialise();
  }
  await pg.start();
  await ensureUtf8Database();
  console.log(`dev PostgreSQL ready on port ${port} (db: ${DB_NAME})`);
  console.log(`DATABASE_URL="postgres://postgres:postgres@localhost:${port}/${DB_NAME}?sslmode=disable"`);

  if (!process.argv.includes("--detach")) {
    process.on("SIGINT", async () => {
      await pg.stop();
      process.exit(0);
    });
    console.log("Press Ctrl+C to stop.");
  } else {
    // Detached: keep running until killed.
    console.log("Running detached.");
  }
}

main().catch((error) => {
  console.error("Failed to start embedded PostgreSQL:", error);
  process.exit(1);
});
