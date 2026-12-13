import { appSettingsTable, db } from "@workspace/db";
import { eq } from "drizzle-orm";
import { MintAskError } from "./service";

/**
 * The address Mint Ask emails are sent from, editable on the Mint Ask page.
 *
 * Missive's API picks the sending account by address only. it@ exists twice in
 * Missive (a disconnected Bluehost account kept for history plus the live
 * Google Workspace account), so sends from it@ could route to the dead account
 * and never deliver. The default is info@, which has one live account.
 */
const KEY = "mint_ask_sender";
const ALLOWED_DOMAIN = "@mintprintworks.com";
export const DEFAULT_SENDER = { address: "info@mintprintworks.com", name: "Mint Printworks" };
export type Sender = { address: string; name: string };

export async function getMintAskSender(): Promise<Sender> {
  const [row] = await db.select().from(appSettingsTable).where(eq(appSettingsTable.key, KEY));
  const v = row?.value as Partial<Sender> | undefined;
  if (v && typeof v.address === "string" && typeof v.name === "string") return { address: v.address, name: v.name };
  return DEFAULT_SENDER;
}

export async function setMintAskSender(input: { address?: unknown; name?: unknown }): Promise<Sender> {
  const address = typeof input.address === "string" ? input.address.trim().toLowerCase() : "";
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!/^[a-z0-9._%+-]+@mintprintworks\.com$/.test(address)) {
    throw new MintAskError("invalid", `Use a Mint Printworks address (ending in ${ALLOWED_DOMAIN}) that Missive can send from.`);
  }
  if (!name || name.length > 80) throw new MintAskError("invalid", "Sender name is required (80 characters max).");
  const value = { address, name };
  await db.insert(appSettingsTable).values({ key: KEY, value })
    .onConflictDoUpdate({ target: appSettingsTable.key, set: { value, updatedAt: new Date() } });
  return value;
}
