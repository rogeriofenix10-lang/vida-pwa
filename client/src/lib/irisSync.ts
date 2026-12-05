import {
  downloadIrisFile,
  loadIrisSyncRecords,
  saveIrisSyncRecord,
  uploadIrisFile,
  type IrisDataRow,
  type IrisSyncCollection,
  type IrisSyncRecord,
} from "@/lib/irisWorker";
import { documentFileHash } from "@/lib/documentLibrary";
import { readLocal, writeLocal, writeLocalBatch } from "@/lib/irisLocalStore";
import { sanitizeFinancialRecords } from "@shared/financialPrivacy";

export type SyncLocalRecord = IrisDataRow & { id: string };
export type SyncActionKind = "upload" | "download" | "deleteRemote" | "conflict" | "noop";
export type SyncAction = {
  id: string;
  kind: SyncActionKind;
  local: SyncLocalRecord | null;
  remote: IrisSyncRecord | null;
  localHash: string | null;
  reason?: string;
};
export type IrisSyncBaseline = {
  localHash: string | null;
  remoteRevision: number;
  remoteDeleted: boolean;
  localDeleted: boolean;
};
export type IrisSyncState = {
  version: 1;
  collections: Partial<Record<IrisSyncCollection, Record<string, IrisSyncBaseline>>>;
};
export type IrisSyncPlan = {
  collection: IrisSyncCollection;
  localItems: SyncLocalRecord[];
  remoteItems: IrisSyncRecord[];
  actions: SyncAction[];
  truncated: boolean;
  includeOriginals: boolean;
  originalUploads: number;
  originalUploadBytes: number;
  originalDownloads: number;
  originalDownloadBytes: number;
  oversizedOriginals: number;
  oversizedRemoteOriginals: number;
};
export type IrisSyncApplyResult = {
  applied: number;
  uploaded: number;
  downloaded: number;
  deletedRemotely: number;
  conflicts: SyncAction[];
  errors: Array<{ id: string; message: string }>;
};

const STATE_KEY = "irisSyncState";
const LOCAL_KEYS: Record<IrisSyncCollection, string> = {
  documents: "irisDocuments",
  finances: "irisFinances",
};
const MAX_SYNC_PAYLOAD_BYTES = 100 * 1024;
const MAX_REMOTE_FILE_BYTES = 25 * 1024 * 1024;
const EMPTY_STATE: IrisSyncState = { version: 1, collections: {} };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function localId(item: unknown): string {
  if (!isRecord(item) || typeof item.id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(item.id)) {
    throw new Error("A coleção local contém um registro sem identificador seguro; nada foi enviado.");
  }
  return item.id;
}

function payloadFor(collection: IrisSyncCollection, item: SyncLocalRecord): IrisDataRow {
  const copy: Record<string, unknown> = { ...item };
  delete copy.blob;
  delete copy.blobBase64;
  delete copy.blobType;
  delete copy.archivePath;
  if (collection === "documents") {
    delete copy.processing;
    delete copy.processingError;
    if (typeof copy.remoteFileId !== "string" &&
        (typeof copy.storageKey === "string" || typeof copy.storagekey === "string")) {
      copy.remoteFileId = item.id;
    }
    if (typeof copy.remoteFileId === "string" && typeof copy.remoteFileHash !== "string" && typeof copy.hash === "string") {
      copy.remoteFileHash = copy.hash;
    }
    delete copy.storageKey;
    delete copy.storagekey;
  }
  const safe = sanitizeFinancialRecords(copy);
  let encoded: string;
  try { encoded = JSON.stringify(safe); }
  catch { throw new Error(`O registro “${item.id}” não pode ser serializado com segurança.`); }
  if (new TextEncoder().encode(encoded).byteLength > MAX_SYNC_PAYLOAD_BYTES) {
    throw new Error(`O registro “${item.id}” excede 100 KiB de metadados; foi preservado localmente e não será enviado.`);
  }
  return JSON.parse(encoded) as IrisDataRow;
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
}

async function fingerprint(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(stable(value)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readState(value: unknown): IrisSyncState {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.collections)) return structuredClone(EMPTY_STATE);
  return value as IrisSyncState;
}

