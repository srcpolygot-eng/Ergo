import { useEffect, useRef, useState } from "react";
import { Plus, Mic, AudioLines, Menu, Pencil, ChevronDown, MoreHorizontal, Send, Sparkles, Bot, User, Square, MessageCircle, Trash2, PanelLeftClose, X, LogIn, Check, Copy, RotateCcw } from "lucide-react";

type Message = { id: string; role: "user" | "assistant"; content: string; pending?: boolean };
type Chat = { id: string; title: string; messages: Message[]; updated: number };

const MODEL = "amazon/ergo-1.0";
const starterPrompts = [
  "Help me understand a complex topic",
  "Write and improve some code",
  "Brainstorm ideas for a new project"
];

function makeChat(): Chat {
  return { id: crypto.randomUUID(), title: "New chat", messages: [], updated: Date.now() };
}
function textFromResponse(value: any): string {
  if (typeof value === "string") return value;
  return value?.message?.content ?? value?.content ?? value?.text ?? "";
}

export default function App() {
  const [chats, setChats] = useState<Chat[]>(() => {
    try { const saved = localStorage.getItem("ergo-chats-v1"); return saved ? JSON.parse(saved) : [makeChat()]; }
    catch { return [makeChat()]; }
  });
  const [activeId, setActiveId] = useState(() => chats[0]?.id ?? "");
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [error, setError] = useState("");
  const [copiedId, setCopiedId] = useState("");
  const bottomRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const activeChat = chats.find(c => c.id === activeId) ?? chats[0];
  const messages = activeChat?.messages ?? [];

  useEffect(() => { localStorage.setItem("ergo-chats-v1", JSON.stringify(chats)); }, [chats]);
  useEffect(() => {
    let alive = true;
    window.puter?.auth.isSignedIn().then(v => { if (alive) setSignedIn(v); }).catch(() => { if (alive) setSignedIn(false); });
    return () => { alive = false; };
  }, []);
  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [messages]);

  function updateMessages(id: string, updater: (old: Message[]) => Message[]) {
    setChats(old => old.map(c => c.id === id ? { ...c, messages: updater(c.messages), updated: Date.now() } : c));
  }
  function newChat() {
    const c = makeChat(); setChats(old => [c, ...old]); setActiveId(c.id); setInput(""); setError(""); setSidebarOpen(false);
  }
  function selectChat(id: string) { setActiveId(id); setSidebarOpen(false); setError(""); }
  async function connectPuter() {
    if (!window.puter) { setError("Puter.js did not load. Check your internet connection and refresh."); return; }
    try { await window.puter.auth.signIn(); setSignedIn(true); setError(""); }
    catch (e: any) { setError(e?.message || "Could not sign in to Puter."); }
  }
  async function sendMessage(text = input) {
    const prompt = text.trim();
    if (!prompt || busy || !activeChat) return;
    if (!window.puter) { setError("Puter.js did not load. Please refresh the page."); return; }
    if (signedIn === false) { await connectPuter(); return; }
    const chatId = activeChat.id;
    const userMessage: Message = { id: crypto.randomUUID(), role: "user", content: prompt };
    const assistantId = crypto.randomUUID();
    const prior = activeChat.messages.map(m => ({ role: m.role, content: m.content }));
    updateMessages(chatId, old => [...old, userMessage, { id: assistantId, role: "assistant", content: "", pending: true }]);
    setInput(""); setBusy(true); setError("");
    const controller = new AbortController(); abortRef.current = controller;
    try {
      const conversation = [...prior, { role: "user", content: prompt }];
      const response: any = await window.puter.ai.chat(conversation, {
        model: MODEL, stream: true, signal: controller.signal
      });
      let accumulated = "";
      if (response && typeof response[Symbol.asyncIterator] === "function") {
        for await (const part of response) {
          if (controller.signal.aborted) break;
          const chunk = textFromResponse(part);
          if (chunk) {
            accumulated += chunk;
            updateMessages(chatId, old => old.map(m => m.id === assistantId ? { ...m, content: accumulated, pending: true } : m));
          }
        }
      } else {
        accumulated = textFromResponse(response);
      }
      updateMessages(chatId, old => old.map(m => m.id === assistantId ? { ...m, content: accumulated || (controller.signal.aborted ? "Generation stopped." : "I couldn't read a response from the model."), pending: false } : m));
      if (prior.length === 0) {
        setChats(old => old.map(c => c.id === chatId ? { ...c, title: prompt.slice(0, 42) + (prompt.length > 42 ? "…" : "") } : c));
      }
    } catch (e: any) {
      if (!controller.signal.aborted) {
        updateMessages(chatId, old => old.map(m => m.id === assistantId ? { ...m, content: "I couldn't complete that request.", pending: false } : m));
        setError(e?.message || "Something went wrong while contacting Amazon Ergo.");
      }
    } finally { setBusy(false); abortRef.current = null; }
  }
  function stop() { abortRef.current?.abort(); setBusy(false); }
  async function copy(text: string, id: string) {
    await navigator.clipboard?.writeText(text); setCopiedId(id); window.setTimeout(() => setCopiedId(""), 1400);
  }
  function removeChat(id: string) {
    const next = chats.filter(c => c.id !== id);
    const replacement = next.length ? next : [makeChat()];
    setChats(replacement); if (activeId === id) setActiveId(replacement[0].id);
  }

  return <div className="app-shell">
    <aside className={`sidebar ${sidebarOpen ? "open" : ""}`}>
      <div className="side-top">
        <button className="icon-btn" onClick={() => setSidebarOpen(false)} aria-label="Close sidebar"><PanelLeftClose size={20}/></button>
        <div className="brand"><span className="brand-mark"><Sparkles size={19}/></span><span>Ergo Harness</span></div>
        <button className="icon-btn" onClick={newChat} aria-label="New chat"><Pencil size={19}/></button>
      </div>
      <button className="new-chat" onClick={newChat}><Plus size={18}/> New chat</button>
      <div className="history-label">Recent</div>
      <div className="chat-list">
        {chats.map(c => <div className={`chat-row ${c.id === activeId ? "selected" : ""}`} key={c.id}>
          <button className="chat-select" onClick={() => selectChat(c.id)}><MessageCircle size={16}/><span>{c.title}</span></button>
          <button className="delete-chat" onClick={() => removeChat(c.id)} aria-label="Delete chat"><Trash2 size={14}/></button>
        </div>)}
      </div>
      <div className="side-bottom">
        <div className="account-card"><div className="avatar small"><Bot size={17}/></div><div><strong>Puter account</strong><span>{signedIn ? "Connected" : "Connect to chat"}</span></div><span className={`status-dot ${signedIn ? "online" : ""}`}/></div>
        <p>Amazon Ergo 1.0 · Powered by Puter.js</p>
      </div>
    </aside>
    {sidebarOpen && <button className="scrim" onClick={() => setSidebarOpen(false)} aria-label="Close menu"/>}
    <main className="main">
      <header className="topbar">
        <div className="top-left">
          <button className="icon-btn mobile-menu" onClick={() => setSidebarOpen(true)} aria-label="Open menu"><Menu/></button>
          <div className="mobile-brand"><span className="brand-mark"><Sparkles size={17}/></span>Ergo Harness</div>
          <button className="model-pill" onClick={() => setMenuOpen(v => !v)}>Amazon Ergo <ChevronDown size={16}/></button>
          {menuOpen && <div className="model-menu"><div className="model-menu-title">Current model</div><strong>Amazon Ergo 1.0</strong><span>Via Puter.js</span></div>}
        </div>
        <div className="top-actions">
          <div className="connection-label"><span className={`status-dot ${signedIn ? "online" : ""}`}/>{signedIn ? "Connected" : "Puter AI"}</div>
          <button className="profile-button" onClick={connectPuter} title="Connect Puter account"><Bot size={18}/></button>
        </div>
      </header>

      <section className={`conversation ${messages.length === 0 ? "empty" : ""}`}>
        {messages.length === 0 ? <div className="welcome">
          <div className="hero-symbol"><Sparkles size={35}/></div>
          <h1>Where should we<br className="desktop-break"/> start?</h1>
          <p className="welcome-sub">Chat with Amazon Ergo</p>
          <div className="suggestions">
            {starterPrompts.map((s, i) => <button key={s} className="suggestion" onClick={() => sendMessage(s)}>
              <span className="suggestion-icon">{i === 0 ? <Sparkles size={18}/> : i === 1 ? <Bot size={18}/> : <MessageCircle size={18}/>}</span>{s}
            </button>)}
          </div>
        </div> : <div className="messages">
          {messages.map(m => <article className={`message ${m.role}`} key={m.id}>
            <div className="message-avatar">{m.role === "assistant" ? <Sparkles size={17}/> : <User size={17}/>}</div>
            <div className="message-body">
              <div className="message-author">{m.role === "assistant" ? "Amazon Ergo" : "You"}</div>
              <div className="message-content">{m.content || (m.pending ? <span className="thinking"><i/><i/><i/></span> : "")}{m.pending && m.content && <span className="stream-cursor"/>}</div>
              {m.role === "assistant" && m.content && !m.pending && <div className="message-tools">
                <button onClick={() => copy(m.content, m.id)}>{copiedId === m.id ? <Check size={14}/> : <Copy size={14}/>} {copiedId === m.id ? "Copied" : "Copy"}</button>
                <button onClick={() => setInput("Please expand on your previous answer.")}><RotateCcw size={14}/> Continue</button>
              </div>}
            </div>
          </article>)}
          <div ref={bottomRef}/>
        </div>}
      </section>

      <footer className="composer-area">
        {error && <div className="error-banner"><span>{error}</span><button onClick={() => setError("")}><X size={15}/></button></div>}
        <div className="mode-switch" aria-label="Chat mode">
          <button className="mode active">Chat</button>
          <button className="mode disabled" title="Agent mode will be added in a future update" disabled>Agent</button>
        </div>
        <div className="composer">
          <button className="composer-icon" onClick={newChat} aria-label="New chat"><Plus size={25}/></button>
          <textarea value={input} onChange={e => setInput(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendMessage(); } }} placeholder="Message Amazon Ergo" rows={1}/>
          {busy ? <button className="send-button stop" onClick={stop} aria-label="Stop generating"><Square size={17} fill="currentColor"/></button> :
            <button className="send-button" onClick={() => sendMessage()} disabled={!input.trim()} aria-label="Send message"><Send size={19}/></button>}
        </div>
        <p className="disclaimer">Ergo Harness uses your Puter account for AI access. Review important outputs.</p>
      </footer>
    </main>
  </div>;
}