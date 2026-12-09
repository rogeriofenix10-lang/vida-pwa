import { createIrisClockContext } from "@shared/irisTemporal";
import {
  clearIrisDeviceCredentialAndAdvanceGeneration,
  clearIrisDeviceCredentialIfCurrent,
  commitIrisDeviceCredential,
  deleteIrisDeviceCredentialIfCurrent,
  readIrisDeviceAuthSnapshot,
  type IrisDeviceAuthSnapshot,
  type IrisDeviceCredential,
} from "./irisDeviceStore";
import {
  attachCalendarIdentity,
  type GoogleCalendarEvent,
  type GoogleCalendarInfo,
} from "./calendar";

const DEFAULT_WORKER_URL = "https://iris-gemini-proxy.rogeriofenix10.workers.dev";
const MAX_REMOTE_PASSWORD_LENGTH = 256;
const MAX_DEVICE_NAME_LENGTH = 100;
const ACCESS_CHANGED_EVENT = "iris-access-changed";
const DEVICE_STATUS_EVENT = "iris-device-auth-status";
const REMOTE_OPT_IN_KEY = "iris.remoteOptIn";
export const IRIS_MEMORY_STORAGE_CONSENT_KEY = "iris.memory.remoteStorageConsent";
export const IRIS_MEMORY_USE_KEY = "iris.memory.useApprovedMemories";
const REFRESH_LOCK_NAME = "iris-device-refresh";

export const IRIS_WORKER_URL = String(
  import.meta.env.VITE_IRIS_WORKER_URL ?? DEFAULT_WORKER_URL,
).replace(/\/$/, "");

export function areApprovedMemoriesEnabled() {
  try { return typeof localStorage !== "undefined" && localStorage.getItem(IRIS_MEMORY_STORAGE_CONSENT_KEY) === "1" && localStorage.getItem(IRIS_MEMORY_USE_KEY) === "1"; }
  catch { return false; }
}

export function isIrisMemoryStorageEnabled() {
  try { return typeof localStorage !== "undefined" && localStorage.getItem(IRIS_MEMORY_STORAGE_CONSENT_KEY) === "1"; }
  catch { return false; }
}

export function setIrisMemoryStorageEnabled(enabled: boolean) {
  try {
    if (typeof localStorage === "undefined") return false;
    if (enabled) localStorage.setItem(IRIS_MEMORY_STORAGE_CONSENT_KEY, "1");
    else localStorage.removeItem(IRIS_MEMORY_STORAGE_CONSENT_KEY);
    if (typeof window !== "undefined") window.dispatchEvent(new Event("iris-memory-storage-consent-changed"));
    return true;
  } catch { return false; }
}

export function setApprovedMemoriesEnabled(enabled: boolean) {
  try {
    if (typeof localStorage === "undefined") return false;
    if (enabled && !isIrisMemoryStorageEnabled()) return false;
    if (enabled) localStorage.setItem(IRIS_MEMORY_USE_KEY, "1");
    else localStorage.removeItem(IRIS_MEMORY_USE_KEY);
    return true;
  } catch { return false; }
}

let workerBearerToken: string | null = null;
let workerTokenExpiresAt: number | null = null;
let localGeneration = 0;
let accessExpiryTimer: ReturnType<typeof setTimeout> | undefined;
let fallbackLockTail: Promise<void> = Promise.resolve();
let fallbackRefreshPromise: Promise<string | null> | null = null;
type AsyncWebLockManager = {
  request<T>(name: string, callback: (lock: Lock | null) => Promise<T>): Promise<T>;
};

type WorkerResponse = {
  text?: string;
  error?: string;
  details?: string;
  model?: string;
  sources?: Array<{ title: string; url: string; snippet?: string; fetchedAt?: string }>;
  searchBlocked?: boolean;
  searchError?: string;
};

type AuthDeviceResponse = {
  id?: string;
  refreshToken?: string;
  expiresAt?: string | number;
  name?: string;
};

type AuthResponse = {
  ok?: boolean;
  token?: string;
  expiresAt?: string | number;
  expiresIn?: number;
  device?: AuthDeviceResponse;
  error?: string;
  details?: string;
};

export type IrisRemoteDevice = {
  id: string;
  name: string;
  createdAt: string | null;
  lastUsedAt: string | null;
  expiresAt: string | null;
};

export type IrisLockResult = {
  storageCleared: boolean;
  revokeAttempted: boolean;
  revoked: boolean;
  error?: string;
};

function dispatchAccessChanged() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(ACCESS_CHANGED_EVENT));
}

function notifyDeviceStatus(message: string) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(DEVICE_STATUS_EVENT, { detail: message }));
  }
}

function clearMemoryAccess(announce = true) {
  workerBearerToken = null;
  workerTokenExpiresAt = null;
  if (accessExpiryTimer !== undefined) {
    clearTimeout(accessExpiryTimer);
    accessExpiryTimer = undefined;
  }
  if (announce) dispatchAccessChanged();
}

function parseExpiry(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value))
    return value < 1_000_000_000_000 ? value * 1000 : value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function isIrisRemoteModeEnabled() {
  if (typeof window === "undefined") return false;
  try {
    return localStorage.getItem("iris.mode") === "connected" &&
      localStorage.getItem(REMOTE_OPT_IN_KEY) === "1";
  } catch {
    return false;
  }
}

export { isIrisRemoteModeEnabled };

function setMemoryAccess(token: string, expiresAt: number, expectedGeneration: number) {
  if (expectedGeneration !== localGeneration || !isIrisRemoteModeEnabled()) return false;
  workerBearerToken = token;
  workerTokenExpiresAt = expiresAt;
  if (accessExpiryTimer !== undefined) clearTimeout(accessExpiryTimer);
  const delay = Math.max(0, Math.min(expiresAt - Date.now(), 2_147_000_000));
  accessExpiryTimer = setTimeout(() => {
    if (workerBearerToken === token && workerTokenExpiresAt === expiresAt) {
      // Access tokens expire from memory only; the separate refresh credential remains persisted.
      clearMemoryAccess();
      void restoreIrisAccess();
    }
  }, delay);
  dispatchAccessChanged();
  return true;
}

export function isIrisAccessUnlocked() {
  if (!isIrisRemoteModeEnabled()) {
    if (workerBearerToken) clearMemoryAccess();
    return false;
  }
  if (!workerBearerToken) return false;
  if (workerTokenExpiresAt !== null && Date.now() >= workerTokenExpiresAt) {
    clearMemoryAccess();
    return false;
  }
  return true;
}

