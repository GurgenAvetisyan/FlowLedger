export async function preloadRoutes(): Promise<void> {
  await Promise.all([
    import("@/pages/login-page"),
    import("@/pages/register-page"),
    import("@/protected-app"),
    import("@/pages/public-checkout-page"),
    import("@/pages/checkout-status-page"),
  ]);
}
