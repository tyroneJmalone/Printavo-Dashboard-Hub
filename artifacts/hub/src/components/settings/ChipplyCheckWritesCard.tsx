import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { CHECKS_BASE, CHECKS_KEY } from "@/pages/finance/chipplyCheckTypes";

/**
 * Admin on/off switch for writing Chipply checks into the real QuickBooks file.
 * Turning it on only allows the per-check buttons; every vendor and check still needs
 * its own confirmation, and checks are created as Print Later.
 */
type State = {
  environment: "production" | "sandbox";
  switch: { enabled: boolean; reason: string | null; source: "development" | "secret_off" | "secret_on" | "admin" };
  stored: { enabled: boolean; changedBy: string; changedAt: string; history: { enabled: boolean; by: string; at: string }[] } | null;
  accountsChosen: boolean; amountCeiling: string; batchesEnabled: boolean;
};

export function ChipplyCheckWritesCard() {
  const cache = useQueryClient();
  const { toast } = useToast();
  const key = [...CHECKS_KEY, "writes-switch"];
  const q = useQuery({ queryKey: key, queryFn: () => customFetch<State>(`${CHECKS_BASE}/writes-switch`) });
  const [confirmOn, setConfirmOn] = useState(false);
  const set = useMutation({
    mutationFn: (enabled: boolean) => customFetch<State>(`${CHECKS_BASE}/writes-switch`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }) }),
    onSuccess: (d) => {
      toast({ title: d.switch.enabled ? "Check writing is ON" : "Check writing is OFF" });
      cache.invalidateQueries({ queryKey: CHECKS_KEY });
    },
    onError: (e) => toast({ title: "Not changed", description: (e as { data?: { error?: string } })?.data?.error ?? "Request failed", variant: "destructive" }),
  });
  const d = q.data;
  const locked = !d || d.environment !== "production" || d.switch.source === "secret_off" || d.switch.source === "secret_on";
  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-3 text-sm text-slate-200" data-testid="card-chipply-check-writes">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="font-semibold text-white">Chipply check writing</h3>
          <p className="text-xs text-slate-400 mt-1">Lets admins create fundraiser checks (and new payee vendors) in the real QuickBooks file from Finance → Chipply Checks. Each vendor and check still needs its own confirmation, and checks are created as Print Later.</p>
        </div>
        {d && (
          <Switch checked={d.switch.enabled} disabled={locked || set.isPending} aria-label="Chipply check writing"
            data-testid="switch-chipply-check-writes"
            onCheckedChange={(on) => { if (on) setConfirmOn(true); else set.mutate(false); }} />
        )}
      </div>
      {q.isLoading && <p className="text-slate-400">Loading…</p>}
      {q.isError && <p className="text-red-300">Could not read the switch. You need check-approval permission to see it.</p>}
      {d && (
        <ul className="text-xs text-slate-400 space-y-0.5">
          <li>Status: <strong className={d.switch.enabled ? "text-emerald-400" : "text-slate-200"}>{d.switch.enabled ? "ON" : "OFF"}</strong>{d.switch.reason && !d.switch.enabled ? ` · ${d.switch.reason}` : ""}</li>
          {d.environment !== "production" && <li>This is the development workspace. The switch works only in the published Hub, so real checks are never written from here.</li>}
          {d.switch.source === "secret_on" && <li>Currently forced ON by the CHIPPLY_CHECKS_PRODUCTION_WRITES=true secret. Remove that secret to control it here.</li>}
          {d.environment === "production" && !d.accountsChosen && <li className="text-amber-300">Choose the bank and expense accounts on the Chipply Checks page before turning this on.</li>}
          <li>Per-check limit: ${d.amountCeiling} · Batches: {d.batchesEnabled ? "on" : "off"}</li>
          {d.stored && <li>Last changed by {d.stored.changedBy} on {new Date(d.stored.changedAt).toLocaleString()}</li>}
        </ul>
      )}
      {!!d?.stored?.history.length && (
        <details className="text-xs text-slate-400">
          <summary className="cursor-pointer text-emerald-400">Change history</summary>
          <ul className="pt-2 space-y-0.5">{d.stored.history.map((h, i) => <li key={i}>{new Date(h.at).toLocaleString()} · {h.enabled ? "ON" : "OFF"} · {h.by}</li>)}</ul>
        </details>
      )}
      <AlertDialog open={confirmOn} onOpenChange={setConfirmOn}>
        <AlertDialogContent className="bg-slate-900 border-slate-700 text-slate-200">
          <AlertDialogHeader>
            <AlertDialogTitle>Turn on real check writing?</AlertDialogTitle>
            <AlertDialogDescription>
              Admins will be able to create vendors and Print Later checks in your real QuickBooks file. Nothing is created until someone approves a specific check and confirms it. You can turn this off at any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => set.mutate(true)} data-testid="button-confirm-writes-on">Turn on</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