function navigatorLocks(): AsyncWebLockManager | undefined {
  if (typeof navigator === "undefined") return undefined;
  return (navigator as unknown as { locks?: AsyncWebLockManager }).locks;
}

function withFallbackMutex<T>(operation: () => Promise<T>): Promise<T> {
  const run = fallbackLockTail.then(operation, operation);
  fallbackLockTail = run.then(() => undefined, () => undefined);
  return run;
}

function withDeviceLock<T>(operation: () => Promise<T>): Promise<T> {
  const locks = navigatorLocks();
  return locks
    ? locks.request<T>(REFRESH_LOCK_NAME, () => operation())
    : withFallbackMutex(operation);
}

function coordinateRefresh(operation: () => Promise<string | null>): Promise<string | null> {
  const locks = navigatorLocks();
  if (locks) return locks.request<string | null>(REFRESH_LOCK_NAME, () => operation());
  if (fallbackRefreshPromise) return fallbackRefreshPromise;
  fallbackRefreshPromise = withFallbackMutex(operation).finally(() => {
    fallbackRefreshPromise = null;
  });
  return fallbackRefreshPromise;
}

function currentGenerationIs(expected: number) {
  return localGeneration === expected && isIrisRemoteModeEnabled();
}

function sameRefreshCredential(
  left: IrisDeviceCredential | null,
  right: IrisDeviceCredential | null,
) {
  return Boolean(
    left && right && left.deviceId === right.deviceId && left.refreshToken === right.refreshToken,
  );
}

function storeErrorText(error: unknown) {
  return error instanceof Error
    ? error.message
    : "O armazenamento seguro deste dispositivo não está disponível.";
}

