/**
 * Isolated database fixture for PrintNode monitor integration tests.
 * Replaces @workspace/db so every unqualified table name resolves to a
 * throwaway schema created by the test (never the real pq_* tables).
 */
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "../../../lib/db/src/schema/index.ts";

export const isolatedSchema = process.env.PRINTNODE_MONITOR_TEST_SCHEMA ?? "";
if (!/^printnode_monitor_test_[a-f0-9]{12}$/.test(isolatedSchema)) {
  throw new Error("PrintNode monitor tests require an isolated PRINTNODE_MONITOR_TEST_SCHEMA");
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must be set for isolated fixtures");

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  options: `-c search_path=${isolatedSchema}`,
  max: 4,
});
export const db = drizzle(pool, { schema });
export * from "../../../lib/db/src/schema/index.ts";
