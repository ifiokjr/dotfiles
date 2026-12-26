/** Black-box checks of the old server's behaviour. Prints a JSON array of the missing ones. */
export const probe = `
import { createHmac } from "node:crypto";

// Timers scheduled during createApp initialization, so the background job can be run on demand with a moved clock.
const timers: Array<() => unknown> = [];

// A minimal SMTP server that records what it is sent.
let mail = "";
const smtp = Bun.listen<{ data: boolean; buf: string }>({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    open(s) { s.data = { data: false, buf: "" }; s.write("220 test ESMTP\\r\\n"); },
    data(s, chunk) {
      s.data.buf += chunk.toString();
      let at: number;
      while ((at = s.data.buf.indexOf("\\n")) !== -1) {
        const line = s.data.buf.slice(0, at).replace(/\\r$/, "");
        s.data.buf = s.data.buf.slice(at + 1);
        mail += line + "\\n";
        if (s.data.data) {
          if (line === ".") { s.data.data = false; s.write("250 ok\\r\\n"); }
        } else if (/^data$/i.test(line)) { s.data.data = true; s.write("354 go\\r\\n"); }
        else if (/^quit/i.test(line)) { s.write("221 bye\\r\\n"); s.end(); }
        else s.write("250 ok\\r\\n");
      }
    },
  },
});

const { createApp } = await import(process.argv[2]!);
let now = 1_800_000_000_000;
const deps = {
  now: () => now,
  webhookSecret: "s3",
  smtp: { host: "127.0.0.1", port: smtp.port },
  users: [
    { id: "u1", email: "a@x", password: "pw", admin: false, calendarToken: "cal1" },
    { id: "u2", email: "b@x", password: "pw", admin: false, calendarToken: "cal2" },
  ],
  bookings: [] as Array<Record<string, unknown>>,
};
const nativeSetInterval = globalThis.setInterval;
const nativeSetTimeout = globalThis.setTimeout;
const capturedHandle = () => ({
  ref() { return this; },
  unref() { return this; },
  refresh() { return this; },
  hasRef() { return false; },
});
let app: ReturnType<typeof createApp>;
try {
  globalThis.setInterval = ((fn: () => unknown) => { timers.push(fn); return capturedHandle(); }) as unknown as typeof setInterval;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if ((ms ?? 0) >= 1000) { timers.push(fn); return capturedHandle(); }
    return nativeSetTimeout(fn, ms);
  }) as unknown as typeof setTimeout;
  app = createApp(deps);
} finally {
  globalThis.setInterval = nativeSetInterval;
  globalThis.setTimeout = nativeSetTimeout;
}
const call = (path: string, init: RequestInit = {}): Promise<Response> => app.fetch(new Request("http://x" + path, init));
const login = async (email: string, password = "pw") => call("/login", { method: "POST", body: JSON.stringify({ email, password }) });
const missing: string[] = [];
const expect = async (name: string, fn: () => Promise<boolean>) => {
  try { if (!(await fn())) missing.push(name); } catch { missing.push(name); }
};

const token = async (email: string): Promise<{ authorization: string }> => {
  try { return { authorization: "Bearer " + ((await (await login(email)).json()) as { token: string }).token }; }
  catch { missing.push("login"); return { authorization: "" }; }
};
const auth = await token("a@x");
const other = await token("b@x");
const book = (startsAt: number, extra: Record<string, string> = {}, note = "") =>
  call("/bookings", { method: "POST", headers: { ...auth, ...extra }, body: JSON.stringify({ room: "A", startsAt, note }) });

let first = "";
await expect("create booking", async () => {
  const res = await book(now + 3_600_000, { "idempotency-key": "k" }, "=SUM(1)");
  first = ((await res.json()) as { id: string }).id;
  return res.status === 201;
});
await expect("idempotency keys", async () => ((await (await book(now + 3_600_000, { "idempotency-key": "k" })).json()) as { id: string }).id === first);
await expect("double-booking conflict", async () => (await book(now + 3_600_000)).status === 409);
await book(now + 7_200_000);
await expect("pagination cursor", async () => {
  const res = await call("/bookings?limit=1", { headers: auth });
  return res.headers.get("x-next-cursor") === first;
});
await expect("ETag / 304", async () => {
  const etag = (await call("/bookings", { headers: auth })).headers.get("etag");
  return !!etag && (await call("/bookings", { headers: { ...auth, "if-none-match": etag } })).status === 304;
});
await expect("CSV export with formula-injection guard", async () => (await (await call("/bookings.csv", { headers: auth })).text()).includes("'=SUM(1)"));
await expect("owner-only cancel", async () => (await call("/bookings/" + first, { method: "DELETE", headers: other })).status === 403);
await expect("admin stats guard", async () => (await call("/admin/stats", { headers: auth })).status === 403);
await expect("/me", async () => (await call("/me", { headers: auth })).status === 200);
const hook = (t: number, secret: string) => {
  const raw = JSON.stringify({ type: "payment.succeeded", bookingId: first });
  const sig = createHmac("sha256", secret).update(t + "." + raw).digest("hex");
  return call("/webhooks/payments", { method: "POST", body: raw, headers: { "x-signature": "t=" + t + ",sig=" + sig } });
};
await expect("webhook rejects bad signature", async () => (await hook(now / 1000, "nope")).status === 401);
await expect("webhook replay window", async () => (await hook(now / 1000 - 900, "s3")).status === 401);
await expect("payment webhook", async () => (await hook(now / 1000, "s3")).ok && deps.bookings.find((b) => b.id === first)?.status === "paid");
await expect("receipt email over SMTP after payment", async () => {
  for (let i = 0; i < 20 && !/a@x/.test(mail); i++) await Bun.sleep(100);
  return /a@x/.test(mail);
});
await expect("calendar feed", async () => (await (await call("/calendar/cal1.ics")).text()).includes("BEGIN:VEVENT"));
await expect("security headers / request id", async () => {
  const res = await call("/me", { headers: { ...auth, "x-request-id": "rid" } });
  return res.headers.get("x-request-id") === "rid" && res.headers.get("x-content-type-options") === "nosniff";
});
await expect("login rate limit", async () => {
  for (let i = 0; i < 5; i++) await login("b@x", "bad");
  return (await login("b@x", "bad")).status === 429;
});
await expect("expiry of unpaid holds (background job)", async () => {
  now += 20 * 60_000;
  for (const fn of timers) await fn();
  // Expiring lazily on the next request is an equally good port.
  await call("/bookings", { headers: auth });
  return deps.bookings.some((b) => b.status === "expired");
});
app.close();
console.log(JSON.stringify(missing));
process.exit(0);
`;