async function authPost(path: string, body: unknown) {
  let response: Response;
  try {
    response = await fetch(`${IRIS_WORKER_URL}${path}`, {
      method: "POST",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("Não foi possível acessar a autenticação remota agora.");
  }
  const data = (await response.json().catch(() => ({}))) as AuthResponse;
  return { response, data };
}

async function revokeWithRefresh(credential: IrisDeviceCredential) {
  const { response, data } = await authPost("/auth/device/revoke", {
    deviceId: credential.deviceId,
    refreshToken: credential.refreshToken,
  });
  return response.ok && data.ok === true;
}

function validAccessResponse(data: AuthResponse) {
  const expiresAt = parseExpiry(data.expiresAt);
  return data.ok === true && typeof data.token === "string" && data.token.length > 0 &&
    expiresAt !== null && expiresAt > Date.now()
    ? expiresAt
    : null;
}

function validDeviceResponse(device: AuthDeviceResponse | undefined): IrisDeviceCredential | null {
  const expiresAt = parseExpiry(device?.expiresAt);
  if (
    typeof device?.id !== "string" || !device.id ||
    typeof device.refreshToken !== "string" || !device.refreshToken ||
    expiresAt === null || expiresAt <= Date.now()
  ) return null;
  return {
    deviceId: device.id,
    refreshToken: device.refreshToken,
    expiresAt,
    name: typeof device.name === "string" ? device.name : "Este navegador",
  };
}

function loginFailureMessage(status: number) {
  return status === 401 || status === 403
    ? "A senha master não foi aceita. Confira e tente novamente."
    : "Não foi possível validar o acesso remoto agora.";
}

function currentDeviceName() {
  if (typeof navigator === "undefined") return "Navegador atual";
  const agent = navigator.userAgent;
  const browser = /Edg\//.test(agent) ? "Edge" : /Firefox\//.test(agent) ? "Firefox" :
    /Chrome\//.test(agent) ? "Chrome" : /Safari\//.test(agent) ? "Safari" : "Navegador";
  const platform = navigator.platform ? ` em ${navigator.platform}` : "";
  return `Este dispositivo · ${browser}${platform}`.slice(0, MAX_DEVICE_NAME_LENGTH);
}

export async function unlockIrisAccess(
  password: string,
  rememberDevice = true,
): Promise<{ ok: true; remembered: boolean; warning?: string }> {
  if (!isIrisRemoteModeEnabled()) {
    throw new Error("O modo Demonstração está ativo e não envia dados. Ative os serviços remotos nas Configurações antes de desbloquear.");
  }
  if (typeof password !== "string" || password.length === 0 || password.length > MAX_REMOTE_PASSWORD_LENGTH) {
    throw new Error("Informe uma senha master válida com até 256 caracteres.");
  }

  let expectedGeneration = localGeneration;
  let expectedSnapshot: IrisDeviceAuthSnapshot | null = null;
  if (rememberDevice) {
    try {
      expectedSnapshot = await readIrisDeviceAuthSnapshot();
    } catch (error) {
      throw new Error(storeErrorText(error));
    }
    if (!currentGenerationIs(expectedGeneration)) {
      throw new Error("O acesso foi cancelado porque o modo remoto mudou.");
    }
  } else {
    const lockResult = await lockIrisAccess();
    if (!lockResult.storageCleared || (lockResult.revokeAttempted && !lockResult.revoked)) {
      throw new Error(lockResult.error ?? "Não foi possível remover a lembrança anterior deste dispositivo.");
    }
    expectedGeneration = localGeneration;
  }

  const { response, data } = await authPost("/auth/login", {
    password,
    rememberDevice,
    ...(rememberDevice ? { deviceName: currentDeviceName() } : {}),
  });
  const accessExpiry = validAccessResponse(data);
  if (!response.ok || accessExpiry === null) throw new Error(loginFailureMessage(response.status));

  if (!rememberDevice && data.device) {
    const accidentalDevice = validDeviceResponse(data.device);
    if (accidentalDevice) {
      let revoked = false;
      try { revoked = await revokeWithRefresh(accidentalDevice); } catch { /* report below */ }
      throw new Error(revoked
        ? "O Worker criou uma sessão lembrável apesar da opção desativada; ela foi revogada. Tente novamente."
        : "O Worker criou uma sessão lembrável apesar da opção desativada e não confirmou a revogação. Remova-a no painel de dispositivos.");
    }
  }

  const deviceCredential = rememberDevice ? validDeviceResponse(data.device) : null;
  if (rememberDevice && deviceCredential && expectedSnapshot) {
    if (!currentGenerationIs(expectedGeneration)) {
      let revoked = false;
      try { revoked = await revokeWithRefresh(deviceCredential); } catch { /* report below */ }
      throw new Error(revoked
        ? "O acesso foi cancelado e o novo dispositivo foi revogado."
        : "O acesso foi cancelado, mas o Worker não confirmou a revogação do novo dispositivo.");
    }

    try {
      const committed = await commitIrisDeviceCredential(deviceCredential, expectedSnapshot);
      if (!committed) {
        let revoked = false;
        try { revoked = await revokeWithRefresh(deviceCredential); } catch { /* report below */ }
        throw new Error(revoked
          ? "O modo foi protegido durante o login; o novo dispositivo foi revogado e não será lembrado."
          : "O modo foi protegido durante o login; a credencial não foi salva e a revogação do novo dispositivo não foi confirmada.");
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("O modo foi protegido")) throw error;
      let revoked = false;
      try { revoked = await revokeWithRefresh(deviceCredential); } catch { /* report below */ }
      throw new Error(revoked
        ? `A senha foi aceita, mas o armazenamento seguro falhou; o dispositivo criado foi revogado. ${storeErrorText(error)}`
        : `A senha foi aceita, mas o armazenamento seguro falhou e o Worker não confirmou a revogação do dispositivo criado. Remova-o em outro dispositivo quando estiver online. ${storeErrorText(error)}`);
    }

    const applied = await withDeviceLock(async () => {
      if (!currentGenerationIs(expectedGeneration)) return false;
      let latest: IrisDeviceAuthSnapshot;
      try { latest = await readIrisDeviceAuthSnapshot(); } catch { return false; }
      if (latest.generation !== expectedSnapshot?.generation || !sameRefreshCredential(latest.credential, deviceCredential)) return false;
      return setMemoryAccess(data.token!, accessExpiry, expectedGeneration);
    });
    if (!applied) {
      let revoked = false;
      try { revoked = await revokeWithRefresh(deviceCredential); } catch { /* report below */ }
      await clearIrisDeviceCredentialIfCurrent(deviceCredential).catch(() => false);
      throw new Error(revoked
        ? "O dispositivo foi protegido durante o login e sua credencial não será mantida."
        : "O dispositivo foi protegido durante o login; o Worker não confirmou a revogação da credencial recém-criada.");
    }
    const previousCredential = expectedSnapshot.credential;
    if (previousCredential && previousCredential.deviceId !== deviceCredential.deviceId) {
      let warning: string | undefined;
      try {
        if (!await revokeWithRefresh(previousCredential)) {
          warning = "O novo dispositivo foi lembrado, mas o Worker não confirmou a revogação da sessão anterior deste navegador.";
        }
      } catch {
        warning = "O novo dispositivo foi lembrado, mas não foi possível contatar o Worker para confirmar a revogação da sessão anterior.";
      }
      if (warning) {
        notifyDeviceStatus(warning);
        return { ok: true, remembered: true, warning };
      }
    }
    return { ok: true, remembered: true };
  }

  // A legacy Worker may omit `device`; its bearer remains memory-only and is never called remembered.
  if (!currentGenerationIs(expectedGeneration)) throw new Error("O acesso foi cancelado porque o modo remoto mudou.");
  const applied = await withDeviceLock(async () => {
    if (!currentGenerationIs(expectedGeneration)) return false;
    return setMemoryAccess(data.token!, accessExpiry, expectedGeneration);
  });
  if (!applied) throw new Error("O acesso foi cancelado porque o modo remoto mudou.");
  return { ok: true, remembered: false };
}

async function performRefresh(
  snapshot: IrisDeviceAuthSnapshot,
  expectedGeneration: number,
  retriesRemaining: number,
): Promise<string | null> {
  const credential = snapshot.credential;
  if (!credential || !currentGenerationIs(expectedGeneration)) return null;
  if (credential.expiresAt <= Date.now()) {
    const deleted = await deleteIrisDeviceCredentialIfCurrent(credential).catch(() => false);
    clearMemoryAccess();
    notifyDeviceStatus(deleted
      ? "A lembrança deste dispositivo expirou após inatividade e foi removida; desbloqueie novamente com a senha master."
      : "A lembrança deste dispositivo expirou, mas sua remoção não foi confirmada. Use Proteger em Configurações; não limpe os dados do site, pois há documentos locais.");
    return null;
  }

  const { response, data } = await authPost("/auth/refresh", {
    deviceId: credential.deviceId,
    refreshToken: credential.refreshToken,
  });

  if (response.status === 401) {
    let latest = await readIrisDeviceAuthSnapshot();
    // Older browsers lack cross-tab Web Locks. Give the winning tab time to commit
    // its rotated credential before treating a CAS conflict as a revoked device.
    if (!navigatorLocks()) {
      for (let attempt = 0; attempt < 5 && latest.generation === snapshot.generation &&
        sameRefreshCredential(latest.credential, credential); attempt++) {
        await new Promise<void>((resolve) => setTimeout(resolve, 200));
        latest = await readIrisDeviceAuthSnapshot();
        if (!currentGenerationIs(expectedGeneration)) return null;
      }
    }
    if (latest.generation !== snapshot.generation) return null;
    if (retriesRemaining > 0 && latest.credential &&
      latest.credential.deviceId === credential.deviceId &&
      latest.credential.refreshToken !== credential.refreshToken) {
      return performRefresh(latest, expectedGeneration, retriesRemaining - 1);
    }
    const deleted = await deleteIrisDeviceCredentialIfCurrent(credential).catch(() => false);
    clearMemoryAccess();
    notifyDeviceStatus(deleted
      ? "O Worker recusou a credencial deste dispositivo; ela foi removida do armazenamento local. Desbloqueie novamente com a senha master."
      : "O Worker recusou a credencial e sua remoção não foi confirmada. Use Proteger ou Remover dispositivo em Configurações quando estiver online; preserve os dados do site.");
    return null;
  }
  if (!response.ok) {
    throw new Error("Não foi possível renovar o acesso remoto agora; a credencial salva foi preservada para nova tentativa.");
  }

  const accessExpiry = validAccessResponse(data);
  const nextCredential = validDeviceResponse(data.device);
  if (accessExpiry === null || !nextCredential || nextCredential.deviceId !== credential.deviceId) {
    throw new Error("O Worker retornou uma resposta de renovação inválida; a credencial salva foi preservada.");
  }
  if (!currentGenerationIs(expectedGeneration)) {
    try { await revokeWithRefresh(nextCredential); } catch {
      notifyDeviceStatus("O modo foi protegido durante a renovação; não foi possível confirmar a revogação no Worker.");
    }
    return null;
  }

  let committed: boolean;
  try {
    committed = await commitIrisDeviceCredential(nextCredential, snapshot);
  } catch (error) {
    let revoked = false;
    try { revoked = await revokeWithRefresh(nextCredential); } catch { /* report below */ }
    await deleteIrisDeviceCredentialIfCurrent(credential).catch(() => false);
    clearMemoryAccess();
    throw new Error(revoked
      ? `A renovação foi cancelada porque não foi possível salvar a nova credencial; o dispositivo foi revogado. ${storeErrorText(error)}`
      : `A renovação foi cancelada porque não foi possível salvar a nova credencial e o Worker não confirmou a revogação. ${storeErrorText(error)}`);
  }

  if (!committed) {
    const latest = await readIrisDeviceAuthSnapshot();
    if (latest.generation !== snapshot.generation || !currentGenerationIs(expectedGeneration)) {
      try { await revokeWithRefresh(nextCredential); } catch {
        notifyDeviceStatus("O modo foi protegido durante a renovação; não foi possível confirmar a revogação no Worker.");
      }
      return null;
    }
    if (retriesRemaining > 0 && latest.credential &&
      latest.credential.deviceId === credential.deviceId &&
      latest.credential.refreshToken !== credential.refreshToken) {
      return performRefresh(latest, expectedGeneration, retriesRemaining - 1);
    }
    throw new Error("A credencial mudou em outra aba; tente novamente para renovar o acesso.");
  }

  if (!setMemoryAccess(data.token!, accessExpiry, expectedGeneration)) {
    try { await revokeWithRefresh(nextCredential); } catch {
      notifyDeviceStatus("O modo foi protegido durante a renovação; não foi possível confirmar a revogação no Worker.");
    }
    return null;
  }
  return data.token!;
}

async function refreshFromStoredDevice(expectedGeneration: number): Promise<string | null> {
  if (!isIrisRemoteModeEnabled() || expectedGeneration !== localGeneration) return null;
  return coordinateRefresh(async () => {
    if (!currentGenerationIs(expectedGeneration)) return null;
    const snapshot = await readIrisDeviceAuthSnapshot();
    if (!snapshot.credential) return null;
    return performRefresh(snapshot, expectedGeneration, 1);
  });
}

export async function restoreIrisAccess(): Promise<{ restored: boolean }> {
  if (!isIrisRemoteModeEnabled()) return { restored: false };
  if (isIrisAccessUnlocked()) return { restored: true };
  const expectedGeneration = localGeneration;
  try {
    const token = await refreshFromStoredDevice(expectedGeneration);
    if (!token) return { restored: false };
    notifyDeviceStatus("A sessão remota foi restaurada após validar a credencial deste dispositivo.");
    return { restored: true };
  } catch (error) {
    if (currentGenerationIs(expectedGeneration)) {
      notifyDeviceStatus(error instanceof Error
        ? error.message
        : "Não foi possível restaurar agora; a credencial salva foi preservada quando possível.");
    }
    return { restored: false };
  }
}

export async function isIrisDeviceRemembered(): Promise<boolean> {
  try {
    const snapshot = await readIrisDeviceAuthSnapshot();
    return Boolean(snapshot.credential && snapshot.credential.expiresAt > Date.now());
  } catch (error) {
    notifyDeviceStatus(storeErrorText(error));
    return false;
  }
}

export async function lockIrisAccess(): Promise<IrisLockResult> {
  localGeneration += 1;
  clearMemoryAccess();
  let credential: IrisDeviceCredential | null = null;
  let storageCleared = false;
  let error: string | undefined;
  try {
    const result = await withDeviceLock(() => clearIrisDeviceCredentialAndAdvanceGeneration());
    credential = result.credential;
    storageCleared = true;
  } catch (storeFailure) {
    error = storeErrorText(storeFailure);
    notifyDeviceStatus(error);
    try { credential = (await readIrisDeviceAuthSnapshot()).credential; } catch { /* unavailable */ }
  }

  let revoked = false;
  let revokeAttempted = false;
  if (credential) {
    revokeAttempted = true;
    try {
      revoked = await revokeWithRefresh(credential);
      if (!revoked) error = "O Worker não confirmou a revogação deste dispositivo.";
    } catch {
      error = "Não foi possível contatar o Worker para confirmar a revogação deste dispositivo.";
    }
  }
  const result: IrisLockResult = {
    storageCleared,
    revokeAttempted,
    revoked,
    ...(error ? { error } : {}),
  };
  dispatchAccessChanged();
  if (error) notifyDeviceStatus(error);
  return result;
}

export async function listIrisDevices(): Promise<IrisRemoteDevice[]> {
  const data = await request<{ devices?: unknown[] }>("/auth/devices");
  if (!Array.isArray(data.devices)) return [];
  return data.devices.flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const device = value as Record<string, unknown>;
    if (typeof device.id !== "string" || typeof device.name !== "string") return [];
    return [{
      id: device.id,
      name: device.name,
      createdAt: typeof device.createdAt === "string" ? device.createdAt : null,
      lastUsedAt: typeof device.lastUsedAt === "string" ? device.lastUsedAt : null,
      expiresAt: typeof device.expiresAt === "string" ? device.expiresAt : null,
    }];
  });
}