function syncOriginalNeeded(item: SyncLocalRecord, includeOriginals: boolean) {
  if (!includeOriginals || !(item.blob instanceof Blob)) return false;
  if (item.blob.size > MAX_REMOTE_FILE_BYTES) return false;
  const remoteFileId = typeof item.remoteFileId === "string"
    ? item.remoteFileId
    : typeof item.storageKey === "string" || typeof item.storagekey === "string" ? item.id : "";
  const remoteFileHash = typeof item.remoteFileHash === "string"
    ? item.remoteFileHash
    : remoteFileId && typeof item.hash === "string" ? item.hash : "";
  return !remoteFileId || !remoteFileHash || remoteFileHash !== String(item.hash ?? "");
}

export async function prepareIrisSync(
  collection: IrisSyncCollection,
  options: { includeOriginals?: boolean } = {},
): Promise<IrisSyncPlan> {
  const includeOriginals = collection === "documents" && options.includeOriginals === true;
  const rawLocal = await readLocal<unknown>(LOCAL_KEYS[collection], []);
  if (!Array.isArray(rawLocal)) throw new Error("A coleção local tem um formato inesperado; nada foi sincronizado.");
  const localItems = rawLocal.map((item) => {
    if (!isRecord(item)) throw new Error("A coleção local contém um registro inválido; nada foi sincronizado.");
    return { ...item, id: localId(item) } as SyncLocalRecord;
  });
  const localById = new Map(localItems.map((item) => [item.id, item]));
  const [remote, rawState] = await Promise.all([
    loadIrisSyncRecords(collection),
    readLocal<unknown>(STATE_KEY, EMPTY_STATE),
  ]);
  if (remote.truncated) {
    throw new Error("O servidor informou mais de 1.000 registros nesta categoria. A sincronização foi interrompida para não aplicar uma lista incompleta.");
  }
  const state = readState(rawState);
  const baseline = state.collections[collection] ?? {};
  const remoteById = new Map(remote.items.map((item) => [item.id, item]));
  const ids = new Set([...localById.keys(), ...remoteById.keys(), ...Object.keys(baseline)]);
  const actions: SyncAction[] = [];

  for (const id of ids) {
    const local = localById.get(id) ?? null;
    const remoteItem = remoteById.get(id) ?? null;
    const previous = baseline[id];
    const localHash = local ? await fingerprint(payloadFor(collection, local)) : null;

    if (collection === "documents" && local?.processing === true) {
      actions.push({ id, kind: "conflict", local, remote: remoteItem, localHash, reason: "A leitura local deste documento ainda está em andamento; sincronize depois que terminar." });
      continue;
    }

    if (!remoteItem) {
      if (!local) continue;
      if (previous) {
        actions.push({ id, kind: "conflict", local, remote: null, localHash, reason: "O registro remoto esperado não foi encontrado; confirme qual cópia preservar." });
      } else {
        actions.push({ id, kind: "upload", local, remote: null, localHash });
      }
      continue;
    }

    if (remoteItem.deletedAt) {
      if (!local) {
        actions.push({ id, kind: "noop", local: null, remote: remoteItem, localHash: null });
      } else {
        actions.push({ id, kind: "conflict", local, remote: remoteItem, localHash, reason: "Esta cópia existe neste aparelho, mas foi apagada ou restaurada em outro." });
      }
      continue;
    }

    if (!local) {
      if (!previous) {
        actions.push({ id, kind: "download", local: null, remote: remoteItem, localHash: null });
      } else if (previous.localDeleted && remoteItem.revision === previous.remoteRevision) {
        actions.push({ id, kind: "noop", local: null, remote: remoteItem, localHash: null });
      } else if (!previous.localDeleted && remoteItem.revision === previous.remoteRevision) {
        actions.push({ id, kind: "deleteRemote", local: null, remote: remoteItem, localHash: null });
      } else {
        actions.push({ id, kind: "conflict", local: null, remote: remoteItem, localHash: null, reason: "A remoção local concorre com uma alteração remota." });
      }
      continue;
    }

    const remoteHash = await fingerprint(payloadFor(collection, { ...remoteItem.payload, id } as SyncLocalRecord));
    if (localHash === remoteHash) {
      const needsFile = collection === "documents" && syncOriginalNeeded(local, includeOriginals);
      actions.push(needsFile
        ? { id, kind: "upload", local, remote: remoteItem, localHash }
        : { id, kind: "noop", local, remote: remoteItem, localHash });
      continue;
    }
    if (!previous) {
      actions.push({ id, kind: "conflict", local, remote: remoteItem, localHash, reason: "As duas cópias têm o mesmo identificador, mas ainda não há uma base anterior para comparar." });
      continue;
    }
    const localChanged = localHash !== previous.localHash;
    const remoteChanged = remoteItem.revision !== previous.remoteRevision;
    if (localChanged && remoteChanged) {
      actions.push({ id, kind: "conflict", local, remote: remoteItem, localHash, reason: "Este registro mudou nos dois aparelhos desde a última sincronização." });
    } else if (localChanged) {
      actions.push({ id, kind: "upload", local, remote: remoteItem, localHash });
    } else if (remoteChanged) {
      actions.push({ id, kind: "download", local, remote: remoteItem, localHash });
    } else {
      actions.push({ id, kind: "conflict", local, remote: remoteItem, localHash, reason: "As cópias diferem sem uma revisão nova identificável; nenhuma foi escolhida automaticamente." });
    }
  }

  const fileActions = actions.filter((action) => action.kind === "upload" && action.local && syncOriginalNeeded(action.local, includeOriginals));
  const incomingFileActions = includeOriginals
    ? actions.filter((action) => action.kind === "download" && action.remote &&
        typeof action.remote.payload.remoteFileId === "string" &&
        (!(action.local?.blob instanceof Blob) || action.local.hash !== action.remote.payload.remoteFileHash))
    : [];
  const oversizedOriginals = includeOriginals
    ? actions.filter((action) => action.kind === "upload" && action.local?.blob instanceof Blob && action.local.blob.size > MAX_REMOTE_FILE_BYTES).length
    : 0;
  const oversizedRemoteOriginals = incomingFileActions.filter((action) => Number(action.remote?.payload.size || 0) > MAX_REMOTE_FILE_BYTES).length;
  return {
    collection,
    localItems,
    remoteItems: remote.items,
    actions,
    truncated: remote.truncated,
    includeOriginals,
    originalUploads: fileActions.length,
    originalUploadBytes: fileActions.reduce((sum, action) => sum + Number(action.local?.blob instanceof Blob ? action.local.blob.size : 0), 0),
    originalDownloads: incomingFileActions.filter((action) => Number(action.remote?.payload.size || 0) <= MAX_REMOTE_FILE_BYTES).length,
    originalDownloadBytes: incomingFileActions.reduce((sum, action) => {
      const size = Number(action.remote?.payload.size || 0);
      return size <= MAX_REMOTE_FILE_BYTES ? sum + size : sum;
    }, 0),
    oversizedOriginals,
    oversizedRemoteOriginals,
  };
}

