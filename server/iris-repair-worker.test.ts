import { afterEach, describe, expect, it, vi } from "vitest";
// The production Worker is JavaScript; exercise its fetch handler with hermetic bindings.
// @ts-expect-error JS module does not declare Worker types
import worker from "../worker/worker-iris-gmail.js";

const productionOrigin = "https://gentle-bread-2f69.pages.dev";
const testSecret = "fictional-only-test-password-not-a-real-secret";
const testClientId = "fictional-google-client-id.apps.test.invalid";
const testClientSecret = "fictional-google-client-secret";

afterEach(() => vi.unstubAllGlobals());

function memoryKV(seed: Record<string, string> = {}) {
  const values = new Map(Object.entries(seed));
  return {
    values,
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => { values.set(key, value); }),
    delete: vi.fn(async (key: string) => { values.delete(key); }),
  };
}

function fakeD1() {
  const bindings: unknown[][] = [];
  const prepare = vi.fn((sql: string) => ({
    bind: (...params: unknown[]) => {
      bindings.push(params);
      return {
        all: async () => ({ results: [] }),
        first: async () => null,
        run: async () => ({ success: true }),
      };
    },
  }));
  return { prepare, bindings, batch: vi.fn(async () => ({ success: true })) };
}

function approvalD1() {
  const rows = new Map<string, Record<string, unknown>>();
  const prepare = vi.fn((sql: string) => ({
    bind: (...params: unknown[]) => ({
      run: async () => {
        if (sql.startsWith("INSERT INTO iris_calendar_action_approvals")) {
          const [hash, userId, sessionHash, method, calendarId, eventId, payloadHash, , expiresAt] = params;
          if (rows.has(String(hash))) return { success: true, meta: { changes: 0 } };
          rows.set(String(hash), { userId, sessionHash, method, calendarId, eventId, payloadHash, expiresAt, consumedAt: null });
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.startsWith("UPDATE iris_calendar_action_approvals")) {
          const [consumedAt, hash, userId, sessionHash, method, calendarId, eventId, payloadHash, now] = params;
          const row = rows.get(String(hash));
          const valid = row && row.userId === userId && row.sessionHash === sessionHash && row.method === method &&
            row.calendarId === calendarId && row.eventId === eventId && row.payloadHash === payloadHash &&
            row.consumedAt === null && Number(row.expiresAt) > Number(now);
          if (!valid) return { success: true, meta: { changes: 0 } };
          row.consumedAt = consumedAt;
          return { success: true, meta: { changes: 1 } };
        }
        return { success: true, meta: { changes: 1 } };
      },
    }),
  }));
  return { prepare, rows, batch: vi.fn(async () => ({ success: true })) };
}

function authHeaders(token: string, extra: Record<string, string> = {}) {
  return { Authorization: `Bearer ${token}`, ...extra };
}

async function login(env: Record<string, unknown>, origin?: string) {
  const response = await worker.fetch(new Request("https://worker.test/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ password: testSecret }),
  }), env);
  const body = await response.json();
  return { response, body } as { response: Response; body: { ok: boolean; token: string; expiresIn: number; expiresAt: string } };
}

