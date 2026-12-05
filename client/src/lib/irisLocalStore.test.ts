import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { zipSync } from "fflate";
import {
  assertLocalFileSize,
  clearFinancialDocumentsIfCount,
  clearFinancialLedgerIfCount,
  buildLocalBackup,
  csvCell,
  inspectBackupFile,
  MAX_BACKUP_UNCOMPRESSED_BYTES,
  MAX_LOCAL_FILE_BYTES,
  restoreLocalBackup,
  unzipBackupArchive,
} from "./irisLocalStore";

function fakeLocalRecords(initial: Record<string, unknown>) {
  const records = new Map(Object.entries(initial));
  const database = {
    objectStoreNames: { contains: () => true },
    createObjectStore: vi.fn(),
    close: vi.fn(),
    transaction: () => {
      let completionScheduled = false;
      const transaction: {
        oncomplete: (() => void) | null;
        onabort: (() => void) | null;
        onerror: (() => void) | null;
        error: DOMException | null;
        objectStore: () => unknown;
        abort: () => void;
      } = {
        oncomplete: null,
        onabort: null,
        onerror: null,
        error: null,
        objectStore: () => store,
        abort: () => queueMicrotask(() => transaction.onabort?.()),
      };
      const store = {
        get: (key: string) => {
          const request: { result?: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null } = { onsuccess: null, onerror: null };
          queueMicrotask(() => { request.result = records.get(key); request.onsuccess?.(); });
          return request as unknown as IDBRequest<unknown>;
        },
        put: (value: unknown, key: string) => {
          records.set(key, structuredClone(value));
          const request = { result: key, onsuccess: null, onerror: null };
          if (!completionScheduled) {
            completionScheduled = true;
            setTimeout(() => transaction.oncomplete?.(), 0);
          }
          return request as unknown as IDBRequest<IDBValidKey>;
        },
      };
      return transaction as unknown as IDBTransaction;
    },
  } as unknown as IDBDatabase;
  const factory = {
    open: () => {
      const request: Record<string, unknown> = { result: database };
      queueMicrotask(() => (request.onsuccess as (() => void) | null)?.());
      return request as unknown as IDBOpenDBRequest;
    },
  };
  return { factory, records, database };
}

describe("local file and CSV guards", () => {
  it("accepts the documented 50 MiB boundary and rejects larger files", () => {
    expect(() => assertLocalFileSize({ size: MAX_LOCAL_FILE_BYTES })).not.toThrow();
    expect(() => assertLocalFileSize({ size: MAX_LOCAL_FILE_BYTES + 1 }, "Fatura"))
      .toThrow("limite local de 50 MB");
  });

  it("rejects an oversized backup before calling arrayBuffer", async () => {
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(0));
    const file = {
      name: "too-large.json",
      type: "application/json",
      size: MAX_LOCAL_FILE_BYTES + 1,
      arrayBuffer,
    } as unknown as File;
    await expect(inspectBackupFile(file)).rejects.toThrow("limite local de 50 MB");
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it("neutralizes formulas after whitespace/control prefixes and keeps CSV quoting", () => {
    for (const value of ["=1+1", "+SUM(A1:A2)", "-10", "@SUM(A1)", "\t\r\n=1+1"]) {
      expect(csvCell(value).startsWith("\"'")).toBe(true);
    }
    expect(csvCell('descrição "com aspas"')).toBe('"descrição ""com aspas"""');
    expect(csvCell("texto normal")).toBe('"texto normal"');
  });
});

describe("financial history deletion", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("clears only irisFinances when the confirmed count still matches", async () => {
    const documents = [{ id: "doc-kept", blob: new Blob(["original"]) }];
    const { factory, records, database } = fakeLocalRecords({
      irisFinances: [{ id: "one" }, { id: "two" }],
      irisDocuments: documents,
    });
    const localWindow = { indexedDB: factory, dispatchEvent: vi.fn() };
    vi.stubGlobal("indexedDB", factory);
    vi.stubGlobal("window", localWindow);

    await expect(clearFinancialLedgerIfCount(2)).resolves.toBe(2);

    expect(records.get("irisFinances")).toEqual([]);
    expect(records.get("irisDocuments")).toBe(documents);
    expect(database.close).toHaveBeenCalledOnce();
    expect(localWindow.dispatchEvent).toHaveBeenCalledOnce();
  });

  it("does not modify either collection if the count changed after confirmation", async () => {
    const finances = [{ id: "one" }, { id: "two" }];
    const documents = [{ id: "doc-kept" }];
    const { factory, records } = fakeLocalRecords({ irisFinances: finances, irisDocuments: documents });
    vi.stubGlobal("indexedDB", factory);
    vi.stubGlobal("window", { indexedDB: factory, dispatchEvent: vi.fn() });

    await expect(clearFinancialLedgerIfCount(3)).rejects.toThrow("nenhum registro foi apagado");

    expect(records.get("irisFinances")).toBe(finances);
    expect(records.get("irisDocuments")).toBe(documents);
  });

  it("removes only archived finance files and preserves ledger entries and contracts", async () => {
    const financeOriginal = { id: "invoice", kind: "financeiro", folder: "Financeiro", blob: new Blob(["original pdf"]) };
    const generalDocument = { id: "general", kind: "geral", folder: "Documentos" };
    const contract = { id: "contract", kind: "financeiro", folder: "Financeiro", classificationKind: "contrato" };
    const finances = [{ id: "entry-from-invoice" }];
    const { factory, records, database } = fakeLocalRecords({
      irisDocuments: [financeOriginal, generalDocument, contract],
      irisFinances: finances,
    });
    const localWindow = { indexedDB: factory, dispatchEvent: vi.fn() };
    vi.stubGlobal("indexedDB", factory);
    vi.stubGlobal("window", localWindow);

    await expect(clearFinancialDocumentsIfCount(1)).resolves.toBe(1);

    expect(records.get("irisDocuments")).toEqual([generalDocument, contract]);
    expect(records.get("irisFinances")).toBe(finances);
    expect(database.close).toHaveBeenCalledOnce();
    expect(localWindow.dispatchEvent).toHaveBeenCalledOnce();
  });

  it("preserves every document when its confirmed financial-document count has changed", async () => {
    const documents = [{ id: "invoice", kind: "financeiro", folder: "Financeiro" }];
    const finances = [{ id: "entry" }];
    const { factory, records } = fakeLocalRecords({ irisDocuments: documents, irisFinances: finances });
    vi.stubGlobal("indexedDB", factory);
    vi.stubGlobal("window", { indexedDB: factory, dispatchEvent: vi.fn() });

    await expect(clearFinancialDocumentsIfCount(2)).rejects.toThrow("A quantidade de documentos mudou");

    expect(records.get("irisDocuments")).toBe(documents);
    expect(records.get("irisFinances")).toBe(finances);
  });
});

