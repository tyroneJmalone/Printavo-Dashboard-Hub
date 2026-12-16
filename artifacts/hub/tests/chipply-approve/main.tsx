import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import FinanceChipplyChecks from "../../src/pages/FinanceChipplyChecks";
import { Toaster } from "@/components/ui/toaster";
import "./styles.css";

// The real Finance → Chipply Checks page and its fetches; every request is
// answered by the Playwright test process (synthetic, fail-closed), never a live API.
const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false }, mutations: { retry: false } } });
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <FinanceChipplyChecks />
    <Toaster />
  </QueryClientProvider>,
);
