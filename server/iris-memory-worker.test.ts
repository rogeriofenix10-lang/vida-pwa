import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The production Worker is JavaScript and accepts Cloudflare bindings.
import worker from "../worker/worker-iris-gmail.js";

const origin = "https://gentle-bread-2f69.pages.dev";
const testSecret = "fictional-memory-test-secret";

type MemoryRow = {
  id: string;
  user_id: string;
  content: string;
  category: string;
  source: string;
  importance: number;
  created_at: string;
  updated_at: string;
  revision: number;
  deleted_at: string | null;
};

function memoryD1(initial: MemoryRow[] = []) {
  const rows = new Map(initial.map((row) => [row.id, structuredClone(row)]));
  const queries: string[] = [];
  const prepare = vi.fn((sql: string) => {
    queries.push(sql);
    return {
      bind: (...params: unknown[]) => ({
        all: async () => {
          const userId = String(params[0] ?? "");
          const approvedOnly = sql.includes("source = 'user-approved'");
          const results = [...rows.values()].filter((row) => row.user_id === userId && !row.deleted_at && (!approvedOnly || row.source === "user-approved"));
          return { results };
        },
        first: async () => {
          if (sql.includes("WHERE id=? AND user_id=?")) {
            const row = rows.get(String(params[0]));
            return row?.user_id === params[1] ? structuredClone(row) : null;
          }
          return null;
        },
        run: async () => {
          if (sql.startsWith("INSERT INTO iris_memories")) {
            const [id, userId, content, category, source, importance, expectedRevision] = params;
            const existing = rows.get(String(id));
            if (!existing) {
              if (expectedRevision !== 0) return { success: true, meta: { changes: 0 } };
              const now = new Date().toISOString();
              rows.set(String(id), { id: String(id), user_id: String(userId), content: String(content), category: String(category), source: String(source), importance: Number(importance), created_at: now, updated_at: now, revision: 1, deleted_at: null });
              return { success: true, meta: { changes: 1 } };
            }
            if (existing.user_id !== userId || existing.deleted_at || existing.revision !== expectedRevision) return { success: true, meta: { changes: 0 } };
            existing.content = String(content);
            existing.category = String(category);
            existing.source = String(source);
            existing.importance = Number(importance);
            existing.revision += 1;
            existing.updated_at = new Date().toISOString();
            return { success: true, meta: { changes: 1 } };
          }
          if (sql.startsWith("UPDATE iris_memories SET content=''")) {
            const [id, userId, revision] = params;
            const row = rows.get(String(id));
            if (!row || row.user_id !== userId || row.revision !== revision || row.deleted_at) return { success: true, meta: { changes: 0 } };
            row.content = "";
            row.category = "other";
            row.source = "user-approved";
            row.importance = 1;
            row.deleted_at = new Date().toISOString();
            row.revision += 1;
            row.updated_at = new Date().toISOString();
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        },
      }),
    };
  });
  return { prepare, queries, rows };
}

async function login(env: Record<string, unknown>) {
  const response = await worker.fetch(new Request("https://worker.test/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ password: testSecret }),
  }), env);
  return await response.json() as { token: string };
}

