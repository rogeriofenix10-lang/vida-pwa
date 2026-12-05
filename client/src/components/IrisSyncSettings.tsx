import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { readLocal, writeLocal } from "@/lib/irisLocalStore";
import {
  applyIrisSyncPlan,
  prepareIrisSync,
  resolveIrisSyncConflict,
  summarizeIrisSyncPlan,
  syncItemLabel,
  type IrisSyncPlan,
  type SyncAction,
} from "@/lib/irisSync";
import type { IrisSyncCollection } from "@/lib/irisWorker";

type CategorySetting = { allowed: boolean; includeOriginals: boolean };
type SyncHistoryItem = {
  id: string;
  action: string;
  detail: string;
  status: "approved" | "cancelled" | "pending";
  createdAt: string;
};

const COLLECTIONS: Array<{ id: IrisSyncCollection; title: string; description: string }> = [
  { id: "documents", title: "Biblioteca de documentos", description: "Documentos, contratos e metadados da biblioteca." },
  { id: "finances", title: "Lançamentos financeiros", description: "Receitas, despesas, categorias, datas e status dos lançamentos." },
];
const CONSENT_KEY = (collection: IrisSyncCollection) => `iris.sync.consent.${collection}`;
const ORIGINALS_KEY = "iris.sync.documents.includeOriginals";
const LAST_SYNC_KEY = (collection: IrisSyncCollection) => `iris.sync.last.${collection}`;
const HISTORY_KEY = "irisActionHistory";

function readFlag(key: string) {
  try { return localStorage.getItem(key) === "1"; } catch { return false; }
}

function readLastSync(collection: IrisSyncCollection) {
  try { return localStorage.getItem(LAST_SYNC_KEY(collection)); } catch { return null; }
}

function formatTime(value: string | null) {
  if (!value) return "Ainda não sincronizado neste aparelho.";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Horário anterior indisponível." : `Última sincronização: ${date.toLocaleString("pt-BR")}`;
}

function formatBytes(bytes: number) {
  if (!bytes) return "0 bytes";
  return bytes < 1024 * 1024
    ? `${(bytes / 1024).toLocaleString("pt-BR", { maximumFractionDigits: 0 })} KB`
    : `${(bytes / (1024 * 1024)).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} MB`;
}