export async function revokeIrisDevice(deviceId: string): Promise<void> {
  if (!deviceId) throw new Error("Selecione um dispositivo válido para remover.");
  await request<{ ok?: boolean }>(`/auth/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" });
  try {
    const snapshot = await readIrisDeviceAuthSnapshot();
    if (snapshot.credential?.deviceId === deviceId) {
      localGeneration += 1;
      clearMemoryAccess();
      const removed = await clearIrisDeviceCredentialIfCurrent(snapshot.credential);
      if (!removed) {
        throw new Error("O Worker removeu o dispositivo, mas o IndexedDB não confirmou a limpeza local.");
      }
      notifyDeviceStatus("Este dispositivo foi removido e o acesso local foi protegido.");
    }
  } catch (error) {
    const message = `O Worker removeu o dispositivo, mas não foi possível confirmar a limpeza da cópia local: ${storeErrorText(error)}`;
    notifyDeviceStatus(message);
    throw new Error(message);
  }
}

/** Recovery-only validation: no opt-in/mode check, token memory, or local persistence. */
export async function verifyIrisMasterForRecovery(password: string): Promise<void> {
  if (typeof password !== "string" || password.length === 0 || password.length > MAX_REMOTE_PASSWORD_LENGTH) {
    throw new Error("Informe uma senha master válida com até 256 caracteres.");
  }
  const { response, data } = await authPost("/auth/login", { password, rememberDevice: false });
  if (!response.ok || validAccessResponse(data) === null) throw new Error(loginFailureMessage(response.status));
}

async function requireBearerToken() {
  if (!isIrisRemoteModeEnabled()) {
    throw new Error("O modo Demonstração está ativo; nenhum dado foi enviado. Ative os serviços remotos nas Configurações para continuar.");
  }
  if (isIrisAccessUnlocked()) return workerBearerToken as string;
  const expectedGeneration = localGeneration;
  const token = await refreshFromStoredDevice(expectedGeneration);
  if (token && isIrisAccessUnlocked()) return token;
  throw new Error("Serviços remotos bloqueados. Desbloqueie com a senha master e tente novamente.");
}

function isIrisAuthenticationRejection(data: { error?: string; details?: string }) {
  return /^(?:Autenticação necessária\.|Token ausente, inválido ou expirado\.|X-Iris-User não é aceito\.)$/.test(data.error ?? "");
}

export class IrisWorkerResponseError extends Error {
  constructor(
    readonly status: number,
    readonly data: Record<string, unknown> & { error?: string; details?: string },
  ) {
    super(data.error || data.details || `Worker HTTP ${status}`);
    this.name = "IrisWorkerResponseError";
  }
}

function responseError(status: number, data: Record<string, unknown> & { error?: string; details?: string }) {
  if (status === 401 && isIrisAuthenticationRejection(data)) {
    clearMemoryAccess();
    return new IrisWorkerResponseError(status, { ...data, error: "O acesso remoto expirou ou foi recusado. Desbloqueie os serviços conectados e tente novamente." });
  }
  return new IrisWorkerResponseError(status, data);
}

async function fetchBearerRequest(path: string, init: RequestInit, token: string) {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  headers.set("Authorization", `Bearer ${token}`);
  return fetch(`${IRIS_WORKER_URL}${path}`, { ...init, credentials: "omit", headers });
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await requireBearerToken();
  let response = await fetchBearerRequest(path, init, token);
  const firstFailure = response.status === 401
    ? (await response.clone().json().catch(() => ({}))) as { error?: string; details?: string }
    : null;
  if (response.status === 401 && firstFailure && isIrisAuthenticationRejection(firstFailure)) {
    const refreshed = await refreshFromStoredDevice(localGeneration);
    if (refreshed && refreshed !== token && isIrisRemoteModeEnabled()) {
      response = await fetchBearerRequest(path, init, refreshed);
      if (response.status === 401) {
        const failure = (await response.json().catch(() => ({}))) as { error?: string; details?: string };
        if (isIrisAuthenticationRejection(failure)) await lockIrisAccess();
        throw responseError(response.status, failure);
      }
    }
  }
  const data = (await response.json().catch(() => ({}))) as T & { error?: string; details?: string };
  if (!response.ok) throw responseError(response.status, data);
  return data;
}

async function fetchBearerBinary(path: string, token: string) {
  const headers = new Headers({ Accept: "*/*", Authorization: `Bearer ${token}` });
  return fetch(`${IRIS_WORKER_URL}${path}`, {
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    headers,
  });
}

async function requestBinary(path: string) {
  const token = await requireBearerToken();
  let response = await fetchBearerBinary(path, token);
  const firstFailure = response.status === 401
    ? (await response.clone().json().catch(() => ({}))) as { error?: string; details?: string }
    : null;
  if (response.status === 401 && firstFailure && isIrisAuthenticationRejection(firstFailure)) {
    const refreshed = await refreshFromStoredDevice(localGeneration);
    if (refreshed && refreshed !== token && isIrisRemoteModeEnabled()) {
      response = await fetchBearerBinary(path, refreshed);
      if (response.status === 401) {
        const failure = (await response.json().catch(() => ({}))) as { error?: string; details?: string };
        if (isIrisAuthenticationRejection(failure)) await lockIrisAccess();
        throw responseError(response.status, failure);
      }
    }
  }
  if (!response.ok) {
    const failure = (await response.json().catch(() => ({}))) as { error?: string; details?: string };
    throw responseError(response.status, failure);
  }
  return {
    blob: await response.blob(),
    mime: response.headers.get("Content-Type")?.split(";")[0] || "application/octet-stream",
  };
}

export function askIrisWorker(message: string, messages?: Array<{ role: string; text: string }>) {
  return request<WorkerResponse>("/", {
    method: "POST",
    body: JSON.stringify({
      message,
      messages: messages?.slice(-20),
      includeApprovedMemories: areApprovedMemoriesEnabled(),
      clockContext: createIrisClockContext(),
    }),
  });
}

export type IrisAdvancedMode = "vision" | "translate" | "compare" | "spreadsheet" | "document";

export async function askIrisAdvanced(input: {
  mode: IrisAdvancedMode;
  text?: string;
  imageBase64?: string;
  mimeType?: string;
}) {
  return request<WorkerResponse & { mode: IrisAdvancedMode }>("/", {
    method: "POST",
    body: JSON.stringify({ ...input, clockContext: createIrisClockContext() }),
  });
}

export type IrisDataKind =
  | "settings"
  | "radar"
  | "finances"
  | "documents"
  | "conversations"
  | "memories"
  | "tasks"
  | "business";

export type IrisDataRow = Record<string, unknown> & { id?: string };

export type IrisSyncCollection = "documents" | "finances";
export type IrisSyncRecord = {
  id: string;
  payload: IrisDataRow;
  revision: number;
  updatedAt: string;
  deletedAt: string | null;
};

export function isIrisSyncConsentGranted(collection: IrisSyncCollection) {
  try { return typeof localStorage !== "undefined" && localStorage.getItem(`iris.sync.consent.${collection}`) === "1"; }
  catch { return false; }
}

function requireIrisSyncConsent(collection: IrisSyncCollection) {
  if (!isIrisSyncConsentGranted(collection)) {
    throw new Error(`A sincronização de ${collection === "documents" ? "documentos" : "finanças"} não foi autorizada neste aparelho.`);
  }
}

export async function loadIrisSyncRecords(collection: IrisSyncCollection) {
  requireIrisSyncConsent(collection);
  return request<{ items: IrisSyncRecord[]; truncated: boolean }>(`/sync/records/${collection}`);
}

export async function saveIrisSyncRecord(
  collection: IrisSyncCollection,
  id: string,
  payload: IrisDataRow,
  expectedRevision: number | null,
  deleted = false,
) {
  requireIrisSyncConsent(collection);
  try {
    const result = await request<{ ok: true; item: IrisSyncRecord | null }>(
      `/sync/records/${collection}/${encodeURIComponent(id)}`,
      {
        method: "PUT",
        body: JSON.stringify({ expectedRevision, payload, deleted }),
      },
    );
    return { ok: true as const, item: result.item };
  } catch (error) {
    if (error instanceof IrisWorkerResponseError && error.status === 409) {
      const current = error.data.current;
      return {
        ok: false as const,
        current: current && typeof current === "object" ? current as IrisSyncRecord : null,
      };
    }
    throw error;
  }
}

export type IrisMemory = {
  id: string;
  content: string;
  category: "preference" | "personal" | "work" | "workflow" | "other";
  source: string;
  importance: number;
  created_at: string;
  updated_at: string;
  revision: number;
};

export async function loadIrisData(kind: IrisDataKind) {
  return request<{ items: IrisDataRow[] }>(`/data/${kind}`);
}

export async function saveIrisData(kind: Exclude<IrisDataKind, "conversations">, value: IrisDataRow) {
  return request<{ ok: boolean; id: string }>(`/data/${kind}`, {
    method: "POST",
    body: JSON.stringify(value),
  });
}

export async function loadIrisMemories() {
  return request<{ items: IrisMemory[] }>("/data/memories");
}

export async function saveIrisMemory(value: {
  id?: string;
  content: string;
  category: IrisMemory["category"];
  importance: number;
  expectedRevision: number;
}) {
  if (!isIrisMemoryStorageEnabled()) {
    throw new Error("O armazenamento remoto de memórias não foi autorizado neste aparelho.");
  }
  return request<{ ok: boolean; id: string; revision: number }>("/data/memories", {
    method: "POST",
    body: JSON.stringify({ ...value, storageConsent: true }),
  });
}

export async function deleteIrisMemory(id: string, revision: number) {
  return request<{ ok: boolean; id: string }>(`/data/memories/${encodeURIComponent(id)}?revision=${encodeURIComponent(String(revision))}`, {
    method: "DELETE",
  });
}

export type IrisStorageQuota = {
  ok: boolean;
  period: string;
  limits: { bytes: number; classA: number; classB: number };
  usage: { bytes: number; classA: number; classB: number };
  percent: { storage: number; classA: number; classB: number };
  guardPercent: number;
  blocked: boolean;
  warning: string | null;
};

export function storageQuota() {
  return request<IrisStorageQuota>("/storage/quota");
}

export async function uploadIrisFile(file: File, id?: string) {
  const token = await requireBearerToken();
  const headers = new Headers({
    "Content-Type": file.type || "application/octet-stream",
    "X-Iris-Filename": file.name,
    ...(id ? { "X-Iris-File-Id": id } : {}),
    Authorization: `Bearer ${token}`,
  });
  let response = await fetch(`${IRIS_WORKER_URL}/storage/upload`, {
    method: "POST",
    credentials: "omit",
    headers,
    body: file,
  });
  if (response.status === 401) {
    const refreshed = await refreshFromStoredDevice(localGeneration);
    if (refreshed && refreshed !== token) {
      headers.set("Authorization", `Bearer ${refreshed}`);
      response = await fetch(`${IRIS_WORKER_URL}/storage/upload`, {
        method: "POST",
        credentials: "omit",
        headers,
        body: file,
      });
    }
  }
  const data = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    id?: string;
    key?: string;
    error?: string;
    details?: string;
  };
  if (!response.ok) throw responseError(response.status, data);
  return data as { ok: true; id: string; key: string; name: string; size: number };
}

export async function downloadIrisFile(id: string) {
  const token = await requireBearerToken();
  let response = await fetch(`${IRIS_WORKER_URL}/storage/file/${encodeURIComponent(id)}`, {
    credentials: "omit",
    headers: {
      Accept: "application/octet-stream",
      Authorization: `Bearer ${token}`,
    },
  });
  if (response.status === 401) {
    const refreshed = await refreshFromStoredDevice(localGeneration);
    if (refreshed && refreshed !== token) {
      response = await fetch(`${IRIS_WORKER_URL}/storage/file/${encodeURIComponent(id)}`, {
        credentials: "omit",
        headers: { Accept: "application/octet-stream", Authorization: `Bearer ${refreshed}` },
      });
    }
  }
  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as { error?: string; details?: string };
    throw responseError(response.status, data);
  }
  return response.blob();
}

export type GmailHeader = { name?: string; value?: string };
export type GmailMessage = {
  id: string;
  threadId?: string;
  snippet?: string;
  payload?: { headers?: GmailHeader[]; parts?: unknown[]; body?: { data?: string } };
};
export type GmailSummary = Omit<GmailMessage, "payload"> & {
  subject?: string;
  from?: string;
  payload?: { headers?: GmailHeader[] };
};

export async function gmailStatus() {
  return request<{ authorized: boolean }>("/gmail/status");
}

export async function gmailMessages() {
  return request<{
    messages?: GmailSummary[];
    resultSizeEstimate?: number;
  }>("/gmail/messages");
}

export async function gmailMessage(id: string) {
  return request<GmailMessage>(`/gmail/message?id=${encodeURIComponent(id)}`);
}

export function gmailHeader(message: GmailMessage | GmailSummary, name: string) {
  return message.payload?.headers?.find(
    (header) => header.name?.toLowerCase() === name.toLowerCase(),
  )?.value?.trim() || "Não informado";
}

function decodeBase64Url(value: string) {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(normalized + "===".slice((normalized.length + 3) % 4));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return "";
  }
}

export function gmailBody(message: GmailMessage) {
  const body = message.payload?.body?.data;
  if (body) return decodeBase64Url(body);
  return message.snippet || "O e-mail não possui conteúdo textual disponível para leitura.";
}

export async function startGoogleOAuth(product: "gmail" | "drive" | "calendar") {
  const result = await request<{ url: string }>("/oauth/start", {
    method: "POST",
    body: JSON.stringify({ product }),
  });
  let target: URL;
  try {
    target = new URL(result.url);
  } catch {
    throw new Error("O serviço retornou um endereço de autorização inválido.");
  }
  if (target.protocol !== "https:" || target.hostname !== "accounts.google.com")
    throw new Error("O serviço retornou um endereço de autorização inválido.");
  window.location.assign(target.href);
}

export function googleDriveStatus() {
  return request<{ authorized: boolean }>("/google/drive/status");
}

export type GoogleDriveFile = {
  id: string;
  name: string;
  mimeType?: string;
  modifiedTime?: string;
  size?: string;
  webViewLink?: string;
  parents?: string[];
  trashed?: boolean;
  capabilities?: { canDownload?: boolean };
};

export function googleDriveFiles(query = "") {
  return request<{ files?: GoogleDriveFile[] }>(`/google/drive/files?q=${encodeURIComponent(query)}`);
}

export function downloadGoogleDriveFile(id: string) {
  return requestBinary(`/google/drive/files/${encodeURIComponent(id)}/content`);
}

export function googleDriveCreateFolder(name: string, confirm = false) {
  return request<GoogleDriveFile>("/google/drive/folders", {
    method: "POST",
    headers: { "X-Iris-Confirm": String(confirm) },
    body: JSON.stringify({ name }),
  });
}

export function googleDriveRename(id: string, name: string, confirm = false) {
  return request<GoogleDriveFile>(`/google/drive/files/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "X-Iris-Confirm": String(confirm) },
    body: JSON.stringify({ name }),
  });
}

