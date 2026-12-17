import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  addressLines,
  type Address,
  type PayeePick,
  type PayeeSuggestion,
} from "./chipplyCheckTypes";

export type AddressChoice =
  | {
      choice: "check_only";
      address: Address;
      reason: string;
      vendorId: string;
      token: string;
      revision?: string;
    }
  | { choice: "clear"; reason: string; revision: string };
const fields = [
  ["line1", "Street or PO box", 100],
  ["line2", "Second line (optional)", 100],
  ["city", "City", 60],
  ["state", "State", 2],
  ["postalCode", "ZIP", 10],
] as const;
export function CheckOnlyAddress({
  suggestion,
  pick,
  busy,
  save,
}: {
  suggestion?: PayeeSuggestion;
  pick?: PayeePick;
  busy: boolean;
  save: (choice: AddressChoice) => void;
}) {
  const [mode, setMode] = useState<"edit" | "preview" | "undo" | null>(null);
  const [reason, setReason] = useState("");
  const [address, setAddress] = useState<Address>({
    line1: "",
    city: "",
    state: "",
    postalCode: "",
  });
  const revision = pick?.checkOnly?.revision;
  const valid =
    reason.trim().length >= 3 &&
    address.line1.trim() &&
    address.city.trim() &&
    /^[A-Z]{2}$/.test(address.state) &&
    /^\d{5}(-\d{4})?$/.test(address.postalCode);
  const token = suggestion?.evidence;
  const who = pick ?? suggestion;
  if (!who) return null;
  if (!mode)
    return (
      <div className="flex flex-wrap gap-2 mt-2">
        {token ? (
          <Button
            size="sm"
            disabled={busy}
            className="bg-sky-700 hover:bg-sky-600 text-white"
            onClick={() => {
              setAddress(
                pick?.mailingAddress ?? {
                  line1: "",
                  city: suggestion?.mailingAddress?.city ?? "",
                  state: suggestion?.mailingAddress?.state ?? "",
                  postalCode: suggestion?.mailingAddress?.postalCode ?? "",
                },
              );
              setReason("");
              setMode("edit");
            }}
          >
            {pick ? "Edit check-only address" : "Enter address for this check"}
          </Button>
        ) : (
          <p className="text-amber-200 text-xs">
            Search again to verify this older suggestion before entering an
            address.
          </p>
        )}
        {revision && (
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => {
              setMode("undo");
              setReason("");
            }}
          >
            Undo check-only address
          </Button>
        )}
      </div>
    );
  return (
    <div className="mt-3 space-y-3 rounded-md border border-sky-800 bg-slate-950 p-3 text-sm text-slate-200">
      <p className="font-semibold text-sky-300">
        {mode === "undo"
          ? "Remove payee and check-only address"
          : "Mailing address · this check only"}
      </p>
      <p>
        Vendor: {who.displayName} · Prints as “{who.printOnCheckName}”
      </p>
      <p className="text-xs">
        QuickBooks: {suggestion?.addressText || "No address on file"}. This does
        not change the vendor, approve or issue a check. Any approval will be
        cleared.
      </p>
      {mode === "edit" && (
        <div className="grid grid-cols-2 gap-2">
          {fields.map(([key, label, max]) => (
            <label
              key={key}
              className={
                "text-xs " +
                (key === "state" || key === "postalCode" ? "" : "col-span-2")
              }
            >
              {label}
              <input
                className="mt-1 block w-full rounded border border-slate-600 bg-slate-900 p-2 text-sm"
                value={address[key] ?? ""}
                maxLength={max}
                onChange={(e) =>
                  setAddress({
                    ...address,
                    [key]:
                      key === "state"
                        ? e.target.value.toUpperCase()
                        : e.target.value,
                  })
                }
              />
            </label>
          ))}
        </div>
      )}
      {mode === "preview" ? (
        <div className="rounded bg-slate-800 p-3 break-words">
          <b>{who.printOnCheckName}</b>
          {addressLines(address).map((line, i) => (
            <div key={i}>{line}</div>
          ))}
          <p className="mt-2 text-xs">Verified: {reason}</p>
        </div>
      ) : (
        <label className="block text-xs">
          {mode === "undo"
            ? "Reason for removal"
            : "How did you verify this mailing address?"}{" "}
          (required)
          <textarea
            className="mt-1 w-full rounded border border-slate-600 bg-slate-900 p-2 text-sm"
            maxLength={1000}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
      )}
      <div className="flex flex-wrap gap-2">
        {mode === "edit" && (
          <Button
            size="sm"
            disabled={!valid}
            onClick={() => setMode("preview")}
          >
            Preview destination
          </Button>
        )}
        {mode === "preview" && token && (
          <>
            <Button
              size="sm"
              disabled={busy || !valid}
              onClick={() =>
                save({
                  choice: "check_only",
                  vendorId: who.vendorId,
                  address,
                  reason,
                  token,
                  revision,
                })
              }
            >
              Confirm check-only address
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => setMode("edit")}
            >
              Back
            </Button>
          </>
        )}
        {mode === "undo" && revision && (
          <Button
            size="sm"
            disabled={busy || reason.trim().length < 3}
            onClick={() => save({ choice: "clear", reason, revision })}
          >
            Confirm removal
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => setMode(null)}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}