async function requestCalendarApproval(env: Record<string, unknown>, token: string, payload: Record<string, unknown>, origin = productionOrigin) {
  const response = await worker.fetch(new Request("https://worker.test/google/calendar/approvals", {
    method: "POST",
    headers: { ...authHeaders(token, { Origin: origin }), "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }), env);
  return { response, body: await response.json() as { approvalToken?: string; expiresInSeconds?: number; error?: string } };
}

describe("Iris Worker security repair", () => {
  it("issues an owner bearer token after a valid login", async () => {
    const { response, body } = await login({ IRIS_ACCESS_SECRET: testSecret });
    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(body.token).not.toContain(testSecret);
    expect(body.expiresIn).toBe(6 * 60 * 60);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("fails closed with 503 when the access secret is missing", async () => {
    const response = await worker.fetch(new Request("https://worker.test/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: testSecret }),
    }), {});
    expect(response.status).toBe(503);
  });

  it("rejects public D1 access, including X-Iris-User spoofing, without calling D1", async () => {
    const db = fakeD1();
    const response = await worker.fetch(new Request("https://worker.test/data/finances", {
      headers: { "X-Iris-User": "owner" },
    }), { IRIS_ACCESS_SECRET: testSecret, IRIS_DB: db });
    expect(response.status).toBe(401);
    expect(db.prepare).not.toHaveBeenCalled();
  });

  it("does not allow X-Iris-User to override a valid bearer identity", async () => {
    const db = fakeD1();
    const { body } = await login({ IRIS_ACCESS_SECRET: testSecret });
    const response = await worker.fetch(new Request("https://worker.test/data/finances", {
      headers: authHeaders(body.token, { "X-Iris-User": "attacker" }),
    }), { IRIS_ACCESS_SECRET: testSecret, IRIS_DB: db });
    expect(response.status).toBe(401);
    expect(db.prepare).not.toHaveBeenCalled();
  });

  it("uses only the authenticated token subject as D1 identity", async () => {
    const db = fakeD1();
    const { body } = await login({ IRIS_ACCESS_SECRET: testSecret });
    const response = await worker.fetch(new Request("https://worker.test/data/finances", {
      headers: authHeaders(body.token),
    }), { IRIS_ACCESS_SECRET: testSecret, IRIS_DB: db, IRIS_USER_ID: "spoofed-env-user" });
    expect(response.status).toBe(200);
    expect(db.bindings[0]).toEqual(["owner"]);
  });

  it("allows authenticated AI use and returns the exact production CORS origin", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Good morning." }] } }] }), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { body } = await login({ IRIS_ACCESS_SECRET: testSecret }, productionOrigin);
    const response = await worker.fetch(new Request("https://worker.test/", {
      method: "POST",
      headers: { ...authHeaders(body.token), Origin: productionOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "translate", text: "Bom dia" }),
    }), { IRIS_ACCESS_SECRET: testSecret, GEMINI_API_KEY: "fictional-gemini-key" });
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(productionOrigin);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await response.json()).text).toBe("Good morning.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps stored-byte quota across months while reporting current-month operations", async () => {
    const db = {
      prepare: vi.fn((sql: string) => ({
        bind: () => ({
          first: async () => sql.includes("SUM(stored_bytes)")
            ? { stored_bytes: 12_345 }
            : { class_a: 2, class_b: 3 },
        }),
      })),
    };
    const env = { IRIS_ACCESS_SECRET: testSecret, IRIS_DB: db };
    const { body } = await login(env);
    const response = await worker.fetch(new Request("https://worker.test/storage/quota", {
      headers: authHeaders(body.token),
    }), env);
    expect(response.status).toBe(200);
    const quota = await response.json();
    expect(quota.usage).toEqual({ bytes: 12_345, classA: 2, classB: 3 });
    expect(db.prepare).toHaveBeenCalledWith(expect.stringContaining("SUM(stored_bytes)"));
  });

  it("serves CORS preflight and does not allow preview or unrelated origins", async () => {
    const preflight = await worker.fetch(new Request("https://worker.test/", {
      method: "OPTIONS", headers: { Origin: productionOrigin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type,x-iris-approval" },
    }), {});
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(productionOrigin);
    expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("x-iris-approval");

    const preview = "https://pr-123.gentle-bread-2f69.pages.dev";
    const denied = await worker.fetch(new Request("https://worker.test/", { method: "OPTIONS", headers: { Origin: preview } }), {});
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();

    const configured = await worker.fetch(new Request("https://worker.test/", { method: "OPTIONS", headers: { Origin: "https://exactly-allowed.example" } }), { ALLOWED_ORIGIN: "https://exactly-allowed.example" });
    expect(configured.headers.get("access-control-allow-origin")).toBe("https://exactly-allowed.example");
    const unrelated = await worker.fetch(new Request("https://worker.test/", { method: "OPTIONS", headers: { Origin: "https://unrelated.example" } }), { ALLOWED_ORIGIN: "https://exactly-allowed.example" });
    expect(unrelated.headers.get("access-control-allow-origin")).toBeNull();
  });

  it.each(["PATCH", "DELETE"])("requires one-time approval for authenticated Calendar %s without calling Google", async method => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { body } = await login({ IRIS_ACCESS_SECRET: testSecret });
    const response = await worker.fetch(new Request("https://worker.test/google/calendar/events/event-42", {
      method,
      headers: { ...authHeaders(body.token), "Content-Type": "application/json" },
      ...(method === "PATCH" ? { body: JSON.stringify({ summary: "Teste" }) } : {}),
    }), { IRIS_ACCESS_SECRET: testSecret });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("APPROVAL_REQUIRED");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects arbitrary Calendar fields and invalid time intervals before Google", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { body } = await login({ IRIS_ACCESS_SECRET: testSecret });
    const env = { IRIS_ACCESS_SECRET: testSecret };
    const arbitraryPatch = await worker.fetch(new Request("https://worker.test/google/calendar/events/event-42", {
      method: "PATCH",
      headers: { ...authHeaders(body.token, { "X-Iris-Confirm": "true" }), "Content-Type": "application/json" },
      body: JSON.stringify({ attendees: [{ email: "attacker@example.invalid" }] }),
    }), env);
    expect(arbitraryPatch.status).toBe(400);

    const invalidCreate = await worker.fetch(new Request("https://worker.test/google/calendar/events", {
      method: "POST",
      headers: { ...authHeaders(body.token, { "X-Iris-Confirm": "true" }), "Content-Type": "application/json" },
      body: JSON.stringify({ summary: "Teste", start: "2026-11-12T10:00:00-03:00", end: "2026-11-12T10:00:00-03:00" }),
    }), env);
    expect(invalidCreate.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires a one-time approval bound to a Calendar payload and consumes it exactly once", async () => {
    const kv = memoryKV({
      "session:calendar": JSON.stringify({ access_token: "fictional-access-token", refresh_token: "fictional-refresh-token", expires_at: Date.now() + 3600000 }),
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const payload = url.includes("/calendarList/")
        ? { id: "primary", summary: "Principal", accessRole: "writer" }
        : { id: "event-42", summary: "Atualizado" };
      return new Response(JSON.stringify(payload), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const env = { IRIS_ACCESS_SECRET: testSecret, IRIS_GMAIL_OAUTH: kv, IRIS_DB: approvalD1() };
    const { body } = await login(env, productionOrigin);
    const path = "https://worker.test/google/calendar/events/event-42";
    const payload = { summary: "Atualizado" };
    const unapproved = await worker.fetch(new Request(path, {
      method: "PATCH",
      headers: { ...authHeaders(body.token, { Origin: productionOrigin, "X-Iris-Confirm": "true" }), "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }), env);
    expect(unapproved.status).toBe(409);
    expect(fetchMock).not.toHaveBeenCalled();

    const approval = await requestCalendarApproval(env, body.token, {
      method: "PATCH", calendarId: "primary", eventId: "event-42", payload,
    });
    expect(approval.response.status).toBe(201);
    expect(approval.body.approvalToken).toMatch(/^[A-Za-z0-9_-]{40,60}$/);
    expect(approval.body.expiresInSeconds).toBe(300);

    const mismatched = await worker.fetch(new Request(path, {
      method: "PATCH",
      headers: { ...authHeaders(body.token, { Origin: productionOrigin, "X-Iris-Approval": approval.body.approvalToken! }), "Content-Type": "application/json" },
      body: JSON.stringify({ summary: "Outro evento" }),
    }), env);
    expect(mismatched.status).toBe(409);
    expect(fetchMock).not.toHaveBeenCalled();

    const response = await worker.fetch(new Request(path, {
      method: "PATCH",
      headers: { ...authHeaders(body.token, { Origin: productionOrigin, "X-Iris-Approval": approval.body.approvalToken! }), "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }), env);
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://www.googleapis.com/calendar/v3/users/me/calendarList/primary?fields=id,summary,accessRole");
    expect(String(fetchMock.mock.calls[1][0])).toBe("https://www.googleapis.com/calendar/v3/calendars/primary/events/event-42");
    expect(fetchMock.mock.calls[1][1]?.method).toBe("PATCH");

    const replay = await worker.fetch(new Request(path, {
      method: "PATCH",
      headers: { ...authHeaders(body.token, { Origin: productionOrigin, "X-Iris-Approval": approval.body.approvalToken! }), "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }), env);
    expect(replay.status).toBe(409);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("requires separate one-time approvals to create and delete Calendar events", async () => {
    const kv = memoryKV({
      "session:calendar": JSON.stringify({ access_token: "fictional-access-token", refresh_token: "fictional-refresh-token", expires_at: Date.now() + 3600000 }),
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      return new Response(JSON.stringify(url.includes("/calendarList/")
        ? { id: "primary", summary: "Principal", accessRole: "writer" }
        : { id: "event-42", summary: "Compromisso" }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const env = { IRIS_ACCESS_SECRET: testSecret, IRIS_GMAIL_OAUTH: kv, IRIS_DB: approvalD1() };
    const { body } = await login(env, productionOrigin);
    const event = { summary: "Compromisso", start: { dateTime: "2026-12-04T14:00:00-03:00" }, end: { dateTime: "2026-12-04T15:00:00-03:00" } };
    const createApproval = await requestCalendarApproval(env, body.token, { method: "POST", calendarId: "primary", payload: event });
    const created = await worker.fetch(new Request("https://worker.test/google/calendar/events?calendarId=primary", {
      method: "POST",
      headers: { ...authHeaders(body.token, { Origin: productionOrigin, "X-Iris-Approval": createApproval.body.approvalToken! }), "Content-Type": "application/json" },
      body: JSON.stringify(event),
    }), env);
    expect(createApproval.response.status).toBe(201);
    expect(created.status).toBe(200);

    const deleteApproval = await requestCalendarApproval(env, body.token, { method: "DELETE", calendarId: "primary", eventId: "event-42", payload: null });
    const deleted = await worker.fetch(new Request("https://worker.test/google/calendar/events/event-42?calendarId=primary", {
      method: "DELETE",
      headers: authHeaders(body.token, { Origin: productionOrigin, "X-Iris-Approval": deleteApproval.body.approvalToken! }),
    }), env);
    expect(deleteApproval.response.status).toBe(201);
    expect(deleted.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[1][1]?.method).toBe("POST");
    expect(fetchMock.mock.calls[3][1]?.method).toBe("DELETE");
  });

  it("rejects reversed Calendar windows and annotates read results with their calendar identity and role", async () => {
    const kv = memoryKV({
      "session:calendar": JSON.stringify({ access_token: "fictional-access-token", refresh_token: "fictional-refresh-token", expires_at: Date.now() + 3600000 }),
    });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ items: [{ id: "same-event-id", summary: "Reunião", start: { dateTime: "2026-11-15T12:00:00Z" }, attendees: [{ email: "convidado@example.test" }], organizer: { email: "organizador@example.test" } }] }), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const env = { IRIS_ACCESS_SECRET: testSecret, IRIS_GMAIL_OAUTH: kv };
    const { body } = await login(env);

    const invalid = await worker.fetch(new Request("https://worker.test/google/calendar/events?calendarId=team%40group.calendar.google.com&timeMin=2026-11-16T00%3A00%3A00Z&timeMax=2026-11-15T00%3A00%3A00Z", {
      headers: authHeaders(body.token),
    }), env);
    expect(invalid.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();

    const response = await worker.fetch(new Request("https://worker.test/google/calendar/events?calendarId=team%40group.calendar.google.com&calendarName=Equipe&accessRole=reader&timeMin=2026-11-15T00%3A00%3A00Z&timeMax=2026-11-16T00%3A00%3A00Z", {
      headers: authHeaders(body.token),
    }), env);
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.items[0]).toMatchObject({
      id: "same-event-id",
      calendarId: "team@group.calendar.google.com",
      calendarName: "Equipe",
      accessRole: "reader",
      identity: "team@group.calendar.google.com:same-event-id",
    });
    expect(payload.items[0]).not.toHaveProperty("attendees");
    expect(payload.items[0]).not.toHaveProperty("organizer");
    expect(String(fetchMock.mock.calls[0][0])).toContain("calendar/v3/calendars/team%40group.calendar.google.com/events");
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("fields")).toContain("items(id,summary,description,location,start(");
  });

  it("does not write Calendar events if the Google API cannot verify owner or writer permission", async () => {
    const kv = memoryKV({
      "session:calendar": JSON.stringify({ access_token: "fictional-access-token", refresh_token: "fictional-refresh-token", expires_at: Date.now() + 3600000 }),
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      return url.includes("/calendarList/")
        ? new Response(JSON.stringify({ error: { message: "permission denied" } }), { status: 403, headers: { "Content-Type": "application/json" } })
        : new Response(JSON.stringify({ id: "event-42" }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const env = { IRIS_ACCESS_SECRET: testSecret, IRIS_GMAIL_OAUTH: kv, IRIS_DB: approvalD1() };
    const { body } = await login(env, productionOrigin);
    const payload = { summary: "Teste confirmado" };
    const approval = await requestCalendarApproval(env, body.token, {
      method: "PATCH", calendarId: "team@group.calendar.google.com", eventId: "event-42", payload,
    });
    const response = await worker.fetch(new Request("https://worker.test/google/calendar/events/event-42?calendarId=team%40group.calendar.google.com", {
      method: "PATCH",
      headers: { ...authHeaders(body.token, { Origin: productionOrigin, "X-Iris-Approval": approval.body.approvalToken! }), "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }), env);
    expect(approval.response.status).toBe(201);
    expect(response.status).toBe(403);
    expect((await response.json()).error).toContain("nenhuma alteração foi enviada");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("calendarList/team%40group.calendar.google.com");
  });

  it("requires auth for OAuth start and rejects invalid or replayed callback state", async () => {
    const kv = memoryKV();
    const env = { IRIS_ACCESS_SECRET: testSecret, GOOGLE_CLIENT_ID: testClientId, GOOGLE_CLIENT_SECRET: testClientSecret, IRIS_GMAIL_OAUTH: kv };
    const unauthenticated = await worker.fetch(new Request("https://worker.test/oauth/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ product: "calendar" }) }), env);
    expect(unauthenticated.status).toBe(401);
    const getStart = await worker.fetch(new Request("https://worker.test/oauth/start"), env);
    expect(getStart.status).toBe(401);

    const { body } = await login(env);
    const start = await worker.fetch(new Request("https://worker.test/oauth/start", {
      method: "POST", headers: { ...authHeaders(body.token), "Content-Type": "application/json" }, body: JSON.stringify({ product: "calendar" }),
    }), env);
    expect(start.status).toBe(200);
    const authUrl = new URL((await start.json()).url);
    expect(authUrl.origin).toBe("https://accounts.google.com");
    expect(authUrl.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/calendar");
    const state = authUrl.searchParams.get("state")!;

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ access_token: "fictional-access-token", refresh_token: "fictional-refresh-token", expires_in: 3600 }), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const invalid = await worker.fetch(new Request("https://worker.test/oauth/callback?state=not-a-signed-state&code=fictional-code"), env);
    expect(invalid.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();

    const first = await worker.fetch(new Request(`https://worker.test/oauth/callback?state=${encodeURIComponent(state)}&code=fictional-code`), env);
    expect(first.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(kv.values.has("session:calendar")).toBe(true);
    const replay = await worker.fetch(new Request(`https://worker.test/oauth/callback?state=${encodeURIComponent(state)}&code=fictional-code`), env);
    expect(replay.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns Gmail subjects and senders from metadata-only reads without snippets or bodies", async () => {
    const kv = memoryKV({
      session: JSON.stringify({ access_token: "fictional-gmail-token", refresh_token: "fictional-refresh-token", expires_at: Date.now() + 3600000 }),
    });
    const requestUrls: URL[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requestUrls.push(url);
      if (url.pathname.endsWith("/messages")) {
        return new Response(JSON.stringify({
          resultSizeEstimate: 2,
          snippet: "LISTING_SNIPPET_MUST_NOT_ESCAPE",
          messages: [{ id: "msg-1", threadId: "thread-1" }, { id: "msg-2", threadId: "thread-2" }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.searchParams.get("format") !== "metadata") throw new Error("Listing requested a non-metadata Gmail format");
      const id = url.pathname.split("/").pop()!;
      return new Response(JSON.stringify({
        id,
        threadId: `thread-${id.slice(-1)}`,
        snippet: "DETAIL_SNIPPET_MUST_NOT_ESCAPE",
        payload: {
          headers: [
            { name: "From", value: `Remetente <${id}@example.invalid>` },
            { name: "Subject", value: `Assunto ${id}` },
          ],
          body: { data: "DETAIL_BODY_MUST_NOT_ESCAPE" },
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const env = { IRIS_ACCESS_SECRET: testSecret, IRIS_GMAIL_OAUTH: kv };
    const { body: auth } = await login(env, productionOrigin);
    const response = await worker.fetch(new Request("https://worker.test/gmail/messages", {
      headers: { ...authHeaders(auth.token), Origin: productionOrigin },
    }), env);

    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.resultSizeEstimate).toBe(2);
    expect(result.metadataUnavailableCount).toBe(0);
    expect(result.messages).toEqual([
      { id: "msg-1", threadId: "thread-1", subject: "Assunto msg-1", from: "Remetente <msg-1@example.invalid>" },
      { id: "msg-2", threadId: "thread-2", subject: "Assunto msg-2", from: "Remetente <msg-2@example.invalid>" },
    ]);
    expect(JSON.stringify(result)).not.toContain("SNIPPET_MUST_NOT_ESCAPE");
    expect(JSON.stringify(result)).not.toContain("DETAIL_BODY_MUST_NOT_ESCAPE");
    const listUrl = requestUrls.find(url => url.pathname.endsWith("/messages"));
    expect(listUrl?.searchParams.get("maxResults")).toBe("20");
    const detailUrls = requestUrls.filter(url => url.searchParams.has("format"));
    expect(detailUrls).toHaveLength(2);
    for (const url of detailUrls) {
      expect(url.searchParams.get("format")).toBe("metadata");
      expect(url.searchParams.getAll("metadataHeaders")).toEqual(["Subject", "From"]);
    }
  });

  it("keeps full Gmail content behind an explicit single-message read", async () => {
    const kv = memoryKV({
      session: JSON.stringify({ access_token: "fictional-gmail-token", refresh_token: "fictional-refresh-token", expires_at: Date.now() + 3600000 }),
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      return new Response(JSON.stringify({
        id: "msg-1",
        payload: { body: { data: "EXPLICIT_MESSAGE_BODY" } },
      }), { status: url.searchParams.get("format") === "full" ? 200 : 400, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const env = { IRIS_ACCESS_SECRET: testSecret, IRIS_GMAIL_OAUTH: kv };
    const { body: auth } = await login(env);
    const response = await worker.fetch(new Request("https://worker.test/gmail/message?id=msg-1", {
      headers: authHeaders(auth.token),
    }), env);

    expect(response.status).toBe(200);
    expect((await response.json()).payload.body.data).toBe("EXPLICIT_MESSAGE_BODY");
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("format")).toBe("full");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects oversized JSON and history before any Gemini request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { body } = await login({ IRIS_ACCESS_SECRET: testSecret });
    const oversizedLogin = await worker.fetch(new Request("https://worker.test/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json", "Content-Length": "5000" }, body: JSON.stringify({ password: testSecret }),
    }), { IRIS_ACCESS_SECRET: testSecret });
    expect(oversizedLogin.status).toBe(413);

    const history = ["a".repeat(9000), "b".repeat(9000), "c".repeat(7000)].map(text => ({ role: "user", text }));
    const response = await worker.fetch(new Request("https://worker.test/", {
      method: "POST", headers: { ...authHeaders(body.token), "Content-Type": "application/json" }, body: JSON.stringify({ messages: history }),
    }), { IRIS_ACCESS_SECRET: testSecret, GEMINI_API_KEY: "fictional-gemini-key" });
    expect(response.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
