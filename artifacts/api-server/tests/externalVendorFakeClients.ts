/**
 * Test-only replacement for ../src/lib/purchasing/vendorSubmit, swapped in by
 * the esbuild plugin in test-external-vendor-tracking-db.mjs. External import
 * code only ever obtains vendor clients through sanMarClient()/ssClient(), so
 * this guarantees the integration tests never reach a real vendor. Each fake
 * is a Proxy that throws on any method other than the read-only lookups the
 * scenario defines, so an accidental submit/cancel call fails loudly.
 */
type Fakes = { ss: Record<string, unknown>; sanmar: Record<string, unknown> };

const g = globalThis as { __externalVendorFakes?: Fakes };

function guarded(name: "ss" | "sanmar") {
  const impl = g.__externalVendorFakes?.[name];
  if (!impl) throw new Error(`No fake ${name} client installed for this test`);
  return new Proxy(impl, {
    get(target, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (!(prop in target)) throw new Error(`Unexpected ${name} client call: ${prop}`);
      return target[prop];
    },
  });
}

export const ssClient = () => guarded("ss") as never;
export const sanMarClient = () => guarded("sanmar") as never;
