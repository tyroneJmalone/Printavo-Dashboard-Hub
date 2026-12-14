import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { Loader2, Settings2 } from "lucide-react";

/**
 * Published Hub only: choose the bank and expense accounts for Chipply checks
 * from the LIVE company's account list. Nothing is guessed; until both are
 * chosen, writes stay off. Saving needs the approval permission.
 */
type Settings = {
  environment: "production";
  settings: { bankAccountId: string; bankAccountName: string; expenseAccountId: string; expenseAccountName: string; setBy: string; setAt: string } | null;
  notesFormat: string[];
  amountCeiling: string; batchesEnabled: boolean; writes: { enabled: boolean; reason: string | null };
  bankAccounts: { id: string; name: string }[];
  expenseAccounts: { id: string; name: string; type: string | null }[];
};

export function ChipplyChecksSettings({ base, invalidateKey }: { base: string; invalidateKey: readonly unknown[] }) {
  const cache = useQueryClient();
  const { toast } = useToast();
  const key = [...invalidateKey, "settings"];
  const q = useQuery({ queryKey: key, queryFn: () => customFetch<Settings>(`${base}/settings`) });
  const [bank, setBank] = useState<string>("");
  const [expense, setExpense] = useState<string>("");
  const save = useMutation({
    mutationFn: () => customFetch(`${base}/settings`, { method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bankAccountId: bank || q.data?.settings?.bankAccountId, expenseAccountId: expense || q.data?.settings?.expenseAccountId }) }),
    onSuccess: () => { toast({ title: "Accounts saved" }); setBank(""); setExpense(""); cache.invalidateQueries({ queryKey: invalidateKey }); },
    onError: (e) => toast({ title: "Not saved", description: (e as { data?: { error?: string } })?.data?.error ?? "Request failed", variant: "destructive" }),
  });
  const d = q.data;
  const sel = "w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1.5 text-sm text-slate-100";
  return (
    <details className="bg-slate-900 border border-slate-800 rounded-xl" data-testid="panel-checks-settings" open={!!d && !d.settings}>
      <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-white flex items-center gap-2">
        <Settings2 size={15} className="text-[#059669]" /> Check settings
        <span className="text-[11px] font-normal text-slate-500">
          {d?.settings ? `${d.settings.bankAccountName} → ${d.settings.expenseAccountName}` : "accounts not chosen"}
        </span>
      </summary>
      <div className="px-4 pb-4 space-y-3 text-sm">
        {q.isLoading ? <p className="text-slate-400 flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> Reading accounts from QuickBooks…</p>
          : q.isError || !d ? <p className="text-red-300">Could not read the QuickBooks account list.</p> : (
          <>
            <div className="grid sm:grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-xs text-slate-400">Bank account (checks are drawn from)</span>
                <select className={sel} value={bank || d.settings?.bankAccountId || ""} onChange={e => setBank(e.target.value)} data-testid="select-bank-account">
                  <option value="" disabled>Choose…</option>
                  {d.bankAccounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-xs text-slate-400">Expense account (fundraiser payouts)</span>
                <select className={sel} value={expense || d.settings?.expenseAccountId || ""} onChange={e => setExpense(e.target.value)} data-testid="select-expense-account">
                  <option value="" disabled>Choose…</option>
                  {d.expenseAccounts.map(a => <option key={a.id} value={a.id}>{a.name}{a.type ? ` (${a.type})` : ""}</option>)}
                </select>
              </label>
            </div>
            <div className="flex items-center gap-3 flex-wrap">
              <Button disabled={save.isPending || (!bank && !expense) || !(bank || d.settings?.bankAccountId) || !(expense || d.settings?.expenseAccountId)}
                onClick={() => save.mutate()} className="bg-[#059669] hover:bg-[#047857] text-white" data-testid="button-save-check-accounts">
                {save.isPending && <Loader2 size={14} className="mr-1.5 animate-spin" />} Save accounts
              </Button>
              {d.settings && <span className="text-xs text-slate-500">Last set by {d.settings.setBy}</span>}
            </div>
            <ul className="text-xs text-slate-400 space-y-0.5">
              <li>Per-check limit: ${d.amountCeiling} — larger payouts are held.</li>
              <li>Batches: {d.batchesEnabled ? "on" : "off"}. QuickBooks writes: {d.writes.enabled ? "on" : `off — ${d.writes.reason}`}. Switch it in Settings → QuickBooks.</li>
            </ul>
            <div className="text-xs text-slate-400">
              <p className="font-semibold text-slate-300">Store Notes lines the draft reads (Sales → Chipply Stores):</p>
              <pre className="mt-1 whitespace-pre-wrap rounded-md bg-slate-950 border border-slate-800 p-2 text-[11px]">{d.notesFormat.join("\n")}</pre>
            </div>
          </>
        )}
      </div>
    </details>
  );
}