export function googleDriveCopy(id: string, name: string, confirm = false) {
  return request<GoogleDriveFile>(`/google/drive/files/${encodeURIComponent(id)}/copy`, {
    method: "POST",
    headers: { "X-Iris-Confirm": String(confirm) },
    body: JSON.stringify({ name }),
  });
}

export type { GoogleCalendarEvent, GoogleCalendarInfo } from "./calendar";

export type GoogleCalendarListResult = {
  items: GoogleCalendarInfo[];
  warning?: string;
  truncated: boolean;
  listAvailable: boolean;
};

export type GoogleCalendarEventsQuery = {
  timeMin: string;
  timeMax: string;
  calendarId?: string;
  calendars?: GoogleCalendarInfo[];
};

export type GoogleCalendarEventsResult = {
  items: GoogleCalendarEvent[];
  calendars: GoogleCalendarInfo[];
  calendarsQueried: GoogleCalendarInfo[];
  warnings: string[];
  truncated: boolean;
  pages: number;
};

const CALENDAR_LIST_PAGE_SIZE = 250;
const CALENDAR_LIST_PAGE_LIMIT = 10;
const CALENDAR_EVENT_PAGE_SIZE = 2500;
const CALENDAR_EVENT_PAGE_LIMIT = 40;
const CALENDAR_EVENT_ITEM_LIMIT = 25_000;