function currentLocalItems(items: unknown): SyncLocalRecord[] {
  if (!Array.isArray(items)) throw new Error("A coleção local mudou para um formato inválido; nenhuma cópia foi sobrescrita.");
  return items.filter(isRecord).map((item) => ({ ...item, id: String(item.id ?? "") })).filter((item) => item.id);
}

function baselineFor(localHash: string | null, remote: IrisSyncRecord, localDeleted = false): IrisSyncBaseline {
  return {
    localHash,
    remoteRevision: remote.revision,
    remoteDeleted: Boolean(remote.deletedAt),
    localDeleted,
  };
}

async function prepareUploadPayload(
  collection: IrisSyncCollection,
  local: SyncLocalRecord,
  includeOriginals: boolean,
) {
  let payload = payloadFor(collection, local);
  let updatedLocal = local;
  let fileUploaded = false;
  if (collection === "documents" && syncOriginalNeeded(local, includeOriginals) && local.blob instanceof Blob) {
    const calculatedHash = typeof local.hash === "string" && local.hash
      ? local.hash
      : await documentFileHash(local.blob);
    const uploaded = await uploadIrisFile(
      new File([local.blob], String(local.name || "documento"), { type: String(local.mime || local.blob.type || "application/octet-stream") }),
      `sync-${crypto.randomUUID()}`,
    );
    payload = { ...payload, remoteFileId: uploaded.id, remoteFileHash: calculatedHash };
    updatedLocal = { ...local, remoteFileId: uploaded.id, remoteFileHash: calculatedHash };
    fileUploaded = true;
  }
  return { payload, updatedLocal, fileUploaded };
}

