import { getPrintavoClient } from "../src/lib/printavoGateway";
import { initializePrintavoConnection } from "../src/lib/printavoConnection";
await initializePrintavoConnection();
const c = getPrintavoClient();
const q = (name: string) => `query { __type(name: "${name}") { name kind description inputFields { name description type { kind name ofType { kind name ofType { kind name } } } } fields { name description type { kind name ofType { kind name } } } enumValues { name description } } }`;
for (const n of ["QuoteCreateInput", "Quote", "LineItemGroupCreateInput", "FeeInput", "Fee"]) {
  try {
    const r = await c.query<{ __type: any }>(q(n));
    const t = r.__type;
    if (!t) { console.log(n, "NONE"); continue; }
    const list = (t.inputFields ?? t.fields ?? []).filter((f: any) => n.startsWith("Quote") ? /discount|tax|total|subtotal|fee|amount/i.test(f.name) : true);
    console.log("==", n, t.kind);
    for (const f of list) console.log("  ", f.name, ":", JSON.stringify(f.type), "|", (f.description ?? "").slice(0, 200));
  } catch (e) { console.log(n, "ERR", String(e).slice(0, 200)); }
}
const r2 = await c.query<any>(`query { __schema { types { name } } }`);
console.log("TYPES", r2.__schema.types.map((t: any) => t.name).filter((x: string) => /discount|fee|tax/i.test(x)).join(","));
process.exit(0);