function itemCountLabel(count: number, singular: string, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

export default function IrisSyncSettings() {
  const [settings, setSettings] = useState<Record<IrisSyncCollection, CategorySetting>>(() => ({
    documents: { allowed: readFlag(CONSENT_KEY("documents")), includeOriginals: readFlag(ORIGINALS_KEY) },
    finances: { allowed: readFlag(CONSENT_KEY("finances")), includeOriginals: false },
  }));
  const [plans, setPlans] = useState<Partial<Record<IrisSyncCollection, IrisSyncPlan>>>({});
  const [conflicts, setConflicts] = useState<Partial<Record<IrisSyncCollection, SyncAction[]>>>({});
  const [lastSync, setLastSync] = useState<Record<IrisSyncCollection, string | null>>(() => ({
    documents: readLastSync("documents"), finances: readLastSync("finances"),
  }));
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [history, setHistory] = useState<SyncHistoryItem[]>([]);

  useEffect(() => {
    let active = true;
    void readLocal<SyncHistoryItem[]>(HISTORY_KEY, []).then((items) => {
      if (active) setHistory(Array.isArray(items) ? items.slice(0, 8) : []);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const refreshConsent = () => {
      setSettings({
        documents: { allowed: readFlag(CONSENT_KEY("documents")), includeOriginals: readFlag(ORIGINALS_KEY) },
        finances: { allowed: readFlag(CONSENT_KEY("finances")), includeOriginals: false },
      });
      setPlans({});
      setConflicts({});
    };
    window.addEventListener("iris-mode-changed", refreshConsent);
    window.addEventListener("storage", refreshConsent);
    return () => {
      window.removeEventListener("iris-mode-changed", refreshConsent);
      window.removeEventListener("storage", refreshConsent);
    };
  }, []);

  const updateSetting = (collection: IrisSyncCollection, patch: Partial<CategorySetting>) => {
    const next = { ...settings[collection], ...patch };
    try {
      localStorage.setItem(CONSENT_KEY(collection), next.allowed ? "1" : "0");
      if (collection === "documents") localStorage.setItem(ORIGINALS_KEY, next.includeOriginals ? "1" : "0");
    } catch {
      setMessage("Não foi possível gravar o consentimento neste aparelho; a sincronização continua bloqueada.");
      return;
    }
    setSettings((current) => ({ ...current, [collection]: next }));
    setPlans((current) => ({ ...current, [collection]: undefined }));
    setConflicts((current) => ({ ...current, [collection]: [] }));
    setMessage(next.allowed
      ? "Consentimento local registrado. Nenhum dado foi enviado; cada sincronização ainda exige prévia e confirmação."
      : "Consentimento removido neste aparelho. Os dados locais foram preservados e novas sincronizações estão bloqueadas.");
  };

  const prepare = async (collection: IrisSyncCollection) => {
    if (!settings[collection].allowed) return;
    setBusy(collection);
    setMessage("Conferindo as revisões remotas e locais. Nenhum dado está sendo enviado.");
    try {
      const plan = await prepareIrisSync(collection, { includeOriginals: settings[collection].includeOriginals });
      setPlans((current) => ({ ...current, [collection]: plan }));
      setConflicts((current) => ({ ...current, [collection]: plan.actions.filter((action) => action.kind === "conflict") }));
      const summary = summarizeIrisSyncPlan(plan);
      setMessage(`${collection === "documents" ? "Biblioteca" : "Finanças"}: prévia pronta. ${summary.uploads} envio(s) de metadados, ${summary.downloads} recebimento(s), ${summary.remoteDeletes} exclusão(ões) remota(s) pendente(s) de confirmação, ${summary.conflicts} conflito(s) preservado(s). Nada foi aplicado.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível preparar a prévia de sincronização.");
    } finally {
      setBusy(null);
    }
  };

  const appendHistory = async (action: string, detail: string) => {
    const entry: SyncHistoryItem = {
      id: crypto.randomUUID(), action, detail, status: "approved", createdAt: new Date().toISOString(),
    };
    const latest = await readLocal<SyncHistoryItem[]>(HISTORY_KEY, []).catch(() => []);
    const next = [entry, ...(Array.isArray(latest) ? latest : [])].slice(0, 100);
    await writeLocal(HISTORY_KEY, next);
    setHistory(next.slice(0, 8));
  };

  const apply = async (collection: IrisSyncCollection) => {
    const plan = plans[collection];
    if (!plan || !settings[collection].allowed) return;
    const summary = summarizeIrisSyncPlan(plan);
    const files = plan.includeOriginals
      ? `\nOriginais a enviar: ${plan.originalUploads} (${formatBytes(plan.originalUploadBytes)}).\nOriginais a receber: ${plan.originalDownloads} (${formatBytes(plan.originalDownloadBytes)}).`
      : "\nOs arquivos originais não serão enviados nesta operação.";
    const warning = plan.oversizedOriginals || plan.oversizedRemoteOriginals
      ? `\n${plan.oversizedOriginals} original(is) local(is) acima de 25 MB e ${plan.oversizedRemoteOriginals} original(is) remoto(s) acima de 25 MB não serão transferidos.`
      : "";
    const confirmation = window.confirm(
      `Confirmar sincronização de ${collection === "documents" ? "documentos" : "lançamentos financeiros"}?\n\nEnviar: ${summary.uploads} registro(s).\nReceber: ${summary.downloads} registro(s).\nExclusões remotas: ${summary.remoteDeletes} tombstone(s).\nConflitos sem alteração automática: ${summary.conflicts}.${files}${warning}\n\nOs conflitos continuarão aguardando sua escolha.`,
    );
    if (!confirmation) {
      setMessage("Sincronização cancelada; nenhuma transferência foi iniciada.");
      return;
    }
    setBusy(collection);
    setMessage("Sincronização confirmada. Aplicando somente as mudanças não conflitantes…");
    try {
      const result = await applyIrisSyncPlan(plan);
      const remaining = result.conflicts;
      setConflicts((current) => ({ ...current, [collection]: remaining }));
      setPlans((current) => ({ ...current, [collection]: { ...plan, actions: remaining } }));
      const when = new Date().toISOString();
      if (!result.errors.length && !remaining.length) {
        localStorage.setItem(LAST_SYNC_KEY(collection), when);
        setLastSync((current) => ({ ...current, [collection]: when }));
      }
      const detail = `${collection === "documents" ? "Documentos" : "Finanças"}: ${result.uploaded} enviado(s), ${result.downloaded} recebido(s), ${result.deletedRemotely} exclusão(ões) remota(s), ${remaining.length} conflito(s), ${result.errors.length} falha(s).`;
      await appendHistory("Sincronização entre dispositivos", detail);
      setMessage(`${detail}${remaining.length ? " Resolva os conflitos abaixo; nenhuma cópia conflitante foi sobrescrita." : ""}${result.errors.length ? ` ${result.errors.map((item) => item.message).join(" ")}` : ""}`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "A sincronização falhou; revise a conexão e prepare uma nova prévia.");
    } finally {
      setBusy(null);
    }
  };

  const resolve = async (collection: IrisSyncCollection, action: SyncAction, choice: "local" | "remote") => {
    const label = syncItemLabel(action);
    if (choice === "remote" && (!action.remote || action.remote.deletedAt) && action.local) {
      const confirmed = window.confirm(`Usar a decisão remota para “${label}” significa remover a cópia local desta categoria. O original continuará preservado se estiver armazenado separadamente. Deseja continuar?`);
      if (!confirmed) return;
    }
    setBusy(`${collection}:${action.id}`);
    try {
      const result = await resolveIrisSyncConflict(plans[collection]!, action, choice);
      if (!result.resolved) {
        setMessage(`A revisão de “${label}” mudou em outro aparelho. Nenhuma cópia foi sobrescrita; atualize a prévia.`);
        return;
      }
      setConflicts((current) => ({
        ...current,
        [collection]: (current[collection] ?? []).filter((item) => item.id !== action.id),
      }));
      await appendHistory("Resolução de conflito", `${collection === "documents" ? "Documento" : "Lançamento financeiro"} “${label}”: ${choice === "local" ? "mantida a cópia deste aparelho" : "usada a cópia remota"}.`);
      setMessage(`Conflito “${label}” resolvido conforme sua escolha; as demais cópias não foram alteradas.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível resolver o conflito.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="memory-settings" aria-labelledby="iris-sync-title">
      <strong id="iris-sync-title">Sincronização segura entre aparelhos</strong>
      <p>
        Os dados atuais continuam locais. Ativar uma categoria apenas registra seu consentimento neste aparelho;
        nada é migrado nem enviado automaticamente. Cada envio exige uma prévia e confirmação separada.
      </p>
      <p>
        A transmissão usa a sessão autenticada e HTTPS. Os dados sincronizados ficam no serviço remoto da Íris;
        não há criptografia ponta a ponta. Desativar o consentimento bloqueia novos envios, mas não apaga cópias
        remotas já sincronizadas; exclusões de registros são propagadas somente após outra confirmação.
      </p>

      <div style={{ display: "grid", gap: 14, marginTop: 12 }}>
        {COLLECTIONS.map(({ id, title, description }) => {
          const plan = plans[id];
          const pending = conflicts[id] ?? [];
          const summary = plan ? summarizeIrisSyncPlan(plan) : null;
          return (
            <article key={id} style={{ border: "1px solid #cfdeec", borderRadius: 12, padding: 14, background: "#fff" }}>
              <div style={{ display: "grid", gap: 4 }}>
                <strong>{title}</strong>
                <span style={{ color: "#526a80", fontSize: 13 }}>{description}</span>
                <small role="status">{formatTime(lastSync[id])}</small>
              </div>
              <label style={{ display: "flex", alignItems: "flex-start", gap: 9, marginTop: 12, color: "#263e56", fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={settings[id].allowed}
                  onChange={(event) => updateSetting(id, { allowed: event.target.checked })}
                  aria-label={`Permitir sincronização manual de ${title} neste aparelho`}
                />
                <span>Permitir sincronização manual desta categoria neste aparelho</span>
              </label>
              {id === "documents" && (
                <label style={{ display: "flex", alignItems: "flex-start", gap: 9, marginTop: 9, color: "#526a80", fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={settings.documents.includeOriginals}
                    disabled={!settings.documents.allowed}
                    onChange={(event) => updateSetting("documents", { includeOriginals: event.target.checked })}
                    aria-label="Incluir arquivos originais na sincronização de documentos"
                  />
                  <span>Incluir originais locais na transferência, quando você confirmar (máximo de 25 MB por arquivo)</span>
                </label>
              )}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
                <Button type="button" variant="outline" disabled={!settings[id].allowed || busy !== null} onClick={() => void prepare(id)}>
                  {busy === id ? "Preparando…" : "Preparar prévia"}
                </Button>
                {plan && (
                  <Button type="button" disabled={!settings[id].allowed || busy !== null} onClick={() => void apply(id)}>
                    Confirmar e sincronizar
                  </Button>
                )}
              </div>
              {plan && summary && (
                <div style={{ marginTop: 12, padding: 11, borderRadius: 9, background: "#f3f8fc", color: "#304961", fontSize: 13 }}>
                  <strong>Prévia — nada foi enviado até sua confirmação</strong>
                  <p style={{ margin: "6px 0" }}>
                    {summary.uploads} envio(s), {summary.downloads} recebimento(s), {summary.remoteDeletes} exclusão(ões) remota(s), {summary.conflicts} conflito(s), {summary.unchanged} sem alteração.
                  </p>
                  {plan.includeOriginals && <p style={{ margin: "6px 0" }}>Originais a enviar: {plan.originalUploads} ({formatBytes(plan.originalUploadBytes)}); a receber: {plan.originalDownloads} ({formatBytes(plan.originalDownloadBytes)}).</p>}
                  {(plan.oversizedOriginals > 0 || plan.oversizedRemoteOriginals > 0) && <p style={{ margin: "6px 0", color: "#f5d08a" }}>{plan.oversizedOriginals} arquivo(s) local(is) e {plan.oversizedRemoteOriginals} remoto(s) excedem 25 MB e permanecerão sem transferência.</p>}
                  {pending.length > 0 && <p style={{ margin: "6px 0" }}>Conflitos ficam fora da transferência automática; escolha uma cópia abaixo.</p>}
                </div>
              )}
              {pending.length > 0 && (
                <div style={{ display: "grid", gap: 10, marginTop: 12 }}>
                  {pending.map((action) => {
                    const label = syncItemLabel(action);
                    return (
                      <div key={action.id} style={{ border: "1px solid #e6c98a", borderRadius: 10, padding: 11, background: "#fffaf0" }}>
                        <strong>{label}</strong>
                        <p style={{ margin: "5px 0", color: "#6a5635", fontSize: 12 }}>{action.reason}</p>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                          <Button type="button" variant="outline" disabled={busy !== null} onClick={() => void resolve(id, action, "local")}>
                            {action.local ? "Manter cópia deste aparelho" : "Manter remoção deste aparelho"}
                          </Button>
                          <Button type="button" variant="outline" disabled={busy !== null} onClick={() => void resolve(id, action, "remote")}>
                            {action.remote && !action.remote.deletedAt ? "Usar cópia remota" : "Usar remoção remota"}
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </article>
          );
        })}
      </div>

      {message && <p role="status" aria-live="polite" style={{ marginTop: 12 }}>{message}</p>}
      {history.length > 0 && (
        <details style={{ marginTop: 12 }}>
          <summary>Histórico local de sincronizações e conflitos</summary>
          <ul style={{ display: "grid", gap: 7, paddingLeft: 20 }}>
            {history.map((item) => (
              <li key={item.id}>
                <strong>{item.action}</strong> — {item.detail}<br />
                <small>{new Date(item.createdAt).toLocaleString("pt-BR")}</small>
              </li>
            ))}
          </ul>
          <small>Este histórico é mantido somente neste aparelho e pode ser removido se os dados locais forem apagados.</small>
        </details>
      )}
    </section>
  );
}