async function materializeRemote(
  collection: IrisSyncCollection,
  remote: IrisSyncRecord,
  local: SyncLocalRecord | null,
  includeOriginals: boolean,
): Promise<SyncLocalRecord> {
  const next: SyncLocalRecord = { ...remote.payload, id: remote.id } as SyncLocalRecord;
  if (collection !== "documents") return next;
  const fileId = typeof remote.payload.remoteFileId === "string" ? remote.payload.remoteFileId : "";
  const localFileMatches = Boolean(local?.blob instanceof Blob && typeof remote.payload.remoteFileHash === "string" && local.hash === remote.payload.remoteFileHash);
  if (includeOriginals && fileId && !localFileMatches) {
    const declaredSize = Number(remote.payload.size ?? 0);
    if (Number.isFinite(declaredSize) && declaredSize > MAX_REMOTE_FILE_BYTES) {
      throw new Error(`O original “${String(next.name ?? remote.id)}” excede o limite de download de 25 MB e não foi transferido.`);
    }
    const blob = await downloadIrisFile(fileId);
    if (blob.size > MAX_REMOTE_FILE_BYTES) throw new Error(`O original “${String(next.name ?? remote.id)}” excede o limite de download de 25 MB e não foi substituído localmente.`);
    next.blob = blob;
  } else if (local?.blob instanceof Blob) {
    // Without an explicit originals transfer, preserve the local bytes even when metadata changes.
    next.blob = local.blob;
    if (typeof local.hash === "string") next.hash = local.hash;
  }
  return next;
}

function addMutation(
  mutations: Map<string, SyncLocalRecord | null>,
  itemId: string,
  value: SyncLocalRecord | null,
) {
  mutations.set(itemId, value);
}

function writeMutationsIntoLatest(
  latest: SyncLocalRecord[],
  mutations: Map<string, SyncLocalRecord | null>,
) {
  const byId = new Map(latest.map((item) => [item.id, item]));
  for (const [id, value] of mutations) {
    if (value) byId.set(id, value);
    else byId.delete(id);
  }
  return [...byId.values()];
}

