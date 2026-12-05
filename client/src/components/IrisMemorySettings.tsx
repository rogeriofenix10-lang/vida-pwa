import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Pencil, RefreshCw, Save, Search, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  areApprovedMemoriesEnabled,
  deleteIrisMemory,
  isIrisAccessUnlocked,
  isIrisMemoryStorageEnabled,
  isIrisRemoteModeEnabled,
  loadIrisMemories,
  setApprovedMemoriesEnabled,
  setIrisMemoryStorageEnabled,
  saveIrisMemory,
  type IrisMemory,
} from "@/lib/irisWorker";

const categories: Array<{ value: IrisMemory["category"]; label: string }> = [
  { value: "preference", label: "Preferência" },
  { value: "personal", label: "Pessoal" },
  { value: "work", label: "Trabalho" },
  { value: "workflow", label: "Regra de trabalho" },
  { value: "other", label: "Outro" },
];

function displayDate(value?: string) {
  if (!value) return "Data não disponível";
  const date = new Date(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("pt-BR") : "Data não disponível";
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : "Falha ao acessar a memória remota.";
}

export default function IrisMemorySettings() {
  const [remoteReady, setRemoteReady] = useState(() => isIrisRemoteModeEnabled() && isIrisAccessUnlocked());
  const [storageConsent, setStorageConsent] = useState(isIrisMemoryStorageEnabled);
  const [useInAnswers, setUseInAnswers] = useState(areApprovedMemoriesEnabled);
  const [memories, setMemories] = useState<IrisMemory[]>([]);
  const [query, setQuery] = useState("");
  const [content, setContent] = useState("");
  const [category, setCategory] = useState<IrisMemory["category"]>("preference");
  const [importance, setImportance] = useState(3);
  const [editing, setEditing] = useState<IrisMemory | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lastChecked, setLastChecked] = useState("");
  const [status, setStatus] = useState("Abra esta área para consultar as memórias aprovadas.");

  const refresh = useCallback(async () => {
    if (!isIrisRemoteModeEnabled() || !isIrisAccessUnlocked()) {
      setRemoteReady(false);
      setMemories([]);
      setStatus("Ative o modo Conectado e desbloqueie os serviços para consultar a memória compartilhada.");
      return;
    }
    setLoading(true);
    try {
      const result = await loadIrisMemories();
      if (!isIrisRemoteModeEnabled() || !isIrisAccessUnlocked()) return;
      setMemories(result.items.filter((item) => item && typeof item.id === "string" && typeof item.content === "string"));
      setLastChecked(new Date().toISOString());
      setStatus("Memórias atualizadas. As alterações são compartilhadas pela conta Íris após salvar.");
    } catch (error) {
      setStatus(errorText(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const updateAccess = () => {
      const ready = isIrisRemoteModeEnabled() && isIrisAccessUnlocked();
      setRemoteReady(ready);
      if (!ready) {
        setMemories([]);
        setLastChecked("");
        setStatus("A memória compartilhada fica oculta enquanto o acesso remoto está bloqueado.");
      }
    };
    window.addEventListener("iris-access-changed", updateAccess);
    window.addEventListener("iris-mode-changed", updateAccess);
    updateAccess();
    return () => {
      window.removeEventListener("iris-access-changed", updateAccess);
      window.removeEventListener("iris-mode-changed", updateAccess);
    };
  }, []);

  useEffect(() => {
    if (!remoteReady) return;
    void refresh();
    const interval = window.setInterval(() => void refresh(), 30_000);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
    };
  }, [remoteReady, refresh]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase("pt-BR");
    return memories.filter((memory) => !needle || `${memory.content} ${memory.category}`.toLocaleLowerCase("pt-BR").includes(needle));
  }, [memories, query]);

  const cancelEdit = () => {
    setEditing(null);
    setContent("");
    setCategory("preference");
    setImportance(3);
  };

  const beginEdit = (memory: IrisMemory) => {
    setEditing(memory);
    setContent(memory.content);
    setCategory(memory.category);
    setImportance(memory.importance);
  };

  const save = async () => {
    const clean = content.trim();
    if (!clean) { setStatus("Escreva a informação que deseja guardar."); return; }
    if (clean.length > 500) { setStatus("A memória deve ter até 500 caracteres."); return; }
    if (!storageConsent) { setStatus("Para salvar na conta e compartilhar entre aparelhos, autorize primeiro o armazenamento remoto."); return; }
    if (!isIrisRemoteModeEnabled() || !isIrisAccessUnlocked()) { setStatus("Desbloqueie os serviços remotos antes de salvar."); return; }
    setSaving(true);
    try {
      await saveIrisMemory({
        ...(editing ? { id: editing.id } : {}),
        content: clean,
        category,
        importance,
        expectedRevision: editing?.revision ?? 0,
      });
      cancelEdit();
      await refresh();
      setStatus(editing ? "Memória atualizada e compartilhada. Se houve conflito, atualize e confira a versão mais recente." : "Memória salva e compartilhada com a conta Íris.");
    } catch (error) {
      setStatus(`${errorText(error)} Se outro aparelho alterou este item, atualize a lista e compare antes de tentar novamente.`);
    } finally {
      setSaving(false);
    }
  };

  const remove = async (memory: IrisMemory) => {
    if (!isIrisRemoteModeEnabled() || !isIrisAccessUnlocked()) { setStatus("Desbloqueie os serviços remotos antes de apagar."); return; }
    if (!window.confirm(`Apagar esta memória da conta Íris? O conteúdo será limpo no servidor e deixará de ser usado nos aparelhos após a próxima atualização.\n\n“${memory.content.slice(0, 160)}”`)) return;
    setSaving(true);
    try {
      await deleteIrisMemory(memory.id, memory.revision);
      setMemories((current) => current.filter((item) => item.id !== memory.id));
      setLastChecked(new Date().toISOString());
      setStatus("Memória apagada da conta Íris. Os outros aparelhos a removerão na próxima atualização.");
    } catch (error) {
      setStatus(`${errorText(error)} Atualize a lista; uma edição concorrente não foi sobrescrita.`);
    } finally {
      setSaving(false);
    }
  };

  const setStorageAllowed = (enabled: boolean) => {
    const saved = setIrisMemoryStorageEnabled(enabled);
    setStorageConsent(enabled && saved);
    if (enabled && !saved) {
      setStatus("Não foi possível registrar seu consentimento neste navegador; o salvamento continua bloqueado.");
      return;
    }
    if (!enabled) {
      setUseInAnswers(false);
      setApprovedMemoriesEnabled(false);
      setStatus("Novos salvamentos remotos foram desautorizados. As memórias já salvas permanecem na conta até você apagá-las.");
    }
  };

  const setUseAllowed = (enabled: boolean) => {
    const saved = setApprovedMemoriesEnabled(enabled);
    setUseInAnswers(enabled && saved);
    setStatus(saved
      ? enabled
        ? "Autorizado neste aparelho: as memórias aprovadas serão consultadas para respostas da Íris quando você enviar uma pergunta remota."
        : "Memórias não serão incluídas nas próximas respostas deste aparelho."
      : "Não foi possível guardar esta preferência neste navegador.");
  };

  return (
    <section className="memory-settings iris-memory-settings" aria-labelledby="iris-memory-heading">
      <strong id="iris-memory-heading">Memória da Íris</strong>
      <p>Guarde apenas preferências e regras úteis. O conteúdo fica na conta remota da Íris, protegido pelo acesso autenticado, e não é criptografado de ponta a ponta. Nada é enviado só por abrir esta área: salvar e apagar exigem sua ação.</p>
      <label className="memory-row" style={{ alignItems: "flex-start" }}>
        <input type="checkbox" checked={storageConsent} onChange={(event) => setStorageAllowed(event.target.checked)} />
        <span>Autorizo salvar memórias escolhidas por mim na conta Íris, para compartilhá-las entre meus aparelhos.</span>
      </label>
      <label className="memory-row" style={{ alignItems: "flex-start" }}>
        <input type="checkbox" checked={useInAnswers} onChange={(event) => setUseAllowed(event.target.checked)} disabled={!storageConsent} />
        <span>Usar memórias aprovadas como contexto nas respostas remotas da Íris neste aparelho. Desativado por padrão; minhas conversas não serão transformadas automaticamente em memória.</span>
      </label>
      <div className="memory-entry">
        <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Consultar memórias" aria-label="Consultar memórias" />
        <Button type="button" variant="outline" onClick={() => void refresh()} disabled={!remoteReady || loading || saving}>
          <RefreshCw size={15} /> {loading ? "Atualizando…" : "Atualizar"}
        </Button>
      </div>
      <form onSubmit={(event) => { event.preventDefault(); void save(); }} style={{ display: "grid", gap: 8 }}>
        <label htmlFor="iris-memory-content">{editing ? "Editar memória" : "Nova memória"}</label>
        <Input id="iris-memory-content" value={content} onChange={(event) => setContent(event.target.value)} placeholder="Ex.: prefiro relatórios mensais em reais" maxLength={500} disabled={!remoteReady || !storageConsent || saving} />
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(110px, 150px)", gap: 8 }}>
          <select value={category} onChange={(event) => setCategory(event.target.value as IrisMemory["category"])} aria-label="Categoria da memória" disabled={!remoteReady || !storageConsent || saving} style={{ minHeight: 42, padding: "0 10px", border: "1px solid #9aa9b7", borderRadius: 8, background: "var(--iris-input, #fff)" }}>
            {categories.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
          <select value={importance} onChange={(event) => setImportance(Number(event.target.value))} aria-label="Importância da memória" disabled={!remoteReady || !storageConsent || saving} style={{ minHeight: 42, padding: "0 10px", border: "1px solid #9aa9b7", borderRadius: 8, background: "var(--iris-input, #fff)" }}>
            {[1, 2, 3, 4, 5].map((value) => <option key={value} value={value}>Importância {value}</option>)}
          </select>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Button type="submit" disabled={!remoteReady || !storageConsent || saving || !content.trim()}>
            {editing ? <Save size={15} /> : <Check size={15} />} {saving ? "Salvando…" : editing ? "Salvar edição" : "Salvar memória"}
          </Button>
          {editing && <Button type="button" variant="outline" onClick={cancelEdit} disabled={saving}><X size={15} /> Cancelar edição</Button>}
        </div>
      </form>
      <div className="memory-list" aria-live="polite">
        {filtered.length === 0 ? <p>{remoteReady ? (loading ? "Consultando…" : "Nenhuma memória nesta busca.") : "Aguardando o modo Conectado e o desbloqueio dos serviços."}</p> : filtered.map((memory) => (
          <div className="memory-row" key={memory.id}>
            <span><b>{memory.content}</b><br /><small>{categories.find((item) => item.value === memory.category)?.label ?? "Outro"} · importância {memory.importance} · atualizado {displayDate(memory.updated_at)}</small></span>
            <Button type="button" size="sm" variant="ghost" aria-label={`Editar memória: ${memory.content}`} onClick={() => beginEdit(memory)} disabled={!remoteReady || saving}><Pencil size={15} /></Button>
            <Button type="button" size="sm" variant="ghost" aria-label={`Apagar memória: ${memory.content}`} onClick={() => void remove(memory)} disabled={!remoteReady || saving}><Trash2 size={15} /></Button>
          </div>
        ))}
      </div>
      <p role="status" aria-live="polite">{status}{lastChecked ? ` Última consulta remota: ${displayDate(lastChecked)}.` : ""}</p>
      <div className="memory-row"><Search size={15} /><span>A lista consulta o Worker da Íris em abertura, foco e a cada 30 segundos enquanto esta área estiver aberta. Alterações concorrentes são detectadas por revisão; a Íris não sobrescreve silenciosamente a versão de outro aparelho.</span></div>
    </section>
  );
}
