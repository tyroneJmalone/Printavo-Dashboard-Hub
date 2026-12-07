import type { ContextCaller, ContextTool } from "./types";

/** A wildcard ("*") scope grants every tool except those that require an explicit scope. */
export function hasToolScope(caller: Pick<ContextCaller, "scopes">, tool: Pick<ContextTool, "name" | "requiresExplicitScope">): boolean {
  if (caller.scopes.includes(tool.name)) return true;
  return caller.scopes.includes("*") && !tool.requiresExplicitScope;
}