export async function applyIrisSyncPlan(plan: IrisSyncPlan): Promise<IrisSyncApplyResult> {
  const result: IrisSyncApplyResult = { applied: 0, uploaded: 0, downloaded: 0, deletedRemotely: 0, conflicts: [], errors: [] };
  const mutations = new Map<string, SyncLocalRecord | null>();
  const mutationExpectedHash = new Map<string, string | null>();
  const baselines = new Map<string, IrisSyncBaseline>();
  const collectionState = readState(await readLocal<unknown>(STATE_KEY, EMPTY_STATE));
  const currentBaseline = collectionState.collections[plan.collection] ?? {};

  for (const action of plan.actions) {
    if (action.kind === "conflict") { result.conflicts.push(action); continue; }
    if (action.kind === "noop") {
      if (action.remote) {
        baselines.set(action.id, baselineFor(action.localHash, action.remote, !action.local));
      }
      continue;
    }
    if (action.kind === "upload" || action.kind === "deleteRemote") {
      try {
        const deleting = action.kind === "deleteRemote";
        let payload: IrisDataRow = {};
        let updatedLocal = action.local;
        let fileUploaded = false;
        if (!deleting && action.local) {
          const prepared = await prepareUploadPayload(plan.collection, action.local, plan.includeOriginals);
          payload = prepared.payload;
          updatedLocal = prepared.updatedLocal;
          fileUploaded = prepared.fileUploaded;
        }
        const response = await saveIrisSyncRecord(
          plan.collection,
          action.id,
          payload,
          action.remote?.revision ?? null,
          deleting,
        );
        if (!response.ok) {
          result.conflicts.push({ ...action, kind: "conflict", remote: response.current, reason: "A revisão mudou durante a transferência; atualize a prévia antes de escolher uma cópia." });
          continue;
        }
        const saved = response.item;
        if (!saved) throw new Error("O servidor não confirmou a revisão gravada.");
        if (updatedLocal && payload.remoteFileId !== undefined &&
            (fileUploaded || payload.remoteFileId !== action.local?.remoteFileId || payload.remoteFileHash !== action.local?.remoteFileHash)) {
          addMutation(mutations, action.id, updatedLocal);
          mutationExpectedHash.set(action.id, action.localHash);
        }
        const resultingLocalHash = deleting || !updatedLocal
          ? null
          : await fingerprint(payloadFor(plan.collection, updatedLocal));
        baselines.set(action.id, baselineFor(resultingLocalHash, saved, deleting));
        result.applied += 1;
        if (deleting) result.deletedRemotely += 1;
        else result.uploaded += 1;
      } catch (error) {
        result.errors.push({ id: action.id, message: error instanceof Error ? error.message : "Falha na sincronização." });
      }
      continue;
    }
    if (action.kind === "download" && action.remote) {
      try {
        const next = await materializeRemote(plan.collection, action.remote, action.local, plan.includeOriginals);
        addMutation(mutations, action.id, next);
        mutationExpectedHash.set(action.id, action.localHash);
        const nextHash = await fingerprint(payloadFor(plan.collection, next));
        baselines.set(action.id, baselineFor(nextHash, action.remote, false));
        result.applied += 1;
        result.downloaded += 1;
      } catch (error) {
        result.errors.push({ id: action.id, message: error instanceof Error ? error.message : "Falha ao receber a cópia remota." });
      }
    }
  }

  let latest = currentLocalItems(await readLocal<unknown>(LOCAL_KEYS[plan.collection], []));
  const applicable = new Map<string, SyncLocalRecord | null>();
  const raced = new Set<string>();
  for (const [id, value] of mutations) {
    const current = latest.find((item) => item.id === id) ?? null;
    const currentHash = current ? await fingerprint(payloadFor(plan.collection, current)) : null;
    if (currentHash !== mutationExpectedHash.get(id)) {
      raced.add(id);
      const original = plan.actions.find((action) => action.id === id);
      if (original) result.conflicts.push({ ...original, kind: "conflict", local: current, localHash: currentHash, reason: "Este aparelho também mudou durante a sincronização; a alteração local foi preservada." });
      continue;
    }
    if (plan.collection === "documents" && value && current) {
      applicable.set(id, {
        ...current,
        ...(typeof value.remoteFileId === "string" ? { remoteFileId: value.remoteFileId } : {}),
        ...(typeof value.remoteFileHash === "string" ? { remoteFileHash: value.remoteFileHash } : {}),
      });
    } else applicable.set(id, value);
  }
  for (const id of raced) baselines.delete(id);
  if (applicable.size) {
    try {
      latest = writeMutationsIntoLatest(latest, applicable);
      await writeLocal(LOCAL_KEYS[plan.collection], latest);
    } catch (error) {
      for (const id of applicable.keys()) baselines.delete(id);
      result.errors.push({ id: plan.collection, message: error instanceof Error ? error.message : "Não foi possível salvar os dados locais recebidos; as cópias locais foram preservadas." });
    }
  }
  collectionState.collections[plan.collection] = { ...currentBaseline, ...Object.fromEntries(baselines) };
  try { await writeLocal(STATE_KEY, collectionState); }
  catch (error) { result.errors.push({ id: "sync-state", message: error instanceof Error ? error.message : "O horário-base de sincronização não pôde ser salvo." }); }
  return result;
}

