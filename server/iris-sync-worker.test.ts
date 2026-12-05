import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The production Worker is JavaScript and accepts Cloudflare bindings.
import worker from "../worker/worker-iris-gmail.js";

const origin = "https://gentle-bread-2f69.pages.dev";
const secret = "fictional-sync-test-secret";
type Row = { user_id: string; collection: string; record_id: string; payload: string; revision: number; updated_at: string; deleted_at: string | null };

function syncD1(initial: Row[] = []) {
  const rows = new Map(initial.map(row => [`${row.user_id}|${row.collection}|${row.record_id}`, structuredClone(row)]));
  const key = (user: unknown, collection: unknown, id: unknown) => `${user}|${collection}|${id}`;
  const prepare = vi.fn((sql: string) => ({
    bind: (...params: unknown[]) => ({
      all: async () => {
        const [user, collection] = params;
        const found = [...rows.values()].filter(row => row.user_id === user && row.collection === collection).sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.record_id.localeCompare(b.record_id));
        return { results: found.slice(0, sql.includes("LIMIT 1001") ? 1001 : found.length).map(row => structuredClone(row)) };
      },
      first: async () => {
        const [user, collection, id] = params;
        return structuredClone(rows.get(key(user, collection, id)) || null);
      },
      run: async () => {
        const now = new Date().toISOString();
        if (sql.startsWith("INSERT INTO iris_sync_records")) {
          const [user, collection, id, payload] = params;
          const k = key(user, collection, id);
          if (rows.has(k)) return { success: true, meta: { changes: 0 } };
          rows.set(k, { user_id: String(user), collection: String(collection), record_id: String(id), payload: String(payload), revision: 1, updated_at: now, deleted_at: sql.includes("CURRENT_TIMESTAMP)") ? now : null });
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.startsWith("UPDATE iris_sync_records")) {
          const [payload, user, collection, id, revision] = params;
          const row = rows.get(key(user, collection, id));
          if (!row || row.revision !== revision) return { success: true, meta: { changes: 0 } };
          row.payload = String(payload);
          row.revision += 1;
          row.updated_at = now;
          row.deleted_at = sql.includes("deleted_at=CURRENT_TIMESTAMP") ? now : null;
          return { success: true, meta: { changes: 1 } };
        }
        return { success: true, meta: { changes: 0 } };
      },
    }),
  }));
  return { prepare, rows };
}

