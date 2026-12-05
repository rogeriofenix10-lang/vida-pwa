import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The production Worker is JavaScript and accepts Cloudflare bindings.
import worker from "../worker/worker-iris-gmail.js";

const origin = "https://gentle-bread-2f69.pages.dev";
const secret = "fictional-drive-test-secret";
const accessToken = "fictional-google-access-token";

type DriveMeta = {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  trashed?: boolean;
  capabilities?: { canDownload?: boolean };
};

function testEnv() {
  const session = { access_token: accessToken, refresh_token: "fictional-refresh-token", expires_at: Date.now() + 60 * 60 * 1000 };
  return {
    IRIS_ACCESS_SECRET: secret,
    ALLOWED_ORIGIN: origin,
    IRIS_GMAIL_OAUTH: { get: vi.fn(async (key: string) => key === "session:drive" ? JSON.stringify(session) : null) },
  };
}

async function tokenFor(env: ReturnType<typeof testEnv>) {
  const response = await worker.fetch(new Request("https://worker.test/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ password: secret }),
  }), env);
  expect(response.status).toBe(200);
  return (await response.json() as { token: string }).token;
}

function driveRequest(id: string, token: string) {
  return new Request(`https://worker.test/google/drive/files/${encodeURIComponent(id)}/content`, {
    headers: { Authorization: `Bearer ${token}`, Origin: origin },
  });
}

function googleFetch(metadata: DriveMeta, content: Response) {
  const calls: string[] = [];
  const mock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("?fields=id,name,mimeType,size,trashed,capabilities(canDownload)")) return Response.json(metadata);
    if (url.includes("/export?mimeType=application%2Fpdf") || url.includes("alt=media")) return content;
    return Response.json({ error: "unexpected" }, { status: 500 });
  });
  vi.stubGlobal("fetch", mock);
  return { calls, mock };
}

afterEach(() => vi.restoreAllMocks());

describe("Google Drive download Worker", () => {
  it("requires authenticated access and never calls Google without a valid Iris token", async () => {
    const env = testEnv();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await worker.fetch(new Request("https://worker.test/google/drive/files/file-123/content", { headers: { Origin: origin } }), env);
    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("downloads an explicitly selected binary only when Drive says it can be downloaded", async () => {
    const env = testEnv();
    const token = await tokenFor(env);
    const { calls } = googleFetch({ id: "file-123", name: "fatura 2026.pdf", mimeType: "application/pdf", size: "4", capabilities: { canDownload: true } }, new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "Content-Type": "application/pdf" } }));
    const response = await worker.fetch(driveRequest("file-123", token), env);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("Content-Disposition")).toContain("fatura_2026.pdf");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3, 4]);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("alt=media");
  });

  it("exports supported native Workspace files to PDF and refuses files without download capability", async () => {
    const env = testEnv();
    const token = await tokenFor(env);
    const exportFetch = googleFetch({ id: "doc-123", name: "Contrato Cliente", mimeType: "application/vnd.google-apps.document", capabilities: { canDownload: true } }, new Response(new Uint8Array([37, 80, 68, 70]), { headers: { "Content-Type": "application/pdf" } }));
    const exported = await worker.fetch(driveRequest("doc-123", token), env);
    expect(exported.status).toBe(200);
    expect(exported.headers.get("Content-Type")).toBe("application/pdf");
    expect(exported.headers.get("Content-Disposition")).toContain("Contrato_Cliente.pdf");
    expect(exportFetch.calls[1]).toContain("/export?mimeType=application%2Fpdf");

    const deniedFetch = googleFetch({ id: "file-456", name: "privado.pdf", mimeType: "application/pdf", capabilities: { canDownload: false } }, new Response("should not be downloaded"));
    const denied = await worker.fetch(driveRequest("file-456", token), env);
    expect(denied.status).toBe(403);
    expect(deniedFetch.calls).toHaveLength(1);
  });

  it("enforces ID and content-size limits before returning bytes", async () => {
    const env = testEnv();
    const token = await tokenFor(env);
    const invalid = await worker.fetch(driveRequest("bad!id", token), env);
    expect(invalid.status).toBe(400);

    const tooLargeFetch = googleFetch({ id: "large-123", name: "large.bin", mimeType: "application/octet-stream", size: String(25 * 1024 * 1024 + 1), capabilities: { canDownload: true } }, new Response(new Uint8Array([1])));
    const tooLarge = await worker.fetch(driveRequest("large-123", token), env);
    expect(tooLarge.status).toBe(413);
    expect(tooLargeFetch.calls).toHaveLength(1);
  });
});
