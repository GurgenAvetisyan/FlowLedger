export function redirectToStripeCheckout(value: string): void {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.hostname !== "checkout.stripe.com") {
    throw new Error("Unexpected payment-provider redirect URL");
  }
  window.location.assign(url.toString());
}

export function redirectToSimulatorCheckout(value: string): void {
  const url = new URL(value, window.location.origin);
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.origin !== window.location.origin ||
    !/^\/simulator\/checkout\/cs_sim_[A-Za-z0-9_-]+$/u.test(url.pathname)
  ) {
    throw new Error("Unexpected simulator checkout redirect URL");
  }
  window.location.assign(url.pathname);
}

export function redirectToCryptoCheckout(value: string): void {
  const url = new URL(value, window.location.origin);
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.origin !== window.location.origin ||
    !/^\/crypto\/checkout\/cs_crypto_[A-Za-z0-9_-]+$/u.test(url.pathname)
  ) {
    throw new Error("Unexpected crypto checkout redirect URL");
  }
  window.location.assign(url.pathname);
}
