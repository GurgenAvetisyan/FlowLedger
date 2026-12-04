import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import type { ReactNode } from "react";
import { Route, Routes, useLocation } from "react-router-dom";
import { AppShell } from "@/components/layout/app-shell";
import { DashboardPage } from "@/pages/dashboard-page";
import { AiInsightsPage } from "@/pages/ai-insights-page";
import { CryptoPage } from "@/pages/crypto-page";
import { CustomersPage } from "@/pages/customers-page";
import { NotFoundPage } from "@/pages/not-found-page";
import { OperationsConsolePage } from "@/pages/operations-console-page";
import { SettingsPage } from "@/pages/settings-page";
import { TransactionsPage } from "@/pages/transactions-page";
import { PaymentLinksPage } from "@/pages/payment-links-page";

function PageTransition({ page }: { page: ReactNode }) {
  const reduceMotion = useReducedMotion();
  return (
    <motion.div
      initial={reduceMotion ? false : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={reduceMotion ? undefined : { opacity: 0, y: -4 }}
      transition={{ duration: reduceMotion ? 0 : 0.18 }}
    >
      {page}
    </motion.div>
  );
}

export default function ProtectedApp() {
  const location = useLocation();
  return (
    <AnimatePresence mode="wait">
      <Routes location={location} key={location.pathname}>
        <Route element={<AppShell />}>
          <Route index element={<PageTransition page={<DashboardPage />} />} />
          <Route path="transactions" element={<PageTransition page={<TransactionsPage />} />} />
          <Route path="payment-links" element={<PageTransition page={<PaymentLinksPage />} />} />
          <Route path="customers" element={<PageTransition page={<CustomersPage />} />} />
          <Route path="crypto" element={<PageTransition page={<CryptoPage />} />} />
          <Route path="ai-insights" element={<PageTransition page={<AiInsightsPage />} />} />
          <Route path="operations" element={<PageTransition page={<OperationsConsolePage />} />} />
          <Route path="settings" element={<PageTransition page={<SettingsPage />} />} />
          <Route path="*" element={<PageTransition page={<NotFoundPage />} />} />
        </Route>
      </Routes>
    </AnimatePresence>
  );
}
