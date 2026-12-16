import "./mock";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useLocation } from "wouter";
import Stores from "@/pages/ChipplyStores";
import Checks from "@/pages/FinanceChipplyChecks";
import "../chipply-checks/styles.css";
import { run } from "./run";

const client = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});
function Pages() {
  const [path] = useLocation();
  return path === "/finance/chipply-checks" ? <Checks /> : <Stores />;
}
history.replaceState(null, "", "/chipply");
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <Pages />
  </QueryClientProvider>,
);
const result = document.querySelector("output")!;
run().then(
  () => {
    result.textContent = `PASS ${innerWidth} × ${innerHeight}: filter, sort, queue, navigation, reason, single-row removal`;
  },
  (error) => {
    result.textContent = `FAIL: ${error.message}`;
    console.error(error);
  },
);