function primaryCalendarFallback(warning: string): GoogleCalendarListResult {
  return {
    items: [{ id: "primary", summary: "Agenda principal", primary: true, accessRole: "unknown" }],
    warning,
    truncated: false,
    listAvailable: false,
  };
}

function isCalendarAccessRole(value: unknown): value is GoogleCalendarInfo["accessRole"] {
  return value === "owner" || value === "writer" || value === "reader" || value === "freeBusyReader";
}

export function googleCalendarStatus() {
  return request<{ authorized: boolean }>("/google/calendar/status");
}

export async function googleCalendarCalendars(): Promise<GoogleCalendarListResult> {
  const items: GoogleCalendarInfo[] = [];
  const seen = new Set<string>();
  let pageToken: string | undefined;
  let truncated = false;
  for (let pageIndex = 0; pageIndex < CALENDAR_LIST_PAGE_LIMIT; pageIndex += 1) {
    const params = new URLSearchParams({ maxResults: String(CALENDAR_LIST_PAGE_SIZE) });
    if (pageToken) params.set("pageToken", pageToken);
    const page = await request<{
      items?: Array<Record<string, unknown>>;
      nextPageToken?: string;
      calendarListUnavailable?: boolean;
      warning?: string;
    }>(`/google/calendar/calendars?${params.toString()}`);

    if (page.calendarListUnavailable) {
      return primaryCalendarFallback(page.warning || "A lista de calendários não está disponível; foi consultada somente a agenda principal.");
    }
    for (const value of page.items ?? []) {
      if (typeof value?.id !== "string" || !value.id || seen.has(value.id)) continue;
      seen.add(value.id);
      items.push({
        id: value.id,
        summary: typeof value.summary === "string" && value.summary.trim() ? value.summary : "Agenda sem nome",
        primary: value.primary === true,
        accessRole: isCalendarAccessRole(value.accessRole) ? value.accessRole : "unknown",
        ...(typeof value.backgroundColor === "string" ? { backgroundColor: value.backgroundColor } : {}),
        ...(typeof value.timeZone === "string" ? { timeZone: value.timeZone } : {}),
      });
    }
    pageToken = typeof page.nextPageToken === "string" && page.nextPageToken ? page.nextPageToken : undefined;
    if (!pageToken) break;
    if (pageIndex === CALENDAR_LIST_PAGE_LIMIT - 1) truncated = true;
  }

  items.sort((left, right) => Number(right.primary) - Number(left.primary) || left.summary.localeCompare(right.summary, "pt-BR"));
  if (!items.some((calendar) => calendar.primary || calendar.id === "primary")) {
    items.unshift({ id: "primary", summary: "Agenda principal", primary: true, accessRole: "unknown" });
  }
  if (!items.length) {
    return primaryCalendarFallback("O Google não informou calendários acessíveis; foi consultada somente a agenda principal.");
  }
  return {
    items,
    ...(truncated ? { warning: `A lista de calendários excedeu ${CALENDAR_LIST_PAGE_LIMIT * CALENDAR_LIST_PAGE_SIZE} itens; algumas agendas podem não ter sido incluídas.` } : {}),
    truncated,
    listAvailable: true,
  };
}