describe("ZIP preflight limits", () => {
  it("rejects entry-count overflow before extracting archive contents", () => {
    const archive = zipSync({
      "manifest.json": new TextEncoder().encode("{}"),
      "documents/a.pdf": new Uint8Array([1, 2, 3]),
    });
    expect(() => unzipBackupArchive(archive, { maxEntries: 1 }))
      .toThrow("limite de 1 entradas");
  });

  it("rejects an oversized declared uncompressed size in the metadata-only pass", () => {
    const archive = zipSync({ "manifest.json": new TextEncoder().encode("{}") });
    const mutated = archive.slice();
    const view = new DataView(mutated.buffer, mutated.byteOffset, mutated.byteLength);
    let centralDirectoryOffset = -1;
    for (let offset = 0; offset < mutated.length - 4; offset += 1) {
      if (view.getUint32(offset, true) === 0x02014b50) {
        centralDirectoryOffset = offset;
        break;
      }
    }
    expect(centralDirectoryOffset).toBeGreaterThanOrEqual(0);
    view.setUint32(centralDirectoryOffset + 24, MAX_BACKUP_UNCOMPRESSED_BYTES + 1, true);
    expect(() => unzipBackupArchive(mutated)).toThrow("não foi expandido");
  });
});

describe("business data backups", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("includes CRM records and business-file metadata in v3, embedding originals only in complete backups", async () => {
    const blob = new Blob(["nome,empresa\nAna,Exemplo"], { type: "text/csv" });
    const record = { id: "client-1", kind: "cliente", name: "Ana", createdAt: "2026-12-01T00:00:00.000Z" };
    const importFile = {
      id: "source-1", name: "clientes.csv", mime: "text/csv", size: blob.size,
      hash: "a".repeat(64), createdAt: "2026-12-01T00:00:00.000Z", blob,
      purpose: "client-import", relatedRecordIds: ["client-1"],
    };
    const { factory } = fakeLocalRecords({ businessRecords: [record], businessImportFiles: [importFile] });
    vi.stubGlobal("indexedDB", factory);
    vi.stubGlobal("window", { indexedDB: factory, dispatchEvent: vi.fn() });
    vi.stubGlobal("localStorage", { getItem: () => "demo" });

    const light = await buildLocalBackup();
    expect(light.version).toBe(3);
    expect(light.businessRecords).toEqual([record]);
    expect(light.businessImportFiles[0]).toMatchObject({ id: "source-1", hash: "a".repeat(64) });
    expect(light.businessImportFiles[0].blob).toBeUndefined();

    const complete = await buildLocalBackup({ includeFiles: true });
    expect(complete.businessImportFiles[0].blobBase64).toBeTypeOf("string");
  });

  it("preserves matching local originals when restoring a light backup", async () => {
    const documentBlob = new Blob(["documento original"]);
    const businessBlob = new Blob(["clientes original"], { type: "text/csv" });
    const { factory, records } = fakeLocalRecords({
      irisDocuments: [{ id: "doc-1", name: "contrato.pdf", mime: "application/pdf", createdAt: "2026-12-01", hash: "doc-hash", blob: documentBlob }],
      businessImportFiles: [{ id: "source-1", name: "clientes.csv", mime: "text/csv", createdAt: "2026-12-01", size: businessBlob.size, hash: "source-hash", blob: businessBlob, purpose: "client-import" }],
    });
    vi.stubGlobal("indexedDB", factory);
    vi.stubGlobal("window", { indexedDB: factory, dispatchEvent: vi.fn() });
    vi.stubGlobal("localStorage", { setItem: vi.fn() });
    const backup = {
      format: "iris-local-backup", version: 3, backupType: "light", language: "pt-BR",
      approvals: [], mediaHistory: [], products: [], offlineWorkspace: [], businessContacts: [],
      businessRecords: [{ id: "client-1", name: "Ana" }],
      businessImportFiles: [{ id: "source-1", name: "clientes.csv", mime: "text/csv", size: businessBlob.size, hash: "source-hash", createdAt: "2026-12-01", purpose: "client-import" }],
      irisDocuments: [{ id: "doc-1", name: "contrato.pdf", mime: "application/pdf", createdAt: "2026-12-01", hash: "doc-hash" }],
      irisFinances: [], mode: "demo",
    };
    const bytes = new TextEncoder().encode(JSON.stringify(backup));
    const file = { name: "backup.json", type: "application/json", size: bytes.byteLength, arrayBuffer: async () => bytes.slice().buffer } as unknown as File;

    await restoreLocalBackup(file);

    expect(await (records.get("irisDocuments") as Array<{ blob: Blob }>)[0].blob.text()).toBe("documento original");
    expect(await (records.get("businessImportFiles") as Array<{ blob: Blob }>)[0].blob.text()).toBe("clientes original");
    expect(records.get("businessRecords")).toEqual([{ id: "client-1", name: "Ana" }]);
  });

  it("verifies and restores commercial originals from a complete v3 ZIP", async () => {
    const source = new TextEncoder().encode("clientes originais");
    const archivePath = "business-files/0-clientes.csv";
    const digest = createHash("sha256").update(source).digest("hex");
    const manifest = {
      format: "iris-local-backup", version: 3, backupType: "complete", language: "pt-BR",
      approvals: [], mediaHistory: [], products: [], offlineWorkspace: [], businessContacts: [],
      businessRecords: [{ id: "client-1", name: "Ana" }],
      businessImportFiles: [{ id: "source-1", name: "clientes.csv", mime: "text/csv", size: source.byteLength, hash: digest, createdAt: "2026-12-01", purpose: "client-import", archivePath }],
      irisDocuments: [], irisFinances: [], integrity: { [archivePath]: digest }, mode: "demo",
    };
    const archive = zipSync({ "manifest.json": new TextEncoder().encode(JSON.stringify(manifest)), [archivePath]: source });
    const { factory, records } = fakeLocalRecords({});
    vi.stubGlobal("indexedDB", factory);
    vi.stubGlobal("window", { indexedDB: factory, dispatchEvent: vi.fn() });
    vi.stubGlobal("localStorage", { setItem: vi.fn() });
    const file = { name: "backup-completo.zip", type: "application/zip", size: archive.byteLength, arrayBuffer: async () => archive.slice().buffer } as unknown as File;

    await restoreLocalBackup(file);

    expect(await (records.get("businessImportFiles") as Array<{ blob: Blob }>)[0].blob.text()).toBe("clientes originais");
    expect(records.get("businessRecords")).toEqual([{ id: "client-1", name: "Ana" }]);
  });
});

describe("backup validation before writes", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("rejects a backup missing a required collection before accessing local storage", async () => {
    const localWindow = { dispatchEvent: vi.fn() };
    vi.stubGlobal("window", localWindow);
    const bytes = new TextEncoder().encode(JSON.stringify({
      format: "iris-local-backup",
      version: 2,
      backupType: "complete",
      language: "pt-BR",
      approvals: [],
      mediaHistory: [],
      products: [],
      offlineWorkspace: [],
      businessContacts: [],
      irisDocuments: [],
      // irisFinances intentionally absent
    }));
    const fakeFile = {
      name: "backup-incompleto.json",
      type: "application/json",
      size: bytes.byteLength,
      arrayBuffer: async () => bytes.slice().buffer,
    } as unknown as File;

    await expect(restoreLocalBackup(fakeFile)).rejects.toThrow("coleção obrigatória “irisFinances”");
    expect(localWindow.dispatchEvent).not.toHaveBeenCalled();
  });
});
