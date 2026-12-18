import { useRegister } from "./FundraisingPayment";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { useStaff } from "@/components/auth/StaffGate";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { CalendarClock, Mail } from "lucide-react";

/**
 * Store page: this store's place in the weekly Chipply checks cycle, its
 * close-email history, and newer close-email figures waiting for a decision
 * (never applied silently). Admin-only, like Chipply Checks.
 */
type Data = {
  cycle: null | { state: "pending" | "final" | "held" | "completed"; intakeCycle: string | null; finalizedCycle: string | null; lastCycle: string | null; holdReasons: string[]; restarts: number };
  closeEmails: Array<{ messageId: string; deliveredAt: string | null; outcome: string; detail: string | null }>;
  reopened: boolean;
  pendingUpdates: Array<{ id: string; deliveredAt: string | null; status: "pending" | "accepted" | "dismissed"; decidedBy: string | null;
    figures: { closedAt?: string | null; numOrders?: number | null; numProducts?: number | null; totalDollars?: string | null; fundraising?: string | null; previous?: { numOrders: number | null; fundraising: string | null } } }>;
};
const STATE: Record<string, string> = { pending: "Pending 1-week pause", final: "Final — ready for approval", held: "Held for error", completed: "Check created" };
const day = (d: string | null | undefined) => d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }) : "—";
const when = (iso: string | null) => iso ? new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "—";
const money = (v: string | null | undefined) => v == null ? "?" : `$${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function StoreCheckCycle({ storeId, invalidateKey }: { storeId: string; invalidateKey: readonly unknown[] }) {
  const { role } = useStaff();
  if (role !== "admin") return null;
  return <Body storeId={storeId} invalidateKey={invalidateKey} />;
}

function Body({ storeId, invalidateKey }: { storeId: string; invalidateKey: readonly unknown[] }) {
  const cache = useQueryClient();
  const payment = useRegister().data?.entries.find(e=>e.storeId===storeId);
  const { toast } = useToast();
  const url = `${import.meta.env.BASE_URL}api/chipply/stores/${storeId}`;
  const key = ["chipply-store-check-cycle", storeId];
  const q = useQuery({ queryKey: key, queryFn: () => customFetch<Data>(`${url}/check-cycle`) });
  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: "accept" | "dismiss" }) => customFetch(`${url}/pending-updates/${id}/${decision}`, { method: "POST" }),
    onSuccess: (_r, v) => {
      toast({ title: v.decision === "accept" ? "Newer figures applied" : "Update dismissed" });
      cache.invalidateQueries({ queryKey: key }); cache.invalidateQueries({ queryKey: invalidateKey });
    },
    onError: (e) => toast({ title: "Not completed", description: (e as { data?: { error?: string } })?.data?.error ?? "Request failed", variant: "destructive" }),
  });
  const d = q.data;
  if (!d || (!d.cycle && d.closeEmails.length === 0 && d.pendingUpdates.length === 0)) return null;
  const open = d.pendingUpdates.filter(u => u.status === "pending");

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3" data-testid="panel-store-check-cycle">
      <div className="flex items-center gap-2 flex-wrap">
        <CalendarClock size={15} className="text-[#059669]" />
        <h2 className="text-sm font-semibold text-white">Chipply check cycle</h2>
        {d.reopened && <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded border border-amber-500/30 bg-amber-500/10 text-amber-300" data-testid="badge-reopened">Reopened</span>}
      </div>
      {payment ? <p className="text-xs text-slate-300">Check recorded · no further payout will be queued.</p> : d.cycle ? (
        <div className="text-xs text-slate-300 space-y-1">
          <p><span className="font-semibold text-slate-100">{STATE[d.cycle.state] ?? d.cycle.state}</span>
            {d.cycle.state === "pending" && d.cycle.intakeCycle && <> · pause started {day(d.cycle.intakeCycle)}</>}
            {d.cycle.state === "final" && <> · since {day(d.cycle.finalizedCycle)}</>}
            {d.cycle.restarts > 0 && <> · pause restarted {d.cycle.restarts}×</>}
            {" "}· last checked {day(d.cycle.lastCycle)}</p>
          {d.cycle.holdReasons.length > 0 && <ul className="list-disc pl-4 text-amber-200/90">{d.cycle.holdReasons.map(r => <li key={r}>{r}</li>)}</ul>}
        </div>
      ) : <p className="text-xs text-slate-500">Not in a weekly cycle yet.</p>}

      {open.map(u => (
        <div key={u.id} className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-xs space-y-2" data-testid={`pending-update-${u.id}`}>
          <p className="text-amber-200 font-semibold">A newer close email ({when(u.deliveredAt)}) shows different figures.</p>
          <p className="text-slate-300">
            Email: {u.figures.numOrders ?? "?"} orders, {money(u.figures.fundraising)} fundraising, total {money(u.figures.totalDollars)}, closed {day(u.figures.closedAt)}.
            {u.figures.previous && <> Hub had: {u.figures.previous.numOrders ?? "?"} orders, {money(u.figures.previous.fundraising)} fundraising.</>}
          </p>
          <p className="text-slate-400">Close-email figures are not a payout. Accepting replaces this store's order count, totals and closed date; any check draft will restart its one-week pause.</p>
          <div className="flex gap-2">
            <Button size="sm" disabled={decide.isPending} onClick={() => decide.mutate({ id: u.id, decision: "accept" })} className="h-7 bg-[#059669] hover:bg-[#047857] text-white" data-testid={`button-accept-update-${u.id}`}>Accept newer figures</Button>
            <Button size="sm" variant="outline" disabled={decide.isPending} onClick={() => decide.mutate({ id: u.id, decision: "dismiss" })} className="h-7 border-slate-700 text-slate-300" data-testid={`button-dismiss-update-${u.id}`}>Keep current</Button>
          </div>
        </div>
      ))}

      {d.closeEmails.length > 0 && (
        <div className="text-xs text-slate-400">
          <p className="flex items-center gap-1.5 text-slate-300 font-semibold"><Mail size={12} /> Close emails ({d.closeEmails.length})</p>
          <ul className="mt-1 space-y-0.5">{d.closeEmails.map(e => (
            <li key={e.messageId}>{when(e.deliveredAt)} — {e.outcome === "created" ? "created this store" : e.outcome === "updated_from_newer_email" ? "refreshed this store" : e.outcome === "manual_fetch" ? "fetched on request" : "already in the Hub"}</li>
          ))}</ul>
        </div>
      )}
    </div>
  );
}