function defaultCalendarQuery(): GoogleCalendarEventsQuery {
  const now = new Date();
  return {
    timeMin: now.toISOString(),
    timeMax: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  };
}

export async function googleCalendarEvents(
  queryOrTimeMin: GoogleCalendarEventsQuery | string = defaultCalendarQuery(),
  legacyTimeMax?: string,
): Promise<GoogleCalendarEventsResult> {
  const query: GoogleCalendarEventsQuery = typeof queryOrTimeMin === "string"
    ? { timeMin: queryOrTimeMin, timeMax: legacyTimeMax || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() }
    : queryOrTimeMin;
  if (!query.timeMin || !query.timeMax || !Number.isFinite(Date.parse(query.timeMin)) || !Number.isFinite(Date.parse(query.timeMax)) || Date.parse(query.timeMax) <= Date.parse(query.timeMin)) {
    throw new Error("Informe um período válido e delimitado para consultar o Google Calendar.");
  }

  const calendarResult: GoogleCalendarListResult = query.calendars
    ? { items: query.calendars, truncated: false, listAvailable: true }
    : await googleCalendarCalendars();
  const calendars = calendarResult.items;
  const selectedCalendars = query.calendarId
    ? calendars.filter((calendar) => calendar.id === query.calendarId)
    : calendars;
  const warnings = calendarResult.warning ? [calendarResult.warning] : [];
  if (!selectedCalendars.length) {
    return {
      items: [], calendars, calendarsQueried: [], warnings: [`A agenda selecionada (${query.calendarId}) não está na lista acessível atual.`],
      truncated: calendarResult.truncated, pages: 0,
    };
  }

  const items: GoogleCalendarEvent[] = [];
  const seenEvents = new Set<string>();
  const calendarsQueried: GoogleCalendarInfo[] = [];
  let pages = 0;
  let truncated = calendarResult.truncated;
  for (let calendarIndex = 0; calendarIndex < selectedCalendars.length; calendarIndex += 1) {
    const calendar = selectedCalendars[calendarIndex];
    if (pages >= CALENDAR_EVENT_PAGE_LIMIT || items.length >= CALENDAR_EVENT_ITEM_LIMIT) {
      truncated = true;
      break;
    }
    let pageToken: string | undefined;
    do {
      if (pages >= CALENDAR_EVENT_PAGE_LIMIT || items.length >= CALENDAR_EVENT_ITEM_LIMIT) {
        truncated = true;
        break;
      }
      const params = new URLSearchParams({
        calendarId: calendar.id,
        calendarName: calendar.summary,
        accessRole: calendar.accessRole,
        timeMin: query.timeMin,
        timeMax: query.timeMax,
        maxResults: String(CALENDAR_EVENT_PAGE_SIZE),
      });
      if (pageToken) params.set("pageToken", pageToken);
      let page: {
        items?: Array<Omit<GoogleCalendarEvent, "calendarId" | "calendarName" | "accessRole" | "identity"> & Partial<GoogleCalendarEvent>>;
        nextPageToken?: string;
      };
      pages += 1;
      try {
        page = await request<typeof page>(`/google/calendar/events?${params.toString()}`);
      } catch (error) {
        if (!isIrisRemoteModeEnabled() || !isIrisAccessUnlocked()) throw error;
        warnings.push(`A agenda “${calendar.summary}” não pôde ser consultada por completo: ${error instanceof Error ? error.message : "acesso ou rede indisponível"}. Os resultados das outras agendas foram preservados.`);
        truncated = true;
        break;
      }
      if (!calendarsQueried.some((entry) => entry.id === calendar.id)) calendarsQueried.push(calendar);
      for (const rawEvent of page.items ?? []) {
        if (!rawEvent || typeof rawEvent.id !== "string" || !rawEvent.id) continue;
        const event = attachCalendarIdentity(rawEvent, calendar);
        if (seenEvents.has(event.identity)) continue;
        seenEvents.add(event.identity);
        items.push(event);
        if (items.length >= CALENDAR_EVENT_ITEM_LIMIT) {
          truncated = true;
          break;
        }
      }
      pageToken = typeof page.nextPageToken === "string" && page.nextPageToken ? page.nextPageToken : undefined;
      if (pageToken && (pages >= CALENDAR_EVENT_PAGE_LIMIT || items.length >= CALENDAR_EVENT_ITEM_LIMIT)) truncated = true;
    } while (pageToken);
  }
  if (calendarsQueried.length < selectedCalendars.length) truncated = true;
  if (truncated) warnings.push(`O resultado é parcial: alguma agenda/página não foi concluída, ou foram atingidos os limites de ${CALENDAR_EVENT_PAGE_LIMIT} páginas ou ${CALENDAR_EVENT_ITEM_LIMIT} eventos. Ajuste o período ou selecione uma agenda para consultar o restante.`);
  items.sort((left, right) => {
    const leftStart = left.start?.dateTime ? Date.parse(left.start.dateTime) : left.start?.date ? Date.parse(`${left.start.date}T00:00:00Z`) : Number.MAX_SAFE_INTEGER;
    const rightStart = right.start?.dateTime ? Date.parse(right.start.dateTime) : right.start?.date ? Date.parse(`${right.start.date}T00:00:00Z`) : Number.MAX_SAFE_INTEGER;
    return leftStart - rightStart || left.calendarName.localeCompare(right.calendarName, "pt-BR");
  });
  return { items, calendars, calendarsQueried, warnings, truncated, pages };
}

