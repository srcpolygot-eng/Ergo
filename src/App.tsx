import { useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent } from "react";
import {
  Plus,
  Menu,
  Pencil,
  ChevronDown,
  Send,
  Sparkles,
  Bot,
  User,
  Square,
  MessageCircle,
  Trash2,
  PanelLeftClose,
  X,
  Check,
  Copy,
  RotateCcw,
  Github,
  FolderGit2,
  CheckCircle2,
  AlertCircle,
  Loader2,
  ShieldCheck,
  Globe,
  Plug,
  FileText,
  Image as ImageIcon,
  ChevronUp,
  Settings,
  KeyRound,
  Network,
} from "lucide-react";
import MarkdownMessage from "./MarkdownMessage";
import GitHubModal from "./GitHubModal";
import SettingsModal, {
  type AcpSettings,
  type ApiProvider,
  type ConnectionMode,
  type DiscoveredModel,
  type ModelSettings,
  type PublicAiConfig,
  type UsageSnapshot,
} from "./SettingsModal";
import {
  buildAgentSystemPrompt,
  executeGitHubTool,
  looksLikeUnfinishedAction,
  parseToolCall,
  WRITE_TOOLS,
  type Attachment,
  type GitHubRepo,
  type GitHubUser,
  type ToolStep,
} from "./githubAgent";
import { parseJsonResponse } from "./safeJson";

type Message = {
  id: string;
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  pending?: boolean;
  steps?: ToolStep[];
  attachments?: Attachment[];
};
type Chat = { id: string; title: string; messages: Message[]; updated: number };
type ApprovalChoice = "approve" | "approve_all" | "deny";
type ChatMessageContent =
  | string
  | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
type ChatTurn = { role: "system" | "user" | "assistant"; content: ChatMessageContent };

const chatStarterPrompts = [
  "Search the web for today's top news",
  "Help me understand a complex topic",
  "Write and improve some code",
];
const agentStarterPrompts = [
  "Search the web for today's top tech news",
  "List my recent GitHub repositories and open PRs",
  "Create a branch, update a file, and open a PR",
];

const PROVIDER_SHORT: Record<ApiProvider, string> = {
  google: "Google AI Studio",
  nvidia: "NVIDIA NIM",
  openai_compatible: "Custom API",
};

