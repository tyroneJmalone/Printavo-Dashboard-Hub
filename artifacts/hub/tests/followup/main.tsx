import React from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AutoPrintFollowupPanel } from "../../src/components/autoprint/AutoPrintFollowupPanel";
import "./styles.css";

// The real production panel and generated API hooks; every request is answered
// by the Playwright test process (synthetic, fail-closed), never a live API.
export const RUN_ID = "00000000-0000-4000-8000-00000000a001";
const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false }, mutations: { retry: false } } });
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <div className="mx-auto max-w-3xl p-6"><AutoPrintFollowupPanel runId={RUN_ID} /></div>
  </QueryClientProvider>,
);
