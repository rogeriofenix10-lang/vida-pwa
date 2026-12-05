import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  loadIrisSyncRecords: vi.fn(),
  saveIrisSyncRecord: vi.fn(),
  uploadIrisFile: vi.fn(),
  downloadIrisFile: vi.fn(),
}));

vi.mock("@/lib/irisLocalStore", () => ({
  readLocal: vi.fn(async (key: string, fallback: unknown) => structuredClone(mocks.store.has(key) ? mocks.store.get(key) : fallback)),
  writeLocal: vi.fn(async (key: string, value: unknown) => { mocks.store.set(key, structuredClone(value)); }),
  writeLocalBatch: vi.fn(async (values: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(values)) mocks.store.set(key, structuredClone(value));
  }),
}));

vi.mock("@/lib/irisWorker", () => ({
  loadIrisSyncRecords: mocks.loadIrisSyncRecords,
  saveIrisSyncRecord: mocks.saveIrisSyncRecord,
  uploadIrisFile: mocks.uploadIrisFile,
  downloadIrisFile: mocks.downloadIrisFile,
}));

import { prepareIrisSync, summarizeIrisSyncPlan } from "@/lib/irisSync";

async function fingerprint(value: unknown) {
  const sorted = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sorted);
    if (!item || typeof item !== "object") return item;
    return Object.fromEntries(Object.keys(item).sort().map((key) => [key, sorted((item as Record<string, unknown>)[key])]));
  };
  const bytes = new TextEncoder().encode(JSON.stringify(sorted(value)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const remote = (id: string, payload: Record<string, unknown>, revision = 1, deletedAt: string | null = null) => ({
  id, payload, revision, updatedAt: "2026-12-01T00:00:00.000Z", deletedAt,
});

beforeEach(() => {
  mocks.store.clear();
  mocks.loadIrisSyncRecords.mockReset();
  mocks.loadIrisSyncRecords.mockResolvedValue({ items: [], truncated: false });
  mocks.saveIrisSyncRecord.mockReset();
  mocks.uploadIrisFile.mockReset();
  mocks.downloadIrisFile.mockReset();
});

describe("Iris device synchronization planning", () => {
  it("keeps concurrent edits as a conflict and previews independent first-time records both ways", async () => {
    const baselineLocal = { id: "shared", description: "before", amount: 10 };
    mocks.store.set("irisFinances", [
      { id: "shared", description: "edit on this device", amount: 10 },
      { id: "local-new", description: "new local", amount: 2 },
    ]);
    mocks.store.set("irisSyncState", {
      version: 1,
      collections: {
        finances: {
          shared: { localHash: await fingerprint(baselineLocal), remoteRevision: 1, remoteDeleted: false, localDeleted: false },
        },
      },
    });
    mocks.loadIrisSyncRecords.mockResolvedValue({
      truncated: false,
      items: [
        remote("shared", { id: "shared", description: "edit on notebook", amount: 10 }, 2),
        remote("remote-new", { id: "remote-new", description: "new remote", amount: 4 }),
      ],
    });

    const plan = await prepareIrisSync("finances");
    expect(plan.actions.find((action) => action.id === "shared")?.kind).toBe("conflict");
    expect(plan.actions.find((action) => action.id === "local-new")?.kind).toBe("upload");
    expect(plan.actions.find((action) => action.id === "remote-new")?.kind).toBe("download");
    expect(summarizeIrisSyncPlan(plan)).toMatchObject({ uploads: 1, downloads: 1, conflicts: 1 });
  });

  it("proposes a remote tombstone only when the local deletion is based on the current remote revision", async () => {
    const previous = { id: "deleted-here", description: "apagar" };
    mocks.store.set("irisFinances", []);
    mocks.store.set("irisSyncState", {
      version: 1,
      collections: {
        finances: {
          "deleted-here": { localHash: await fingerprint(previous), remoteRevision: 4, remoteDeleted: false, localDeleted: false },
        },
      },
    });
    mocks.loadIrisSyncRecords.mockResolvedValue({ truncated: false, items: [remote("deleted-here", previous, 4)] });

    const plan = await prepareIrisSync("finances");
    expect(plan.actions[0]).toMatchObject({ id: "deleted-here", kind: "deleteRemote" });
  });

  it("does not transmit an unchanged record and accepts a concurrent remote revision with identical content", async () => {
    const item = { id: "same", description: "estável", amount: 12 };
    mocks.store.set("irisFinances", [item]);
    mocks.store.set("irisSyncState", {
      version: 1,
      collections: {
        finances: {
          same: { localHash: await fingerprint(item), remoteRevision: 1, remoteDeleted: false, localDeleted: false },
        },
      },
    });
    mocks.loadIrisSyncRecords.mockResolvedValue({ truncated: false, items: [remote("same", item, 2)] });

    const plan = await prepareIrisSync("finances");
    expect(plan.actions[0]?.kind).toBe("noop");
  });
});
