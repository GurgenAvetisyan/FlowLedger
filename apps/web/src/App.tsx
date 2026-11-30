import { lazy, Suspense } from "react";
import { Route, Routes } from "react-router-dom";
import { ProtectedRoute, PublicOnlyRoute, SessionLoading } from "@/lib/auth";

const LoginPage = lazy(() => import("@/pages/login-page"));
const RegisterPage = lazy(() => import("@/pages/register-page"));
const ProtectedApp = lazy(() => import("@/protected-app"));

export function App() {
  return (
    <Suspense fallback={<SessionLoading />}>
      <Routes>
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