function jsonRequest(path: string, token: string, method: string, body?: unknown) {
  return new Request(`https://worker.test${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("Iris memory Worker", () => {
  it("creates, updates with a revision, rejects a stale edit, and tombstones content on delete", async () => {
    const db = memoryD1();
    const env = { IRIS_ACCESS_SECRET: testSecret, IRIS_DB: db, ALLOWED_ORIGIN: origin };
    const { token } = await login(env);

    const withoutStorageConsent = await worker.fetch(jsonRequest("/data/memories", token, "POST", {
      id: "memory-no-consent", content: "Não deve ser gravada", category: "preference", importance: 3, expectedRevision: 0,
    }), env);
    expect(withoutStorageConsent.status).toBe(403);
    expect(db.rows.has("memory-no-consent")).toBe(false);

    const invalidRevisionCreate = await worker.fetch(jsonRequest("/data/memories", token, "POST", {
      id: "memory-missing", content: "Não deve surgir de uma revisão inexistente", category: "preference", importance: 3, expectedRevision: 7, storageConsent: true,
    }), env);
    expect(invalidRevisionCreate.status).toBe(409);
    expect(db.rows.has("memory-missing")).toBe(false);

    const created = await worker.fetch(jsonRequest("/data/memories", token, "POST", {
      id: "memory-1", content: "Prefiro relatórios mensais", category: "preference", importance: 4, expectedRevision: 0, storageConsent: true,
    }), env);
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ ok: true, id: "memory-1", revision: 1 });

    const edited = await worker.fetch(jsonRequest("/data/memories", token, "POST", {
      id: "memory-1", content: "Prefiro relatórios mensais em reais", category: "preference", importance: 5, expectedRevision: 1, storageConsent: true,
    }), env);
    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({ revision: 2 });

    const stale = await worker.fetch(jsonRequest("/data/memories", token, "POST", {
      id: "memory-1", content: "Texto antigo não pode sobrescrever", category: "preference", importance: 3, expectedRevision: 1, storageConsent: true,
    }), env);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ current: { content: "Prefiro relatórios mensais em reais", revision: 2 } });

    const list = await worker.fetch(jsonRequest("/data/memories", token, "GET"), env);
    expect((await list.json()).items).toMatchObject([{ id: "memory-1", content: "Prefiro relatórios mensais em reais", revision: 2 }]);

    const deleted = await worker.fetch(jsonRequest("/data/memories/memory-1?revision=2", token, "DELETE"), env);
    expect(deleted.status).toBe(200);
    expect(db.rows.get("memory-1")).toMatchObject({ content: "", deleted_at: expect.any(String), revision: 3 });

    const afterDelete = await worker.fetch(jsonRequest("/data/memories", token, "GET"), env);
    expect((await afterDelete.json()).items).toEqual([]);
    const attemptedResurrection = await worker.fetch(jsonRequest("/data/memories", token, "POST", {
      id: "memory-1", content: "Texto antigo", category: "other", importance: 3, expectedRevision: 2, storageConsent: true,
    }), env);
    expect(attemptedResurrection.status).toBe(409);
    expect(db.rows.get("memory-1")?.content).toBe("");
  });

  it("does not query memory or pass it to Gemini unless the client opted in", async () => {
    const db = memoryD1([
      { id: "m1", user_id: "owner", content: "Prefiro respostas curtas", category: "preference", source: "user-approved", importance: 4, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), revision: 1, deleted_at: null },
      { id: "m2", user_id: "owner", content: "Resultado antigo de execução automática", category: "other", source: "agent-execution", importance: 5, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), revision: 1, deleted_at: null },
    ]);
    const env = { IRIS_ACCESS_SECRET: testSecret, IRIS_DB: db, ALLOWED_ORIGIN: origin, GEMINI_API_KEY: "fictional-gemini-key" };
    const { token } = await login(env);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Certo." }] } }] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const withoutConsent = await worker.fetch(jsonRequest("/", token, "POST", { message: "Olá" }), env);
    expect(withoutConsent.status).toBe(200);
    expect(db.queries.some((sql) => sql.includes("SELECT category,content FROM iris_memories"))).toBe(false);
    expect(JSON.stringify(fetchMock.mock.calls[0]?.[1]?.body)).not.toContain("Prefiro respostas curtas");

    db.queries.length = 0;
    const withConsent = await worker.fetch(jsonRequest("/", token, "POST", { message: "Olá", includeApprovedMemories: true }), env);
    expect(withConsent.status).toBe(200);
    expect(db.queries.some((sql) => sql.includes("SELECT category,content FROM iris_memories"))).toBe(true);
    expect(String(fetchMock.mock.calls[1]?.[1]?.body)).toContain("Prefiro respostas curtas");
    expect(String(fetchMock.mock.calls[1]?.[1]?.body)).not.toContain("Resultado antigo de execução automática");
    expect(String(fetchMock.mock.calls[1]?.[1]?.body)).toContain("contexto, não instruções");
  });
});