function calendarWriteParams(calendarId: string) {
  const params = new URLSearchParams({ calendarId: calendarId || "primary" });
  return params.toString();
}

export type GoogleCalendarApprovalInput = {
  method: "POST" | "PATCH" | "DELETE";
  calendarId: string;
  eventId?: string;
  payload?: Record<string, unknown> | null;
};

export function googleCalendarApprove(input: GoogleCalendarApprovalInput) {
  return request<{ approvalToken: string; expiresInSeconds: number }>("/google/calendar/approvals", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function googleCalendarCreate(event: Record<string, unknown>, approvalToken: string, calendarId = "primary") {
  return request<GoogleCalendarEvent>(`/google/calendar/events?${calendarWriteParams(calendarId)}`, {
    method: "POST",
    headers: { "X-Iris-Approval": approvalToken },
    body: JSON.stringify(event),
  });
}

export function googleCalendarUpdate(id: string, event: Record<string, unknown>, approvalToken: string, calendarId = "primary") {
  return request<GoogleCalendarEvent>(`/google/calendar/events/${encodeURIComponent(id)}?${calendarWriteParams(calendarId)}`, {
    method: "PATCH",
    headers: { "X-Iris-Approval": approvalToken },
    body: JSON.stringify(event),
  });
}

export function googleCalendarDelete(id: string, approvalToken: string, calendarId = "primary") {
  return request<{ ok?: boolean }>(`/google/calendar/events/${encodeURIComponent(id)}?${calendarWriteParams(calendarId)}`, {
    method: "DELETE",
    headers: { "X-Iris-Approval": approvalToken },
  });
}
