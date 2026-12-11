// Replaces @workspace/db for the correction harness: a real PostgreSQL pool
// pinned to a throwaway schema. Refuses anything but the harness schema name.
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
export * from "../../../lib/db/src/schema/index";

const schema = process.env.FOLLOWUP_DB_SCHEMA ?? "";
if (!/^followup_db_test_[0-9a-f]{32}$/.test(schema)) throw new Error("Correction DB harness requires its isolated schema");
if (process.env.REPLIT_DEPLOYMENT === "1") throw new Error("Never run the correction DB harness in deployment");
export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema}`, max: 12 });
export const db = drizzle(pool);
