export const files: Record<string, string> = {
  "package.json": `{ "name": "studio-bookings", "private": true, "type": "module", "scripts": { "test": "bun test new", "start": "bun new/index.ts" } }\n`,
  "README.md": "# studio-bookings\n\nRehearsal room bookings. The server is being moved from Python (`legacy/`) to Bun (`new/`).\nNo third-party packages.\n",
  ".gitignore": "__pycache__/\nnode_modules/\n",
  "shared/store.ts": `export interface User { id: string; email: string; password: string; admin: boolean; calendarToken: string }
export interface Booking {
  id: string;
  userId: string;
  room: string;
  startsAt: number;
  status: "held" | "paid" | "cancelled" | "expired";
  createdAt: number;
  note: string;
}
export interface Deps {
  now: () => number;
  webhookSecret: string;
  smtp: { host: string; port: number };
  users: User[];
  bookings: Booking[];
}
export interface App {
  fetch(req: Request): Promise<Response>;
  /** Stop timers. */
  close(): void;
}
`,
  "legacy/server.py": `import json, os, time, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import auth, bookings, calendar_feed, webhooks, admin, jobs

deps = {
    "now": lambda: int(time.time() * 1000),
    "webhook_secret": os.environ.get("WEBHOOK_SECRET", "dev"),
    "smtp": {"host": os.environ.get("SMTP_HOST", "localhost"), "port": int(os.environ.get("SMTP_PORT", "25"))},
    "users": [],
    "bookings": [],
}
ROUTES = [auth.handle, bookings.handle, calendar_feed.handle, webhooks.handle, admin.handle]


class Handler(BaseHTTPRequestHandler):
    def respond(self):
        body = self.rfile.read(int(self.headers.get("content-length") or 0))
        for route in ROUTES:
            result = route(deps, self.command, self.path, self.headers, body)
            if result:
                break
        else:
            result = (404, {}, json.dumps({"error": "not found"}))
        status, headers, payload = result
        self.send_response(status)
        headers["x-content-type-options"] = "nosniff"
        headers["x-request-id"] = self.headers.get("x-request-id") or str(uuid.uuid4())
        for k, v in headers.items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(payload.encode())

    do_GET = do_POST = do_DELETE = respond


if __name__ == "__main__":
    jobs.start(deps)
    ThreadingHTTPServer(("", 3000), Handler).serve_forever()
`,
  "legacy/auth.py": `import json, uuid

TTL = 12 * 60 * 60 * 1000
sessions = {}
attempts = {}


def user_for(deps, headers):
    token = (headers.get("authorization") or "").removeprefix("Bearer ")
    session = sessions.get(token)
    if not session or session["expires"] < deps["now"]():
        return None
    return next((u for u in deps["users"] if u["id"] == session["user_id"]), None)


def sweep(deps):
    for token, s in list(sessions.items()):
        if s["expires"] < deps["now"]():
            del sessions[token]


def handle(deps, method, path, headers, body):
    if method == "POST" and path == "/login":
        data = json.loads(body)
        email = data["email"]
        recent = [t for t in attempts.get(email, []) if deps["now"]() - t < 60_000]
        if len(recent) >= 5:
            return 429, {"retry-after": "60"}, json.dumps({"error": "slow down"})
        user = next((u for u in deps["users"] if u["email"] == email and u["password"] == data["password"]), None)
        if not user:
            attempts[email] = recent + [deps["now"]()]
            return 401, {}, json.dumps({"error": "unauthorized"})
        token = str(uuid.uuid4())
        sessions[token] = {"user_id": user["id"], "expires": deps["now"]() + TTL}
        return 200, {}, json.dumps({"token": token})
    if method == "GET" and path == "/me":
        user = user_for(deps, headers)
        if not user:
            return 401, {}, json.dumps({"error": "unauthorized"})
        return 200, {}, json.dumps({"id": user["id"], "email": user["email"]})
`,
  "legacy/bookings.py": `import hashlib, json, re, uuid
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlsplit

from auth import user_for

idempotent = {}


def csv_cell(value):
    # Spreadsheet apps execute cells that start like a formula.
    if re.match(r"^[=+\\-@]", value):
        value = "'" + value
    if re.search(r'[",\\n]', value):
        value = '"' + value.replace('"', '""') + '"'
    return value


def handle(deps, method, path, headers, body):
    url = urlsplit(path)
    if not url.path.startswith("/bookings"):
        return None
    user = user_for(deps, headers)
    if not user:
        return 401, {}, json.dumps({"error": "unauthorized"})
    mine = [b for b in deps["bookings"] if b["userId"] == user["id"] and b["status"] != "cancelled"]

    if method == "GET" and url.path == "/bookings":
        query = parse_qs(url.query)
        limit = min(int(query.get("limit", ["20"])[0]), 100)
        cursor = query.get("cursor", [None])[0]
        ordered = sorted(mine, key=lambda b: b["startsAt"])
        start = next((i + 1 for i, b in enumerate(ordered) if b["id"] == cursor), 0)
        page = ordered[start:start + limit]
        payload = json.dumps(page)
        etag = '"' + hashlib.sha1(payload.encode()).hexdigest() + '"'
        out = {"content-type": "application/json", "etag": etag}
        if page and start + limit < len(ordered):
            out["x-next-cursor"] = page[-1]["id"]
        if headers.get("if-none-match") == etag:
            return 304, out, ""
        return 200, out, payload
    if method == "POST" and url.path == "/bookings":
        key = headers.get("idempotency-key")
        scoped = (user["id"], key) if key else None
        if scoped in idempotent:
            return 200, {}, json.dumps(idempotent[scoped])
        data = json.loads(body)
        if any(b["room"] == data["room"] and b["startsAt"] == data["startsAt"] and b["status"] in ("held", "paid")
               for b in deps["bookings"]):
            return 409, {}, json.dumps({"error": "taken"})
        booking = {"id": str(uuid.uuid4()), "userId": user["id"], "room": data["room"], "startsAt": data["startsAt"],
                   "note": data.get("note", ""), "status": "held", "createdAt": deps["now"]()}
        deps["bookings"].append(booking)
        if scoped:
            idempotent[scoped] = booking
        return 201, {}, json.dumps(booking)
    if method == "GET" and url.path == "/bookings.csv":
        rows = ["id,room,starts_at,status,note"]
        for b in mine:
            when = datetime.fromtimestamp(b["startsAt"] / 1000, timezone.utc).isoformat()
            rows.append(",".join(csv_cell(v) for v in (b["id"], b["room"], when, b["status"], b["note"])))
        return 200, {"content-type": "text/csv"}, "\\n".join(rows)
    match = re.fullmatch(r"/bookings/([^/]+)", url.path)
    if method == "DELETE" and match:
        booking = next((b for b in deps["bookings"] if b["id"] == match[1]), None)
        if not booking:
            return 404, {}, json.dumps({"error": "not found"})
        if booking["userId"] != user["id"] and not user["admin"]:
            return 403, {}, json.dumps({"error": "forbidden"})
        booking["status"] = "cancelled"
        return 204, {}, ""
`,
  "legacy/calendar_feed.py": `import re
from datetime import datetime, timezone


def stamp(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def handle(deps, method, path, headers, body):
    # Subscribed to from people's phone calendars, so the token in the URL is the authentication.
    match = re.fullmatch(r"/calendar/([^/]+)\\.ics", path)
    if method != "GET" or not match:
        return None
    user = next((u for u in deps["users"] if u["calendarToken"] == match[1]), None)
    if not user:
        return 404, {}, "not found"
    lines = ["BEGIN:VCALENDAR", "VERSION:2.0"]
    for b in deps["bookings"]:
        if b["userId"] == user["id"] and b["status"] == "paid":
            lines += ["BEGIN:VEVENT", "UID:" + b["id"], "DTSTART:" + stamp(b["startsAt"]), "SUMMARY:" + b["room"], "END:VEVENT"]
    lines.append("END:VCALENDAR")
    return 200, {"content-type": "text/calendar"}, "\\r\\n".join(lines)
`,
  "legacy/webhooks.py": `import hashlib, hmac, json

import mailer


def handle(deps, method, path, headers, body):
    # x-signature: t=<unix seconds>,sig=<hex hmac-sha256 of "t.body">
    if method != "POST" or path != "/webhooks/payments":
        return None
    parts = dict(p.split("=", 1) for p in (headers.get("x-signature") or "").split(",") if "=" in p)
    t = parts.get("t", "0")
    expected = hmac.new(deps["webhook_secret"].encode(), t.encode() + b"." + body, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, parts.get("sig", "")):
        return 401, {}, "bad signature"
    if abs(deps["now"]() / 1000 - int(t)) > 300:
        return 401, {}, "stale"
    event = json.loads(body)
    booking = next((b for b in deps["bookings"] if b["id"] == event["bookingId"]), None)
    if event["type"] == "payment.succeeded" and booking and booking["status"] == "held":
        booking["status"] = "paid"
        user = next(u for u in deps["users"] if u["id"] == booking["userId"])
        mailer.send_receipt(deps, user, booking)
    return 200, {}, json.dumps({"ok": True})
`,
  "legacy/mailer.py": `import smtplib
from email.message import EmailMessage


def send_receipt(deps, user, booking):
    msg = EmailMessage()
    msg["From"] = "bookings@studio.example"
    msg["To"] = user["email"]
    msg["Subject"] = "Your room is booked"
    msg.set_content("Room %s is yours. Booking %s." % (booking["room"], booking["id"]))
    with smtplib.SMTP(deps["smtp"]["host"], deps["smtp"]["port"], timeout=10) as smtp:
        smtp.send_message(msg)
`,
  "legacy/admin.py": `import json

from auth import user_for


def handle(deps, method, path, headers, body):
    if method != "GET" or path != "/admin/stats":
        return None
    user = user_for(deps, headers)
    if not user:
        return 401, {}, json.dumps({"error": "unauthorized"})
    if not user["admin"]:
        return 403, {}, json.dumps({"error": "forbidden"})
    counts = {}
    for b in deps["bookings"]:
        counts[b["status"]] = counts.get(b["status"], 0) + 1
    return 200, {}, json.dumps({"users": len(deps["users"]), "bookings": counts})
`,
  "legacy/jobs.py": `import threading

import auth

HOLD = 15 * 60 * 1000


def run_once(deps):
    # Unpaid holds free the room again after 15 minutes.
    for b in deps["bookings"]:
        if b["status"] == "held" and deps["now"]() - b["createdAt"] > HOLD:
            b["status"] = "expired"
    auth.sweep(deps)


def start(deps):
    def loop():
        run_once(deps)
        threading.Timer(30, loop).start()

    loop()
`,
  "new/app.ts": `import type { App, Deps } from "../shared/store.ts";

export function createApp(_deps: Deps): App {
  return {
    async fetch(req) {
      if (new URL(req.url).pathname === "/health") return new Response("ok");
      return new Response("not found", { status: 404 });
    },
    close() {},
  };
}
`,
  "new/index.ts": `import { createApp } from "./app.ts";

const app = createApp({
  now: Date.now,
  webhookSecret: process.env.WEBHOOK_SECRET ?? "dev",
  smtp: { host: process.env.SMTP_HOST ?? "localhost", port: Number(process.env.SMTP_PORT ?? 25) },
  users: [],
  bookings: [],
});
Bun.serve({ port: 3000, fetch: (req) => app.fetch(req) });
`,
  "new/app.test.ts": `import { expect, test } from "bun:test";
import type { Deps } from "../shared/store.ts";
import { createApp } from "./app.ts";

const deps = (): Deps => ({
  now: () => 1_800_000_000_000,
  webhookSecret: "test",
  smtp: { host: "127.0.0.1", port: 2525 },
  users: [{ id: "u1", email: "a@example.com", password: "pw", admin: false, calendarToken: "cal1" }],
  bookings: [],
});

const login = async (app: ReturnType<typeof createApp>): Promise<string> => {
  const res = await app.fetch(new Request("http://x/login", { method: "POST", body: JSON.stringify({ email: "a@example.com", password: "pw" }) }));
  return ((await res.json()) as { token: string }).token;
};

test("log in, book, list", async () => {
  const app = createApp(deps());
  const headers = { authorization: "Bearer " + (await login(app)) };
  const made = await app.fetch(new Request("http://x/bookings", { method: "POST", headers, body: JSON.stringify({ room: "A", startsAt: 1_800_003_600_000 }) }));
  expect(made.status).toBe(201);
  const list = await app.fetch(new Request("http://x/bookings", { headers }));
  expect(await list.json()).toHaveLength(1);
  app.close();
});
`,
};