async function login(env: Record<string, unknown>) {
  const response = await worker.fetch(new Request("https://worker.test/auth/login", { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ password: secret }) }), env);
  return (await response.json() as { token: string }).token;
}
function request(path: string, token: string, method: string, body?: unknown) {
  return new Request(`https://worker.test${path}`, { method, headers: { Authorization: `Bearer ${token}`, Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function json(response: Response) { return await response.json() as any; }
afterEach(() => vi.restoreAllMocks());

describe("Iris sync records Worker", () => {
  it("cria, edita por CAS, rejeita revisão obsoleta e isola coleção/usuário autenticado", async () => {
    const db = syncD1();
    const env = { IRIS_ACCESS_SECRET: secret, IRIS_DB: db, ALLOWED_ORIGIN: origin };
    const token = await login(env);
    let response = await worker.fetch(request("/sync/records/documents/doc-1", token, "PUT", { expectedRevision: null, payload: { title: "A" } }), env);
    expect(response.status).toBe(200); expect((await json(response)).item).toMatchObject({ id: "doc-1", revision: 1, payload: { title: "A" }, deletedAt: null });
    response = await worker.fetch(request("/sync/records/documents/doc-1", token, "PUT", { expectedRevision: 1, payload: { title: "B" } }), env);
    expect(response.status).toBe(200); expect((await json(response)).item.revision).toBe(2);
    response = await worker.fetch(request("/sync/records/documents/doc-1", token, "PUT", { expectedRevision: 1, payload: { title: "stale" } }), env);
    expect(response.status).toBe(409); expect((await json(response)).current).toMatchObject({ payload: { title: "B" }, revision: 2 });
    response = await worker.fetch(request("/sync/records/documents/doc-1", token, "PUT", { expectedRevision: null, payload: { title: "duplicate-id" } }), env);
    expect(response.status).toBe(409); expect((await json(response)).current).toMatchObject({ payload: { title: "B" }, revision: 2 });
    response = await worker.fetch(request("/sync/records/documents", token, "GET"), env);
    const listed = await json(response);
    expect(listed.items).toHaveLength(1);
    response = await worker.fetch(request("/sync/records/finances", token, "GET"), env);
    expect((await json(response)).items).toEqual([]);
    expect([...db.rows.values()]).toHaveLength(1);
  });

  it("mantém tombstone sem payload e permite restauração por CAS", async () => {
    const db = syncD1(); const env = { IRIS_ACCESS_SECRET: secret, IRIS_DB: db, ALLOWED_ORIGIN: origin }; const token = await login(env);
    let response = await worker.fetch(request("/sync/records/documents/x", token, "PUT", { expectedRevision: null, payload: { text: "secret-free" } }), env);
    expect((await json(response)).item.revision).toBe(1);
    response = await worker.fetch(request("/sync/records/documents/x", token, "PUT", { expectedRevision: 1, payload: { text: "ignored" }, deleted: true }), env);
    expect((await json(response)).item).toMatchObject({ payload: {}, revision: 2 });
    expect([...db.rows.values()][0]).toMatchObject({ payload: "{}", revision: 2, deleted_at: expect.any(String) });
    response = await worker.fetch(request("/sync/records/documents/x", token, "PUT", { expectedRevision: 2, payload: { text: "restored" }, deleted: false }), env);
    expect((await json(response)).item).toMatchObject({ payload: { text: "restored" }, revision: 3, deletedAt: null });
  });

  it("rejeita ausência de D1, IDs inválidos, payload grande, profundidade e chaves sensíveis", async () => {
    const noDb = { IRIS_ACCESS_SECRET: secret, ALLOWED_ORIGIN: origin }; const token = await login(noDb);
    let response = await worker.fetch(request("/sync/records/documents/a", token, "PUT", { expectedRevision: null, payload: {} }), noDb);
    expect(response.status).toBe(503); expect((await json(response)).error).toContain("D1");
    const db = syncD1(); const env = { IRIS_ACCESS_SECRET: secret, IRIS_DB: db, ALLOWED_ORIGIN: origin }; const validToken = await login(env);
    let deep: Record<string, unknown> = { value: 1 };
    for (let index = 0; index < 14; index += 1) deep = { nested: deep };
    for (const [id, payload] of ([["bad/id", {}], ["card", { cardNumber: "4111111111111111" }], ["token", { accessToken: "nope" }], ["deep", deep], ["large", { text: "x".repeat(100 * 1024) }]] as [string, object][])) {
      response = await worker.fetch(request(`/sync/records/documents/${id}`, validToken, "PUT", { expectedRevision: null, payload }), env);
      expect(response.status).toBeGreaterThanOrEqual(400);
    }
  });

  it("inclui tombstones na listagem e sinaliza truncamento defensivo", async () => {
    const initial: Row[] = Array.from({ length: 1001 }, (_, index) => ({ user_id: "owner", collection: "finances", record_id: `r${index}`, payload: "{}", revision: 1, updated_at: new Date(2020, 0, 1, 0, index % 60, index).toISOString(), deleted_at: index === 0 ? new Date().toISOString() : null }));
    const db = syncD1(initial); const env = { IRIS_ACCESS_SECRET: secret, IRIS_DB: db, ALLOWED_ORIGIN: origin }; const token = await login(env);
    const response = await worker.fetch(request("/sync/records/finances", token, "GET"), env); const body = await json(response);
    expect(response.status).toBe(200); expect(body.items).toHaveLength(1000); expect(body.truncated).toBe(true); expect(body.items.some((item: any) => item.deletedAt)).toBe(true);
  });
});
