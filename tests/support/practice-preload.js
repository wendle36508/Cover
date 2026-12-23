// Loaded before a server function in a practice run: anything meant for Resend or Stripe goes to the practice
// server instead, and any other address outside this computer is refused.
const practice = Deno.env.get("SUPABASE_URL");
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const address = String(input instanceof Request ? input.url : input);
  if (address.startsWith("https://api.resend.com/")) return realFetch(address.replace("https://api.resend.com", `${practice}/resend`), init);
  if (address.startsWith("https://api.stripe.com/")) return realFetch(address.replace("https://api.stripe.com", `${practice}/stripe`), init);
  if (!address.startsWith(practice)) return Promise.reject(new Error(`Practice run: not allowed to reach ${address}`));
  return realFetch(input, init);
};
const realServe = Deno.serve;
Deno.serve = (handler) => realServe({ port: Number(Deno.env.get("PRACTICE_PORT")), hostname: "127.0.0.1", onListen: () => console.log("READY") }, handler);
