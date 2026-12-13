import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Loader2, Save, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";

type Sender = { address: string; name: string };
const base = `${import.meta.env.BASE_URL}api/mint-ask/admin`;
const KEY = ["mint-ask", "settings"] as const;
const errText = (e: unknown) => (e as { data?: { error?: string } })?.data?.error ?? (e instanceof Error ? e.message : "Request failed");

/** Mint Ask settings: which Mint Printworks address the emails are sent from. */
export function SenderSettings({ onSaved }: { onSaved?: () => void }) {
  const cache = useQueryClient();
  const { toast } = useToast();
  const q = useQuery({ queryKey: KEY, queryFn: () => customFetch<{ sender: Sender }>(`${base}/settings`) });
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");
  useEffect(() => { if (q.data) { setAddress(q.data.sender.address); setName(q.data.sender.name); } }, [q.data]);
  const save = useMutation({
    mutationFn: () => customFetch<{ sender: Sender }>(`${base}/settings`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sender: { address, name } }),
    }),
    onSuccess: (d) => { cache.setQueryData(KEY, d); onSaved?.(); toast({ title: "Sender saved", description: `New sends come from ${d.sender.address}.` }); },
    onError: (e) => toast({ title: "Not saved", description: errText(e), variant: "destructive" }),
  });
  const dirty = !!q.data && (address.trim().toLowerCase() !== q.data.sender.address || name.trim() !== q.data.sender.name);

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3" data-testid="mint-ask-settings">
      <div>
        <h2 className="text-sm font-semibold text-white flex items-center gap-1.5"><Settings2 size={15} className="text-slate-400" /> Mint Ask settings</h2>
        <p className="text-xs text-slate-400 mt-0.5">
          The address must be one Missive can send from, with only one live account in Missive. it@ is not safe: Missive also keeps the old disconnected Bluehost it@ account.
          Records already sent keep their original address for replies and confirmations.
        </p>
      </div>
      {q.isLoading ? <Loader2 size={16} className="animate-spin text-slate-400" /> : q.isError ? <p className="text-xs text-red-300">Could not load settings.</p> : (
        <form className="flex gap-2 flex-wrap items-end" onSubmit={(e) => { e.preventDefault(); if (dirty) save.mutate(); }}>
          <label className="text-xs text-slate-400 space-y-1 flex-1 min-w-[220px]">
            <span>Send from address</span>
            <Input value={address} onChange={(e) => setAddress(e.target.value)} className="bg-slate-950 border-slate-700 text-white" data-testid="input-mint-ask-sender" />
          </label>
          <label className="text-xs text-slate-400 space-y-1 flex-1 min-w-[180px]">
            <span>Sender name</span>
            <Input value={name} onChange={(e) => setName(e.target.value)} className="bg-slate-950 border-slate-700 text-white" />
          </label>
          <Button type="submit" disabled={!dirty || save.isPending} className="bg-emerald-600 hover:bg-emerald-700 text-white">
            {save.isPending ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : <Save size={14} className="mr-1.5" />} Save
          </Button>
        </form>
      )}
    </div>
  );
}
