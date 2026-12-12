import "./mock-api";
import React from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import FinanceChipplyChecks from "../../src/pages/FinanceChipplyChecks";
import "./styles.css";

// The real production page (AppShell, drawer, dialogs); every request is answered
// by mock-api.ts from synthetic in-memory state, never a live API.
const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false }, mutations: { retry: false } } });
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}><FinanceChipplyChecks /><Toaster /></QueryClientProvider>,
);
