import { useMutation, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { Loader2, MailSearch } from "lucide-react";

type Result = {
  outcome: "filled" | "pending_review" | "already_up_to_date" | "not_found";
  filled: string[]; differing: string[];
  email: { subject: string; deliveredAt: string } | null;
  skipped: Array<{ subject: string; deliveredAt: string | null; reason: string }>;
  conversationsChecked: number;
  searchedAllMailboxesBackTo?: string | null;
};
const LABEL: Record<string, string> = {
  orgContact: "org contact", storeAdmin: "store admin", closedAt: "closed date", numOrders: "orders",
  numProducts: "products", totalDollars: "total", fundraising: "fundraising",
};
const list = (k: string[]) => k.map(x => LABEL[x] ?? x).join(", ");
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric" });

/**
 * Store page: find this store's newest Chipply close email in Missive (exact Sales ID)
 * and fill empty store details. Different existing values wait for review instead.
 */
export function FetchCloseEmailButton({ storeId, hasSalesId, invalidateKeys }: { storeId: string; hasSalesId: boolean; invalidateKeys: ReadonlyArray<readonly unknown[]> }) {
  const cache = useQueryClient();
  const { toast } = useToast();
  const m = useMutation({
    mutationFn: () => customFetch<Result>(`${import.meta.env.BASE_URL}api/chipply/stores/${storeId}/fetch-close-email`, { method: "POST" }),
    onSuccess: (r) => {
      for (const k of invalidateKeys) cache.invalidateQueries({ queryKey: k });
      cache.invalidateQueries({ queryKey: ["chipply-store-check-cycle", storeId] });
      const from = r.email ? `From the close email of ${day(r.email.deliveredAt)}.` : "";
      if (r.outcome === "filled") toast({ title: "Store details filled", description: `${from} Filled: ${list(r.filled)}.${r.differing.length ? ` Different values (${list(r.differing)}) are waiting for review below.` : ""}` });
      else if (r.outcome === "pending_review") toast({ title: "Newer figures need review", description: `${from} Different values (${list(r.differing)}) are waiting for review below; nothing was overwritten.` });
      else if (r.outcome === "already_up_to_date") toast({ title: "Already up to date", description: `${from} The store already matches it.` });
      else toast({
        title: "No close email found", variant: "destructive",
        description: r.skipped.length ? `Close emails were found but couldn't be used: ${r.skipped[0].reason}`
          : `No Chipply close email with this store's Sales ID was found in the Merch Payouts label${r.searchedAllMailboxesBackTo ? ` or in any inbox back to ${day(r.searchedAllMailboxesBackTo)}` : " or in any inbox"}. For an older store, add the Merch Payouts label to its close email in Missive and try again, or paste the email.`,
      });
    },
    onError: (e) => toast({ title: "Fetch failed", description: (e as { data?: { error?: string } })?.data?.error ?? "Request failed", variant: "destructive" }),
  });
  return (
    <Button variant="outline" size="sm" disabled={!hasSalesId || m.isPending} onClick={() => m.mutate()}
      title={hasSalesId ? "Find this store's newest close email in Missive and fill empty details" : "Add the Chipply Sales ID first"}
      className="border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white" data-testid="button-fetch-close-email">
      {m.isPending ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : <MailSearch size={14} className="mr-1.5" />} Fetch close email
    </Button>
  );
}
