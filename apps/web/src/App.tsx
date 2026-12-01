import { lazy, Suspense } from "react";
import { Route, Routes } from "react-router-dom";
import { ProtectedRoute, PublicOnlyRoute, SessionLoading } from "@/lib/auth";

const LoginPage = lazy(() => import("@/pages/login-page"));
const RegisterPage = lazy(() => import("@/pages/register-page"));
const ProtectedApp = lazy(() => import("@/protected-app"));
const PublicCheckoutPage = lazy(() => import("@/pages/public-checkout-page"));
const CheckoutStatusPage = lazy(() => import("@/pages/checkout-status-page"));
const SimulatorCheckoutPage = lazy(() => import("@/pages/simulator-checkout-page"));
const CryptoCheckoutPage = lazy(() => import("@/pages/crypto-checkout-page"));

export function App() {
  return (
    <Suspense fallback={<SessionLoading />}>
      <Routes>
        <Route path="/pay/:token" element={<PublicCheckoutPage />} />
        <Route path="/checkout/:token/status" element={<CheckoutStatusPage />} />
        <Route path="/simulator/checkout/:sessionId" element={<SimulatorCheckoutPage />} />
        <Route path="/crypto/checkout/:sessionId" element={<CryptoCheckoutPage />} />
        <Route element={<PublicOnlyRoute />}>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
        </Route>
        <Route element={<ProtectedRoute />}>
          <Route path="*" element={<ProtectedApp />} />
        </Route>
      </Routes>
    </Suspense>
  );
}