function makeChat(): Chat {
  return { id: crypto.randomUUID(), title: "New chat", messages: [], updated: Date.now() };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function buildTextWithAttachments(prompt: string, attachments?: Attachment[]): string {
  if (!attachments || attachments.length === 0) return prompt;
  const parts: string[] = [];
  if (prompt) parts.push(prompt);
  for (const att of attachments) {
    if (att.kind === "pdf") {
      const header = `[Attached PDF: ${att.name}${att.pageCount ? ` (${att.pageCount} pages)` : ""}]`;
      parts.push(att.textContent ? `${header}\n${att.textContent}` : `${header}\n(No extractable text found in PDF.)`);
    } else if (att.kind === "text") {
      parts.push(`[Attached file: ${att.name}]\n\`\`\`\n${att.textContent ?? ""}\n\`\`\``);
    } else if (att.kind === "image") {
      parts.push(`[Attached image: ${att.name}]`);
    }
  }
  return parts.join("\n\n");
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

function pickPreferredModel(models: DiscoveredModel[]): string {
  if (models.length === 0) return "";
  const chatOnly = models.filter(
    m => !/(embed|rerank|nvclip|nemoguard|safety|detector|gliner)/i.test(m.id)
  );
  const pool = chatOnly.length > 0 ? chatOnly : models;
  const preferred =
    pool.find(m => /gemini-4-hydrogen/i.test(m.id)) ||
    pool.find(m => /gemini-2\.5-flash/i.test(m.id)) ||
    pool.find(m => /nemotron-3\.5-bolt/i.test(m.id)) ||
    pool.find(m => /nemotron-3\.5-lightning/i.test(m.id)) ||
    pool.find(m => /laguna-xs/i.test(m.id)) ||
    pool.find(m => /llama-3\.3|qwen|nemotron/i.test(m.id)) ||
    pool[0];
  return preferred?.id || "";
}

export default function App() {
  const [chats, setChats] = useState<Chat[]>(() => {
    try {
      const saved = localStorage.getItem("ergo-chats-v1");
      const parsed = saved ? JSON.parse(saved) : null;
      return Array.isArray(parsed) && parsed.length ? parsed : [makeChat()];
    } catch {
      return [makeChat()];
    }
  });
  const [activeId, setActiveId] = useState(() => chats[0]?.id ?? "");
  const [mode, setMode] = useState<"chat" | "agent">("chat");
  const [sidebarTab, setSidebarTab] = useState<"chats" | "plugins">("chats");
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [expandedAttachmentIds, setExpandedAttachmentIds] = useState<Record<string, boolean>>({});
  const [extractingFiles, setExtractingFiles] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rateLimitStatus, setRateLimitStatus] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [error, setError] = useState("");
  const [copiedId, setCopiedId] = useState("");

  // AI Connection & Secrets state (secrets stored encrypted server-side)
  const [aiConfig, setAiConfig] = useState<PublicAiConfig | null>(null);
  const [aiUsage, setAiUsage] = useState<UsageSnapshot | null>(null);
  const [availableModels, setAvailableModels] = useState<DiscoveredModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);

  // Plugin settings
  const [webPluginEnabled, setWebPluginEnabled] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem("ergo-plugin-web");
      return saved === null ? true : saved === "true";
    } catch {
      return true;
    }
  });
  const [githubPluginEnabled, setGithubPluginEnabled] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem("ergo-plugin-github");
      return saved === null ? true : saved === "true";
    } catch {
      return true;
    }
  });

  // GitHub OAuth & Agent state (sessionToken kept strictly in React memory)
  const [githubConfigured, setGithubConfigured] = useState(false);
  const [githubOAuthSource, setGithubOAuthSource] = useState<"env" | "vault" | "none">("none");
  const [githubClientIdMasked, setGithubClientIdMasked] = useState("");
  const [callbackUrl, setCallbackUrl] = useState(() => `${window.location.origin}/auth/github/callback`);
  const [githubToken, setGithubToken] = useState<string | null>(null);
  const [githubUser, setGithubUser] = useState<GitHubUser | null>(null);
  const [githubScope, setGithubScope] = useState<string | null>(null);
  const [activeRepo, setActiveRepo] = useState<GitHubRepo | null>(null);
  const [githubModalOpen, setGithubModalOpen] = useState(false);
  const [connectingGitHub, setConnectingGitHub] = useState(false);
  const [githubAuthError, setGithubAuthError] = useState("");
  const [confirmWrites, setConfirmWrites] = useState(true);

  const confirmWritesRef = useRef(confirmWrites);
  confirmWritesRef.current = confirmWrites;

  const pendingApprovalRef = useRef<{
    stepId: string;
    resolve: (choice: ApprovalChoice) => void;
  } | null>(null);
  const [awaitingStepId, setAwaitingStepId] = useState<string | null>(null);

  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const activeChat = chats.find(c => c.id === activeId) ?? chats[0];
  const messages = activeChat?.messages ?? [];

  useEffect(() => {
    try {
      const compactChats = chats.map(c => ({
        ...c,
        messages: c.messages.map(m => ({
          ...m,
          attachments: m.attachments?.map(a => ({
            ...a,
            dataUrl: undefined,
            textContent: a.textContent ? a.textContent.slice(0, 8000) : undefined,
          })),
        })),
      }));
      localStorage.setItem("ergo-chats-v1", JSON.stringify(compactChats));
    } catch {
      // Ignore storage quota errors
    }
  }, [chats]);

  useEffect(() => {
    try {
      localStorage.setItem("ergo-plugin-web", String(webPluginEnabled));
    } catch {
      // ignore
    }
  }, [webPluginEnabled]);

  useEffect(() => {
    try {
      localStorage.setItem("ergo-plugin-github", String(githubPluginEnabled));
    } catch {
      // ignore
    }
  }, [githubPluginEnabled]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(el.scrollHeight, 240);
    el.style.height = `${Math.max(42, nextHeight)}px`;
  }, [input, attachments.length]);

  async function refreshModels(connMode?: ConnectionMode, provider?: ApiProvider, currentConfig?: PublicAiConfig | null) {
    setModelsLoading(true);
    setModelsError("");
    try {
      const params = new URLSearchParams();
      if (connMode) params.set("mode", connMode);
      if (provider) params.set("provider", provider);
      const res = await fetch(`/api/ai/models?${params.toString()}`);
      const data = await parseJsonResponse(res);
      if (!res.ok) {
        throw new Error(data?.error || "Could not load models.");
      }
      const list: DiscoveredModel[] = Array.isArray(data?.models) ? data.models : [];
      setAvailableModels(list);

      const targetConfig = currentConfig ?? aiConfig;
      const activeMode = connMode ?? targetConfig?.connectionMode ?? "api_key";
      if (activeMode === "api_key" && list.length > 0) {
        const currentSelected = targetConfig?.modelSettings?.modelId;
        const stillExists = currentSelected && list.some(m => m.id === currentSelected);
        if (!stillExists) {
          const best = pickPreferredModel(list);
          if (best) {
            await saveAiConfig({ modelSettings: { modelId: best } });
          }
        }
      }
    } catch (e: any) {
      setAvailableModels([]);
      setModelsError(e?.message || "Failed to load models.");
    } finally {
      setModelsLoading(false);
    }
  }

  async function saveAiConfig(patch: {
    connectionMode?: ConnectionMode;
    apiProvider?: ApiProvider;
    customBaseUrl?: string;
    modelSettings?: Partial<ModelSettings>;
    acpSettings?: Partial<AcpSettings>;
  }): Promise<PublicAiConfig | null> {
    const res = await fetch("/api/ai/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    const data = await parseJsonResponse(res);
    if (!res.ok) {
      throw new Error(data?.error || "Could not update settings.");
    }
    setAiConfig(data.config);
    setAiUsage(data.usage);
    return data.config as PublicAiConfig;
  }

  async function saveAiSecret(
    target: "google" | "nvidia" | "openai_compatible" | "acp",
    secret: string
  ): Promise<PublicAiConfig | null> {
    const res = await fetch("/api/ai/secrets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target, secret }),
    });
    const data = await parseJsonResponse(res);
    if (!res.ok) {
      throw new Error(data?.error || "Could not save secret.");
    }
    setAiConfig(data.config);
    setAiUsage(data.usage);
    return data.config as PublicAiConfig;
  }

  async function clearAiSecret(
    target: "google" | "nvidia" | "openai_compatible" | "acp"
  ): Promise<PublicAiConfig | null> {
    const res = await fetch(`/api/ai/secrets/${encodeURIComponent(target)}`, {
      method: "DELETE",
    });
    const data = await parseJsonResponse(res);
    if (!res.ok) {
      throw new Error(data?.error || "Could not clear secret.");
    }
    setAiConfig(data.config);
    setAiUsage(data.usage);
    setAvailableModels([]);
    return data.config as PublicAiConfig;
  }

  async function resetAiUsage() {
    const res = await fetch("/api/ai/usage/reset", { method: "POST" });
    const data = await parseJsonResponse(res);
    if (res.ok && data.usage) {
      setAiUsage(data.usage);
    }
  }

  useEffect(() => {
    let alive = true;
    fetch("/api/ai/config")
      .then(r => parseJsonResponse(r))
      .then(data => {
        if (!alive || !data?.config) return;
        const cfg: PublicAiConfig = data.config;
        setAiConfig(cfg);
        setAiUsage(data.usage ?? null);
        const hasCreds =
          cfg.connectionMode === "api_key"
            ? cfg.secrets[cfg.apiProvider]?.configured
            : Boolean(cfg.acpSettings?.endpointUrl);
        if (hasCreds) {
          refreshModels(cfg.connectionMode, cfg.apiProvider, cfg).catch(() => {});
        }
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    let alive = true;
    fetch("/api/github/auth/status")
      .then(r => parseJsonResponse(r))
      .then(data => {
        if (!alive) return;
        setGithubConfigured(Boolean(data?.configured));
        if (data?.oauthSource) setGithubOAuthSource(data.oauthSource);
        setGithubClientIdMasked(typeof data?.clientIdMasked === "string" ? data.clientIdMasked : "");
        if (typeof data?.callbackUrl === "string") setCallbackUrl(data.callbackUrl);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    const handleMessage = async (event: MessageEvent) => {
      const origin = event.origin;
      if (!origin.endsWith(".run.app") && !origin.includes("localhost") && origin !== window.location.origin) {
        return;
      }
      if (event.data?.type === "GITHUB_OAUTH_SUCCESS" && typeof event.data.handoffCode === "string") {
        try {
          const res = await fetch("/api/github/auth/exchange", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ handoffCode: event.data.handoffCode }),
          });
          const data = await parseJsonResponse(res);
          if (!res.ok) throw new Error(data?.error || "Failed to finalize GitHub authorization.");
          setGithubToken(data.sessionToken);
          setGithubUser(data.user);
          setGithubScope(data.scope);
          setGithubPluginEnabled(true);
          setGithubAuthError("");
          setError("");
        } catch (e: any) {
          setGithubAuthError(e?.message || "GitHub authorization failed.");
        } finally {
          setConnectingGitHub(false);
        }
      } else if (event.data?.type === "GITHUB_OAUTH_ERROR") {
        setGithubAuthError(event.data?.error || "GitHub authorization was cancelled.");
        setConnectingGitHub(false);
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);

  function updateMessages(id: string, updater: (old: Message[]) => Message[]) {
    setChats(old => old.map(c => c.id === id ? { ...c, messages: updater(c.messages), updated: Date.now() } : c));
  }

  function newChat() {
    const c = makeChat();
    setChats(old => [c, ...old]);
    setActiveId(c.id);
    setInput("");
    setAttachments([]);
    setError("");
    setSidebarTab("chats");
    setSidebarOpen(false);
  }

  function selectChat(id: string) {
    setActiveId(id);
    setSidebarOpen(false);
    setError("");
  }

  function openPluginsTab() {
    setSidebarTab("plugins");
    setSidebarOpen(true);
  }

  async function processFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setExtractingFiles(true);
    setError("");
    try {
      const added: Attachment[] = [];
      for (const file of files) {
        const lower = file.name.toLowerCase();
        if (file.type.startsWith("image/")) {
          if (file.size > 10 * 1024 * 1024) {
            throw new Error(`${file.name} is larger than 10 MB.`);
          }
          const dataUrl = await readFileAsDataUrl(file);
          added.push({
            id: crypto.randomUUID(),
            name: file.name,
            kind: "image",
            mimeType: file.type,
            size: file.size,
            dataUrl,
          });
        } else if (file.type === "application/pdf" || lower.endsWith(".pdf")) {
          if (file.size > 15 * 1024 * 1024) {
            throw new Error(`${file.name} is larger than 15 MB.`);
          }
          const buf = await file.arrayBuffer();
          const res = await fetch("/api/files/extract-pdf", {
            method: "POST",
            headers: { "Content-Type": "application/pdf" },
            body: buf,
          });
          const data = await parseJsonResponse(res);
          if (!res.ok) throw new Error(data?.error || `Failed to read ${file.name}`);
          added.push({
            id: crypto.randomUUID(),
            name: file.name,
            kind: "pdf",
            mimeType: "application/pdf",
            size: file.size,
            pageCount: data.totalPages,
            textContent: data.text || "",
          });
        } else {
          if (file.size > 2 * 1024 * 1024) {
            throw new Error(`${file.name} is larger than 2 MB.`);
          }
          const rawText = await file.text();
          added.push({
            id: crypto.randomUUID(),
            name: file.name,
            kind: "text",
            mimeType: file.type || "text/plain",
            size: file.size,
            textContent: rawText.slice(0, 100000),
          });
        }
      }
      setAttachments(prev => [...prev, ...added]);
    } catch (e: any) {
      setError(e?.message || "Could not attach selected file.");
    } finally {
      setExtractingFiles(false);
    }
  }

  function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    if (e.target.files) {
      processFiles(e.target.files);
      e.target.value = "";
    }
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const items = e.clipboardData?.files;
    if (items && items.length > 0) {
      e.preventDefault();
      processFiles(items);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer?.files?.length) {
      processFiles(e.dataTransfer.files);
    }
  }

  function removeAttachment(id: string) {
    setAttachments(prev => prev.filter(a => a.id !== id));
  }

  function toggleAttachmentPreview(id: string) {
    setExpandedAttachmentIds(prev => ({ ...prev, [id]: !prev[id] }));
  }

  async function saveGitHubOAuthConfig(clientId: string, clientSecret: string) {
    setGithubAuthError("");
    const res = await fetch("/api/github/auth/oauth-config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId, clientSecret }),
    });
    const data = await parseJsonResponse(res);
    if (!res.ok) {
      throw new Error(data?.error || "Could not save GitHub OAuth credentials.");
    }
    setGithubConfigured(Boolean(data.configured));
    if (data.oauthSource) setGithubOAuthSource(data.oauthSource);
    setGithubClientIdMasked(typeof data.clientIdMasked === "string" ? data.clientIdMasked : "");
    if (typeof data.callbackUrl === "string") setCallbackUrl(data.callbackUrl);
  }

  async function clearGitHubOAuthConfig() {
    setGithubAuthError("");
    const res = await fetch("/api/github/auth/oauth-config", { method: "DELETE" });
    const data = await parseJsonResponse(res);
    if (!res.ok) {
      throw new Error(data?.error || "Could not clear GitHub OAuth credentials.");
    }
    setGithubConfigured(Boolean(data.configured));
    if (data.oauthSource) setGithubOAuthSource(data.oauthSource);
    setGithubClientIdMasked(typeof data.clientIdMasked === "string" ? data.clientIdMasked : "");
  }

  async function connectGitHubWithToken(token: string) {
    setGithubAuthError("");
    setConnectingGitHub(true);
    try {
      const res = await fetch("/api/github/auth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok) {
        throw new Error(data?.error || "Failed to connect with GitHub Personal Access Token.");
      }
      setGithubToken(data.sessionToken);
      setGithubUser(data.user);
      setGithubScope(data.scope);
      setGithubPluginEnabled(true);
      setGithubAuthError("");
      setError("");
    } catch (e: any) {
      setGithubAuthError(e?.message || "Failed to connect with GitHub token.");
      throw e;
    } finally {
      setConnectingGitHub(false);
    }
  }

  async function connectGitHub() {
    setGithubAuthError("");
    setConnectingGitHub(true);
    try {
      const res = await fetch("/api/github/auth/url");
      const data = await parseJsonResponse(res);
      if (!res.ok || !data?.url) {
        if (data?.callbackUrl) setCallbackUrl(data.callbackUrl);
        if (typeof data?.configured === "boolean") setGithubConfigured(data.configured);
        setGithubModalOpen(true);
        throw new Error(data?.error || "Could not start GitHub authorization.");
      }
      const authWindow = window.open(data.url, "github_oauth_popup", "width=620,height=720");
      if (!authWindow) {
        throw new Error("Popup blocked. Please allow popups for this site to authorize GitHub.");
      }
    } catch (e: any) {
      setGithubAuthError(e?.message || "Could not start GitHub authorization.");
      setConnectingGitHub(false);
    }
  }

  async function disconnectGitHub() {
    if (githubToken) {
      fetch("/api/github/auth/logout", {
        method: "POST",
        headers: { Authorization: `Bearer ${githubToken}` },
      }).catch(() => {});
    }
    setGithubToken(null);
    setGithubUser(null);
    setGithubScope(null);
    setActiveRepo(null);
    setGithubAuthError("");
  }

  function requestToolApproval(stepId: string): Promise<ApprovalChoice> {
    setAwaitingStepId(stepId);
    return new Promise<ApprovalChoice>(resolve => {
      pendingApprovalRef.current = { stepId, resolve };
    });
  }

  function handleApprovalChoice(choice: ApprovalChoice) {
    if (!pendingApprovalRef.current) return;
    if (choice === "approve_all") {
      setConfirmWrites(false);
      confirmWritesRef.current = false;
    }
    const { resolve } = pendingApprovalRef.current;
    pendingApprovalRef.current = null;
    setAwaitingStepId(null);
    resolve(choice);
  }

  async function streamModelResponse(
    conversation: ChatTurn[],
    controller: AbortController,
    onChunk: (accumulated: string) => void,
    onReasoning?: (accumulatedReasoning: string) => void
  ): Promise<{ text: string; reasoning: string }> {
    setRateLimitStatus("");
    const res = await fetch("/api/ai/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({ messages: conversation }),
    });

    if (!res.ok) {
      const errData = await parseJsonResponse(res).catch((e: any) => ({ error: e?.message }));
      throw new Error(errData?.error || `Request failed (${res.status})`);
    }

    const reader = res.body?.getReader();
    if (!reader) {
      throw new Error("Empty response stream from server.");
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let accumulated = "";
    let accumulatedReasoning = "";
    let receivedDone = false;

    while (true) {
      if (controller.signal.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const rawJson = line.slice(5).trim();
        if (!rawJson) continue;
        let event: any = null;
        try {
          event = JSON.parse(rawJson);
        } catch {
          continue;
        }
        if (event.type === "status" && typeof event.message === "string") {
          setRateLimitStatus(event.message);
        } else if (event.type === "reasoning" && typeof event.text === "string") {
          setRateLimitStatus("");
          accumulatedReasoning += event.text;
          onReasoning?.(accumulatedReasoning);
        } else if (event.type === "delta" && typeof event.text === "string") {
          setRateLimitStatus("");
          accumulated += event.text;
          onChunk(accumulated);
        } else if (event.type === "usage" && event.usage) {
          setAiUsage(event.usage);
        } else if (event.type === "done") {
          receivedDone = true;
        } else if (event.type === "error") {
          throw new Error(event.error || "Model stream failed.");
        }
      }
    }

    setRateLimitStatus("");
    if (!controller.signal.aborted && !receivedDone && !accumulated && !accumulatedReasoning) {
      throw new Error(
        "The upstream model timed out or closed the connection before sending a response. Try again, lower Reasoning Level to Minimal, or choose another model in Settings."
      );
    }
    return { text: accumulated, reasoning: accumulatedReasoning };
  }

  const isConnectionConfigured = Boolean(
    aiConfig &&
      (aiConfig.connectionMode === "api_key"
        ? aiConfig.secrets[aiConfig.apiProvider]?.configured && Boolean(aiConfig.modelSettings.modelId)
        : Boolean(aiConfig.acpSettings.endpointUrl))
  );

  async function sendMessage(text = input) {
    const prompt = text.trim();
    if ((!prompt && attachments.length === 0) || busy || extractingFiles || !activeChat) return;

    if (!aiConfig) {
      setSettingsOpen(true);
      return;
    }
    if (aiConfig.connectionMode === "api_key") {
      if (!aiConfig.secrets[aiConfig.apiProvider]?.configured) {
        setError(`Add your ${PROVIDER_SHORT[aiConfig.apiProvider]} API key secret in Settings first.`);
        setSettingsOpen(true);
        return;
      }
      if (!aiConfig.modelSettings.modelId) {
        setError("Choose an available model in Settings before chatting.");
        setSettingsOpen(true);
        return;
      }
    } else if (!aiConfig.acpSettings.endpointUrl) {
      setError("Configure your ACP endpoint URL in Settings first.");
      setSettingsOpen(true);
      return;
    }

    const currentAttachments = [...attachments];
    const chatId = activeChat.id;
    const userMessage: Message = {
      id: crypto.randomUUID(),
      role: "user",
      content: prompt,
      attachments: currentAttachments.length > 0 ? currentAttachments : undefined,
    };
    const assistantId = crypto.randomUUID();
    const prior: ChatTurn[] = activeChat.messages.map(m => ({
      role: m.role,
      content: buildTextWithAttachments(m.content, m.attachments),
    }));

    const combinedText = buildTextWithAttachments(prompt, currentAttachments);
    const imageAttachments = currentAttachments.filter(a => a.kind === "image" && a.dataUrl);
    const currentTurnContent: ChatMessageContent =
      imageAttachments.length > 0
        ? [
            { type: "text", text: combinedText || "Please analyze the attached image(s)." },
            ...imageAttachments.map(img => ({ type: "image_url" as const, image_url: { url: img.dataUrl! } })),
          ]
        : combinedText;

    updateMessages(chatId, old => [
      ...old,
      userMessage,
      { id: assistantId, role: "assistant", content: "", pending: true, steps: [] },
    ]);
    setInput("");
    setAttachments([]);
    setBusy(true);
    setError("");
    setRateLimitStatus("");
    const controller = new AbortController();
    abortRef.current = controller;

    const useWeb = webPluginEnabled;
    const useGitHub = mode === "agent" && githubPluginEnabled;
    const useTools = useWeb || useGitHub;

    try {
      if (!useTools) {
        const conversation: ChatTurn[] = [...prior, { role: "user", content: currentTurnContent }];
        const { text: accumulated, reasoning } = await streamModelResponse(
          conversation,
          controller,
          textSoFar => {
            updateMessages(chatId, old =>
              old.map(m => m.id === assistantId ? { ...m, content: textSoFar, pending: true } : m)
            );
          },
          reasoningSoFar => {
            updateMessages(chatId, old =>
              old.map(m => m.id === assistantId ? { ...m, reasoning: reasoningSoFar, pending: true } : m)
            );
          }
        );
        updateMessages(chatId, old =>
          old.map(m =>
            m.id === assistantId
              ? {
                  ...m,
                  content:
                    accumulated ||
                    (controller.signal.aborted
                      ? "Generation stopped."
                      : reasoning
                        ? "Model spent all output tokens reasoning without producing a final reply. Try increasing Max Output Tokens or setting Reasoning Level to Minimal in Settings."
                        : "No response returned by the model."),
                  reasoning: reasoning || m.reasoning,
                  pending: false,
                }
              : m
          )
        );
      } else {
        const systemPrompt = buildAgentSystemPrompt({
          webEnabled: useWeb,
          githubEnabled: useGitHub,
          user: githubUser,
          activeRepo,
        });
        const agentConversation: ChatTurn[] = [
          { role: "system", content: systemPrompt },
          ...prior,
          ...(prior.length > 0
            ? [{
                role: "system" as const,
                content:
                  "REMINDER: You have live tool execution enabled right now. Emit a ```tool_call block immediately whenever searching the web, browsing a URL, or accessing GitHub. Never narrate an upcoming tool call without including the ```tool_call block.",
              }]
            : []),
          { role: "user", content: currentTurnContent },
        ];
        const steps: ToolStep[] = [];
        let visibleProse = "";
        let nudges = 0;

        let accumulatedAgentReasoning = "";
        for (let turn = 0; turn < 60; turn++) {
          if (controller.signal.aborted) break;
          const turnStartReasoning = accumulatedAgentReasoning;
          const { text: rawTurn, reasoning: turnReasoning } = await streamModelResponse(
            agentConversation,
            controller,
            textSoFar => {
              const preview = textSoFar.replace(/```(?:tool_call|json)[\s\S]*$/i, "").trim();
              const combined = [visibleProse, preview].filter(Boolean).join("\n\n");
              updateMessages(chatId, old =>
                old.map(m => m.id === assistantId ? { ...m, content: combined, steps: [...steps], pending: true } : m)
              );
            },
            reasoningSoFar => {
              const combinedReasoning = [turnStartReasoning, reasoningSoFar].filter(Boolean).join("\n\n---\n\n");
              updateMessages(chatId, old =>
                old.map(m => m.id === assistantId ? { ...m, reasoning: combinedReasoning, steps: [...steps], pending: true } : m)
              );
            }
          );
          if (turnReasoning) {
            accumulatedAgentReasoning = [turnStartReasoning, turnReasoning].filter(Boolean).join("\n\n---\n\n");
          }

          if (controller.signal.aborted) break;
          const toolCall = parseToolCall(rawTurn);
          if (!toolCall) {
            const trimmedTurn = rawTurn.trim();
            if (trimmedTurn && nudges < 3 && looksLikeUnfinishedAction(trimmedTurn)) {
              nudges++;
              agentConversation.push({ role: "assistant", content: rawTurn });
              agentConversation.push({
                role: "user",
                content:
                  "[SYSTEM HARNESS] You described an action you were going to take without emitting a ```tool_call block. Do NOT narrate—emit the exact ```tool_call JSON block right now to execute it, or provide your complete final answer.",
              });
              updateMessages(chatId, old =>
                old.map(m => m.id === assistantId ? { ...m, content: visibleProse, steps: [...steps], pending: true } : m)
              );
              continue;
            }
            visibleProse = [visibleProse, trimmedTurn].filter(Boolean).join("\n\n");
            break;
          }
          nudges = 0;

          if (toolCall.cleanText) {
            visibleProse = [visibleProse, toolCall.cleanText].filter(Boolean).join("\n\n");
          }

          const stepId = crypto.randomUUID();
          const needsApproval = WRITE_TOOLS.has(toolCall.tool) && confirmWritesRef.current;
          const step: ToolStep = {
            id: stepId,
            tool: toolCall.tool,
            args: toolCall.args,
            status: needsApproval ? "awaiting_approval" : "running",
          };
          steps.push(step);
          updateMessages(chatId, old =>
            old.map(m => m.id === assistantId ? { ...m, content: visibleProse, steps: [...steps], pending: true } : m)
          );

          if (needsApproval) {
            const choice = await requestToolApproval(stepId);
            if (choice === "deny" || controller.signal.aborted) {
              step.status = "denied";
              step.summary = "Cancelled by user";
              updateMessages(chatId, old =>
                old.map(m => m.id === assistantId ? { ...m, content: visibleProse, steps: [...steps], pending: true } : m)
              );
              agentConversation.push({ role: "assistant", content: rawTurn });
              agentConversation.push({
                role: "user",
                content: `[TOOL RESULT for ${toolCall.tool}] Denied by user. Stop or ask how they would like to proceed.`,
              });
              continue;
            }
            step.status = "running";
            updateMessages(chatId, old =>
              old.map(m => m.id === assistantId ? { ...m, content: visibleProse, steps: [...steps], pending: true } : m)
            );
          }

          let toolResultPayload: unknown;
          try {
            const res = await executeGitHubTool(githubToken, toolCall.tool, toolCall.args);
            step.status = "done";
            step.summary = res.summary;
            toolResultPayload = res.data;
          } catch (toolErr: any) {
            step.status = "error";
            step.summary = toolErr?.message || "Tool request failed";
            toolResultPayload = { error: step.summary };
          }

          updateMessages(chatId, old =>
            old.map(m => m.id === assistantId ? { ...m, content: visibleProse, steps: [...steps], pending: true } : m)
          );

          agentConversation.push({ role: "assistant", content: rawTurn });
          agentConversation.push({
            role: "user",
            content: `[TOOL RESULT for ${toolCall.tool}]\n${JSON.stringify(toolResultPayload).slice(0, 12000)}`,
          });
        }

        updateMessages(chatId, old =>
          old.map(m =>
            m.id === assistantId
              ? {
                  ...m,
                  content:
                    visibleProse ||
                    (controller.signal.aborted
                      ? "Generation stopped."
                      : steps.length > 0
                        ? "Completed actions."
                        : "No response returned by the model."),
                  steps: [...steps],
                  pending: false,
                }
              : m
          )
        );
      }

      if (prior.length === 0) {
        const titleSource = prompt || currentAttachments[0]?.name || "Attachment chat";
        setChats(old =>
          old.map(c =>
            c.id === chatId ? { ...c, title: titleSource.slice(0, 42) + (titleSource.length > 42 ? "…" : "") } : c
          )
        );
      }
    } catch (e: any) {
      if (!controller.signal.aborted) {
        updateMessages(chatId, old =>
          old.map(m => m.id === assistantId ? { ...m, content: "I couldn't complete that request.", pending: false } : m)
        );
        setError(e?.message || "Failed to contact configured provider.");
      }
    } finally {
      setBusy(false);
      setRateLimitStatus("");
      abortRef.current = null;
      if (pendingApprovalRef.current) {
        const { resolve } = pendingApprovalRef.current;
        pendingApprovalRef.current = null;
        setAwaitingStepId(null);
        resolve("deny");
      }
    }
  }

  function stop() {
    abortRef.current?.abort();
    if (pendingApprovalRef.current) {
      const { resolve } = pendingApprovalRef.current;
      pendingApprovalRef.current = null;
      setAwaitingStepId(null);
      resolve("deny");
    }
    setBusy(false);
    setRateLimitStatus("");
  }

  async function copy(text: string, id: string) {
    await navigator.clipboard?.writeText(text);
    setCopiedId(id);
    window.setTimeout(() => setCopiedId(""), 1400);
  }

  function removeChat(id: string) {
    const next = chats.filter(c => c.id !== id);
    const replacement = next.length ? next : [makeChat()];
    setChats(replacement);
    if (activeId === id) setActiveId(replacement[0].id);
  }

  const starterPrompts = mode === "agent" ? agentStarterPrompts : chatStarterPrompts;
  const composerExpanded = attachments.length > 0 || input.includes("\n") || input.length > 80;

  const activeProviderLabel = aiConfig
    ? aiConfig.connectionMode === "acp"
      ? "ACP Agent"
      : PROVIDER_SHORT[aiConfig.apiProvider]
    : "Settings";

  const activeModelId = aiConfig
    ? aiConfig.connectionMode === "acp"
      ? aiConfig.acpSettings.modelId || aiConfig.acpSettings.agentId || "ACP Endpoint"
      : aiConfig.modelSettings.modelId || "Select Model"
    : "Configure AI";

  const rpmCounterText = aiUsage
    ? `${aiUsage.rpmUsed}/${aiUsage.rpmLimit} RPM`
    : aiConfig?.connectionMode === "api_key"
      ? `0/${aiConfig.modelSettings.rpm} RPM`
      : "";

  return (
    <div className="app-shell">
      <aside className={`sidebar ${sidebarOpen ? "open" : ""}`}>
        <div className="side-top">
          <button className="icon-btn" onClick={() => setSidebarOpen(false)} aria-label="Close sidebar">
            <PanelLeftClose size={20} />
          </button>
          <div className="brand">
            <span className="brand-mark"><Sparkles size={19} /></span>
            <span>Ergo Harness</span>
          </div>
          <button className="icon-btn" onClick={newChat} aria-label="New chat">
            <Pencil size={19} />
          </button>
        </div>

        <div className="sidebar-tabs" role="tablist" aria-label="Sidebar sections">
          <button
            type="button"
            role="tab"
            aria-selected={sidebarTab === "chats"}
            className={sidebarTab === "chats" ? "active" : ""}
            onClick={() => setSidebarTab("chats")}
          >
            <MessageCircle size={14} /> Chats
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sidebarTab === "plugins"}
            className={sidebarTab === "plugins" ? "active" : ""}
            onClick={() => setSidebarTab("plugins")}
          >
            <Plug size={14} /> Plugins
          </button>
        </div>

        {sidebarTab === "chats" ? (
          <>
            <button className="new-chat" onClick={newChat}>
              <Plus size={18} /> New chat
            </button>
            <div className="history-label">Recent</div>
            <div className="chat-list">
              {chats.map(c => (
                <div className={`chat-row ${c.id === activeId ? "selected" : ""}`} key={c.id}>
                  <button className="chat-select" onClick={() => selectChat(c.id)}>
                    <MessageCircle size={16} />
                    <span>{c.title}</span>
                  </button>
                  <button className="delete-chat" onClick={() => removeChat(c.id)} aria-label="Delete chat">
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
          </>
        ) : (
          <div className="plugins-panel">
            <div className="plugin-card">
              <div className="plugin-head">
                <div className="plugin-title">
                  <span className="plugin-icon"><Globe size={16} /></span>
                  <div>
                    <strong>Web Browsing</strong>
                    <span>Search &amp; read public pages</span>
                  </div>
                </div>
                <label className="switch">
                  <input
                    type="checkbox"
                    checked={webPluginEnabled}
                    onChange={e => setWebPluginEnabled(e.target.checked)}
                    aria-label="Toggle Web Browsing plugin"
                  />
                  <span className="slider" />
                </label>
              </div>
              <p className="plugin-desc">
                Runs live web searches and reads public URLs in both Normal Chat and Agent mode.
              </p>
            </div>

            <div className="plugin-card">
              <div className="plugin-head">
                <div className="plugin-title">
                  <span className="plugin-icon"><Github size={16} /></span>
                  <div>
                    <strong>GitHub</strong>
                    <span>{githubUser ? `@${githubUser.login}` : "Not connected"}</span>
                  </div>
                </div>
                <label className="switch">
                  <input
                    type="checkbox"
                    checked={githubPluginEnabled}
                    onChange={e => setGithubPluginEnabled(e.target.checked)}
                    aria-label="Toggle GitHub plugin"
                  />
                  <span className="slider" />
                </label>
              </div>
              <p className="plugin-desc">
                {activeRepo
                  ? `Active repo: ${activeRepo.full_name}`
                  : "Access repositories, read/write files, manage PRs, and merge branches in Agent mode."}
              </p>
              <div className="plugin-actions">
                <button
                  type="button"
                  className="plugin-btn"
                  onClick={() => setGithubModalOpen(true)}
                >
                  {githubUser ? "Manage Repos & PRs" : "Connect GitHub"}
                </button>
              </div>
              <label className="plugin-checkbox">
                <input
                  type="checkbox"
                  checked={confirmWrites}
                  onChange={e => setConfirmWrites(e.target.checked)}
                />
                <span>Ask before write &amp; merge actions</span>
              </label>
            </div>
          </div>
        )}

        <div className="side-bottom">
          <button
            type="button"
            className="account-card account-card-btn"
            onClick={() => {
              setSettingsOpen(true);
              setSidebarOpen(false);
            }}
          >
            <div className="avatar small">
              {aiConfig?.connectionMode === "acp" ? <Network size={16} /> : <KeyRound size={16} />}
            </div>
            <div>
              <strong>{activeProviderLabel}</strong>
              <span>
                {isConnectionConfigured ? `${activeModelId} · ${rpmCounterText}` : "Open Settings to add secret"}
              </span>
            </div>
            <span className={`status-dot ${isConnectionConfigured ? "online" : ""}`} />
          </button>
          <p>API Keys (30 RPM cap) &amp; ACP · Settings</p>
        </div>
      </aside>
      {sidebarOpen && <button className="scrim" onClick={() => setSidebarOpen(false)} aria-label="Close menu" />}

      <main className="main">
        <header className="topbar">
          <div className="top-left">
            <button className="icon-btn mobile-menu" onClick={() => setSidebarOpen(true)} aria-label="Open menu">
              <Menu />
            </button>
            <div className="mobile-brand">
              <span className="brand-mark"><Sparkles size={17} /></span>Ergo Harness
            </div>
            <button className="model-pill" onClick={() => setMenuOpen(v => !v)}>
              <span>{activeModelId}</span> <ChevronDown size={16} />
            </button>
            {menuOpen && (
              <div className="model-menu" style={{ width: 270 }}>
                <div className="model-menu-title">{activeProviderLabel}</div>
                <strong>{activeModelId}</strong>
                <span>
                  {aiConfig?.connectionMode === "api_key"
                    ? `Reasoning: ${aiConfig.modelSettings.reasoningLevel} · ${rpmCounterText}`
                    : "Agent Context Protocol"}
                </span>
                {availableModels.length > 0 && (
                  <div style={{ maxHeight: 220, overflowY: "auto", marginTop: 8, display: "flex", flexDirection: "column", gap: 4 }}>
                    {availableModels.map(m => (
                      <button
                        key={m.id}
                        type="button"
                        className="mini-btn"
                        style={{
                          justifyContent: "space-between",
                          borderColor: activeModelId === m.id ? "#5366c5" : undefined,
                          background: activeModelId === m.id ? "#eef1ff" : undefined,
                        }}
                        onClick={async () => {
                          setMenuOpen(false);
                          if (aiConfig?.connectionMode === "api_key") {
                            await saveAiConfig({ modelSettings: { modelId: m.id } });
                          } else {
                            await saveAiConfig({ acpSettings: { modelId: m.id } });
                          }
                        }}
                      >
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", fontSize: 11.5 }}>{m.id}</span>
                        {activeModelId === m.id && <Check size={12} />}
                      </button>
                    ))}
                  </div>
                )}
                <button
                  type="button"
                  className="plugin-btn"
                  style={{ marginTop: 8 }}
                  onClick={() => {
                    setMenuOpen(false);
                    setSettingsOpen(true);
                  }}
                >
                  Open Settings &amp; Secrets
                </button>
              </div>
            )}
          </div>
          <div className="top-actions">
            <button
              type="button"
              className="icon-btn"
              onClick={openPluginsTab}
              title="Open Plugins tab"
              aria-label="Open Plugins tab"
            >
              <Plug size={17} />
            </button>
            <div className="connection-label">
              <span className={`status-dot ${isConnectionConfigured ? "online" : ""}`} />
              {isConnectionConfigured ? rpmCounterText || "Connected" : "Add Secret"}
            </div>
            <button
              className="profile-button"
              onClick={() => setSettingsOpen(true)}
              title="Open Settings & API Secrets"
              aria-label="Open Settings & API Secrets"
            >
              <Settings size={17} />
            </button>
          </div>
        </header>

        <section className={`conversation ${messages.length === 0 ? "empty" : ""}`}>
          {messages.length === 0 ? (
            <div className="welcome">
              <div className="hero-symbol">
                <Sparkles size={35} />
              </div>
              <h1>
                {mode === "agent" ? "Ergo Agent" : <>Where should we<br className="desktop-break" /> start?</>}
              </h1>
              <p className="welcome-sub">
                {!isConnectionConfigured
                  ? "Configure an API Key (Google AI Studio, NVIDIA NIM) or ACP in Settings to start"
                  : mode === "agent"
                    ? `${activeProviderLabel} · ${activeModelId} · ${rpmCounterText}`
                    : webPluginEnabled
                      ? `${activeProviderLabel} · ${activeModelId} · Web browsing active`
                      : `${activeProviderLabel} · ${activeModelId}`}
              </p>
              {!isConnectionConfigured ? (
                <div className="suggestions">
                  <button className="suggestion" onClick={() => setSettingsOpen(true)}>
                    <span className="suggestion-icon"><KeyRound size={18} /></span>
                    Configure API Key Secrets or ACP in Settings
                  </button>
                </div>
              ) : (
                <div className="suggestions">
                  {starterPrompts.map((s, i) => (
                    <button key={s} className="suggestion" onClick={() => sendMessage(s)}>
                      <span className="suggestion-icon">
                        {mode === "agent"
                          ? (i === 0 ? <Globe size={18} /> : i === 1 ? <Github size={18} /> : <FolderGit2 size={18} />)
                          : (i === 0 ? <Globe size={18} /> : i === 1 ? <Sparkles size={18} /> : <Bot size={18} />)}
                      </span>
                      {s}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="messages">
              {messages.map(m => (
                <article className={`message ${m.role}`} key={m.id}>
                  <div className="message-avatar">
                    {m.role === "assistant" ? <Sparkles size={17} /> : <User size={17} />}
                  </div>
                  <div className="message-body">
                    <div className="message-author">{m.role === "assistant" ? activeModelId || "Assistant" : "You"}</div>
                    {m.attachments && m.attachments.length > 0 && (
                      <div className="message-attachments">
                        {m.attachments.map(att => (
                          <div key={att.id} className="msg-att-card">
                            {att.kind === "image" && att.dataUrl ? (
                              <img src={att.dataUrl} alt={att.name} className="msg-att-image" />
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="msg-att-file"
                                  onClick={() => toggleAttachmentPreview(att.id)}
                                >
                                  <FileText size={14} />
                                  <span>{att.name}</span>
                                  <small>
                                    {att.pageCount ? `${att.pageCount}p · ` : ""}
                                    {formatBytes(att.size)}
                                  </small>
                                  {att.textContent && (expandedAttachmentIds[att.id] ? <ChevronUp size={13} /> : <ChevronDown size={13} />)}
                                </button>
                                {att.textContent && expandedAttachmentIds[att.id] && (
                                  <pre className="msg-att-preview">{att.textContent.slice(0, 4000)}</pre>
                                )}
                              </>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                    {m.steps && m.steps.length > 0 && (
                      <div className="agent-steps">
                        {m.steps.map(step => (
                          <div key={step.id} className={`agent-step ${step.status}`}>
                            <div className="agent-step-head">
                              <span className="agent-step-icon">
                                {step.status === "running" && <Loader2 size={14} className="spin" />}
                                {step.status === "done" && <CheckCircle2 size={14} />}
                                {(step.status === "error" || step.status === "denied") && <AlertCircle size={14} />}
                                {step.status === "awaiting_approval" && <ShieldCheck size={14} />}
                              </span>
                              <span className="agent-step-tool">{step.tool}</span>
                              {step.summary && <span className="agent-step-summary">{step.summary}</span>}
                            </div>
                            {step.status === "awaiting_approval" && awaitingStepId === step.id && (
                              <div className="agent-approval-box">
                                <div className="agent-approval-args">
                                  <code>{JSON.stringify(step.args)}</code>
                                </div>
                                <div className="agent-approval-actions">
                                  <button type="button" className="approve-btn" onClick={() => handleApprovalChoice("approve")}>
                                    Approve
                                  </button>
                                  <button type="button" className="approve-all-btn" onClick={() => handleApprovalChoice("approve_all")}>
                                    Approve all in session
                                  </button>
                                  <button type="button" className="deny-btn" onClick={() => handleApprovalChoice("deny")}>
                                    Deny
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                    {m.reasoning && (
                      <details className="reasoning-box" open={Boolean(m.pending && !m.content)}>
                        <summary>
                          <Sparkles size={13} />
                          <span>{m.pending && !m.content ? "Thinking..." : "Reasoning"}</span>
                        </summary>
                        <pre className="reasoning-content">{m.reasoning}</pre>
                      </details>
                    )}
                    <div className="message-content">
                      {m.content
                        ? (m.role === "assistant" ? <MarkdownMessage content={m.content} /> : m.content)
                        : (m.pending && (!m.steps || m.steps.length === 0) && !m.reasoning ? <span className="thinking"><i /><i /><i /></span> : "")}
                      {m.pending && m.content && <span className="stream-cursor" />}
                      {m.pending && rateLimitStatus && (
                        <div className="rate-status-note">
                          <Loader2 size={12} className="spin" /> {rateLimitStatus}
                        </div>
                      )}
                    </div>
                    {m.role === "assistant" && m.content && !m.pending && (
                      <div className="message-tools">
                        <button onClick={() => copy(m.content, m.id)}>
                          {copiedId === m.id ? <Check size={14} /> : <Copy size={14} />} {copiedId === m.id ? "Copied" : "Copy"}
                        </button>
                        <button onClick={() => sendMessage("Continue and finish your previous task.")}>
                          <RotateCcw size={14} /> Continue
                        </button>
                      </div>
                    )}
                  </div>
                </article>
              ))}
              <div ref={bottomRef} />
            </div>
          )}
        </section>

        <footer
          className={`composer-area ${composerExpanded ? "expanded" : ""}`}
          onDragOver={e => { e.preventDefault(); setIsDragging(true); }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
        >
          {error && (
            <div className="error-banner">
              <span>{error}</span>
              <button onClick={() => setError("")}><X size={15} /></button>
            </div>
          )}
          <div className="mode-bar">
            <div className="mode-switch" aria-label="Chat mode">
              <button
                type="button"
                className={`mode ${mode === "chat" ? "active" : ""}`}
                onClick={() => setMode("chat")}
              >
                Chat
              </button>
              <button
                type="button"
                className={`mode ${mode === "agent" ? "active" : ""}`}
                onClick={() => setMode("agent")}
              >
                Agent
              </button>
            </div>
          </div>
          <div className={`composer ${composerExpanded ? "expanded" : ""} ${isDragging ? "dragging" : ""}`}>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              accept="image/*,.pdf,.txt,.md,.markdown,.csv,.json,.ts,.tsx,.js,.jsx,.py,.html,.css,.yml,.yaml,.xml,.log,.sh,.sql,.go,.rs,.java,.c,.cpp,.h"
              onChange={handleFileChange}
            />
            {(attachments.length > 0 || extractingFiles) && (
              <div className="composer-attachments">
                {attachments.map(att => (
                  <div key={att.id} className="att-chip-wrap">
                    <div className="att-chip">
                      {att.kind === "image" && att.dataUrl ? (
                        <img src={att.dataUrl} alt={att.name} className="att-thumb" />
                      ) : (
                        <span className="att-icon">
                          {att.kind === "image" ? <ImageIcon size={15} /> : <FileText size={15} />}
                        </span>
                      )}
                      <div className="att-meta">
                        <strong>{att.name}</strong>
                        <span>
                          {att.kind === "pdf" && att.pageCount ? `${att.pageCount} pages · ` : ""}
                          {formatBytes(att.size)}
                        </span>
                      </div>
                      {att.textContent && (
                        <button
                          type="button"
                          className="att-toggle"
                          onClick={() => toggleAttachmentPreview(att.id)}
                          aria-label="Preview extracted text"
                        >
                          {expandedAttachmentIds[att.id] ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                        </button>
                      )}
                      <button
                        type="button"
                        className="att-remove"
                        onClick={() => removeAttachment(att.id)}
                        aria-label={`Remove ${att.name}`}
                      >
                        <X size={14} />
                      </button>
                    </div>
                    {att.textContent && expandedAttachmentIds[att.id] && (
                      <pre className="att-preview-box">{att.textContent.slice(0, 2500)}</pre>
                    )}
                  </div>
                ))}
                {extractingFiles && (
                  <div className="att-chip loading">
                    <Loader2 size={14} className="spin" /> Reading file...
                  </div>
                )}
              </div>
            )}
            <div className="composer-row">
              <button
                type="button"
                className="composer-icon"
                onClick={() => fileInputRef.current?.click()}
                aria-label="Attach PDF, text, or image"
                title="Attach PDF, text, or image"
              >
                <Plus size={23} />
              </button>
              <textarea
                ref={textareaRef}
                value={input}
                onChange={e => setInput(e.target.value)}
                onPaste={handlePaste}
                onKeyDown={e => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    sendMessage();
                  }
                }}
                placeholder={
                  mode === "agent"
                    ? "Ask Agent (30 RPM cap), or attach PDF, text, or images..."
                    : "Message AI, or attach PDF, text, or images..."
                }
                rows={1}
              />
              {busy ? (
                <button className="send-button stop" onClick={stop} aria-label="Stop generating">
                  <Square size={17} fill="currentColor" />
                </button>
              ) : (
                <button
                  className="send-button"
                  onClick={() => sendMessage()}
                  disabled={(!input.trim() && attachments.length === 0) || extractingFiles}
                  aria-label="Send message"
                >
                  <Send size={19} />
                </button>
              )}
            </div>
          </div>
          <p className="disclaimer">
            Uses your encrypted API Key Secret (capped at 30 RPM) or ACP endpoint in Settings. Manage Web &amp; GitHub in Plugins.
          </p>
        </footer>
      </main>

      <GitHubModal
        open={githubModalOpen}
        onClose={() => setGithubModalOpen(false)}
        configured={githubConfigured}
        oauthSource={githubOAuthSource}
        clientIdMasked={githubClientIdMasked}
        callbackUrl={callbackUrl}
        githubUser={githubUser}
        githubScope={githubScope}
        sessionToken={githubToken}
        activeRepo={activeRepo}
        onSelectRepo={repo => setActiveRepo(repo)}
        onConnect={connectGitHub}
        onConnectWithToken={connectGitHubWithToken}
        onSaveOAuthConfig={saveGitHubOAuthConfig}
        onClearOAuthConfig={clearGitHubOAuthConfig}
        onDisconnect={disconnectGitHub}
        connecting={connectingGitHub}
        authError={githubAuthError}
      />

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        config={aiConfig}
        usage={aiUsage}
        models={availableModels}
        modelsLoading={modelsLoading}
        modelsError={modelsError}
        onSaveConfig={saveAiConfig}
        onSaveSecret={saveAiSecret}
        onClearSecret={clearAiSecret}
        onRefreshModels={refreshModels}
        onResetUsage={resetAiUsage}
      />
    </div>
  );
}