export async function resolveIrisSyncConflict(
  plan: IrisSyncPlan,
  action: SyncAction,
  choice: "local" | "remote",
): Promise<{ resolved: boolean; current?: IrisSyncRecord | null }> {
  if (action.kind !== "conflict") throw new Error("O item não é um conflito pendente.");
  const fresh = await loadIrisSyncRecords(plan.collection);
  if (fresh.truncated) throw new Error("A lista remota está incompleta; atualize a prévia antes de resolver o conflito.");
  const currentRemote = fresh.items.find((item) => item.id === action.id) ?? null;
  if ((currentRemote?.revision ?? null) !== (action.remote?.revision ?? null) || Boolean(currentRemote?.deletedAt) !== Boolean(action.remote?.deletedAt)) {
    throw new Error("A cópia remota mudou desde a prévia; atualize a sincronização antes de resolver.");
  }
  const latest = currentLocalItems(await readLocal<unknown>(LOCAL_KEYS[plan.collection], []));
  const currentLocal = latest.find((item) => item.id === action.id) ?? null;
  const currentHash = currentLocal ? await fingerprint(payloadFor(plan.collection, currentLocal)) : null;
  if (currentHash !== action.localHash) throw new Error("A cópia deste aparelho também mudou; atualize a prévia antes de resolver.");

  const state = readState(await readLocal<unknown>(STATE_KEY, EMPTY_STATE));
  const collectionState = state.collections[plan.collection] ?? {};
  if (choice === "local") {
    if (!currentLocal && !currentRemote) throw new Error("Não há cópia para preservar.");
    const payload = currentLocal ? (await prepareUploadPayload(plan.collection, currentLocal, plan.includeOriginals)).payload : {};
    const saved = await saveIrisSyncRecord(plan.collection, action.id, payload, currentRemote?.revision ?? null, !currentLocal);
    if (!saved.ok) return { resolved: false, current: saved.current };
    if (!saved.item) throw new Error("A revisão foi gravada sem confirmação do servidor.");
    const resultingHash = currentLocal ? await fingerprint(payload) : null;
    collectionState[action.id] = baselineFor(resultingHash, saved.item, !currentLocal);
    state.collections[plan.collection] = collectionState;
    if (currentLocal && plan.collection === "documents" && payload.remoteFileId) {
      const latestAfterUpload = currentLocalItems(await readLocal<unknown>(LOCAL_KEYS.documents, []));
      const stillCurrent = latestAfterUpload.find((item) => item.id === action.id) ?? null;
      const stillCurrentHash = stillCurrent ? await fingerprint(payloadFor("documents", stillCurrent)) : null;
      if (stillCurrentHash !== action.localHash) throw new Error("O documento mudou durante a resolução. A cópia remota foi mantida; atualize a prévia antes de continuar.");
      const updated = { ...currentLocal, remoteFileId: payload.remoteFileId, remoteFileHash: payload.remoteFileHash };
      await writeLocalBatch({ irisDocuments: writeMutationsIntoLatest(latestAfterUpload, new Map([[action.id, updated]])), [STATE_KEY]: state });
    } else await writeLocal(STATE_KEY, state);
    return { resolved: true, current: saved.item };
  }

  if (!currentRemote || currentRemote.deletedAt) {
    await writeLocal(LOCAL_KEYS[plan.collection], latest.filter((item) => item.id !== action.id));
    const baselineRemote = currentRemote ?? { id: action.id, payload: {}, revision: 0, updatedAt: new Date().toISOString(), deletedAt: null };
    collectionState[action.id] = baselineFor(null, baselineRemote, true);
    state.collections[plan.collection] = collectionState;
    await writeLocal(STATE_KEY, state);
    return { resolved: true, current: currentRemote };
  }

  const materialized = await materializeRemote(plan.collection, currentRemote, currentLocal, plan.includeOriginals);
  await writeLocal(LOCAL_KEYS[plan.collection], writeMutationsIntoLatest(latest, new Map([[action.id, materialized]])));
  const localHash = await fingerprint(payloadFor(plan.collection, materialized));
  collectionState[action.id] = baselineFor(localHash, currentRemote, false);
  state.collections[plan.collection] = collectionState;
  await writeLocal(STATE_KEY, state);
  return { resolved: true, current: currentRemote };
}

export function summarizeIrisSyncPlan(plan: IrisSyncPlan) {
  return {
    uploads: plan.actions.filter((action) => action.kind === "upload").length,
    downloads: plan.actions.filter((action) => action.kind === "download").length,
    remoteDeletes: plan.actions.filter((action) => action.kind === "deleteRemote").length,
    conflicts: plan.actions.filter((action) => action.kind === "conflict").length,
    unchanged: plan.actions.filter((action) => action.kind === "noop").length,
  };
}

export function syncItemLabel(action: SyncAction) {
  const value = action.local ?? action.remote?.payload;
  const label = value && (value.name || value.description || value.title);
  return typeof label === "string" && label.trim() ? label : action.id;
}
