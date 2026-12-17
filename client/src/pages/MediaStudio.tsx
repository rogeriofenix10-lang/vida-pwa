import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Download, ImagePlus, Mic2, Pause, Play, RotateCw, Sparkles, Square, Video } from "lucide-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { readLocal, writeLocal } from "@/lib/irisLocalStore";

type MediaKind = "imagem" | "audio" | "video";
type MediaHistory = { type: MediaKind; name: string; createdAt: string };
type Filter = "normal" | "grayscale" | "sepia";

function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function createWav(duration = 2, frequency = 440) {
  const sampleRate = 44100;
  const samples = Math.floor(sampleRate * duration);
  const buffer = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(buffer);
  const write = (offset: number, text: string) => [...text].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  write(0, "RIFF"); view.setUint32(4, 36 + samples * 2, true); write(8, "WAVE"); write(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); write(36, "data"); view.setUint32(40, samples * 2, true);
  for (let index = 0; index < samples; index += 1) {
    const envelope = Math.min(1, index / 500, (samples - index) / 3000);
    view.setInt16(44 + index * 2, Math.sin(2 * Math.PI * frequency * index / sampleRate) * 0.25 * envelope * 32767, true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

export default function MediaStudio() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recorderChunksRef = useRef<BlobPart[]>([]);
  const [tab, setTab] = useState<MediaKind>("imagem");
  const [title, setTitle] = useState("Arte da Iris");
  const [color, setColor] = useState("#38bdf8");
  const [imageUrl, setImageUrl] = useState("");
  const [imageName, setImageName] = useState("imagem-editada.png");
  const [rotation, setRotation] = useState(0);
  const [filter, setFilter] = useState<Filter>("normal");
  const [audioText, setAudioText] = useState("Olá, eu sou a Iris. Este áudio foi criado localmente.");
  const [audioUrl, setAudioUrl] = useState("");
  const [videoUrl, setVideoUrl] = useState("");
  const [recordingAudio, setRecordingAudio] = useState(false);
  const [history, setHistory] = useState<MediaHistory[]>([]);
  const [message, setMessage] = useState("");

  useEffect(() => { void readLocal<MediaHistory[]>("mediaHistory", []).then(setHistory); }, []);
  useEffect(() => () => {
    recorderRef.current?.stream.getTracks().forEach((track) => track.stop());
  }, []);

  const log = async (type: MediaKind, name: string) => {
    const next = [{ type, name, createdAt: new Date().toISOString() }, ...history].slice(0, 20);
    setHistory(next);
    await writeLocal("mediaHistory", next);
  };
  const drawCard = () => {
    const canvas = canvasRef.current; if (!canvas) return;
    canvas.width = 1200; canvas.height = 630;
    const context = canvas.getContext("2d"); if (!context) return;
    const gradient = context.createLinearGradient(0, 0, 1200, 630);
    gradient.addColorStop(0, "#0f172a"); gradient.addColorStop(1, color);
    context.fillStyle = gradient; context.fillRect(0, 0, 1200, 630);
    context.fillStyle = "rgba(255,255,255,.92)"; context.font = "bold 64px system-ui"; context.fillText(title.slice(0, 28), 80, 290);
    context.font = "28px system-ui"; context.fillStyle = "rgba(255,255,255,.72)"; context.fillText("Criado no espaço local da Iris", 82, 350);
  };
  const exportCard = () => {
    drawCard(); canvasRef.current?.toBlob((blob) => {
      if (!blob) return;
      downloadBlob(blob, "iris-arte-local.png"); void log("imagem", "iris-arte-local.png"); setMessage("PNG criado, baixado e registrado no histórico local.");
    }, "image/png");
  };
  const editImage = (file: File) => {
    setImageUrl(URL.createObjectURL(file)); setImageName(file.name.replace(/\.[^.]+$/, "") + "-iris.png");
    setMessage("Imagem carregada. Gire, aplique filtro e exporte uma cópia; o original não é alterado.");
  };
  const exportEdited = () => {
    const canvas = canvasRef.current; const image = imageRef.current;
    if (!canvas || !image || !image.naturalWidth) return;
    const quarterTurn = rotation % 180 !== 0;
    canvas.width = quarterTurn ? image.naturalHeight : image.naturalWidth; canvas.height = quarterTurn ? image.naturalWidth : image.naturalHeight;
    const context = canvas.getContext("2d"); if (!context) return;
    context.save(); context.translate(canvas.width / 2, canvas.height / 2); context.rotate(rotation * Math.PI / 180);
    context.filter = filter === "grayscale" ? "grayscale(1)" : filter === "sepia" ? "sepia(1)" : "contrast(1.05) saturate(1.08)";
    context.drawImage(image, -image.naturalWidth / 2, -image.naturalHeight / 2); context.restore();
    canvas.toBlob((blob) => { if (blob) { downloadBlob(blob, imageName); void log("imagem", imageName); setMessage("Edição exportada localmente."); } }, "image/png");
  };
  const speak = () => {
    if (!("speechSynthesis" in window)) { setMessage("Síntese de voz indisponível neste navegador."); return; }
    window.speechSynthesis.cancel(); const utterance = new SpeechSynthesisUtterance(audioText); utterance.lang = "pt-BR"; window.speechSynthesis.speak(utterance);
    setMessage("Prévia de voz iniciada. Ela é reproduzida pelo navegador e não é enviada para a nuvem.");
  };
  const stopSpeak = () => { window.speechSynthesis?.cancel(); setMessage("Prévia de voz interrompida."); };
  const exportTone = () => { const blob = createWav(); const url = URL.createObjectURL(blob); setAudioUrl(url); downloadBlob(blob, "iris-audio-teste.wav"); void log("audio", "iris-audio-teste.wav"); setMessage("WAV de teste criado sem serviço externo."); };
  const toggleMicrophone = async () => {
    if (recordingAudio) { recorderRef.current?.stop(); return; }
    if (!("MediaRecorder" in window) || !navigator.mediaDevices?.getUserMedia) { setMessage("Gravação de microfone não está disponível neste navegador."); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported("audio/webm") ? "audio/webm" : "audio/ogg";
      const recorder = new MediaRecorder(stream, { mimeType }); recorderRef.current = recorder; recorderChunksRef.current = [];
      recorder.ondataavailable = (event) => { if (event.data.size) recorderChunksRef.current.push(event.data); };
      recorder.onstop = () => { const blob = new Blob(recorderChunksRef.current, { type: mimeType }); setAudioUrl(URL.createObjectURL(blob)); downloadBlob(blob, "iris-gravacao.webm"); void log("audio", "iris-gravacao.webm"); stream.getTracks().forEach((track) => track.stop()); setRecordingAudio(false); setMessage("Gravação de microfone finalizada e baixada."); };
      recorder.start(); setRecordingAudio(true); setMessage("Gravando microfone. Clique novamente para parar.");
    } catch { setMessage("O microfone não foi autorizado ou não está disponível."); }
  };
  const createVideo = async () => {
    const canvas = canvasRef.current;
    if (!canvas || !("MediaRecorder" in window) || !canvas.captureStream) { setMessage("Gravação WebM não disponível neste navegador."); return; }
    canvas.width = 960; canvas.height = 540; const context = canvas.getContext("2d"); if (!context) return;
    const stream = canvas.captureStream(30); const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp9") ? "video/webm;codecs=vp9" : "video/webm"; const recorder = new MediaRecorder(stream, { mimeType }); const chunks: BlobPart[] = [];
    recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); }; const stopped = new Promise<void>((resolve) => { recorder.onstop = () => resolve(); }); recorder.start();
    const start = performance.now(); await new Promise<void>((resolve) => { const frame = (now: number) => { const progress = Math.min(1, (now - start) / 4000); context.fillStyle = "#020617"; context.fillRect(0, 0, canvas.width, canvas.height); context.fillStyle = color; context.beginPath(); context.arc(140 + progress * 680, 270, 70, 0, Math.PI * 2); context.fill(); context.fillStyle = "white"; context.font = "bold 42px system-ui"; context.fillText(title.slice(0, 24), 55, 90); if (progress < 1) requestAnimationFrame(frame); else resolve(); }; requestAnimationFrame(frame); });
    recorder.stop(); await stopped; stream.getTracks().forEach((track) => track.stop()); const blob = new Blob(chunks, { type: mimeType }); setVideoUrl(URL.createObjectURL(blob)); downloadBlob(blob, "iris-video-local.webm"); void log("video", "iris-video-local.webm"); setMessage("Vídeo WebM criado, exibido na prévia e baixado.");
  };

  const tabs: Array<[MediaKind, typeof ImagePlus, string]> = [["imagem", ImagePlus, "Imagem"], ["audio", Mic2, "Áudio e voz"], ["video", Video, "Vídeo"]];
  return <main className="profile-page"><div className="profile-card">
    <Link href="/" className="back-link"><ArrowLeft size={16} /> Voltar ao início</Link>
    <div className="profile-heading"><div className="profile-icon"><Sparkles size={22} /></div><div><div className="eyebrow">IRIS MEDIA LAB</div><h1>Espaço de criação</h1><p>Crie, edite, grave e baixe imagens, sons e vídeos diretamente neste dispositivo.</p></div></div>
    <div className="notification-settings"><strong>Modo local, gratuito e privado</strong><p>Os arquivos não são enviados automaticamente. Este espaço usa Canvas, Web Speech e MediaRecorder do navegador. Geração por IA externa não está ativada e não gera cobrança.</p></div>
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16 }}>{tabs.map(([id, Icon, label]) => <Button key={id} variant={tab === id ? "default" : "outline"} onClick={() => setTab(id)}><Icon size={15} /> {label}</Button>)}</div>
    {tab === "imagem" && <section className="memory-settings"><strong>Imagem: criar arte ou editar upload</strong><p>Crie um cartão PNG com texto e cor ou carregue uma imagem para girar, aplicar filtro e exportar.</p><div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}><input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Título da arte" /><input type="color" value={color} onChange={(event) => setColor(event.target.value)} aria-label="Cor da arte" /><label className="button-like"><ImagePlus size={15} /> Carregar imagem<input type="file" accept="image/*" hidden onChange={(event) => { const file = event.target.files?.[0]; if (file) editImage(file); }} /></label><Button onClick={exportCard}>Criar PNG</Button>{imageUrl && <><Button variant="outline" onClick={() => setRotation((value) => (value + 90) % 360)}><RotateCw size={15} /> Girar</Button><select value={filter} onChange={(event) => setFilter(event.target.value as Filter)} aria-label="Filtro de imagem"><option value="normal">Normal</option><option value="grayscale">Preto e branco</option><option value="sepia">Sépia</option></select><Button variant="outline" onClick={exportEdited}><Download size={15} /> Exportar edição</Button></>}</div>{imageUrl && <img ref={imageRef} src={imageUrl} alt="Prévia da imagem carregada" style={{ maxWidth: "100%", maxHeight: 320, marginTop: 14, borderRadius: 12, transform: `rotate(${rotation}deg)`, filter: filter === "grayscale" ? "grayscale(1)" : filter === "sepia" ? "sepia(1)" : "none" }} />}<canvas ref={canvasRef} hidden /></section>}
    {tab === "audio" && <section className="memory-settings"><strong>Áudio: narrar, ouvir, gravar e exportar</strong><p>Use a voz local do navegador para uma prévia, grave o microfone quando autorizado ou crie um WAV de teste.</p><textarea value={audioText} onChange={(event) => setAudioText(event.target.value)} maxLength={2000} rows={5} style={{ width: "100%" }} /><div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}><Button onClick={speak}><Play size={15} /> Ouvir prévia</Button><Button variant="outline" onClick={stopSpeak}><Pause size={15} /> Parar voz</Button><Button variant="outline" onClick={() => void toggleMicrophone()}>{recordingAudio ? <Square size={15} /> : <Mic2 size={15} />} {recordingAudio ? "Parar gravação" : "Gravar microfone"}</Button><Button variant="outline" onClick={exportTone}><Download size={15} /> Criar WAV de teste</Button></div>{audioUrl && <audio controls src={audioUrl} style={{ width: "100%", marginTop: 14 }} />}</section>}
    {tab === "video" && <section className="memory-settings"><strong>Vídeo: cartão animado local</strong><p>O vídeo local usa o título, a cor e uma animação de 4 segundos. O resultado aparece abaixo e também é baixado em WebM.</p><div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}><input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Título do vídeo" /><input type="color" value={color} onChange={(event) => setColor(event.target.value)} aria-label="Cor do vídeo" /><Button onClick={() => void createVideo()}><Video size={15} /> Criar vídeo WebM</Button></div>{videoUrl && <video controls src={videoUrl} style={{ width: "100%", maxHeight: 360, marginTop: 14, borderRadius: 12 }} />}</section>}
    {message && <div className="profile-message" role="status">{message}</div>}
    <div className="memory-settings"><strong>Histórico local</strong><p><small>Até 20 criações ficam registradas apenas neste navegador.</small></p>{history.length === 0 ? <small>Nenhuma mídia criada neste dispositivo.</small> : history.slice(0, 8).map((item, index) => <div className="memory-row" key={`${item.name}-${index}`}><span>{item.type}: {item.name}</span><small>{new Date(item.createdAt).toLocaleString("pt-BR")}</small></div>)}</div>
  </div></main>;
}
