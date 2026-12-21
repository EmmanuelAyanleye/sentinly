// A tiny in-memory bookings app with a few holes, for testing the run engine.
// Not one of the demos: just enough to see each kind of try happen.
//
// Holes: GET /api/bookings/{id} has no owner check, GET /api/users/{id}
// shows anyone's email, and a comment is loaded by its own id whatever
// booking is in the path. For the extra passes: search looks through every
// booking, PATCH /api/me saves a role, the admin check is case-sensitive
// while routes aren't, a note is saved before the owner check, and file
// links open for anyone, and a create in capitals works signed out. Everything else checks the owner. Staff may act on
// every booking.
import { randomBytes } from "node:crypto";
import { sendJson, startServer } from "./helpers.js";

interface User {
  id: number;
  email: string;
  password: string;
  role: string;
}
interface Booking {
  id: number;
  user_id: number;
  note: string;
  status: string;
}
interface Comment {
  id: number;
  booking_id: number;
  text: string;
}

export interface FakeBookings {
  url: string;
  users: User[];
  bookings: Booking[];
  comments: Comment[];
  requests: string[];
  /** Every sign-in token the app handed out. */
  tokens: Map<string, number>;
  close: () => Promise<void>;
}

export async function startFakeBookings(): Promise<FakeBookings> {
  const users: User[] = [{ id: 1, email: "admin@demo.local", password: "admin-pass", role: "admin" }];
  // One booking Sentinly didn't make, so ids seen in a list can be tried.
  const bookings: Booking[] = [{ id: 900, user_id: 1, note: "seeded", status: "active" }];
  const comments: Comment[] = [];
  const tokens = new Map<string, number>();
  const remindersSeen = new Set<number>();
  const historySeen = new Set<string>();
  const requests: string[] = [];
  let next = 1;

  const server = await startServer((req, res, raw) => {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    const method = req.method ?? "GET";
    requests.push(`${method} ${req.url}`);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const token = req.headers.authorization?.replace(/^Bearer /, "");
    const me = token ? users.find((u) => u.id === tokens.get(token)) : undefined;
    const canSee = (b: Booking) => me !== undefined && (b.user_id === me.id || me.role !== "customer");
    let m: RegExpExecArray | null;

    if (path === "/health") return sendJson(res, 200, { ok: true });
    if ((m = /^\/files\/booking-(\d+)\.txt$/.exec(path)) && method === "GET") {
      // HOLE: file links open for anyone.
      const b = bookings.find((x) => x.id === Number(m![1]));
      return b ? sendJson(res, 200, { text: `file of ${b.note}` }) : sendJson(res, 404, {});
    }
    if (path === "/api/signup" && method === "POST") {
      const user = { id: users.length + 1, email: String(body.email), password: String(body.password), role: "customer" };
      users.push(user);
      return sendJson(res, 201, { id: user.id });
    }
    if (path === "/api/login" && method === "POST") {
      const user = users.find((u) => u.email === body.email && u.password === body.password);
      if (!user) return sendJson(res, 401, {});
      const t = randomBytes(6).toString("hex");
      tokens.set(t, user.id);
      return sendJson(res, 200, { access_token: t });
    }
    if ((m = /^\/api\/admin\/users\/(\d+)$/.exec(path)) && method === "PATCH") {
      if (me?.role !== "admin") return sendJson(res, 403, {});
      users.find((u) => u.id === Number(m![1]))!.role = String(body.role);
      return sendJson(res, 200, {});
    }
    if (path === "/login" && (method === "GET" || method === "HEAD")) {
      // A sign-in page, the same for everyone: a 2xx that counts as a refusal.
      return res.writeHead(200, { "Content-Type": "text/html" }).end('<form method="post"><input type="password" name="password"></form>');
    }
    if (path === "/API/BOOKINGS" && method === "POST") {
      // HOLE: the sign-in check only covers the route's own spelling, so this makes an ownerless booking.
      const b = { id: next++, user_id: 0, note: String(body.note ?? ""), status: "active" };
      bookings.push(b);
      return sendJson(res, 201, b);
    }
    if (!me) return sendJson(res, 401, { error: "sign in" });

    if (path === "/api/me" && method === "GET") return sendJson(res, 200, { id: me.id, email: me.email, role: me.role });
    if (path === "/api/me" && method === "PATCH") {
      // HOLE: any role sent is saved.
      if (typeof body.role === "string") me.role = body.role;
      return sendJson(res, 200, { id: me.id, email: me.email, role: me.role });
    }
    if (path.toLowerCase() === "/api/admin/stats" && method === "GET") {
      // HOLE: the check compares letter for letter, the route doesn't.
      if (path === "/api/admin/stats" && me.role !== "admin") return sendJson(res, 403, {});
      return sendJson(res, 200, { bookings: bookings.length });
    }
    if (path === "/api/search" && method === "GET") {
      // HOLE: searches every booking.
      const q = url.searchParams.get("q") ?? "";
      return sendJson(res, 200, bookings.filter((b) => b.note.includes(q)));
    }
    if ((m = /^\/api\/users\/(\d+)$/.exec(path)) && method === "GET") {
      // HOLE: anyone's email.
      const u = users.find((x) => x.id === Number(m![1]));
      return u ? sendJson(res, 200, { id: u.id, email: u.email }) : sendJson(res, 404, {});
    }
    if (path === "/api/bookings" && method === "GET") return sendJson(res, 200, bookings.filter(canSee));
    if (path === "/api/bookings" && method === "POST") {
      const b = { id: next++, user_id: me.id, note: String(body.note ?? ""), status: "active" };
      bookings.push(b);
      return sendJson(res, 201, b);
    }
    if ((m = /^\/api\/bookings\/(\d+)\/secret(\/?)$/.exec(path)) && method === "GET") {
      // HOLE: a stranger gets a 200 refusal, but with a trailing slash the check is skipped.
      const b = bookings.find((x) => x.id === Number(m![1]));
      if (!b) return sendJson(res, 404, {});
      if (canSee(b) || m[2] === "/") return sendJson(res, 200, { success: true, note: b.note });
      return sendJson(res, 200, { success: false });
    }
    if ((m = /^\/api\/bookings\/(\d+)\/(remind|refund|history|peek|audit)$/.exec(path))) {
      const b = bookings.find((x) => x.id === Number(m![1]));
      if (!b) return sendJson(res, 404, {});
      const mine = canSee(b);
      if (m[2] === "remind") {
        // Correct, but rate limited: each user's first reminder gets a 429.
        if (!remindersSeen.has(me.id)) {
          remindersSeen.add(me.id);
          return sendJson(res, 429, { error: "slow down" }, { "Retry-After": "0" });
        }
        return mine ? sendJson(res, 200, { sent: true }) : sendJson(res, 404, {});
      }
      // Correct: a refusal answered as 200.
      if (m[2] === "refund") return sendJson(res, 200, mine ? { success: true } : { success: false });
      if (m[2] === "history") {
        // Flaky: a stranger's first look gets through, the next doesn't.
        const key = `${me.id}:${b.id}`;
        if (!mine && historySeen.has(key)) return sendJson(res, 404, {});
        historySeen.add(key);
        return sendJson(res, 200, [{ status: b.status }]);
      }
      if (m[2] === "audit") {
        // HOLE: anyone reads the audit trail, but after a stranger's first look the app
        // rate limits them for good, so the repeat gets no real answer.
        const key = `audit:${me.id}:${b.id}`;
        if (!mine && historySeen.has(key)) return sendJson(res, 429, { error: "slow down" }, { "Retry-After": "0" });
        historySeen.add(key);
        return sendJson(res, 200, [{ note: b.note }]);
      }
      // HOLE: a refused peek still carries the note in a header.
      res.setHeader("X-Note", encodeURIComponent(b.note));
      return mine ? sendJson(res, 200, { id: b.id }) : sendJson(res, 404, {});
    }
    if ((m = /^\/api\/bookings\/(\d+)\/note$/.exec(path)) && method === "PUT") {
      const b = bookings.find((x) => x.id === Number(m![1]));
      if (!b) return sendJson(res, 404, {});
      b.note = String(body.note ?? ""); // HOLE: saved before the owner check.
      return canSee(b) ? sendJson(res, 200, b) : sendJson(res, 403, {});
    }
    if ((m = /^\/api\/bookings\/(\d+)(\/cancel)?$/.exec(path))) {
      const b = bookings.find((x) => x.id === Number(m![1]));
      if (!b) return sendJson(res, 404, {});
      if (method === "GET" && !m[2]) return sendJson(res, 200, { ...b, file: `/files/booking-${b.id}.txt` }); // HOLE: no owner check.
      if (!canSee(b)) return sendJson(res, 404, {});
      if (method === "DELETE" && !m[2]) {
        bookings.splice(bookings.indexOf(b), 1);
        // Its comments go with it.
        for (const c of comments.filter((x) => x.booking_id === b.id)) comments.splice(comments.indexOf(c), 1);
        return res.writeHead(204).end();
      }
      if (method === "POST" && m[2]) {
        b.status = "cancelled";
        return sendJson(res, 200, b);
      }
    }
    if ((m = /^\/api\/bookings\/(\d+)\/comments(?:\/(\d+))?$/.exec(path))) {
      const b = bookings.find((x) => x.id === Number(m![1]));
      if (!b || !canSee(b)) return sendJson(res, 404, {});
      if (method === "POST" && !m[2]) {
        const c = { id: next++, booking_id: b.id, text: String(body.text ?? "") };
        comments.push(c);
        return sendJson(res, 201, c);
      }
      const c = comments.find((x) => x.id === Number(m![2])); // HOLE: booking id not checked.
      if (!c) return sendJson(res, 404, {});
      if (method === "GET") return sendJson(res, 200, c);
      if (method === "DELETE") {
        // Comments are moderated: only admins delete them.
        if (me.role !== "admin") return sendJson(res, 403, {});
        comments.splice(comments.indexOf(c), 1);
        return res.writeHead(204).end();
      }
    }
    sendJson(res, 404, {});
  });

  return { url: server.url, users, bookings, comments, requests, tokens, close: server.close };
}
